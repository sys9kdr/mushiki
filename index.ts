export type Context<State = {}> = {
  req: Request
  params: Record<string, string>
  state: State
  server: Bun.Server<any>
}

export type Handler<State = {}> = (ctx: Context<State>) => Response | Promise<Response>

export type Next<State = {}> = (ctx?: Context<State>) => Response | Promise<Response>

export type Middleware<State = {}> = (
  ctx: Context<State>,
  next: Next<State>,
) => Response | Promise<Response>

export type Plugin<State = {}> = (app: App<State>) => void

/** Single source of truth: Bun's method union. `ALL_METHODS` below must stay exhaustive. */
export type Method = Bun.Serve.HTTPMethod

export type ErrorHandler = (error: unknown, ctx?: Context<any>) => Response | Promise<Response>

export type FallbackHandler = (req: Request, server: Bun.Server<any>) => Response | Promise<Response>

type RouteHandler = Bun.Serve.Handler<Request, Bun.Server<any>, Response>

export type StaticRouteValue = Response | Bun.BunFile | Bun.HTMLBundle

export type Routes = Record<string, Partial<Record<Method, RouteHandler | StaticRouteValue>>>

export type ServeConfigWithoutWebSocket = {
  // `Record<string, any>` keeps `Bun.serve({ ...app.toBun() })` assignable
  // to Bun's XOR'd `Options` union (which forbids `websocket?: T | undefined`
  // and narrows per-method statics to `Response` only).
  routes: Record<string, any>
  error: (error: unknown) => Response | Promise<Response>
  fetch?: (req: Request, server: Bun.Server<any>) => Response | Promise<Response>
  websocket?: never
}

export type ServeConfigWithWebSocket = {
  routes: Record<string, any>
  error: (error: unknown) => Response | Promise<Response>
  fetch?: (req: Request, server: Bun.Server<any>) => Response | Promise<Response>
  websocket: Bun.WebSocketHandler<any>
}

export type ServeConfig = ServeConfigWithoutWebSocket | ServeConfigWithWebSocket

const ALL_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const satisfies readonly Method[]

// Breaks compile if Bun adds a method we don't register in `all()`.
type _AllMethodsCovered = Exclude<Method, (typeof ALL_METHODS)[number]> extends never ? true : false
const _allMethodsCovered: _AllMethodsCovered = true

type Route<State> = {
  path: string
  methods: Method[]
  middlewares: Middleware<State>[]
  handler: Handler<State> | StaticRouteValue
}

type MiddlewareEntry<State> = {
  scope?: string
  fn: Middleware<State>
}

type RouteArgs<State> = [...Middleware<any>[], Handler<State> | StaticRouteValue]

type LifecycleHook = (server: Bun.Server<any>) => void | Promise<void>
type ShutdownHook = () => void | Promise<void>
type ServeOptions = Omit<
  Parameters<typeof Bun.serve>[0],
  "routes" | "fetch" | "error"
>

const defaultErrorHandler: ErrorHandler = (error, _ctx) => {
  console.error(error)

  if (process.env.NODE_ENV === "production") {
    return Response.json({ error: "Internal server error" }, { status: 500 })
  }

  const message = error instanceof Error ? error.message : String(error)
  const stack = error instanceof Error ? error.stack : undefined

  return Response.json({ error: message, stack }, { status: 500 })
}

export class App<State = {}> {
  private routes: Route<State>[] = []
  private middlewares: MiddlewareEntry<State>[] = []
  private errorHandler: ErrorHandler = defaultErrorHandler
  private fallback?: FallbackHandler
  private wsHandler?: Bun.WebSocketHandler<any>
  private startHooks: LifecycleHook[] = []
  private shutdownHooks: ShutdownHook[] = []

  use(...middlewares: Middleware<any>[]): this
  use(scope: string, ...middlewares: Middleware<any>[]): this
  use(
    scope: string | Middleware<any>,
    ...middlewares: Middleware<any>[]
  ): this {
    if (typeof scope === "string") {
      const normalized = normalizeScope(scope)
      for (const middleware of middlewares) {
        this.middlewares.push({ scope: normalized, fn: middleware })
      }
    } else {
      for (const middleware of [scope, ...middlewares]) {
        this.middlewares.push({ fn: middleware })
      }
    }
    return this
  }

  get(path: string, ...args: RouteArgs<State>): this {
    return this.add(["GET"], path, args)
  }

  post(path: string, ...args: RouteArgs<State>): this {
    return this.add(["POST"], path, args)
  }

  put(path: string, ...args: RouteArgs<State>): this {
    return this.add(["PUT"], path, args)
  }

  patch(path: string, ...args: RouteArgs<State>): this {
    return this.add(["PATCH"], path, args)
  }

  delete(path: string, ...args: RouteArgs<State>): this {
    return this.add(["DELETE"], path, args)
  }

  head(path: string, ...args: RouteArgs<State>): this {
    return this.add(["HEAD"], path, args)
  }

  options(path: string, ...args: RouteArgs<State>): this {
    return this.add(["OPTIONS"], path, args)
  }

  all(path: string, ...args: RouteArgs<State>): this {
    return this.add([...ALL_METHODS], path, args)
  }

  onError(handler: ErrorHandler): this {
    this.errorHandler = handler
    return this
  }

  notFound(handler: FallbackHandler): this {
    this.fallback = handler
    return this
  }

  websocket(handler: Bun.WebSocketHandler<any>): this {
    this.wsHandler = handler
    return this
  }

  /** Alias for `websocket()`. */
  ws(handler: Bun.WebSocketHandler<any>): this {
    return this.websocket(handler)
  }

  plugin(plugin: Plugin<State>): this {
    plugin(this)
    return this
  }

  onStart(hook: LifecycleHook): this {
    this.startHooks.push(hook)
    return this
  }

  onShutdown(hook: ShutdownHook): this {
    this.shutdownHooks.push(hook)
    return this
  }

  async start(options: ServeOptions & { handleSignals?: boolean } = {}): Promise<Bun.Server<any>> {
    const { handleSignals = true, ...serveOptions } = options
    const server = Bun.serve({ ...serveOptions, ...this.toBun() } as Parameters<typeof Bun.serve>[0])

    for (const hook of this.startHooks) {
      await hook(server)
    }

    if (handleSignals) {
      let shuttingDown = false
      const shutdown = async () => {
        if (shuttingDown) return
        shuttingDown = true
        try {
          for (const hook of this.shutdownHooks) {
            await hook()
          }
        } finally {
          await server.stop(true)
        }
      }

      process.once("SIGINT", shutdown)
      process.once("SIGTERM", shutdown)
    }

    return server
  }

  toBun(): ServeConfig {
    const routes: Routes = {}
    const info = new Map<string, { chain: Middleware<State>[]; getValue?: RouteHandler | StaticRouteValue }>()
    const onError = (err: unknown, ctx: Context<State>) => this.errorHandler(err, ctx)

    for (const route of this.routes) {
      let pathInfo = info.get(route.path)
      if (!pathInfo) {
        pathInfo = {
          chain: this.middlewares.filter((entry) => inScope(entry, route.path)).map((entry) => entry.fn),
        }
        info.set(route.path, pathInfo)
      }

      const chain = [...pathInfo.chain, ...route.middlewares]
      const value = toRouteValue(route.handler, chain, onError)
      const entry = (routes[route.path] ??= {})
      for (const method of route.methods) {
        entry[method] = value
        if (method === "GET") pathInfo.getValue = value
      }
    }

    for (const [path, { chain, getValue }] of info) {
      const entry = (routes[path] ??= {})

      if (!entry.HEAD && getValue) {
        entry.HEAD = getValue
      }

      if (!entry.OPTIONS) {
        entry.OPTIONS = compose(() => new Response("Not Found", { status: 404 }), chain, onError)
      }
    }

    const base: ServeConfigWithoutWebSocket = { routes, error: (error) => this.errorHandler(error) }

    if (this.fallback) {
      const chain = this.middlewares
        .filter((entry) => entry.scope === undefined)
        .map((entry) => entry.fn)
      base.fetch = compose((ctx: Context<State>) => this.fallback!(ctx.req, ctx.server), chain, onError)
    }

    if (this.wsHandler) {
      return { ...base, websocket: this.wsHandler }
    }

    return base
  }

  private add(methods: Method[], path: string, args: RouteArgs<State>): this {
    const handler = args.at(-1) as Handler<State> | StaticRouteValue
    const middlewares = args.slice(0, -1) as Middleware<State>[]
    this.routes.push({ path, methods, handler, middlewares })
    return this
  }
}

export function createApp<State = {}>(): App<State> {
  return new App<State>()
}

function compose<State>(
  terminal: Next<State> | Handler<State>,
  chain: Middleware<State>[],
  onError?: (err: unknown, ctx: Context<State>) => Response | Promise<Response>,
): RouteHandler {
  // Invariant: the chain always invokes the terminal with a context
  // (`inner(c ?? ctx)` below), so a Handler is safe where Next is expected.
  let next: Next<State> = terminal as Next<State>

  for (let i = chain.length - 1; i >= 0; i--) {
    const middleware = chain[i]!
    const inner = next
    next = (ctx?) => middleware(ctx!, (c?) => inner(c ?? ctx))
  }

  return (req, server) => {
    const ctx = makeContext<State>(req, server)
    let out: Response | Promise<Response>
    try {
      out = next(ctx)
    } catch (err) {
      return onError ? onError(err, ctx) : Promise.reject(err)
    }
    if (out instanceof Promise) {
      return onError ? out.then(undefined, (err) => onError(err, ctx)) : out
    }
    return out
  }
}

function makeContext<State>(req: Request, server: Bun.Server<any>): Context<State> {
  const params = (req as Request & { params?: Record<string, string> }).params ?? {}
  return { req, params, state: {} as State, server }
}

function toRouteValue<State>(
  handler: Handler<State> | StaticRouteValue,
  chain: Middleware<State>[],
  onError?: (err: unknown, ctx: Context<State>) => Response | Promise<Response>,
): RouteHandler | StaticRouteValue {
  if (typeof handler === "function") return compose(handler, chain, onError)
  // Bun-native fast path: no middleware, Bun serves the value directly
  // (zero-copy files, HTML live reload).
  if (chain.length === 0) return handler
  return compose(staticTerminal(handler), chain, onError)
}

// A static value as a per-request factory, so middleware still runs.
// HTMLBundle can only be served by Bun itself — no factory exists.
function staticTerminal<State>(value: StaticRouteValue): Next<State> {
  if (value instanceof Response) {
    const snapshot = value
    return () => snapshot.clone() as Response
  }

  if (value instanceof Blob) {
    const file = value as Bun.BunFile
    return () => new Response(file)
  }

  throw new Error("Static HTMLBundle routes cannot have middleware; use a function handler instead")
}

function inScope(entry: MiddlewareEntry<any>, path: string): boolean {
  if (entry.scope === undefined) return true
  const scope = entry.scope
  return path === scope || path.startsWith(scope + "/")
}

function normalizeScope(scope: string): string {
  return scope.length > 1 && scope.endsWith("/") ? scope.replace(/\/+$/, "") : scope
}

export { cors } from "./middleware/cors.ts"
export type { CorsOptions, CorsOrigin } from "./middleware/cors.ts"
export { helmet } from "./middleware/helmet.ts"
export type { HelmetOptions } from "./middleware/helmet.ts"
export { health } from "./middleware/health.ts"
export type { HealthOptions } from "./middleware/health.ts"
export { body } from "./middleware/body.ts"
export type { BodyParserOptions, BodyState } from "./middleware/body.ts"
export { logger } from "./middleware/logger.ts"
export type { LogEntry, LoggerOptions, LoggerState } from "./middleware/logger.ts"
export { validate } from "./middleware/validate.ts"
export type {
  OutputOf,
  StandardIssue,
  StandardResult,
  StandardSchemaV1,
  ValidateOptions,
  ValidationSource,
  ValidationState,
} from "./middleware/validate.ts"
export { authenticate, authorize } from "./middleware/auth.ts"
export type { AuthState, AuthenticateOptions, AuthorizeOptions } from "./middleware/auth.ts"
export { cookie, setCookie } from "./middleware/cookie.ts"
export type { CookieState, SetCookieOptions } from "./middleware/cookie.ts"
export { compress } from "./middleware/compress.ts"
export type { CompressOptions } from "./middleware/compress.ts"
export { memoryStore, rateLimit } from "./middleware/rate-limit.ts"
export type {
  RateLimitBucket,
  RateLimitOptions,
  RateLimitStore,
} from "./middleware/rate-limit.ts"
export { timeout } from "./middleware/timeout.ts"
export type { TimeoutState } from "./middleware/timeout.ts"
