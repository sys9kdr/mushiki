import type { Middleware } from "../index.ts"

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

  return async (ctx, next) => {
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
    let buffer: Uint8Array
    try {
      const read = await readLimited(req.body, limit)
      if (read === null) return tooLarge()
      buffer = read
    } catch {
      // Locked/aborted body stream.
      return invalid()
    }

    if (buffer.byteLength === 0) {
      ctx.state.body = undefined
      return next(ctx)
    }

    try {
      ctx.state.body = parse(buffer, essence, charset)
    } catch {
      return invalid()
    }

    return next(ctx)
  }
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
      await reader.cancel().catch(() => {})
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

function parseContentType(contentType: string): { essence: string; charset?: string } {
  const [type, ...params] = contentType.split(";")
  let charset: string | undefined
  for (const param of params) {
    const eq = param.indexOf("=")
    if (eq === -1) continue
    if (param.slice(0, eq).trim().toLowerCase() === "charset") {
      charset = param.slice(eq + 1).trim().replace(/^"|"$/g, "")
    }
  }
  // Media type tokens are case-insensitive and parameters are not part of
  // the type (RFC 9110 §8.3.1), so match on the essence only.
  return { essence: (type ?? "").trim().toLowerCase(), charset }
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
        // defineProperty so "__proto__" becomes an own property.
        Object.defineProperty(out, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        })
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

function decode(buffer: Uint8Array, label: string): string {
  // The label is a client-supplied charset: unknown labels must throw
  // here (the caller maps that to 400), so cast past the lib type that
  // only lists known encodings.
  const encoding = label as ConstructorParameters<typeof TextDecoder>[0]
  return new TextDecoder(encoding, { fatal: true }).decode(buffer)
}

function invalid() {
  return new Response("Invalid request body", { status: 400 })
}

function tooLarge() {
  return new Response("Request body too large", { status: 413 })
}
