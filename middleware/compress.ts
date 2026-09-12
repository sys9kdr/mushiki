import type { Middleware } from "../index.ts"

export type CompressOptions = {
  threshold?: number
  types?: RegExp
  /**
   * Responses larger than this are passed through uncompressed.
   * Compression is O(n) CPU and large bodies belong on a CDN /
   * reverse proxy, not the app event loop. Only applies when the
   * response carries a known `content-length`.
   */
  maxSize?: number
}

const DEFAULT_MAX_SIZE = 1024 * 1024

export function compress(options: CompressOptions = {}): Middleware {
  const {
    threshold = 1024,
    types = /(?:^text\/|json|xml|javascript|svg)/,
    maxSize = DEFAULT_MAX_SIZE,
  } = options

  return async (ctx, next) => {
    const res = await next(ctx)

    if (ctx.req.method === "HEAD") return res
    if (res.status === 204 || res.status === 304) return res

    const accept = ctx.req.headers.get("accept-encoding") ?? ""
    if (!accept.includes("gzip")) return res

    if (res.headers.has("content-encoding")) return res
    if (!res.body) return res

    const contentType = res.headers.get("content-type") ?? ""
    if (contentType === "text/event-stream") return res
    if (!types.test(contentType)) return res

    const contentLength = Number(res.headers.get("content-length") ?? NaN)
    if (Number.isFinite(contentLength)) {
      if (contentLength < threshold) return res
      if (contentLength > maxSize) return res
      return gzipResponse(res, res.body)
    }

    // Unknown length: buffer up to maxSize to decide. Small bodies pass
    // through untouched; mid-size bodies compress from the buffer;
    // oversized bodies stream through untouched. Memory stays bounded
    // at maxSize and the event loop never blocks on sync compression.
    const reader = res.body.getReader()
    const prefix: Uint8Array[] = []
    let buffered = 0
    let oversized = false
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffered += value.byteLength
      if (buffered > maxSize) {
        oversized = true
        prefix.push(value)
        break
      }
      prefix.push(value)
    }

    if (oversized) {
      reader.releaseLock()
      return new Response(continueStream(prefix, res.body), {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      })
    }

    if (buffered < threshold) {
      reader.releaseLock()
      return new Response(concat(prefix, buffered), {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      })
    }

    reader.releaseLock()
    return gzipResponse(res, singleShot(prefix, buffered))
  }
}

/** A stream yielding already-buffered bytes once. */
function singleShot(prefix: Uint8Array[], total: number): ReadableStream<Uint8Array> {
  let sent = false
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(concat(prefix, total))
      }
      controller.close()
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
      reader.cancel()
    },
  })
}

/** Compress `body` as a stream; output length is unknown so drop `content-length`. */
function gzipResponse(res: Response, body: ReadableStream<Uint8Array>): Response {
  const headers = new Headers(res.headers)
  headers.set("content-encoding", "gzip")
  headers.delete("content-length")
  appendVary(headers, "accept-encoding")
  return new Response(body.pipeThrough(new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>), {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function appendVary(headers: Headers, value: string) {
  const existing = headers.get("vary")
  if (!existing) {
    headers.set("vary", value)
    return
  }
  const values = existing.split(",").map((part) => part.trim())
  if (!values.includes(value)) {
    headers.set("vary", `${existing}, ${value}`)
  }
}
