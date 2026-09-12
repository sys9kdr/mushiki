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

    const buffer = await req.arrayBuffer()
    if (buffer.byteLength > limit) {
      return tooLarge()
    }

    const text = decoder.decode(buffer)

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
