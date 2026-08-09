import type { Middleware } from "../index.ts"

export type AuthState<User> = { user?: User }

export type AuthenticateOptions = {
  getToken?: (req: Request) => string | null
  unauthorized?: () => Response | Promise<Response>
}

export function authenticate<User = unknown>(
  verify: (
    token: string,
    req: Request,
  ) => User | null | undefined | Promise<User | null | undefined>,
  options: AuthenticateOptions = {},
): Middleware<AuthState<User>> {
  const {
    getToken = bearerToken,
    unauthorized = () => new Response("Unauthorized", { status: 401 }),
  } = options

  return async (ctx, next) => {
    const token = getToken(ctx.req)
    if (!token) return unauthorized()

    const user = await verify(token, ctx.req)
    if (user === null || user === undefined) return unauthorized()

    ctx.state.user = user
    return next(ctx)
  }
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
    unauthorized = () => new Response("Unauthorized", { status: 401 }),
    forbidden = () => new Response("Forbidden", { status: 403 }),
  } = options

  return async (ctx, next) => {
    if (ctx.state.user === undefined) return unauthorized()
    if (!(await check(ctx.state.user))) return forbidden()
    return next(ctx)
  }
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization")
  if (!header?.startsWith("Bearer ")) return null
  return header.slice("Bearer ".length)
}
