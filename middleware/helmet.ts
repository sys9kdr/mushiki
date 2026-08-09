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

  return (ctx, next) => {
    return Promise.resolve(next(ctx)).then((response) => {
      const headers = response.headers

      if (contentSecurityPolicy) {
        const directives =
          contentSecurityPolicy === true
            ? DEFAULT_DIRECTIVES
            : { ...DEFAULT_DIRECTIVES, ...contentSecurityPolicy.directives }
        headers.set("Content-Security-Policy", serializeDirectives(directives))
      }

      if (crossOriginEmbedderPolicy) {
        headers.set("Cross-Origin-Embedder-Policy", "require-corp")
      }

      if (crossOriginOpenerPolicy) {
        headers.set("Cross-Origin-Opener-Policy", crossOriginOpenerPolicy)
      }

      if (crossOriginResourcePolicy) {
        headers.set("Cross-Origin-Resource-Policy", crossOriginResourcePolicy)
      }

      if (hsts) {
        const parts = [`max-age=${hsts.maxAge ?? 15552000}`]
        if (hsts.includeSubDomains !== false) parts.push("includeSubDomains")
        if (hsts.preload) parts.push("preload")
        headers.set("Strict-Transport-Security", parts.join("; "))
      }

      if (referrerPolicy) {
        headers.set("Referrer-Policy", referrerPolicy)
      }

      if (xContentTypeOptions) {
        headers.set("X-Content-Type-Options", "nosniff")
      }

      if (xDnsPrefetchControl) {
        headers.set("X-DNS-Prefetch-Control", "off")
      }

      if (xFrameOptions) {
        headers.set("X-Frame-Options", xFrameOptions)
      }

      if (xPermittedCrossDomainPolicies) {
        headers.set("X-Permitted-Cross-Domain-Policies", xPermittedCrossDomainPolicies)
      }

      if (xXssProtection) {
        headers.set("X-XSS-Protection", "0")
      }

      return response
    })
  }
}

function serializeDirectives(directives: Record<string, string[] | false>) {
  return Object.entries(directives)
    .filter((entry): entry is [string, string[]] => entry[1] !== false)
    .map(([name, values]) => [name, ...values].join(" "))
    .join("; ")
}
