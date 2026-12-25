import type { Context, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"

export type BodyState = { body?: any }

export type BodyParserOptions = {
  limit?: number
}

const DEFAULT_LIMIT = 1024 * 1024

export function body(options: BodyParserOptions = {}): Middleware<BodyState> {
  const limit = options.limit ?? DEFAULT_LIMIT
  // NaN would silently disable every `> limit` comparison. Infinity is an
  // explicit opt-out of the limit and stays allowed.
  if (Number.isNaN(limit) || limit < 0) {
    throw new TypeError("body limit must be a non-negative number")
  }

  return markSingleNext((ctx, next) => {
    const req = ctx.req

    if (!req.body) {
      ctx.state.body = undefined
      return next(ctx)
    }
    if (req.bodyUsed) {
      // Already consumed. If an earlier parser filled state.body (e.g.
      // body() applied twice), keep it; otherwise the body is locked or
      // was read upstream and cannot be parsed here.
      if (ctx.state.body !== undefined) return next(ctx)
      return invalid()
    }

    const { essence, charset } = parseContentType(req.headers.get("content-type") ?? "")

    if (essence === "multipart/form-data") {
      return invalid()
    }

    const contentLength = Number(req.headers.get("content-length"))
    if (Number.isFinite(contentLength) && contentLength > limit) {
      return tooLarge()
    }

    // Enforce the limit while reading: a chunked body without
    // Content-Length must not be buffered in full before rejection.
    return readBody(ctx, next, req.body, essence, charset, limit)
  })
}

async function readBody<State>(
  ctx: Context<State>,
  next: Next<State>,
  stream: ReadableStream<Uint8Array>,
  essence: string,
  charset: string | undefined,
  limit: number,
): Promise<Response> {
  let buffer: Uint8Array
  try {
    const read = await readLimited(stream, limit)
    if (read === null) return tooLarge()
    buffer = read
  } catch {
    // Locked/aborted body stream.
    return invalid()
  }

  if (buffer.byteLength === 0) {
    ;(ctx.state as BodyState).body = undefined
    return next(ctx)
  }

  try {
    ;(ctx.state as BodyState).body = parse(buffer, essence, charset)
  } catch {
    return invalid()
  }

  return next(ctx)
}

async function readLimited(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader()
  const first = await reader.read()
  if (first.done) return new Uint8Array(0)
  if (first.value.byteLength > limit) {
    try {
      await reader.cancel()
    } catch {}
    return null
  }
  const second = await reader.read()
  if (second.done) return first.value

  const chunks: Uint8Array[] = [first.value, second.value]
  let total = first.value.byteLength + second.value.byteLength
  if (total > limit) {
    try {
      await reader.cancel()
    } catch {}
    return null
  }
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

const JSON_CONTENT_TYPE = { essence: "application/json" } as const

function parseContentType(contentType: string): { essence: string; charset?: string } {
  if (contentType === "application/json") return JSON_CONTENT_TYPE
  const semi = contentType.indexOf(";")
  if (semi === -1) return { essence: contentType.trim().toLowerCase() }
  // Media type tokens are case-insensitive and parameters are not part of
  // the type (RFC 9110 §8.3.1), so match on the essence only.
  const essence = contentType.slice(0, semi).trim().toLowerCase()
  let charset: string | undefined
  let i = semi + 1
  while (i < contentType.length) {
    let next = contentType.indexOf(";", i)
    if (next === -1) next = contentType.length
    const param = contentType.slice(i, next)
    const eq = param.indexOf("=")
    if (eq !== -1 && param.slice(0, eq).trim().toLowerCase() === "charset") {
      charset = param.slice(eq + 1).trim().replace(/^"|"$/g, "")
    }
    i = next + 1
  }
  return { essence, charset }
}

function parse(buffer: Uint8Array, essence: string, charset?: string): unknown {
  if (essence === "application/json" || essence.endsWith("+json")) {
    // JSON exchanged between systems MUST be UTF-8 (RFC 8259 §8.1);
    // invalid bytes are a 400, not silently replaced with U+FFFD.
    return JSON.parse(decode(buffer, "utf-8"))
  }

  if (essence === "application/x-www-form-urlencoded") {
    const out: Record<string, string | string[]> = {}
    for (const [key, value] of new URLSearchParams(decode(buffer, "utf-8"))) {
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

  return decode(buffer, charset ?? "utf-8")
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
  return new Response("Invalid request body", { status: 400 })
}

function tooLarge() {
  return new Response("Request body too large", { status: 413 })
}
