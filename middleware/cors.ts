import type { Middleware } from "../index.ts"

export type CorsOrigin =
  | true
  | string
  | RegExp
  | (string | RegExp)[]
  | ((origin: string | undefined) => string | undefined | null)

export type CorsOptions = {
  origin?: CorsOrigin
  methods?: string[]
  allowedHeaders?: string[]
  exposedHeaders?: string[]
  credentials?: boolean
  maxAge?: number
}

const DEFAULT_METHODS = ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"]

export function cors(options: CorsOptions = {}): Middleware {
  const {
    origin = "*",
    methods = DEFAULT_METHODS,
    allowedHeaders,
    exposedHeaders,
    credentials = false,
    maxAge,
  } = options

  const methodsHeader = methods.join(",")
  const allowedHeadersValue = allowedHeaders ? allowedHeaders.join(",") : undefined
  const exposedHeadersValue = exposedHeaders?.length ? exposedHeaders.join(",") : undefined
  const rules = Array.isArray(origin) ? origin : [origin]

  const resolveOrigin = (reqOrigin: string | undefined): string | null => {
    if (origin === true) {
      return reqOrigin ?? null
    }
    if (typeof origin === "function") {
      return origin(reqOrigin) ?? null
    }
    if (origin === "*") {
      return credentials ? (reqOrigin ?? null) : "*"
    }

    if (!reqOrigin) return null

    for (const rule of rules) {
      if (typeof rule === "string" && rule === reqOrigin) return reqOrigin
      if (rule instanceof RegExp && rule.test(reqOrigin)) return reqOrigin
    }

    return null
  }

  const applyCommon = (headers: Headers, reqOrigin: string | undefined) => {
    const value = resolveOrigin(reqOrigin)
    if (value) {
      headers.set("Access-Control-Allow-Origin", value)
      if (value !== "*") appendVary(headers, "Origin")
    }
    if (credentials) {
      headers.set("Access-Control-Allow-Credentials", "true")
    }
  }

  return (ctx, next) => {
    const reqOrigin = ctx.req.headers.get("origin") ?? undefined
    const isPreflight =
      ctx.req.method === "OPTIONS" && ctx.req.headers.has("access-control-request-method")

    if (isPreflight) {
      const res = new Response(null, { status: 204 })
      applyCommon(res.headers, reqOrigin)
      res.headers.set("Access-Control-Allow-Methods", methodsHeader)

      const requestedHeaders = ctx.req.headers.get("access-control-request-headers")
      const value = allowedHeadersValue ?? requestedHeaders
      if (value) {
        res.headers.set("Access-Control-Allow-Headers", value)
      }

      if (maxAge !== undefined) {
        res.headers.set("Access-Control-Max-Age", String(maxAge))
      }

      return res
    }

    const out = next(ctx)
    const apply = (response: Response) => {
      applyCommon(response.headers, reqOrigin)
      if (exposedHeadersValue) {
        response.headers.set("Access-Control-Expose-Headers", exposedHeadersValue)
      }
      return response
    }
    if (out instanceof Promise) return out.then(apply)
    return apply(out)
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
