import type { Middleware } from "../index.ts"

export type CompressOptions = {
  threshold?: number
  types?: RegExp
}

export function compress(options: CompressOptions = {}): Middleware {
  const { threshold = 1024, types = /(?:^text\/|json|xml|javascript|svg)/ } = options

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
    if (Number.isFinite(contentLength) && contentLength < threshold) return res

    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.byteLength < threshold) return res

    const compressed = Bun.gzipSync(bytes)
    const headers = new Headers(res.headers)
    headers.set("content-encoding", "gzip")
    headers.set("content-length", String(compressed.byteLength))
    appendVary(headers, "accept-encoding")

    return new Response(compressed, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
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
