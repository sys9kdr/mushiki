import type { Context, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"
import { parseMultipart } from "./multipart.ts"

export type { MultipartBody, MultipartFile, MultipartValue } from "./multipart.ts"

export type BodyState = { body?: any; rawBody?: Uint8Array }

export type RawBodyState = BodyState & { rawBody: Uint8Array }

/**
 * Hook run on the exact received request bytes before decompression and
 * parsing. Return `false` or throw to reject the request with a controlled
 * `400`; the handler and parser are never invoked.
 */
export type BodyVerify<State = any> = (
  rawBody: Uint8Array,
  ctx: Context<State>,
) => void | boolean | Promise<void | boolean>

export type BodyParserOptions = {
  limit?: number
  /** Retain the exact received bytes on `ctx.state.rawBody`. */
  raw?: boolean
  /** Run on the exact received bytes before parsing. */
  verify?: BodyVerify<any>
}

const DEFAULT_LIMIT = 1024 * 1024
const ENCODER = new TextEncoder()

type BodyCache = {
  /** Exact wire bytes (or lazily encoded from `t`). */
  r?: Uint8Array
  /** Decoded text from the native req.text() fast paths. */
  t?: string
  /** Parsed body value. */
  p: unknown
  /** Decompressed/decoded size used to re-enforce a later limit. */
  d: number
}

const BODY_CACHE = new WeakMap<Request, BodyCache>()

function cachedRaw(cache: BodyCache): Uint8Array {
  return cache.r ?? (cache.r = ENCODER.encode(cache.t!))
}

function cacheText(req: Request, text: string, parsed: unknown): unknown {
  BODY_CACHE.set(req, { t: text, p: parsed, d: text.length })
  return parsed
}

export function body(options: BodyParserOptions & { raw: true }): Middleware<RawBodyState>
export function body(options?: BodyParserOptions): Middleware<BodyState>
export function body(options: BodyParserOptions = {}): Middleware<any> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("body options must be an object")
  }
  const limit = options.limit ?? DEFAULT_LIMIT
  // NaN would silently disable every `> limit` comparison. Infinity is an
  // explicit opt-out of the limit and stays allowed.
  if (Number.isNaN(limit) || limit < 0) {
    throw new TypeError("body limit must be a non-negative number")
  }
  if (options.raw !== undefined && typeof options.raw !== "boolean") {
    throw new TypeError("body raw option must be a boolean")
  }
  if (options.verify !== undefined && typeof options.verify !== "function") {
    throw new TypeError("body verify option must be a function")
  }
  const raw = options.raw === true
  const verify = options.verify

  return markSingleNext((ctx, next) => {
    const req = ctx.req
    const headers = req.headers

    if (!req.body) {
      ;(ctx.state as BodyState).body = undefined
      if (raw) (ctx.state as RawBodyState).rawBody = new Uint8Array(0)
      return next(ctx)
    }
    const cached = BODY_CACHE.get(req)
    if (cached !== undefined) {
      return reuseCachedBody(ctx, next, cached, limit, raw, verify)
    }
    if (req.bodyUsed) {
      // Already consumed. If an earlier parser filled state.body (e.g.
      // body() applied twice), keep it; otherwise the body is locked or
      // was read upstream and cannot be parsed here.
      if ((ctx.state as BodyState).body !== undefined) return next(ctx)
      return invalid()
    }

    const contentLength = Number(headers.get("content-length") ?? Number.NaN)
    if (Number.isFinite(contentLength) && contentLength > limit) {
      return tooLarge()
    }
    const knownLength =
      Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : undefined

    const contentType = headers.get("content-type") ?? ""
    const rawEncoding = headers.get("content-encoding")
    const { essence, charset, boundary } = parseContentType(contentType)

    if (essence === "multipart/form-data" && (boundary === undefined || boundary === "")) {
      return invalid()
    }

    const codings = rawEncoding === null ? EMPTY_CODINGS : parseContentEncoding(rawEncoding)
    if (codings === null) return unsupportedEncoding()

    // Enforce the limit while reading: a chunked body without
    // Content-Length must not be buffered in full before rejection. Known
    // Content-Length requests can use Bun's native body read fast path.
    return readBody(
      ctx,
      next,
      req,
      essence,
      charset,
      boundary,
      codings,
      limit,
      raw,
      verify,
      knownLength,
    )
  })
}

const EMPTY_CODINGS: RequestEncoding[] = []

const REJECTED = Symbol("body.rejected")

function peekResult<T>(promise: Promise<T>): T | Promise<T> | typeof REJECTED {
  const status = Bun.peek.status(promise)
  if (status === "pending") return promise
  if (status === "rejected") {
    promise.catch(() => {})
    return REJECTED
  }
  return Bun.peek(promise) as T
}

function peekMaybe<T>(value: T | Promise<T>): T | Promise<T> | typeof REJECTED {
  if (value instanceof Promise) return peekResult(value)
  if (typeof (value as any)?.then === "function") {
    return Promise.resolve(value as unknown as PromiseLike<T>) as Promise<T>
  }
  return value
}

function runVerify<State>(
  verify: BodyVerify<any>,
  raw: Uint8Array,
  ctx: Context<State>,
  done: () => Response | Promise<Response>,
): Response | Promise<Response> {
  let peeked: void | boolean | Promise<void | boolean> | typeof REJECTED
  try {
    peeked = peekMaybe(verify(raw, ctx))
  } catch {
    return invalid()
  }
  if (peeked === REJECTED) return invalid()
  if (peeked instanceof Promise) {
    return peeked.then(
      (value) => (value === false ? invalid() : done()),
      () => invalid(),
    )
  }
  if (peeked === false) return invalid()
  return done()
}

async function reuseCachedBody<State>(
  ctx: Context<State>,
  next: Next<State>,
  cache: BodyCache,
  limit: number,
  raw: boolean,
  verify: BodyVerify<any> | undefined,
): Promise<Response> {
  if ((cache.t?.length ?? cache.r!.byteLength) > limit) return tooLarge()
  if (verify !== undefined) {
    try {
      if ((await verify(cachedRaw(cache), ctx)) === false) return invalid()
    } catch {
      return invalid()
    }
  }
  if (cache.d > limit) return tooLarge()
  const state = ctx.state as BodyState
  if (state.body === undefined) state.body = cache.p
  if (raw) (ctx.state as RawBodyState).rawBody = cachedRaw(cache)
  return next(ctx)
}

function readTextKnownLength<State>(
  ctx: Context<State>,
  next: Next<State>,
  req: Request,
  essence: string,
  limit: number,
  knownLength: number,
): Response | Promise<Response> {
  let pending: Promise<string>
  try {
    pending = req.text()
  } catch {
    return invalid()
  }
  const peeked = peekResult(pending)
  if (peeked === REJECTED) return invalid()
  if (peeked instanceof Promise) {
    return peeked.then(
      (text) => finishTextBody(ctx, next, req, text, essence, limit, knownLength),
      () => invalid(),
    )
  }
  return finishTextBody(ctx, next, req, peeked, essence, limit, knownLength)
}

function finishTextBody<State>(
  ctx: Context<State>,
  next: Next<State>,
  req: Request,
  text: string,
  essence: string,
  limit: number,
  knownLength: number,
): Response | Promise<Response> {
  if (text.length > limit) return tooLarge()
  if (text.length === 0) {
    ;(ctx.state as BodyState).body = cacheText(req, text, undefined)
    return next(ctx)
  }
  if (text.includes("\uFFFD")) {
    if (ENCODER.encode(text).byteLength !== knownLength) return invalid()
  }
  let parsed: unknown
  try {
    parsed = parseText(text, essence)
  } catch {
    return invalid()
  }
  ;(ctx.state as BodyState).body = cacheText(req, text, parsed)
  return next(ctx)
}

function readBody<State>(
  ctx: Context<State>,
  next: Next<State>,
  req: Request,
  essence: string,
  charset: string | undefined,
  boundary: string | undefined,
  codings: RequestEncoding[],
  limit: number,
  raw: boolean,
  verify: BodyVerify<any> | undefined,
  knownLength: number | undefined,
): Response | Promise<Response> {
  // Known-length non-multipart bodies with no transforms can use Bun's
  // native text reader instead of a JS ReadableStream reader loop.
  if (
    knownLength !== undefined &&
    codings.length === 0 &&
    !raw &&
    verify === undefined &&
    essence !== "multipart/form-data" &&
    (essenceIsJson(essence) ||
      essence === "application/x-www-form-urlencoded" ||
      charset === undefined ||
      /^utf-?8$/i.test(charset))
  ) {
    return readTextKnownLength(ctx, next, req, essence, limit, knownLength)
  }

  if (knownLength !== undefined) {
    let pending: Promise<Uint8Array>
    try {
      pending = req.bytes()
    } catch {
      return invalid()
    }
    const peeked = peekResult(pending)
    if (peeked === REJECTED) return invalid()
    if (peeked instanceof Promise) {
      return peeked.then(
        (rawBytes) =>
          finishBytes(
            ctx,
            next,
            req,
            rawBytes,
            essence,
            charset,
            boundary,
            codings,
            limit,
            raw,
            verify,
          ),
        () => invalid(),
      )
    }
    return finishBytes(
      ctx,
      next,
      req,
      peeked,
      essence,
      charset,
      boundary,
      codings,
      limit,
      raw,
      verify,
    )
  }

  let pending: Promise<Uint8Array | null>
  try {
    pending = readLimited(req.body!, limit)
  } catch {
    return invalid()
  }
  return pending.then(
    (rawBytes) => {
      if (rawBytes === null) return tooLarge()
      return finishBytes(
        ctx,
        next,
        req,
        rawBytes,
        essence,
        charset,
        boundary,
        codings,
        limit,
        raw,
        verify,
      )
    },
    () => invalid(),
  )
}

function finishBytes<State>(
  ctx: Context<State>,
  next: Next<State>,
  req: Request,
  rawBytes: Uint8Array,
  essence: string,
  charset: string | undefined,
  boundary: string | undefined,
  codings: RequestEncoding[],
  limit: number,
  raw: boolean,
  verify: BodyVerify<any> | undefined,
): Response | Promise<Response> {
  if (rawBytes.byteLength > limit) return tooLarge()
  if (verify !== undefined) {
    return runVerify(verify, rawBytes, ctx, () =>
      finishVerifiedBytes(
        ctx,
        next,
        req,
        rawBytes,
        essence,
        charset,
        boundary,
        codings,
        limit,
        raw,
      ),
    )
  }
  return finishVerifiedBytes(
    ctx,
    next,
    req,
    rawBytes,
    essence,
    charset,
    boundary,
    codings,
    limit,
    raw,
  )
}

function finishVerifiedBytes<State>(
  ctx: Context<State>,
  next: Next<State>,
  req: Request,
  rawBytes: Uint8Array,
  essence: string,
  charset: string | undefined,
  boundary: string | undefined,
  codings: RequestEncoding[],
  limit: number,
  raw: boolean,
): Response | Promise<Response> {
  if (codings.length === 0 || rawBytes.byteLength === 0) {
    return finishParsedBytes(
      ctx,
      next,
      req,
      rawBytes,
      rawBytes,
      essence,
      charset,
      boundary,
      raw,
    )
  }
  return decompressLimited(rawBytes, codings, limit).then(
    (decoded) =>
      decoded === null
        ? tooLarge()
        : finishParsedBytes(
            ctx,
            next,
            req,
            rawBytes,
            decoded,
            essence,
            charset,
            boundary,
            raw,
          ),
    () => invalid(),
  )
}

function finishParsedBytes<State>(
  ctx: Context<State>,
  next: Next<State>,
  req: Request,
  rawBytes: Uint8Array,
  buffer: Uint8Array,
  essence: string,
  charset: string | undefined,
  boundary: string | undefined,
  raw: boolean,
): Response | Promise<Response> {
  let parsed: unknown
  if (buffer.byteLength > 0) {
    try {
      parsed = parse(buffer, essence, charset, boundary)
    } catch {
      return invalid()
    }
  }
  BODY_CACHE.set(req, { r: rawBytes, p: parsed, d: buffer.byteLength })
  ;(ctx.state as BodyState).body = parsed
  if (raw) (ctx.state as RawBodyState).rawBody = rawBytes
  return next(ctx)
}

async function readLimited(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      try {
        await reader.cancel()
      } catch {}
      return null
    }
    chunks.push(value)
  }
  const buffer = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    buffer.set(chunk, offset)
    offset += chunk.byteLength
  }
  return buffer
}

type RequestEncoding = "gzip" | "deflate" | "br"

function parseContentEncoding(value: string | null): RequestEncoding[] | null {
  if (value === null) return []
  const codings: RequestEncoding[] = []
  for (const part of value.split(",")) {
    const token = part.trim().toLowerCase()
    if (token === "" || token === "identity") continue
    const coding = token === "x-gzip" ? "gzip" : token
    if (coding === "gzip" || coding === "deflate" || coding === "br") {
      codings.push(coding)
    } else {
      return null
    }
  }
  return codings
}

async function decompressLimited(
  raw: Uint8Array,
  codings: RequestEncoding[],
  limit: number,
): Promise<Uint8Array | null> {
  let current = raw
  for (let i = codings.length - 1; i >= 0; i--) {
    const coding = codings[i]!
    let result: Uint8Array | null
    if (coding === "deflate") {
      try {
        result = await decompressOne(current, "deflate", limit)
      } catch {
        // Some clients send raw deflate (no zlib wrapper) under the
        // standard "deflate" token; accept it as a fallback.
        result = await decompressOne(current, "deflate-raw", limit)
      }
    } else {
      result = await decompressOne(
        current,
        coding === "br" ? "brotli" : "gzip",
        limit,
      )
    }
    if (result === null) return null
    current = result
  }
  return current
}

async function decompressOne(
  bytes: Uint8Array,
  format: "gzip" | "deflate" | "deflate-raw" | "brotli",
  limit: number,
): Promise<Uint8Array | null> {
  const decompressor = new DecompressionStream(
    format as ConstructorParameters<typeof DecompressionStream>[0],
  ) as unknown as TransformStream<Uint8Array, Uint8Array>
  return readLimited(new Response(bytes).body!.pipeThrough(decompressor), limit)
}

const JSON_CONTENT_TYPE = { essence: "application/json" } as const

function parseContentType(contentType: string): {
  essence: string
  charset?: string
  boundary?: string
} {
  if (contentType === "application/json") return JSON_CONTENT_TYPE
  const semi = contentType.indexOf(";")
  if (semi === -1) return { essence: contentType.trim().toLowerCase() }
  // Media type tokens are case-insensitive and parameters are not part of
  // the type (RFC 9110 §8.3.1), so match on the essence only.
  const essence = contentType.slice(0, semi).trim().toLowerCase()
  let charset: string | undefined
  let boundary: string | undefined
  let i = semi + 1
  const length = contentType.length
  while (i < length) {
    while (contentType[i] === " " || contentType[i] === "\t") i++
    const nameStart = i
    while (i < length && contentType[i] !== "=" && contentType[i] !== ";") i++
    const key = contentType.slice(nameStart, i).trim().toLowerCase()
    if (i < length && contentType[i] === "=") {
      i++
      while (contentType[i] === " " || contentType[i] === "\t") i++
      let value: string
      if (i < length && contentType[i] === '"') {
        i++
        value = ""
        while (i < length && contentType[i] !== '"') {
          if (contentType[i] === "\\" && i + 1 < length) {
            value += contentType[i + 1]
            i += 2
          } else {
            value += contentType[i]
            i++
          }
        }
        if (contentType[i] === '"') i++
        while (i < length && contentType[i] !== ";") i++
      } else {
        const valueStart = i
        while (i < length && contentType[i] !== ";") i++
        value = contentType.slice(valueStart, i).trim()
      }
      if (key === "charset") charset = value
      else if (key === "boundary") boundary = value
    }
    if (contentType[i] === ";") i++
  }
  return { essence, charset, boundary }
}

function parse(
  buffer: Uint8Array,
  essence: string,
  charset: string | undefined,
  boundary?: string,
): unknown {
  if (essence === "multipart/form-data") {
    return parseMultipart(buffer, boundary ?? "")
  }
  // JSON exchanged between systems MUST be UTF-8 (RFC 8259 §8.1);
  // invalid bytes are a 400, not silently replaced with U+FFFD.
  const label =
    essenceIsJson(essence) || essence === "application/x-www-form-urlencoded"
      ? "utf-8"
      : charset ?? "utf-8"
  return parseText(decode(buffer, label), essence)
}

function parseText(text: string, essence: string): unknown {
  if (essenceIsJson(essence)) return JSON.parse(text)
  if (essence === "application/x-www-form-urlencoded") return parseFormText(text)
  return text
}

function essenceIsJson(essence: string): boolean {
  return essence === "application/json" || essence.endsWith("+json")
}

function parseFormText(text: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [key, value] of new URLSearchParams(text)) {
    // hasOwn, not out[key] === undefined: out["__proto__"] would read
    // Object.prototype and the duplicate branch would assign to it.
    const existing = Object.hasOwn(out, key) ? out[key] : undefined
    if (existing === undefined) {
      if (key === "__proto__") {
        // defineProperty so "__proto__" becomes an own property.
        Object.defineProperty(out, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      } else {
        out[key] = value
      }
    } else if (Array.isArray(existing)) {
      existing.push(value)
    } else {
      out[key] = [existing, value]
    }
  }
  return out
}

const decoders = new Map<string, TextDecoder>()
const utf8Fatal = new TextDecoder("utf-8", { fatal: true })

function decode(buffer: Uint8Array, label: string): string {
  if (label === "utf-8") return utf8Fatal.decode(buffer)
  let decoder = decoders.get(label)
  if (!decoder) {
    // The label is a client-supplied charset: unknown labels must throw
    // here (the caller maps that to 400), so cast past the lib type that
    // only lists known encodings.
    const encoding = label as ConstructorParameters<typeof TextDecoder>[0]
    decoder = new TextDecoder(encoding, { fatal: true })
    if (decoders.size < 16) decoders.set(label, decoder)
  }
  return decoder.decode(buffer)
}

function invalid() {
  return errorResponse(400, "Invalid request body")
}

function tooLarge() {
  return errorResponse(413, "Request body too large")
}

function unsupportedEncoding() {
  return errorResponse(415, "Unsupported Content-Encoding")
}
