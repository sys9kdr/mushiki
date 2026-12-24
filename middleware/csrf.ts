import type { Context, Middleware } from "../index.ts"

export type CsrfOptions = {
  /**
   * Exact serialized origins allowed to make state-changing requests in
   * addition to the request's own origin, e.g. `"https://app.example.com"`
   * (no path, no trailing slash, no `"*"`). For sibling-subdomain or
   * separate-frontend deployments.
   */
  allowedOrigins?: string[]
  /**
   * Allow unsafe requests that carry no Origin, Sec-Fetch-Site, or Referer
   * at all (default false). Non-browser clients (curl, native apps) send
   * none of these; they also do not attach cookies ambiently, so allowing
   * them is usually safe — but it also allows ancient browsers and
   * header-stripping proxies through unchecked.
   */
  allowMissingOrigin?: boolean
  /**
   * Allow `Sec-Fetch-Site: same-site` when no Origin header is present
   * (default false). Same-site includes sibling subdomains, so a compromised
   * sibling could otherwise POST cross-origin; modern browsers send Origin
   * on POST, making this case rare. Requests with an Origin are always
   * judged by the Origin, not by Sec-Fetch-Site.
   */
  allowSameSite?: boolean
  /** Custom rejection response. Default: `403 Forbidden`. */
  onForbidden?: (ctx: Context) => Response | Promise<Response>
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

/**
 * CSRF defense for cookie-authenticated apps, Origin / Fetch-Metadata
 * style (no tokens to issue or rotate). Safe methods pass. For unsafe
 * methods the first available signal decides, in order:
 *
 * 1. `Origin` — must equal the request URL's origin or an allowlisted one.
 *    (Stricter than Fetch-Metadata alone: a sibling subdomain is same-site
 *    but a different origin, and is rejected unless allowlisted.)
 * 2. `Sec-Fetch-Site` — `same-origin` / `none` pass, `cross-site` and
 *    unknown values fail, `same-site` needs `allowSameSite`.
 * 3. `Referer` — its origin must match like `Origin`.
 * 4. No signal at all — fails unless `allowMissingOrigin`.
 *
 * This complements, not replaces, `SameSite` session cookies: Lax already
 * blocks cross-site POST cookies in modern browsers, this covers same-site
 * attackers, older browsers, and `SameSite=None` deployments.
 */
export function csrf(options: CsrfOptions = {}): Middleware {
  if (options === null || typeof options !== "object") {
    throw new TypeError("csrf options must be an object")
  }
  const {
    allowedOrigins = [],
    allowMissingOrigin = false,
    allowSameSite = false,
    onForbidden = () => new Response("Forbidden", { status: 403 }),
  } = options

  if (!Array.isArray(allowedOrigins)) {
    throw new TypeError("csrf allowedOrigins must be an array of serialized origins")
  }
  for (const origin of allowedOrigins) assertSerializedOrigin(origin)
  if (typeof allowMissingOrigin !== "boolean") {
    throw new TypeError("csrf allowMissingOrigin must be a boolean")
  }
  if (typeof allowSameSite !== "boolean") {
    throw new TypeError("csrf allowSameSite must be a boolean")
  }
  if (typeof onForbidden !== "function") {
    throw new TypeError("csrf onForbidden must be a function")
  }
  const allowed = new Set(allowedOrigins)

  return (ctx, next) => {
    try {
      const method = ctx.req.method
      if (
        method === "GET" ||
        method === "HEAD" ||
        method === "OPTIONS" ||
        SAFE_METHODS.has(method.toUpperCase())
      ) {
        return next(ctx)
      }
      if (isAllowed(ctx.req, allowed, allowMissingOrigin, allowSameSite)) return next(ctx)

      const response = onForbidden(ctx)
      if (isThenable(response)) {
        return Promise.resolve(response).then((resolved) => {
          if (!(resolved instanceof Response)) {
            throw new TypeError("csrf onForbidden must return a Response")
          }
          return resolved
        })
      }
      if (!(response instanceof Response)) {
        throw new TypeError("csrf onForbidden must return a Response")
      }
      return response
    } catch (error) {
      return Promise.reject(error)
    }
  }
}

function isThenable(value: unknown): value is PromiseLike<any> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

function isAllowed(
  req: Request,
  allowed: Set<string>,
  allowMissingOrigin: boolean,
  allowSameSite: boolean,
): boolean {
  let ownOrigin: string
  try {
    ownOrigin = new URL(req.url).origin
  } catch {
    return false
  }
  // Non-http(s) request targets serialize to the opaque origin "null";
  // an attacker-supplied `Origin: null` must never match it.
  if (ownOrigin === "null") return false
  const originMatches = (origin: string) => origin === ownOrigin || allowed.has(origin)

  const origin = req.headers.get("origin")
  if (origin !== null) {
    // A serialized origin never contains whitespace or a comma; a comma
    // means duplicate Origin headers were joined by Headers. The opaque
    // origin "null" (sandboxed documents, redirects) never matches, and
    // cannot be allowlisted (rejected at construction).
    if (/[\s,]/.test(origin)) return false
    return originMatches(origin)
  }

  const secFetchSite = req.headers.get("sec-fetch-site")
  if (secFetchSite !== null) {
    switch (secFetchSite.trim().toLowerCase()) {
      case "same-origin":
      case "none":
        return true
      case "same-site":
        return allowSameSite
      default:
        // "cross-site" and anything unrecognized: fail closed.
        return false
    }
  }

  const referer = req.headers.get("referer")
  if (referer !== null) {
    // A serialized URL has no raw whitespace; its presence means duplicate
    // Referer headers were joined ("https://app/x, https://evil"), whose
    // parse would misleadingly keep the first origin.
    if (/\s/.test(referer)) return false
    try {
      return originMatches(new URL(referer).origin)
    } catch {
      return false
    }
  }

  return allowMissingOrigin
}

function assertSerializedOrigin(origin: unknown): void {
  let parsed: URL
  try {
    parsed = new URL(origin as string)
  } catch {
    throw new TypeError(
      `csrf allowedOrigins entries must be serialized origins like "https://app.example.com": ${JSON.stringify(origin)}`,
    )
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.origin !== origin
  ) {
    throw new TypeError(
      `csrf allowedOrigins entries must be serialized origins like "https://app.example.com" (no path, no trailing slash, no "*"): ${JSON.stringify(origin)}`,
    )
  }
}
