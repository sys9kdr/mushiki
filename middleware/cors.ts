import type { Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"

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

  if (maxAge !== undefined && (!Number.isFinite(maxAge) || maxAge < 0)) {
    throw new TypeError("cors maxAge must be a finite non-negative number")
  }
  // "*" with credentials must not silently become "reflect any origin":
  // that is credentialed allow-all CORS. Reflecting is opt-in via
  // origin: true, an allowlist, or a function.
  const hasWildcard =
    origin === "*" || (Array.isArray(origin) && origin.includes("*"))
  if (credentials && hasWildcard) {
    throw new TypeError(
      "cors credentials: true cannot be combined with origin \"*\"; " +
        "pass an explicit origin allowlist, origin: true, or a function",
    )
  }

  // Clone RegExp rules without g/y: test() is stateful for those flags
  // and would alternate allow/deny across requests. Patterns are matched
  // with test() as written — anchor them (e.g. /^https:\/\/ok\.example$/).
  // Build with push() (not map) so AOT knows the element type. When there is
  // no "*" rule, order doesn't matter, so precompile exacts into a Set and
  // regexes into a flat list.
  let orderedRules: (string | RegExp)[] | null = null
  let exactOrigins: Set<string> | null = null
  let regexRules: RegExp[] | null = null
  if (origin !== true && typeof origin !== "function" && origin !== "*") {
    const sourceRules = Array.isArray(origin) ? origin : [origin]
    if (hasWildcard) {
      orderedRules = []
      for (let i = 0; i < sourceRules.length; i++) {
        const rule = sourceRules[i]!
        orderedRules.push(
          rule instanceof RegExp
            ? new RegExp(rule.source, rule.flags.replace(/[gy]/g, ""))
            : rule,
        )
      }
    } else {
      exactOrigins = new Set()
      regexRules = []
      for (let i = 0; i < sourceRules.length; i++) {
        const rule = sourceRules[i]!
        if (rule instanceof RegExp) {
          regexRules.push(new RegExp(rule.source, rule.flags.replace(/[gy]/g, "")))
        } else {
          exactOrigins.add(rule)
        }
      }
    }
  }

  // The response depends on the request Origin unless it is the constant
  // non-credentialed wildcard.
  const dynamicOrigin = origin !== "*"
  const methodsHeader = methods.join(",")
  const allowedHeadersValue = allowedHeaders ? allowedHeaders.join(",") : undefined
  const exposedHeadersValue = exposedHeaders?.length ? exposedHeaders.join(",") : undefined

  const resolveOrigin = (reqOrigin: string | undefined): string | null => {
    // A serialized origin never contains whitespace or a comma; a comma
    // means duplicate Origin headers were joined by Headers.
    if (reqOrigin !== undefined && /[\s,]/.test(reqOrigin)) return null

    if (origin === true) {
      // Reflecting the opaque "null" origin with credentials would let
      // any sandboxed document read credentialed responses.
      if (credentials && reqOrigin === "null") return null
      return reqOrigin ?? null
    }
    if (typeof origin === "function") {
      const value = origin(reqOrigin) ?? null
      // "*" is forbidden with credentials in the CORS protocol.
      if (credentials && value === "*") return null
      return value
    }
    if (origin === "*") return "*"

    if (!reqOrigin) return null
    if (orderedRules) {
      for (let i = 0; i < orderedRules.length; i++) {
        const rule = orderedRules[i]!
        if (rule === "*") return "*"
        if (typeof rule === "string" && rule === reqOrigin) return reqOrigin
        if (rule instanceof RegExp && rule.test(reqOrigin)) return reqOrigin
      }
      return null
    }
    if (exactOrigins!.has(reqOrigin)) return reqOrigin
    const regexes = regexRules!
    for (let i = 0; i < regexes.length; i++) {
      if (regexes[i]!.test(reqOrigin)) return reqOrigin
    }
    return null
  }

  // Applies the policy to headers and returns the allowed origin value,
  // or null when denied. Denial also strips any CORS headers a handler
  // set itself, so the middleware policy cannot be bypassed downstream.
  const applyCommon = (headers: Headers, reqOrigin: string | undefined): string | null => {
    let value: string | null
    if (origin === "*") {
      // Constant non-credentialed wildcard (dynamicOrigin is false here):
      // skip resolveOrigin's dispatch while still rejecting joined headers.
      value =
        reqOrigin !== undefined && /[\s,]/.test(reqOrigin) ? null : "*"
    } else {
      if (dynamicOrigin) appendVary(headers, "Origin")
      value = resolveOrigin(reqOrigin)
    }
    if (value) {
      headers.set("Access-Control-Allow-Origin", value)
    } else {
      headers.delete("Access-Control-Allow-Origin")
    }
    if (credentials && value) {
      headers.set("Access-Control-Allow-Credentials", "true")
    } else {
      headers.delete("Access-Control-Allow-Credentials")
    }
    return value
  }

  const applyResponse = (
    response: Response,
    reqOrigin: string | undefined,
  ): Response => {
    if (!(response instanceof Response)) return response
    try {
      const headers = response.headers
      if (origin === "*") {
        if (reqOrigin !== undefined && /[\s,]/.test(reqOrigin)) {
          headers.delete("Access-Control-Allow-Origin")
          headers.delete("Access-Control-Allow-Credentials")
          headers.delete("Access-Control-Expose-Headers")
        } else {
          headers.set("Access-Control-Allow-Origin", "*")
          headers.delete("Access-Control-Allow-Credentials")
          if (exposedHeadersValue) {
            headers.set("Access-Control-Expose-Headers", exposedHeadersValue)
          }
        }
        return response
      }
      const value = applyCommon(headers, reqOrigin)
      if (value && exposedHeadersValue) {
        headers.set("Access-Control-Expose-Headers", exposedHeadersValue)
      } else if (!value) {
        headers.delete("Access-Control-Expose-Headers")
      }
      return response
    } catch {
      const headers = new Headers(response.headers)
      const value = applyCommon(headers, reqOrigin)
      if (value && exposedHeadersValue) {
        headers.set("Access-Control-Expose-Headers", exposedHeadersValue)
      } else if (!value) {
        headers.delete("Access-Control-Expose-Headers")
      }
      try {
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        })
      } catch {
        return response
      }
    }
  }

  return markSingleNext((ctx, next) => {
    const req = ctx.req
    const reqHeaders = req.headers
    const reqOrigin = reqHeaders.get("origin") ?? undefined
    // A CORS preflight always carries an Origin header; ACRM alone is
    // just an OPTIONS request and must reach the handler.
    const isPreflight =
      req.method === "OPTIONS" &&
      reqOrigin !== undefined &&
      reqHeaders.has("access-control-request-method")

    if (isPreflight) {
      const res = new Response(null, { status: 204 })
      const headers = res.headers
      const value = applyCommon(headers, reqOrigin)
      if (allowedHeaders === undefined) {
        // Allow-Headers is reflected from the request, so the response
        // varies by it even when this request sent none.
        appendVary(headers, "Access-Control-Request-Headers")
      }
      if (value) {
        headers.set("Access-Control-Allow-Methods", methodsHeader)

        const requestedHeaders = reqHeaders.get("access-control-request-headers")
        const allowHeaders = allowedHeadersValue ?? requestedHeaders
        if (allowHeaders) {
          headers.set("Access-Control-Allow-Headers", allowHeaders)
        }

        if (maxAge !== undefined) {
          headers.set("Access-Control-Max-Age", String(Math.floor(maxAge)))
        }
      }
      return res
    }

    const out = next(ctx)
    if (out instanceof Promise) return out.then((res) => applyResponse(res, reqOrigin))
    try {
      return applyResponse(out, reqOrigin)
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

function appendVary(headers: Headers, value: string) {
  const existing = headers.get("vary")
  if (!existing) {
    headers.set("vary", value)
    return
  }
  const needle = value.toLowerCase()
  let start = 0
  while (start <= existing.length) {
    let end = existing.indexOf(",", start)
    if (end === -1) end = existing.length
    const token = existing.slice(start, end).trim().toLowerCase()
    if (token === "*" || token === needle) return
    start = end + 1
  }
  headers.set("vary", `${existing}, ${value}`)
}
