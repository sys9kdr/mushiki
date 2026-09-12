import type { Middleware } from "../index.ts"

export type HelmetOptions = {
  contentSecurityPolicy?: false | { directives?: Record<string, string[] | false> }
  crossOriginEmbedderPolicy?: boolean
  crossOriginOpenerPolicy?: false | "same-origin" | "same-origin-allow-popups" | "unsafe-none"
  crossOriginResourcePolicy?: false | "same-origin" | "same-site" | "cross-origin"
  hsts?: false | { maxAge?: number; includeSubDomains?: boolean; preload?: boolean }
  referrerPolicy?: false | string
  xContentTypeOptions?: boolean
  xDnsPrefetchControl?: boolean
  xFrameOptions?: false | "DENY" | "SAMEORIGIN"
  xPermittedCrossDomainPolicies?: false | string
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
  const {
    contentSecurityPolicy = true,
    crossOriginEmbedderPolicy = false,
    crossOriginOpenerPolicy = "same-origin",
    crossOriginResourcePolicy = "same-origin",
    hsts = {},
    referrerPolicy = "no-referrer",
    xContentTypeOptions = true,
    xDnsPrefetchControl = true,
    xFrameOptions = "SAMEORIGIN",
    xPermittedCrossDomainPolicies = "none",
    xXssProtection = true,
  } = options

  // Pre-serialize everything at setup: per request is just N header sets.
  const staticHeaders: [string, string][] = []

  if (contentSecurityPolicy) {
    const directives =
      contentSecurityPolicy === true
        ? DEFAULT_DIRECTIVES
        : { ...DEFAULT_DIRECTIVES, ...contentSecurityPolicy.directives }
    staticHeaders.push(["Content-Security-Policy", serializeDirectives(directives)])
  }

  if (crossOriginEmbedderPolicy) {
    staticHeaders.push(["Cross-Origin-Embedder-Policy", "require-corp"])
  }

  if (crossOriginOpenerPolicy) {
    staticHeaders.push(["Cross-Origin-Opener-Policy", crossOriginOpenerPolicy])
  }

  if (crossOriginResourcePolicy) {
    staticHeaders.push(["Cross-Origin-Resource-Policy", crossOriginResourcePolicy])
  }

  if (hsts) {
    const parts = [`max-age=${hsts.maxAge ?? 15552000}`]
    if (hsts.includeSubDomains !== false) parts.push("includeSubDomains")
    if (hsts.preload) parts.push("preload")
    staticHeaders.push(["Strict-Transport-Security", parts.join("; ")])
  }

  if (referrerPolicy) {
    staticHeaders.push(["Referrer-Policy", referrerPolicy])
  }

  if (xContentTypeOptions) {
    staticHeaders.push(["X-Content-Type-Options", "nosniff"])
  }

  if (xDnsPrefetchControl) {
    staticHeaders.push(["X-DNS-Prefetch-Control", "off"])
  }

  if (xFrameOptions) {
    staticHeaders.push(["X-Frame-Options", xFrameOptions])
  }

  if (xPermittedCrossDomainPolicies) {
    staticHeaders.push(["X-Permitted-Cross-Domain-Policies", xPermittedCrossDomainPolicies])
  }

  if (xXssProtection) {
    staticHeaders.push(["X-XSS-Protection", "0"])
  }

  return (ctx, next) => {
    const out = next(ctx)
    const apply = (response: Response) => {
      const headers = response.headers
      for (let i = 0; i < staticHeaders.length; i++) {
        headers.set(staticHeaders[i]![0], staticHeaders[i]![1])
      }
      return response
    }
    if (out instanceof Promise) return out.then(apply)
    return apply(out)
  }
}

function serializeDirectives(directives: Record<string, string[] | false>) {
  return Object.entries(directives)
    .filter((entry): entry is [string, string[]] => entry[1] !== false)
    .map(([name, values]) => [name, ...values].join(" "))
    .join("; ")
}
