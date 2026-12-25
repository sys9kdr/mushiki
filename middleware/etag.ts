import type { Context, Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"

/** Produces the opaque digest placed inside an ETag's quotes. */
export type EtagDigest = (
  body: Uint8Array,
  ctx: Context<any>,
  response: Response,
) => string | Promise<string>

/** Alias with the acronym capitalized. */
export type ETagDigest = EtagDigest

export type EtagOptions = {
  /** Emit weak tags (`W/"..."`) instead of strong tags (default false). */
  weak?: boolean
  /**
   * Responses larger than this are left untouched (no ETag, no buffering).
   * Default 1 MiB.
   */
  maxSize?: number
  /**
   * Headers retained on a `304 Not Modified` response. Defaults to
   * Cache-Control, Content-Location, Date, ETag, Expires, Vary, and
   * Set-Cookie. ETag, Vary, and Set-Cookie are always retained.
   */
  retainedHeaders?: readonly string[]
  /** Custom digest hook; defaults to SHA-256 hex via `Bun.CryptoHasher`. */
  generateDigest?: EtagDigest
}

/** Alias with the acronym capitalized. */
export type ETagOptions = EtagOptions

const DEFAULT_MAX_SIZE = 1024 * 1024
const DEFAULT_RETAINED_HEADERS = [
  "cache-control",
  "content-location",
  "date",
  "etag",
  "expires",
  "vary",
  "set-cookie",
] as const
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const EMPTY_BYTES = new Uint8Array(0)

const defaultGenerateDigest: EtagDigest = (body) =>
  new Bun.CryptoHasher("sha256").update(body).digest("hex")

/**
 * Conditional GET middleware. Generates strong (or weak, with `weak: true`)
 * ETags for eligible GET/HEAD 2xx responses and answers matching
 * `If-None-Match` requests with `304 Not Modified`.
 */
export function etag(options: EtagOptions = {}): Middleware {
  if (options === null || typeof options !== "object") {
    throw new TypeError("etag options must be an object")
  }
  const weak = options.weak ?? false
  if (typeof weak !== "boolean") {
    throw new TypeError("etag weak must be a boolean")
  }
  const maxSize = options.maxSize ?? DEFAULT_MAX_SIZE
  if (typeof maxSize !== "number" || Number.isNaN(maxSize) || maxSize < 0) {
    throw new TypeError("etag maxSize must be a non-negative number")
  }
  const generateDigest = options.generateDigest ?? defaultGenerateDigest
  if (typeof generateDigest !== "function") {
    throw new TypeError("etag generateDigest must be a function")
  }
  const retained = normalizeRetainedHeaders(options.retainedHeaders)

  return markSingleNext((ctx, next) => {
    const method = ctx.req.method
    if (method !== "GET" && method !== "HEAD") return next(ctx)
    const out = next(ctx)
    if (out instanceof Promise) {
      return out.then((res) =>
        applyEtag(ctx, res, weak, maxSize, generateDigest, retained),
      )
    }
    return applyEtag(ctx, out, weak, maxSize, generateDigest, retained)
  })
}

function normalizeRetainedHeaders(input: readonly string[] | undefined): readonly string[] {
  if (input === undefined) return DEFAULT_RETAINED_HEADERS
  if (!Array.isArray(input)) {
    throw new TypeError("etag retainedHeaders must be an array of header names")
  }
  const seen = new Set<string>()
  const names: string[] = []
  for (const raw of input) {
    if (typeof raw !== "string") {
      throw new TypeError("etag retainedHeaders must contain header name strings")
    }
    const name = raw.trim().toLowerCase()
    if (!HEADER_NAME.test(name)) {
      throw new TypeError(`etag retainedHeaders contains an invalid header name: ${JSON.stringify(raw)}`)
    }
    if (seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

function applyEtag(
  ctx: Context<any>,
  res: Response,
  weak: boolean,
  maxSize: number,
  generateDigest: EtagDigest,
  retained: readonly string[],
): Response | Promise<Response> {
  if (!(res instanceof Response)) return res
  const status = res.status
  if (status < 200 || status > 299) return res
  if (status === 204 || status === 205 || status === 206) return res
  const headers = res.headers
  if (headers.has("content-range")) return res

  const existing = headers.get("etag")
  if (existing !== null) {
    const ifNoneMatch = ctx.req.headers.get("if-none-match")
    if (ifNoneMatch === null || !matchesIfNoneMatch(ifNoneMatch, existing)) {
      return res
    }
    return new Response(null, {
      status: 304,
      headers: notModifiedHeaders(headers, existing, retained),
    })
  }

  if (hasUnsafeEncoding(headers)) return res
  if (isStreamingResponse(headers)) return res
  const knownLength = parseContentLength(headers)
  if (knownLength !== undefined && knownLength > maxSize) return res

  if (res.body === null) {
    return finalizeGenerated(
      ctx,
      res,
      EMPTY_BYTES,
      false,
      weak,
      generateDigest,
      retained,
    )
  }

  if (knownLength !== undefined) {
    const bytes = readBytes(res)
    if (bytes instanceof Promise) {
      return bytes.then((value) =>
        finishBytes(ctx, res, value, maxSize, weak, generateDigest, retained),
      )
    }
    return finishBytes(ctx, res, bytes, maxSize, weak, generateDigest, retained)
  }

  const collected = collectBody(res, maxSize)
  if (collected instanceof Promise) {
    return collected.then((result) =>
      finishCollected(ctx, res, result, weak, generateDigest, retained),
    )
  }
  return finishCollected(ctx, res, collected, weak, generateDigest, retained)
}

function readBytes(res: Response): Uint8Array | Promise<Uint8Array> {
  const promise = res.bytes()
  const peeked = Bun.peek(promise) as Uint8Array | Promise<Uint8Array>
  return peeked instanceof Promise ? promise : peeked
}

function finishBytes(
  ctx: Context<any>,
  res: Response,
  bytes: Uint8Array,
  maxSize: number,
  weak: boolean,
  generateDigest: EtagDigest,
  retained: readonly string[],
): Response | Promise<Response> {
  if (bytes.byteLength > maxSize) {
    // A lying Content-Length cannot smuggle an over-budget body into the
    // digest path; return the bytes untouched without an ETag.
    return new Response(bytes, {
      status: res.status,
      statusText: res.statusText,
      headers: new Headers(res.headers),
    })
  }
  return finalizeGenerated(ctx, res, bytes, true, weak, generateDigest, retained)
}

type Collected =
  | { kind: "complete"; bytes: Uint8Array; hadBody: boolean }
  | { kind: "stream"; stream: ReadableStream<Uint8Array> }

function finishCollected(
  ctx: Context<any>,
  res: Response,
  collected: Collected,
  weak: boolean,
  generateDigest: EtagDigest,
  retained: readonly string[],
): Response | Promise<Response> {
  if (collected.kind === "stream") {
    return new Response(collected.stream, {
      status: res.status,
      statusText: res.statusText,
      headers: new Headers(res.headers),
    })
  }
  return finalizeGenerated(
    ctx,
    res,
    collected.bytes,
    collected.hadBody,
    weak,
    generateDigest,
    retained,
  )
}

function finalizeGenerated(
  ctx: Context<any>,
  res: Response,
  bytes: Uint8Array,
  hadBody: boolean,
  weak: boolean,
  generateDigest: EtagDigest,
  retained: readonly string[],
): Response | Promise<Response> {
  const digest = generateDigest(bytes, ctx, res)
  if (typeof digest === "string") {
    return finishGenerated(ctx, res, bytes, hadBody, digest, weak, retained)
  }
  return Promise.resolve(digest).then((value) =>
    finishGenerated(ctx, res, bytes, hadBody, value, weak, retained),
  )
}

function finishGenerated(
  ctx: Context<any>,
  res: Response,
  bytes: Uint8Array,
  hadBody: boolean,
  digest: string,
  weak: boolean,
  retained: readonly string[],
): Response {
  const tag = formatEtag(digest, weak)
  const ifNoneMatch = ctx.req.headers.get("if-none-match")
  if (ifNoneMatch !== null && matchesIfNoneMatch(ifNoneMatch, tag)) {
    return new Response(null, {
      status: 304,
      headers: notModifiedHeaders(res.headers, tag, retained),
    })
  }
  const headers = new Headers(res.headers)
  headers.set("etag", tag)
  return new Response(hadBody ? bytes : null, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

function formatEtag(digest: string, weak: boolean): string {
  if (typeof digest !== "string" || digest.length === 0) {
    throw new TypeError("etag generateDigest must return a non-empty string")
  }
  for (let i = 0; i < digest.length; i++) {
    const code = digest.charCodeAt(i)
    if (code < 0x21 || code === 0x22 || code === 0x7f) {
      throw new TypeError("etag generateDigest returned invalid ETag characters")
    }
  }
  return weak ? `W/"${digest}"` : `"${digest}"`
}

function notModifiedHeaders(
  source: Headers,
  etag: string,
  retained: readonly string[],
): Headers {
  const headers = new Headers()
  const copied = new Set<string>()
  const copy = (name: string): void => {
    if (copied.has(name)) return
    copied.add(name)
    if (name === "set-cookie") {
      for (const cookie of source.getSetCookie()) {
        headers.append("set-cookie", cookie)
      }
      return
    }
    const value = source.get(name)
    if (value !== null) headers.set(name, value)
  }
  for (const name of retained) copy(name)
  // Validator, Vary, and Set-Cookie describe the cached representation and
  // must survive a 304 even when retainedHeaders is customized.
  copy("vary")
  copy("set-cookie")
  headers.set("etag", etag)
  return headers
}

function hasUnsafeEncoding(headers: Headers): boolean {
  const encoding = headers.get("content-encoding")
  if (encoding === null) return false
  const normalized = encoding.trim().toLowerCase()
  return normalized !== "" && normalized !== "identity"
}

function isStreamingResponse(headers: Headers): boolean {
  if (headers.has("transfer-encoding")) return true
  const contentType = headers.get("content-type")
  if (contentType === null) return false
  const semi = contentType.indexOf(";")
  const essence = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase()
  return essence === "text/event-stream"
}

function parseContentLength(headers: Headers): number | undefined {
  const raw = headers.get("content-length")
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : undefined
}

type BodyRead = { done: boolean; value?: Uint8Array }

type BodyReader = {
  read(): Promise<BodyRead>
  releaseLock(): void
  cancel(reason?: unknown): Promise<void>
}

function collectBody(res: Response, maxSize: number): Collected | Promise<Collected> {
  const reader = res.body!.getReader() as unknown as BodyReader
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    let promise: Promise<BodyRead>
    try {
      promise = reader.read()
    } catch (error) {
      releaseReader(reader)
      throw error
    }
    let peeked: BodyRead | Promise<BodyRead>
    try {
      peeked = Bun.peek(promise) as BodyRead | Promise<BodyRead>
    } catch (error) {
      releaseReader(reader)
      throw error
    }
    if (peeked instanceof Promise) {
      if (chunks.length === 0) {
        // No body bytes are immediately available: treat it as streaming
        // and pass the stream through without waiting or buffering it.
        const pending = peeked.then(
          (value) => ({ ok: true as const, value }),
          (error) => ({ ok: false as const, error }),
        )
        return { kind: "stream", stream: resumeStream(chunks, reader, pending) }
      }
      return drainBody(reader, chunks, total, peeked, maxSize)
    }
    if (peeked.done) {
      releaseReader(reader)
      return { kind: "complete", bytes: concatChunks(chunks, total), hadBody: true }
    }
    const chunk = peeked.value
    if (chunk !== undefined) {
      chunks.push(chunk)
      total += chunk.byteLength
      if (total > maxSize) {
        return { kind: "stream", stream: resumeStream(chunks, reader) }
      }
    }
  }
}

async function drainBody(
  reader: BodyReader,
  chunks: Uint8Array[],
  total: number,
  first: Promise<BodyRead>,
  maxSize: number,
): Promise<Collected> {
  try {
    let current = await first
    while (true) {
      if (current.done) {
        releaseReader(reader)
        return { kind: "complete", bytes: concatChunks(chunks, total), hadBody: true }
      }
      const chunk = current.value
      if (chunk !== undefined) {
        chunks.push(chunk)
        total += chunk.byteLength
        if (total > maxSize) {
          return { kind: "stream", stream: resumeStream(chunks, reader) }
        }
      }
      current = await reader.read()
    }
  } catch (error) {
    releaseReader(reader)
    throw error
  }
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0) return EMPTY_BYTES
  if (chunks.length === 1) return chunks[0]!
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

type PendingRead = Promise<
  { ok: true; value: BodyRead } | { ok: false; error: unknown }
>

function resumeStream(
  prefix: Uint8Array[],
  reader: BodyReader,
  pending?: PendingRead,
): ReadableStream<Uint8Array> {
  let index = 0
  let first = pending
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < prefix.length) {
        controller.enqueue(prefix[index++]!)
        return
      }
      try {
        let result: BodyRead
        if (first !== undefined) {
          const handled = await first
          first = undefined
          if (!handled.ok) {
            releaseReader(reader)
            controller.error(handled.error)
            return
          }
          result = handled.value
        } else {
          result = await reader.read()
        }
        if (result.done) {
          releaseReader(reader)
          controller.close()
          return
        }
        if (result.value !== undefined) controller.enqueue(result.value)
      } catch (error) {
        releaseReader(reader)
        controller.error(error)
      }
    },
    cancel(reason) {
      try {
        return reader.cancel(reason).finally(() => releaseReader(reader))
      } catch {
        releaseReader(reader)
        return undefined
      }
    },
  })
}

function releaseReader(reader: BodyReader): void {
  try {
    reader.releaseLock()
  } catch {
    // Already released or errored.
  }
}

/** Weak comparison per RFC 9110 §13.1.2; malformed fields never match. */
function matchesIfNoneMatch(header: string, etag: string): boolean {
  const current = parseEntityTag(etag)
  if (current === null) return false
  const trimmed = header.trim()
  if (trimmed === "*") return true
  const tags: string[] = []
  let i = 0
  const length = trimmed.length
  while (i < length) {
    while (i < length && isOws(trimmed.charCodeAt(i))) i++
    if (i >= length) break
    if (trimmed.charCodeAt(i) === 0x2c) {
      i++
      continue
    }
    if (trimmed.charCodeAt(i) === 0x57 && trimmed.charCodeAt(i + 1) === 0x2f) {
      i += 2
    }
    if (trimmed.charCodeAt(i) !== 0x22) return false
    const start = i
    i++
    while (i < length) {
      const code = trimmed.charCodeAt(i)
      if (code === 0x22) break
      if (code < 0x21 || code === 0x7f) return false
      i++
    }
    if (i >= length || trimmed.charCodeAt(i) !== 0x22) return false
    const opaque = trimmed.slice(start, i + 1)
    i++
    while (i < length && isOws(trimmed.charCodeAt(i))) i++
    if (i < length && trimmed.charCodeAt(i) !== 0x2c) return false
    tags.push(opaque)
  }
  for (const tag of tags) {
    if (tag === current) return true
  }
  return false
}

function isOws(code: number): boolean {
  return code === 0x20 || code === 0x09
}

/** Validate an entity-tag and return its opaque quoted part (weakness ignored). */
function parseEntityTag(value: string): string | null {
  const trimmed = value.trim()
  let i = 0
  if (trimmed.charCodeAt(0) === 0x57 && trimmed.charCodeAt(1) === 0x2f) i = 2
  if (trimmed.charCodeAt(i) !== 0x22) return null
  const start = i
  i++
  while (i < trimmed.length) {
    const code = trimmed.charCodeAt(i)
    if (code === 0x22) {
      if (i !== trimmed.length - 1) return null
      for (let j = start + 1; j < i; j++) {
        const inner = trimmed.charCodeAt(j)
        if (inner < 0x21 || inner === 0x7f) return null
      }
      return trimmed.slice(start, i + 1)
    }
    i++
  }
  return null
}
