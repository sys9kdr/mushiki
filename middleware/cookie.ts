import type { Middleware } from "../index.ts"

export type CookieState = { cookies?: Record<string, string> }

export function cookie(): Middleware<CookieState> {
  return (ctx, next) => {
    ctx.state.cookies = parseCookies(ctx.req.headers.get("cookie"))
    return next(ctx)
  }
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

export function setCookie(
  response: Response,
  name: string,
  value: string,
  options: SetCookieOptions = {},
): void {
  const parts = [`${encodeURIComponent(name)}=${encodeURIComponent(value)}`]
  if (options.path) parts.push(`Path=${options.path}`)
  if (options.domain) parts.push(`Domain=${options.domain}`)
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`)
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`)
  if (options.httpOnly) parts.push("HttpOnly")
  if (options.secure) parts.push("Secure")
  if (options.sameSite) parts.push(`SameSite=${options.sameSite[0]!.toUpperCase() + options.sameSite.slice(1)}`)
  response.headers.append("set-cookie", parts.join("; "))
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out

  for (const part of header.split(";")) {
    const idx = part.indexOf("=")
    if (idx === -1) continue
    const name = part.slice(0, idx).trim()
    if (!name) continue
    // Never throw on client garbage: keep the raw value when decoding fails.
    out[safeDecode(name)] = safeDecode(part.slice(idx + 1).trim())
  }

  return out
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}
