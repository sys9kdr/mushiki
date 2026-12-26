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

/** Parser invoked for a custom content-type essence after limit/decompression/verify. */
export type BodyParser<State = any> = (
  rawBody: Uint8Array,
  ctx: Context<State>,
  info: BodyParserInfo,
) => unknown | Promise<unknown>

export type BodyParserInfo = {
  essence: string
  charset?: string
  boundary?: string
}

export type BodyParserOptions = {
  limit?: number
  /** Retain the exact received bytes on `ctx.state.rawBody`. */
  raw?: boolean
  /** Run on the exact received bytes before parsing. */
  verify?: BodyVerify<any>
  /**
   * Custom parsers keyed by content-type essence (for example
   * `"application/yaml"`). Use `"*"` as a fallback (a literal wildcard content type also works). Parsers run
   * after limit enforcement, decompression, and `verify`, receive the
   * decoded/decompressed bytes, and may return a value or a Promise.
   */
  parsers?: Record<string, BodyParser<any>>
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

const BODY_CACHE = Symbol("mushiki.bodyCache")

type CachedRequest = Request & { [BODY_CACHE]?: BodyCache }

function cachedRaw(cache: BodyCache): Uint8Array {
  return cache.r ?? (cache.r = ENCODER.encode(cache.t!))
}

function cacheText(req: Request, text: string, parsed: unknown): unknown {
  ;(req as CachedRequest)[BODY_CACHE] = { t: text, p: parsed, d: text.length }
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
  let parsers: Map<string, BodyParser<any>> | undefined
  if (options.parsers !== undefined) {
    if (
      options.parsers === null ||
      typeof options.parsers !== "object" ||
      Array.isArray(options.parsers)
    ) {
      throw new TypeError("body parsers option must be an object")
    }
    const map = new Map<string, BodyParser<any>>()
    for (const [rawEssence, parser] of Object.entries(options.parsers)) {
      const essence = rawEssence.trim().toLowerCase()
      if (essence === "" || essence.includes(";")) {
        throw new TypeError(
          `body parser content-type essence must be non-empty and have no parameters: ${JSON.stringify(rawEssence)}`,
        )
      }
      if (typeof parser !== "function") {
        throw new TypeError(`body parser for ${JSON.stringify(rawEssence)} must be a function`)
      }
      map.set(essence, parser)
    }
    if (map.size > 0) parsers = map
  }
  const raw = options.raw === true
  const verify = options.verify

  // Select the static pipeline stages once at construction so request
  // handling only evaluates per-request conditions.
  const complete = createComplete(raw ? writeRaw : writePlain, parsers !== undefined)
  const decodePlain: FinishBytes = (
    ctx,
    next,
    req,
    rawBytes,
    essence,
    charset,
    boundary,
    parser,
  ) =>
    complete(ctx, next, req, rawBytes, rawBytes, essence, charset, boundary, parser)
  const decodeCompressed: FinishBytes = (
    ctx,
    next,
    req,
    rawBytes,
    essence,
    charset,
    boundary,
    parser,
    codings,
  ) =>
    !rawBytes.byteLength
      ? complete(ctx, next, req, rawBytes, rawBytes, essence, charset, boundary, parser)
      : decompressLimited(rawBytes, codings, limit).then(
          (decoded) =>
            decoded === null
              ? tooLarge()
              : complete(
                  ctx,
                  next,
                  req,
                  rawBytes,
                  decoded,
                  essence,
                  charset,
                  boundary,
                  parser,
                ),
          () => invalid(),
        )
  const finishPlain = createFinish(limit, verify, decodePlain)
  const finishCompressed = createFinish(limit, verify, decodeCompressed)
  const read = createReader(
    limit,
    raw,
    verify,
    parsers !== undefined,
    finishPlain,
    finishCompressed,
  )
  const reuse = createReuse(limit, raw, verify)
  const skipPresence: (
    req: Request,
    knownLength: number | undefined,
    overLimit: boolean,
  ) => boolean =
    !raw && verify === undefined
      ? (req, knownLength, overLimit) =>
          knownLength !== undefined &&
          knownLength > 0 &&
          !overLimit &&
          typeof req.method === "string" &&
          req.method !== "GET" &&
          req.method !== "HEAD"
      : () => false
  const setEmpty = (ctx: Context<any>) => {
    ;(ctx.state as BodyState).body = undefined
    if (raw) (ctx.state as RawBodyState).rawBody = new Uint8Array(0)
  }
  const findParser: (essence: string) => BodyParser<any> | undefined =
    parsers === undefined
      ? () => undefined
      : (essence) =>
          parsers.get(essence) ?? parsers.get("*/*") ?? parsers.get("*")

  return markSingleNext((ctx, next) => {
    const req = ctx.req
    const headers = req.headers
    const rawLength = headers.get("content-length")
    const contentLength = rawLength === null ? Number.NaN : Number(rawLength)
    const finiteLength = Number.isFinite(contentLength)
    const knownLength =
      finiteLength && contentLength >= 0 ? contentLength : undefined
    const overLimit = finiteLength && contentLength > limit
    // A positive Content-Length with the simple fast path guarantees a body
    // exists for valid requests; skip the expensive req.body stream getter.
    let requestBody: ReadableStream<Uint8Array> | undefined
    if (!skipPresence(req, knownLength, overLimit)) {
      requestBody = req.body ?? undefined
      if (!requestBody) {
        setEmpty(ctx)
        return next(ctx)
      }
    }
    if (req.bodyUsed) {
      // Cache entries are only populated after the body has been consumed,
      // so skip the cache lookup on the common first-parser path.
      const cached = (req as CachedRequest)[BODY_CACHE]
      if (cached !== undefined) {
        return reuse(ctx, next, cached)
      }
      // Already consumed. If an earlier parser filled state.body (e.g.
      // body() applied twice), keep it; otherwise the body is locked or
      // was read upstream and cannot be parsed here.
      if ((ctx.state as BodyState).body !== undefined) return next(ctx)
      return invalid()
    }

    if (overLimit) return tooLarge()

    const contentType = headers.get("content-type") ?? ""
    const rawEncoding = headers.get("content-encoding")
    const { essence, charset, boundary } = parseContentType(contentType)
    const customParser = findParser(essence)

    if (
      customParser === undefined &&
      essence === "multipart/form-data" &&
      (boundary === undefined || boundary === "")
    ) {
      return invalid()
    }

    const codings = rawEncoding === null ? EMPTY_CODINGS : parseContentEncoding(rawEncoding)
    if (codings === null) return unsupportedEncoding()

    // Enforce the limit while reading: a chunked body without
    // Content-Length must not be buffered in full before rejection. Known
    // Content-Length requests can use Bun's native body read fast path.
    return read(
      ctx,
      next,
      req,
      requestBody,
      essence,
      charset,
      boundary,
      codings,
      knownLength,
      customParser,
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
  let parsed: unknown
  if (text.length !== 0) {
    if (text.includes("\uFFFD")) {
      if (ENCODER.encode(text).byteLength !== knownLength) return invalid()
    }
    try {
      parsed = parseText(text, essence)
    } catch {
      return invalid()
    }
  }
  ;(ctx.state as BodyState).body = cacheText(req, text, parsed)
  return next(ctx)
}

type WriteParsed = (
  ctx: Context<any>,
  next: Next<any>,
  req: Request,
  rawBytes: Uint8Array,
  parsed: unknown,
  decodedSize: number,
) => Response | Promise<Response>

type CompleteBytes = (
  ctx: Context<any>,
  next: Next<any>,
  req: Request,
  rawBytes: Uint8Array,
  buffer: Uint8Array,
  essence: string,
  charset: string | undefined,
  boundary: string | undefined,
  parser?: BodyParser<any>,
) => Response | Promise<Response>

type FinishBytes = (
  ctx: Context<any>,
  next: Next<any>,
  req: Request,
  rawBytes: Uint8Array,
  essence: string,
  charset: string | undefined,
  boundary: string | undefined,
  parser: BodyParser<any> | undefined,
  codings: RequestEncoding[],
) => Response | Promise<Response>

type BodyReader = (
  ctx: Context<any>,
  next: Next<any>,
  req: Request,
  requestBody: ReadableStream<Uint8Array> | undefined,
  essence: string,
  charset: string | undefined,
  boundary: string | undefined,
  codings: RequestEncoding[],
  knownLength: number | undefined,
  parser: BodyParser<any> | undefined,
) => Response | Promise<Response>

type BodyReuse = (
  ctx: Context<any>,
  next: Next<any>,
  cache: BodyCache,
) => Promise<Response>

function writePlain(
  ctx: Context<any>,
  next: Next<any>,
  req: Request,
  rawBytes: Uint8Array,
  parsed: unknown,
  decodedSize: number,
) {
  ;(req as CachedRequest)[BODY_CACHE] = { r: rawBytes, p: parsed, d: decodedSize }
  ;(ctx.state as BodyState).body = parsed
  return next(ctx)
}

function writeRaw(
  ctx: Context<any>,
  next: Next<any>,
  req: Request,
  rawBytes: Uint8Array,
  parsed: unknown,
  decodedSize: number,
) {
  ;(ctx.state as RawBodyState).rawBody = rawBytes
  return writePlain(ctx, next, req, rawBytes, parsed, decodedSize)
}

function createComplete(write: WriteParsed, hasParsers: boolean): CompleteBytes {
  const parseDefault: CompleteBytes = (
    ctx,
    next,
    req,
    rawBytes,
    buffer,
    essence,
    charset,
    boundary,
  ) => {
    if (!buffer.byteLength) {
      return write(ctx, next, req, rawBytes, undefined, 0)
    }
    let parsed: unknown
    try {
      parsed = parse(buffer, essence, charset, boundary)
    } catch {
      return invalid()
    }
    return write(ctx, next, req, rawBytes, parsed, buffer.byteLength)
  }
  if (!hasParsers) return parseDefault
  return (ctx, next, req, rawBytes, buffer, essence, charset, boundary, parser) => {
    if (parser === undefined) {
      return parseDefault(ctx, next, req, rawBytes, buffer, essence, charset, boundary)
    }
    if (!buffer.byteLength) {
      return write(ctx, next, req, rawBytes, undefined, 0)
    }
    let value: unknown
    try {
      value = parser(buffer, ctx, { essence, charset, boundary })
    } catch {
      return invalid()
    }
    if (
      value !== null &&
      (typeof value === "object" || typeof value === "function") &&
      typeof (value as { then?: unknown }).then === "function"
    ) {
      return Promise.resolve(value).then(
        (resolved) => write(ctx, next, req, rawBytes, resolved, buffer.byteLength),
        () => invalid(),
      )
    }
    return write(ctx, next, req, rawBytes, value, buffer.byteLength)
  }
}

function createFinish(
  limit: number,
  verify: BodyVerify<any> | undefined,
  decode: FinishBytes,
): FinishBytes {
  if (verify === undefined) {
    return (ctx, next, req, rawBytes, essence, charset, boundary, parser, codings) => {
      if (rawBytes.byteLength > limit) return tooLarge()
      return decode(ctx, next, req, rawBytes, essence, charset, boundary, parser, codings)
    }
  }
  return (ctx, next, req, rawBytes, essence, charset, boundary, parser, codings) => {
    if (rawBytes.byteLength > limit) return tooLarge()
    return runVerify(verify, rawBytes, ctx, () =>
      decode(ctx, next, req, rawBytes, essence, charset, boundary, parser, codings),
    )
  }
}

function textFastEligible(essence: string, charset: string | undefined): boolean {
  return (
    essenceIsJson(essence) ||
    essence === "application/x-www-form-urlencoded" ||
    charset === undefined ||
    /^utf-?8$/i.test(charset)
  )
}

function readBytes(
  ctx: Context<any>,
  next: Next<any>,
  req: Request,
  requestBody: ReadableStream<Uint8Array> | undefined,
  essence: string,
  charset: string | undefined,
  boundary: string | undefined,
  codings: RequestEncoding[],
  limit: number,
  knownLength: number | undefined,
  parser: BodyParser<any> | undefined,
  finish: FinishBytes,
): Response | Promise<Response> {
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
          finish(ctx, next, req, rawBytes, essence, charset, boundary, parser, codings),
        () => invalid(),
      )
    }
    return finish(ctx, next, req, peeked, essence, charset, boundary, parser, codings)
  }
  return readLimited(
    requestBody!,
    limit,
    (rawBytes) =>
      rawBytes === null
        ? tooLarge()
        : finish(ctx, next, req, rawBytes, essence, charset, boundary, parser, codings),
    invalid,
  )
}

function createReader(
  limit: number,
  raw: boolean,
  verify: BodyVerify<any> | undefined,
  hasParsers: boolean,
  finishPlain: FinishBytes,
  finishCompressed: FinishBytes,
): BodyReader {
  // Known-length non-multipart bodies with no transforms can use Bun's
  // native text reader instead of a JS ReadableStream reader loop.
  if (raw || verify !== undefined) {
    return (ctx, next, req, requestBody, essence, charset, boundary, codings, knownLength, parser) =>
      readBytes(
        ctx,
        next,
        req,
        requestBody,
        essence,
        charset,
        boundary,
        codings,
        limit,
        knownLength,
        parser,
        !codings.length ? finishPlain : finishCompressed,
      )
  }
  if (hasParsers) {
    return (
      ctx,
      next,
      req,
      requestBody,
      essence,
      charset,
      boundary,
      codings,
      knownLength,
      parser,
    ) => {
      const noCodings = !codings.length
      if (
        knownLength !== undefined &&
        noCodings &&
        parser === undefined &&
        essence !== "multipart/form-data" &&
        textFastEligible(essence, charset)
      ) {
        return readTextKnownLength(ctx, next, req, essence, limit, knownLength)
      }
      return readBytes(
        ctx,
        next,
        req,
        requestBody,
        essence,
        charset,
        boundary,
        codings,
        limit,
        knownLength,
        parser,
        noCodings ? finishPlain : finishCompressed,
      )
    }
  }
  return (ctx, next, req, requestBody, essence, charset, boundary, codings, knownLength) => {
    const noCodings = !codings.length
    if (
      knownLength !== undefined &&
      noCodings &&
      essence !== "multipart/form-data" &&
      textFastEligible(essence, charset)
    ) {
      return readTextKnownLength(ctx, next, req, essence, limit, knownLength)
    }
    return readBytes(
      ctx,
      next,
      req,
      requestBody,
      essence,
      charset,
      boundary,
      codings,
      limit,
      knownLength,
      undefined,
      noCodings ? finishPlain : finishCompressed,
    )
  }
}

function createReuse(
  limit: number,
  raw: boolean,
  verify: BodyVerify<any> | undefined,
): BodyReuse {
  const restore: BodyReuse = async (ctx, next, cache) => {
    if (cache.d > limit) return tooLarge()
    const state = ctx.state as BodyState
    if (state.body === undefined) state.body = cache.p
    if (raw) (ctx.state as RawBodyState).rawBody = cachedRaw(cache)
    return next(ctx)
  }
  const apply: BodyReuse =
    verify === undefined
      ? restore
      : async (ctx, next, cache) => {
          try {
            if ((await verify(cachedRaw(cache), ctx)) === false) return invalid()
          } catch {
            return invalid()
          }
          return restore(ctx, next, cache)
        }
  return async (ctx, next, cache) => {
    if ((cache.t?.length ?? cache.r!.byteLength) > limit) return tooLarge()
    return apply(ctx, next, cache)
  }
}

function readLimited<T>(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  done: (bytes: Uint8Array | null) => T | Promise<T>,
  error: () => T | Promise<T>,
): Promise<T> {
  let reader!: any
  let first: Uint8Array | undefined
  let rest: Uint8Array[] | undefined
  let total = 0
  const take = (result: { done: boolean; value?: Uint8Array }): T | Promise<T> => {
    if (result.done) {
      if (first === undefined) return done(new Uint8Array(0))
      if (rest === undefined) return done(first)
      const bytes = new Uint8Array(total)
      bytes.set(first, 0)
      let offset = first.byteLength
      for (const chunk of rest) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
      }
      return done(bytes)
    }
    const value = result.value!
    total += value.byteLength
    if (total > limit) {
      reader.cancel().catch(() => {})
      return done(null)
    }
    if (first === undefined) first = value
    else if (rest === undefined) rest = [value]
    else rest.push(value)
    return pump()
  }
  const pump = (): T | Promise<T> => {
    const pending = reader.read()
    const status = Bun.peek.status(pending)
    if (status === "pending") return pending.then(take, error)
    if (status === "rejected") {
      pending.catch(() => {})
      return error()
    }
    return take(Bun.peek(pending))
  }
  try {
    reader = stream.getReader()
    const result = pump()
    return result instanceof Promise ? result : Promise.resolve(result)
  } catch {
    return Promise.resolve(error())
  }
}

type RequestEncoding = "gzip" | "deflate" | "br"

function parseContentEncoding(value: string): RequestEncoding[] | null {
  const codings: RequestEncoding[] = []
  for (const part of value.split(",")) {
    const token = part.trim().toLowerCase()
    if (!token || token === "identity") continue
    const coding = token === "x-gzip" ? "gzip" : token
    if (coding !== "gzip" && coding !== "deflate" && coding !== "br") return null
    codings.push(coding)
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
  return readLimited(
    new Response(bytes).body!.pipeThrough(decompressor),
    limit,
    (bytes) => bytes,
    () => Promise.reject(new Error("failed to read decompressed body")),
  )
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
    const nameStart = i
    while (i < length && contentType[i] !== "=" && contentType[i] !== ";") i++
    const key = contentType.slice(nameStart, i).trim().toLowerCase()
    if (contentType[i] === "=") {
      i++
      while (contentType[i] === " " || contentType[i] === "\t") i++
      let value: string
      if (contentType[i] === '"') {
        i++
        value = ""
        while (i < length && contentType[i] !== '"') {
          if (contentType[i] === "\\" && i + 1 < length) i++
          value += contentType[i++]
        }
        contentType[i] === '"' && i++
        while (i < length && contentType[i] !== ";") i++
      } else {
        const valueStart = i
        while (i < length && contentType[i] !== ";") i++
        value = contentType.slice(valueStart, i).trim()
      }
      if (key === "charset") charset = value
      else if (key === "boundary") boundary = value
    }
    contentType[i] === ";" && i++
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
    if (!Object.hasOwn(out, key)) {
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
    } else if (Array.isArray(out[key])) {
      ;(out[key] as string[]).push(value)
    } else {
      out[key] = [out[key]!, value]
    }
  }
  return out
}

const utf8Fatal = new TextDecoder("utf-8", { fatal: true })

function decode(buffer: Uint8Array, label: string): string {
  // The label is a client-supplied charset: unknown labels must throw here
  // (the caller maps that to 400), so cast past the lib type that only lists
  // known encodings.
  return (
    label === "utf-8"
      ? utf8Fatal
      : new TextDecoder(label as ConstructorParameters<typeof TextDecoder>[0], {
          fatal: true,
        })
  ).decode(buffer)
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
