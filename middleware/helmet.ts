import type { Middleware } from "../index.ts"

export type HelmetOptions = {
  contentSecurityPolicy?: boolean | { directives?: Record<string, string[] | false> }
  crossOriginEmbedderPolicy?: boolean
  crossOriginOpenerPolicy?: false | "same-origin" | "same-origin-allow-popups" | "unsafe-none"
  crossOriginResourcePolicy?: false | "same-origin" | "same-site" | "cross-origin"
  hsts?: false | { maxAge?: number; includeSubDomains?: boolean; preload?: boolean }
  originAgentCluster?: boolean
  referrerPolicy?: false | string
  xContentTypeOptions?: boolean
  xDnsPrefetchControl?: boolean
  xDownloadOptions?: boolean
  xFrameOptions?: false | "DENY" | "SAMEORIGIN"
  xPermittedCrossDomainPolicies?: false | string
  /** Remove X-Powered-By (default true); false leaves it untouched. */
  xPoweredBy?: boolean
  xXssProtection?: boolean
}

const DEFAULT_DIRECTIVES: Record<string, string[]> = {
  "default-src": ["'self'"],
  "base-uri": ["'self'"],
  "font-src": ["'self'", "https:", "data:"],
  "form-action": ["'self'"],
  "frame-ancestors": ["'self'"],
  "img-src": ["'self'", "data:"],
  "object-src": ["'none'"],
  "script-src": ["'self'"],
  "script-src-attr": ["'none'"],
  "style-src": ["'self'", "https:", "'unsafe-inline'"],
  "upgrade-insecure-requests": [],
}

export function helmet(options: HelmetOptions = {}): Middleware {
  if (options === null || typeof options !== "object") {
    throw new TypeError("helmet options must be an object")
  }
  const {
    contentSecurityPolicy = true,
    crossOriginEmbedderPolicy = false,
    crossOriginOpenerPolicy = "same-origin",
    crossOriginResourcePolicy = "same-origin",
    hsts = {},
    originAgentCluster = true,
    referrerPolicy = "no-referrer",
    xContentTypeOptions = true,
    xDnsPrefetchControl = true,
    xDownloadOptions = true,
    xFrameOptions = "SAMEORIGIN",
    xPermittedCrossDomainPolicies = "none",
    xPoweredBy = true,
    xXssProtection = true,
  } = options

  // Validate and precompute every header value once, at construction, so a
  // bad option fails fast at startup instead of 500-ing every request.
  const toSet: [string, string][] = []

  if (contentSecurityPolicy !== false) {
    if (contentSecurityPolicy !== true && typeof contentSecurityPolicy !== "object") {
      throw new TypeError("helmet contentSecurityPolicy must be a boolean or an object")
    }
    const directives =
      contentSecurityPolicy === true
        ? DEFAULT_DIRECTIVES
        : { ...DEFAULT_DIRECTIVES, ...validateDirectives(contentSecurityPolicy.directives) }
    toSet.push(["Content-Security-Policy", serializeDirectives(directives)])
  }

  checkBoolean("crossOriginEmbedderPolicy", crossOriginEmbedderPolicy)
  if (crossOriginEmbedderPolicy) toSet.push(["Cross-Origin-Embedder-Policy", "require-corp"])

  checkEnum("crossOriginOpenerPolicy", crossOriginOpenerPolicy, [
    "same-origin",
    "same-origin-allow-popups",
    "unsafe-none",
  ])
  if (crossOriginOpenerPolicy) toSet.push(["Cross-Origin-Opener-Policy", crossOriginOpenerPolicy])

  checkEnum("crossOriginResourcePolicy", crossOriginResourcePolicy, [
    "same-origin",
    "same-site",
    "cross-origin",
  ])
  if (crossOriginResourcePolicy) {
    toSet.push(["Cross-Origin-Resource-Policy", crossOriginResourcePolicy])
  }

  if (hsts !== false) {
    if (hsts === null || typeof hsts !== "object") {
      throw new TypeError("helmet hsts must be false or an object")
    }
    const maxAge = hsts.maxAge ?? 15552000
    if (typeof maxAge !== "number" || !Number.isFinite(maxAge) || maxAge < 0) {
      throw new TypeError("helmet hsts.maxAge must be a finite number >= 0")
    }
    checkBoolean("hsts.includeSubDomains", hsts.includeSubDomains)
    checkBoolean("hsts.preload", hsts.preload)
    const parts = [`max-age=${Math.floor(maxAge)}`]
    if (hsts.includeSubDomains !== false) parts.push("includeSubDomains")
    if (hsts.preload) parts.push("preload")
    toSet.push(["Strict-Transport-Security", parts.join("; ")])
  }

  checkBoolean("originAgentCluster", originAgentCluster)
  if (originAgentCluster) toSet.push(["Origin-Agent-Cluster", "?1"])

  checkHeaderValue("referrerPolicy", referrerPolicy)
  if (referrerPolicy) toSet.push(["Referrer-Policy", referrerPolicy])

  checkBoolean("xContentTypeOptions", xContentTypeOptions)
  if (xContentTypeOptions) toSet.push(["X-Content-Type-Options", "nosniff"])

  checkBoolean("xDnsPrefetchControl", xDnsPrefetchControl)
  if (xDnsPrefetchControl) toSet.push(["X-DNS-Prefetch-Control", "off"])

  checkBoolean("xDownloadOptions", xDownloadOptions)
  if (xDownloadOptions) toSet.push(["X-Download-Options", "noopen"])

  checkEnum("xFrameOptions", xFrameOptions, ["DENY", "SAMEORIGIN"])
  if (xFrameOptions) toSet.push(["X-Frame-Options", xFrameOptions])

  checkHeaderValue("xPermittedCrossDomainPolicies", xPermittedCrossDomainPolicies)
  if (xPermittedCrossDomainPolicies) {
    toSet.push(["X-Permitted-Cross-Domain-Policies", xPermittedCrossDomainPolicies])
  }

  checkBoolean("xPoweredBy", xPoweredBy)
  checkBoolean("xXssProtection", xXssProtection)
  if (xXssProtection) toSet.push(["X-XSS-Protection", "0"])

  return async (ctx, next) => {
    const response = await next(ctx)
    // Clone instead of mutating: the downstream Response may be shared
    // across requests, and its headers may be immutable outside Bun.
    // A header the downstream set explicitly wins over the helmet default
    // (same precedence as Express helmet, which sets headers before the
    // handler runs).
    const headers = new Headers(response.headers)
    for (const [name, value] of toSet) {
      if (!headers.has(name)) headers.set(name, value)
    }
    if (xPoweredBy) headers.delete("X-Powered-By")
    return cloneWithHeaders(response, headers)
  }
}

function cloneWithHeaders(response: Response, headers: Headers): Response {
  // Response.error() (status 0) and other out-of-range statuses cannot be
  // passed to the Response constructor; fall back to mutating in place.
  if (response.status < 200 || response.status > 599) {
    for (const [name, value] of headers) response.headers.set(name, value)
    return response
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function checkBoolean(name: string, value: unknown) {
  if (value !== undefined && typeof value !== "boolean") {
    throw new TypeError(`helmet ${name} must be a boolean`)
  }
}

function checkEnum(name: string, value: unknown, allowed: string[]) {
  if (value !== false && !allowed.includes(value as string)) {
    throw new TypeError(`helmet ${name} must be false or one of: ${allowed.join(", ")}`)
  }
}

function checkHeaderValue(name: string, value: unknown) {
  if (value === false) return
  if (typeof value !== "string" || value.length === 0 || /[\r\n]/.test(value)) {
    throw new TypeError(`helmet ${name} must be false or a non-empty string without CR/LF`)
  }
}

function validateDirectives(
  directives: Record<string, string[] | false> | undefined,
): Record<string, string[] | false> {
  if (directives === undefined) return {}
  if (directives === null || typeof directives !== "object" || Array.isArray(directives)) {
    throw new TypeError("helmet contentSecurityPolicy.directives must be an object")
  }
  for (const [name, values] of Object.entries(directives)) {
    if (!/^[A-Za-z0-9-]+$/.test(name)) {
      throw new TypeError(`helmet CSP directive name is invalid: ${JSON.stringify(name)}`)
    }
    if (values === false) continue
    if (!Array.isArray(values)) {
      throw new TypeError(`helmet CSP directive ${name} must be an array of strings or false`)
    }
    for (const value of values) {
      if (typeof value !== "string" || value.length === 0 || /[\s;]/.test(value)) {
        throw new TypeError(
          `helmet CSP directive ${name} has an invalid value: ${JSON.stringify(value)}`,
        )
      }
    }
  }
  return directives
}

function serializeDirectives(directives: Record<string, string[] | false>) {
  return Object.entries(directives)
    .filter((entry): entry is [string, string[]] => entry[1] !== false)
    .map(([name, values]) => [name, ...values].join(" "))
    .join("; ")
}
