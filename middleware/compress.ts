import type { Context, Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"

export type CompressOptions = {
  threshold?: number
  types?: RegExp
  /**
   * Responses larger than this are passed through uncompressed.
   * Compression is O(n) CPU and large bodies belong on a CDN /
   * reverse proxy, not the app event loop. Applies to known and
   * unknown-length bodies (unknown-length streams are buffered up to
   * this bound to decide).
   */
  maxSize?: number
}

const DEFAULT_MAX_SIZE = 1024 * 1024
const DEFAULT_TYPES = /(?:^text\/|[/+](?:json|xml)(?:[;+\s-]|$)|javascript|ecmascript|image\/svg\+xml)/i

export function compress(options: CompressOptions = {}): Middleware {
  const threshold = options.threshold ?? 1024
  if (Number.isNaN(threshold) || threshold < 0) {
    throw new TypeError("compress threshold must be a non-negative number")
  }
  const maxSize = options.maxSize ?? DEFAULT_MAX_SIZE
  if (Number.isNaN(maxSize) || maxSize < 0) {
    throw new TypeError("compress maxSize must be a non-negative number")
  }
  // Strip g/y: RegExp.test() is stateful for those flags and would
  // alternate between compressing and not across requests.
  const rawTypes = options.types ?? DEFAULT_TYPES
  const types = new RegExp(rawTypes.source, rawTypes.flags.replace(/[gy]/g, ""))

  return markSingleNext((ctx, next) => {
    const out = next(ctx)
    if (out instanceof Promise) {
      return out.then((res) => compressResponse(ctx, res, threshold, maxSize, types))
    }
    return compressResponse(ctx, out, threshold, maxSize, types)
  })
}

function compressResponse(
  ctx: Context<any>,
  res: Response,
  threshold: number,
  maxSize: number,
  types: RegExp,
): Response | Promise<Response> {
  if (!(res instanceof Response)) return res
  if (ctx.req.method === "HEAD") return res
  if (res.status === 204 || res.status === 304) return res
  if (!res.body) return res
  if (res.headers.has("content-encoding")) return res
  // Range metadata describes the identity representation; gzipping a
  // slice would invalidate Content-Range.
  if (res.status === 206 || res.headers.has("content-range")) return res
  if (hasNoTransform(res.headers.get("cache-control"))) return res

  const contentType = res.headers.get("content-type") ?? ""
  const semi = contentType.indexOf(";")
  const essence = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase()
  // SSE must flush incrementally; buffering it would hang the client.
  if (essence === "text/event-stream") return res
  if (!types.test(contentType)) return res

  const contentLengthHeader = res.headers.get("content-length")
  const knownLength =
    contentLengthHeader !== null && Number.isFinite(Number(contentLengthHeader))
      ? Number(contentLengthHeader)
      : undefined
  // Over the CDN passthrough budget: never touch the body.
  if (knownLength !== undefined && knownLength > maxSize) return res

  // Eligible responses vary by Accept-Encoding whether or not this
  // request actually compresses, so caches can tell variants apart.
  try {
    appendVary(res.headers, "accept-encoding")
  } catch {
    const headers = new Headers(res.headers)
    appendVary(headers, "accept-encoding")
    try {
      res = new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      })
    } catch {
      return res
    }
  }

  if (!acceptsGzip(ctx.req.headers.get("accept-encoding"))) return res

  return compressBody(res, knownLength, threshold, maxSize)
}

async function compressBody(
  res: Response,
  knownLength: number | undefined,
  threshold: number,
  maxSize: number,
): Promise<Response> {
  // Peek: below `threshold` the response is returned as identity (rebuilt
  // with an accurate length); at/above it we stream-compress. Unknown
  // lengths are buffered only up to `maxSize` so oversized bodies can
  // still pass through untouched for the CDN.
  const reader = res.body!.getReader()
  const buffered: Uint8Array[] = []
  let total = 0
  let done = false
  while (!done) {
    if (knownLength !== undefined && total >= threshold) break
    if (total > maxSize) break
    const chunk = await reader.read()
    if (chunk.done) {
      done = true
      break
    }
    buffered.push(chunk.value)
    total += chunk.value.byteLength
  }

  if (total > maxSize) {
    reader.releaseLock()
    const headers = new Headers(res.headers)
    return new Response(continueStream(buffered, res.body!), {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }

  if (done && total < threshold) {
    const bytes = concat(buffered, total)
    const headers = new Headers(res.headers)
    headers.set("content-length", String(bytes.byteLength))
    return new Response(bytes, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }

  if (done) {
    const bytes = concat(buffered, total)
    if (bytes.byteLength <= GZIP_SYNC_MAX) {
      const out = new Response(Bun.gzipSync(bytes as Uint8Array<ArrayBuffer>), res)
      applyGzipHeaders(out.headers)
      return out
    }
    return gzipResponse(res, singleShot(bytes))
  }
  return gzipResponse(res, bufferedThenRest(buffered, reader))
}

function singleShot(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let sent = false
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(bytes)
      }
      controller.close()
    },
  })
}

function bufferedThenRest(
  prefix: Uint8Array[],
  reader: any,
): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i < prefix.length) {
        controller.enqueue(prefix[i++]!)
        return
      }
      const chunk = await reader.read()
      if (chunk.done) {
        controller.close()
        return
      }
      controller.enqueue(chunk.value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

/** Re-emit consumed `prefix` chunks, then continue pumping the body. */
function continueStream(
  prefix: Uint8Array[],
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let i = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (i < prefix.length) {
        controller.enqueue(prefix[i++]!)
        return
      }
      const { done, value } = await reader.read()
      if (done) {
        controller.close()
        reader.releaseLock()
        return
      }
      controller.enqueue(value)
    },
    cancel() {
      return reader.cancel()
    },
  })
}

const GZIP_SYNC_MAX = 64 * 1024

function applyGzipHeaders(headers: Headers): void {
  headers.set("content-encoding", "gzip")
  headers.delete("content-length")
  // Representation bytes change, so strong validators and digests of the
  // identity body no longer apply (RFC 9110 §8.8.3).
  const etag = headers.get("etag")
  if (etag && !etag.startsWith("W/")) headers.set("etag", `W/${etag}`)
  for (const name of ["content-digest", "repr-digest", "digest", "content-md5"]) {
    headers.delete(name)
  }
}

function gzipResponse(res: Response, body: ReadableStream<Uint8Array>): Response {
  // Cast: CompressionStream's writable side is typed as
  // WritableStream<BufferSource>, which pipeThrough's invariant pair
  // check rejects for a Uint8Array source; Bun accepts the writes.
  const gzip = new CompressionStream("gzip") as unknown as ReadableWritablePair<
    Uint8Array,
    Uint8Array
  >
  const out = new Response(body.pipeThrough(gzip), res)
  applyGzipHeaders(out.headers)
  return out
}

function acceptsGzip(header: string | null): boolean {
  if (!header) return false
  if (header === "gzip" || header === "x-gzip" || header === "*") return true
  let gzipQ: number | undefined
  let starQ: number | undefined
  for (const part of header.split(",")) {
    const [name, ...params] = part.split(";")
    const coding = (name ?? "").trim().toLowerCase()
    let q = 1
    for (const param of params) {
      const eq = param.indexOf("=")
      if (eq !== -1 && param.slice(0, eq).trim().toLowerCase() === "q") {
        q = Number(param.slice(eq + 1).trim())
        if (Number.isNaN(q)) q = 0
      }
    }
    if (coding === "gzip" || coding === "x-gzip") gzipQ = q
    else if (coding === "*") starQ = q
  }
  // An explicit gzip entry (including q=0, "not acceptable") wins over *.
  return (gzipQ ?? starQ ?? 0) > 0
}

function hasNoTransform(cacheControl: string | null): boolean {
  if (!cacheControl) return false
  return cacheControl
    .split(",")
    .some((directive) => directive.trim().toLowerCase() === "no-transform")
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!
  if (chunks.length === 0) return new Uint8Array(0)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function appendVary(headers: Headers, value: string) {
  const existing = headers.get("vary")
  if (!existing) {
    headers.set("vary", value)
    return
  }
  const values = existing.split(",").map((part) => part.trim().toLowerCase())
  if (values.includes("*") || values.includes(value.toLowerCase())) return
  headers.set("vary", `${existing}, ${value}`)
}
