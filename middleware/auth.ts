import type { Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"

export type AuthState<User> = { user?: User }

export type AuthenticateOptions = {
  getToken?: (req: Request) => string | null
  unauthorized?: () => Response | Promise<Response>
}

// RFC 9110 §15.5.2: a 401 response MUST carry a WWW-Authenticate challenge.
function defaultUnauthorized(): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: { "WWW-Authenticate": "Bearer" },
  })
}

export function authenticate<User = unknown>(
  verify: (
    token: string,
    req: Request,
  ) => User | null | undefined | Promise<User | null | undefined>,
  options: AuthenticateOptions = {},
): Middleware<AuthState<User>> {
  const { getToken = bearerToken, unauthorized = defaultUnauthorized } = options

  return markSingleNext((ctx, next) => {
    try {
      const token = getToken(ctx.req)
      if (!token) return unauthorized()

      // Contract: an invalid token is signalled by returning null/undefined.
      // A throwing verify() is a server-side failure and propagates as a 500.
      const user = verify(token, ctx.req)
      if (user instanceof Promise) {
        return user.then((resolved) => {
          if (resolved === null || resolved === undefined) return unauthorized()
          ctx.state.user = resolved
          return next(ctx)
        })
      }
      if (user === null || user === undefined) return unauthorized()

      ctx.state.user = user
      return next(ctx)
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

export type AuthorizeOptions = {
  unauthorized?: () => Response | Promise<Response>
  forbidden?: () => Response | Promise<Response>
}

export function authorize(
  check: (user: any) => boolean | Promise<boolean>,
  options: AuthorizeOptions = {},
): Middleware<{ user?: any }> {
  const {
    unauthorized = defaultUnauthorized,
    forbidden = () => new Response("Forbidden", { status: 403 }),
  } = options

  return markSingleNext((ctx, next) => {
    try {
      // null is "no authenticated user" just like undefined (optional-auth
      // middleware commonly sets state.user = null for anonymous requests).
      if (ctx.state.user === null || ctx.state.user === undefined) {
        return unauthorized()
      }
      const allowed = check(ctx.state.user)
      if (allowed instanceof Promise) {
        return allowed.then((ok) => (ok ? next(ctx) : forbidden()))
      }
      if (!allowed) return forbidden()
      return next(ctx)
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization")
  if (!header) return null
  // Auth scheme names are case-insensitive (RFC 9110 §11.1) and Bearer
  // allows 1*SP before the credential (RFC 6750 §2.1). The credential
  // itself must not contain whitespace.
  const match = /^Bearer +(\S+)$/i.exec(header)
  return match ? match[1]! : null
}
