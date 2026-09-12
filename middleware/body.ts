import type { Middleware } from "../index.ts"

export type BodyState = { body?: any }

export type BodyParserOptions = {
  limit?: number
}

const DEFAULT_LIMIT = 1024 * 1024

const decoder = new TextDecoder()

export function body(options: BodyParserOptions = {}): Middleware<BodyState> {
  const { limit = DEFAULT_LIMIT } = options

  return async (ctx, next) => {
    const req = ctx.req
    const contentType = req.headers.get("content-type") ?? ""

    if (!req.body) {
      ctx.state.body = undefined
      return next(ctx)
    }

    const contentLength = Number(req.headers.get("content-length") ?? 0)
    if (contentLength > limit) {
      return tooLarge()
    }

    // Stream with early cutoff: a lying content-length can't force us to
    // buffer a huge body. Cancel the reader so the connection is freed.
    const reader = req.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel()
        return tooLarge()
      }
      chunks.push(value)
    }
    reader.releaseLock()

    const text = decoder.decode(concat(chunks, total))

    try {
      ctx.state.body = parse(text, contentType)
    } catch {
      return new Response("Invalid request body", { status: 400 })
    }

    return next(ctx)
  }
}

function parse(text: string, contentType: string): unknown {
  if (contentType.includes("application/json")) {
    return JSON.parse(text)
  }

  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(text))
  }

  if (contentType.includes("multipart/form-data")) {
    throw new Error("multipart is not supported by the body middleware")
  }

  return text
}

function tooLarge() {
  return new Response("Request body too large", { status: 413 })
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
