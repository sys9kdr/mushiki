import type { Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"

export type CookieState = { cookies?: Record<string, string> }

export function cookie(): Middleware<CookieState> {
  return markSingleNext((ctx, next) => {
    const state = ctx.state as CookieState
    // Lazy, enumerable own property: spreading/JSON.stringify materializes the
    // parsed map, while routes that never read state.cookies skip parsing.
    Object.defineProperty(state, "cookies", {
      enumerable: true,
      configurable: true,
      get() {
        const value = parseCookies(ctx.req.headers.get("cookie"))
        Object.defineProperty(state, "cookies", {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        })
        return value
      },
      set(value: Record<string, string> | undefined) {
        Object.defineProperty(state, "cookies", {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        })
      },
    })
    return next(ctx)
  })
}

export type SetCookieOptions = {
  domain?: string
  path?: string
  maxAge?: number
  expires?: Date
  httpOnly?: boolean
  secure?: boolean
  sameSite?: "strict" | "lax" | "none"
}

// RFC 6265 cookie-name is a token; percent-encoding a name would change
// its wire identity (and defeat __Host-/__Secure- prefix checks, which
// apply to the literal name), so invalid names are rejected instead.
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const DOMAIN = /^\.?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/

function validateCookie(name: string, options: SetCookieOptions): void {
  if (!COOKIE_NAME.test(name)) {
    throw new TypeError(`invalid cookie name: ${JSON.stringify(name)}`)
  }
  if (options.path !== undefined && /[;\u0000-\u0020\u007f]/.test(options.path)) {
    throw new TypeError(`invalid cookie path: ${JSON.stringify(options.path)}`)
  }
  if (options.domain !== undefined && !DOMAIN.test(options.domain)) {
    throw new TypeError(`invalid cookie domain: ${JSON.stringify(options.domain)}`)
  }
  if (
    options.maxAge !== undefined &&
    (!Number.isFinite(options.maxAge) || Math.abs(options.maxAge) > Number.MAX_SAFE_INTEGER)
  ) {
    throw new TypeError("cookie maxAge must be a finite number")
  }
  if (options.expires !== undefined && Number.isNaN(options.expires.getTime())) {
    throw new TypeError("cookie expires must be a valid Date")
  }
  if (options.sameSite === "none" && !options.secure) {
    // Browsers reject SameSite=None without Secure (RFC 6265bis).
    throw new TypeError("cookie sameSite \"none\" requires secure: true")
  }
  if (name.startsWith("__Secure-") && !options.secure) {
    throw new TypeError("__Secure- cookies require secure: true")
  }
  if (
    name.startsWith("__Host-") &&
    (!options.secure || options.path !== "/" || options.domain !== undefined)
  ) {
    throw new TypeError("__Host- cookies require secure: true, path: \"/\", and no domain")
  }
}

function encodeCookieValue(value: string): string {
  return encodeURIComponent(value.toWellFormed())
}

function cookieSuffix(options: SetCookieOptions): string {
  let out = ""
  if (options.path) out += `; Path=${options.path}`
  if (options.domain) out += `; Domain=${options.domain}`
  if (options.maxAge !== undefined) out += `; Max-Age=${Math.floor(options.maxAge)}`
  if (options.expires) out += `; Expires=${options.expires.toUTCString()}`
  if (options.httpOnly) out += "; HttpOnly"
  if (options.secure) out += "; Secure"
  if (options.sameSite) {
    out += `; SameSite=${options.sameSite[0]!.toUpperCase() + options.sameSite.slice(1)}`
  }
  return out
}

function appendSetCookieHeader(response: Response, cookie: string): Response {
  try {
    response.headers.append("set-cookie", cookie)
    return response
  } catch {
    // Immutable headers (spec-compliant redirect/fetch responses; Bun's
    // are mutable). Return a rebuilt response — callers that may hold
    // such a response should use the return value.
    const headers = new Headers(response.headers)
    headers.append("set-cookie", cookie)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}

export function setCookie(
  response: Response,
  name: string,
  value: string,
  options: SetCookieOptions = {},
): Response {
  validateCookie(name, options)
  return appendSetCookieHeader(
    response,
    `${name}=${encodeCookieValue(value)}${cookieSuffix(options)}`,
  )
}

export type CookieWriter = (
  response: Response,
  value: string,
  maxAge?: number,
) => Response

/**
 * Internal: validate the cookie name and static attributes once and return a
 * writer that serializes only the value (and optional dynamic Max-Age) per
 * response. Shared with session(); not part of the public index exports.
 */
export function prepareCookie(
  name: string,
  options: Omit<SetCookieOptions, "maxAge" | "expires">,
): CookieWriter {
  validateCookie(name, options)
  const prefix = cookieSuffix({ path: options.path, domain: options.domain })
  const suffix = cookieSuffix({
    httpOnly: options.httpOnly,
    secure: options.secure,
    sameSite: options.sameSite,
  })
  return (response, value, maxAge) => {
    let cookie = `${name}=${encodeCookieValue(value)}${prefix}`
    if (maxAge !== undefined) cookie += `; Max-Age=${Math.floor(maxAge)}`
    return appendSetCookieHeader(response, cookie + suffix)
  }
}

/**
 * Expire a cookie on the response (`Max-Age=0` and an epoch `Expires`) while
 * preserving path/domain/security attributes from `options`.
 */
export function clearCookie(
  response: Response,
  name: string,
  options: Omit<SetCookieOptions, "maxAge" | "expires"> = {},
): Response {
  return setCookie(response, name, "", {
    ...options,
    maxAge: 0,
    expires: new Date(0),
  })
}

/** Shared with session(); not part of the public index exports. */
export function parseCookies(header: string | null): Record<string, string> {
  // Null-prototype map: "__proto__"/"hasOwnProperty" are data, not
  // inherited Object.prototype members.
  const out: Record<string, string> = Object.create(null)
  if (!header) return out

  const length = header.length
  let start = 0
  while (start <= length) {
    let end = header.indexOf(";", start)
    if (end === -1) end = length
    const idx = header.indexOf("=", start)
    if (idx !== -1 && idx < end) {
      // Cookie names are literal tokens and are NOT percent-decoded:
      // "%5F%5FHost-sid" must not alias "__Host-sid".
      const name = header.slice(start, idx).trim()
      // First occurrence wins: browsers send longer-path (more specific)
      // cookies first (RFC 6265 §5.4).
      if (name && !Object.hasOwn(out, name)) {
        out[name] = decodeCookieValue(header.slice(idx + 1, end))
      }
    }
    if (end === length) break
    start = end + 1
  }

  return out
}

/**
 * Single-pass extraction of one named cookie. Returns undefined when the
 * cookie is absent OR appears more than once: duplicate occurrences are
 * ambiguous (cookie tossing), so callers like session() adopt neither.
 */
export function getCookie(header: string | null, name: string): string | undefined {
  if (!header || !name) return undefined
  let found = false
  let result = ""
  const length = header.length
  let start = 0
  while (start <= length) {
    let end = header.indexOf(";", start)
    if (end === -1) end = length
    const idx = header.indexOf("=", start)
    if (idx !== -1 && idx < end && header.slice(start, idx).trim() === name) {
      if (found) return undefined
      found = true
      result = decodeCookieValue(header.slice(idx + 1, end))
    }
    if (end === length) break
    start = end + 1
  }
  return found ? result : undefined
}

function decodeCookieValue(raw: string): string {
  let value = raw.trim()
  if (value.length >= 2 && value.charCodeAt(0) === 34 && value.charCodeAt(value.length - 1) === 34) {
    value = value.slice(1, -1)
  }
  return safeDecode(value)
}

function safeDecode(value: string): string {
  // Values set via setCookie() are percent-encoded, so decode them; but
  // a raw "%" is a legal cookie-octet and must not throw URIError.
  if (!value.includes("%")) return value
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}
