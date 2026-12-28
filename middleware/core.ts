import { assertFunction, getFinalizeHook, isSingleNext, markSingleNext } from "./internal.ts"
import { isThenable } from "./thenable.ts"
import { patternMayMatchScope } from "./scope-match.ts"
import type { ChildLogger } from "./logger.ts"

export { isThenable } from "./thenable.ts"
export { assertFunction }


export type Context<State = {}> = {
  req: Request
  params: Record<string, string>
  state: State
  /**
   * Per-request abort signal. Aborts on client disconnect and when a
   * graceful shutdown reaches its drain deadline (or is forced). Middleware
   * such as `timeout()` narrows it for downstream handlers.
   */
  signal: AbortSignal
  /**
   * Matched route pattern (e.g. `"/users/:id"`), or undefined for the
   * fallback/unmatched path. Safe to use as a metrics label; never use the
   * raw request path for labels.
   */
  route?: string
  /**
   * Client IP. Initially the socket address from `server.requestIP(req)`
   * (never a header, so it cannot be spoofed by direct clients);
   * `clientIp({ trustProxy })` middleware may rewrite it by interpreting
   * `X-Forwarded-For`. Undefined when no server/socket is available.
   */
  clientIp?: string
  /** The Bun server handling this request (e.g. for `server.upgrade(req)`). */
  server?: Bun.Server<any>
  /**
   * Request pathname, computed lazily from `req.url` (repeated leading
   * slashes collapsed like Bun's router). Cached per request.
   */
  path: string
  /**
   * Parsed query string, computed lazily from `req.url`. Cached per request
   * as a Web `URLSearchParams`.
   */
  query: URLSearchParams
  /**
   * Request-scoped child logger attached by `logger({ child: true })`.
   * Present only when that option is enabled; `undefined` otherwise. When
   * `logger({ child: true })` is in the middleware chain, this is typed as
   * always present.
   */
  log?: ChildLogger
} & {
  [K in keyof State & (0 extends 1 & State ? never : "log")]: State[K]
}

export type Handler<State = {}> = (ctx: Context<State>) => Response | Promise<Response>

export type Next<State = {}> = (ctx?: Context<State>) => Response | Promise<Response>

export type Middleware<State = {}> = (
  ctx: Context<State>,
  next: Next<State>,
) => Response | Promise<Response>

/** Single source of truth: Bun's method union. `ALL_METHODS` must stay exhaustive. */
export type Method = Bun.Serve.HTTPMethod

/**
 * Receives errors thrown by handlers, middleware, and the fallback, along
 * with the request context when one exists. Errors raised outside a request
 * (routed through Bun's `error` callback) have no context.
 */
export type ErrorHandler<State = {}> = (
  error: unknown,
  ctx?: Context<State>,
) => Response | Promise<Response>

/**
 * Receives the unmatched request and its context (after global and
 * path-scoped middleware have run, with `ctx.state` populated and
 * `ctx.route` undefined). One-argument callbacks remain valid.
 */
export type FallbackHandler<State = {}> = (
  req: Request,
  ctx: Context<State>,
) => Response | Promise<Response>

/** Initial per-request state: a value (shallow-cloned per request) or a factory. */
export type InitialState<State> = State | (() => State)

export type RouteHandler = (
  req: Request,
  server?: Bun.Server<any>,
) => Response | Promise<Response>

export type StaticRouteValue =
  | Response
  | Bun.BunFile
  | Bun.HTMLBundle
  | Bun.Serve.DirectoryRouteOptions

export type Routes = Record<string, Partial<Record<Method, RouteHandler | StaticRouteValue>>>

export type ServeConfigWithoutWebSocket = {
  // `Record<string, any>` keeps `Bun.serve({ ...app.toBun() })` assignable
  // to Bun's XOR'd `Options` union (which forbids `websocket?: T | undefined`
  // and narrows per-method statics to `Response` only).
  routes: Record<string, any>
  error: (error: unknown) => Response | Promise<Response>
  fetch: RouteHandler
  websocket?: never
}

export type ServeConfigWithWebSocket = {
  routes: Record<string, any>
  error: (error: unknown) => Response | Promise<Response>
  fetch: RouteHandler
  websocket: Bun.WebSocketHandler<any>
}

export type ServeConfig = ServeConfigWithoutWebSocket | ServeConfigWithWebSocket

export type FinalizeHandler<State = {}> = (
  ctx: Context<State>,
  response: Response,
) => Response | void | Promise<Response | void>

export const ALL_METHODS = [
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

export type MiddlewareEntry<State> = {
  scope?: string
  fn: Middleware<State>
  /** Positive marker cache; absent/false entries re-check live so later marking still works. */
  singleNext?: boolean
}

export type MiddlewareState<M> = M extends Middleware<infer S> ? S : unknown
export type MergeMiddlewareStates<Ms extends readonly unknown[]> = Ms extends readonly [
  infer Head,
  ...infer Tail,
] ? MiddlewareState<Head> & MergeMiddlewareStates<Tail> : unknown

const emptyObject = () => ({})
export const EMPTY_INITIAL_STATE = emptyObject

/**
 * Resolved initial-state factory. The implicit empty state is recognized by
 * identity so context creation can defer allocating `{}` until `ctx.state`
 * is read, while an explicit `{}` state still runs its own per-request copy.
 */
export type ResolvedInitialState<State> = () => State

export function resolveInitialState<State>(
  initialState?: InitialState<State>,
): ResolvedInitialState<State> {
  if (typeof initialState === "function") {
    return initialState as ResolvedInitialState<State>
  }
  if (initialState === undefined) {
    return EMPTY_INITIAL_STATE as ResolvedInitialState<State>
  }
  const nested = Object.values(initialState as object).some(
    (value) => value && typeof value === "object",
  )
  if (nested) {
    // Nested mutable values must not be shared between requests. Validate
    // cloneability up front so requests never fail with DataCloneError.
    try {
      structuredClone(initialState)
    } catch (error) {
      throw new TypeError(
        "initialState must be structured-cloneable",
        { cause: error },
      )
    }
    return () => structuredClone(initialState) as State
  }
  if (Array.isArray(initialState)) {
    return () => initialState.slice() as State
  }
  // Flat primitive/function state can be copied safely with a shallow spread.
  return () => ({ ...initialState })
}

export function isWebSocketUpgrade(req: Request): boolean {
  return req.headers.get("upgrade")?.toLowerCase() === "websocket"
}

export function assertResponse(response: unknown, who: string, req?: Request): Response {
  // Bun WebSocket upgrade: after server.upgrade(req) the handler returns
  // undefined and Bun owns the socket; that is not a forgotten return.
  if (
    response === undefined &&
    req?.headers.get("upgrade")?.toLowerCase() === "websocket"
  ) {
    return undefined as unknown as Response
  }
  if (!(response instanceof Response)) {
    throw new TypeError(`${who} must return a Response (got ${typeof response})`)
  }
  return response
}

export type ErrorSink<State> = (
  error: unknown,
  ctx?: Context<State>,
) => Response | Promise<Response>

/** A throwing/rejecting (or non-Response-returning) onError falls back to the default handler. */
export function makeErrorHandler<State>(
  handler: ErrorHandler<State>,
  defaultErrorHandler: ErrorHandler<any>,
): ErrorSink<State> {
  return (error, ctx) => {
    try {
      const result = handler(error, ctx)
      if (result instanceof Response) return result
      if (isThenable(result)) {
        return Promise.resolve(result)
          .then((response) => assertResponse(response, "error handler"))
          .catch(defaultErrorHandler)
      }
      return assertResponse(result, "error handler")
    } catch (handlerError) {
      return defaultErrorHandler(handlerError)
    }
  }
}

// --- Shared request context -------------------------------------------------

export const RESOLVED_SIGNAL = Symbol()
export const PATHNAME = Symbol()
const CLIENT_IP_VALUE = Symbol()
const PARAMS_VALUE = Symbol()
const STATE_VALUE = Symbol()

// Own enumerable lazy accessors: reading or spreading a context materializes
// the value, so `{ ...ctx }` keeps `signal` and `clientIp` (unlike prototype
// getters), while contexts that never read/spread them stay allocation-free.
function lazyAccessor(
  slot: symbol,
  init: (ctx: any) => any,
): PropertyDescriptor {
  return {
    enumerable: true,
    configurable: true,
    get(this: any) {
      const value = this[slot]
      if (value !== undefined || slot in this) return value
      return (this[slot] = init(this))
    },
    set(this: any, value: any) {
      this[slot] = value
    },
  }
}

const CONTEXT_ACCESSORS: PropertyDescriptorMap = {
  signal: lazyAccessor(RESOLVED_SIGNAL, (ctx) => ctx.req.signal),
  clientIp: lazyAccessor(
    CLIENT_IP_VALUE,
    (ctx) => {
      let value: string | undefined
      try {
        const address = ctx.server?.requestIP(ctx.req)?.address
        if (typeof address === "string" && address) value = address
      } catch {
        // A server-like object without a working requestIP (tests, adapters)
        // must not break request handling; clientIp stays undefined.
      }
      return value
    },
  ),
  params: lazyAccessor(PARAMS_VALUE, emptyObject),
  state: lazyAccessor(STATE_VALUE, emptyObject),
  path: lazyAccessor(PATHNAME, pathnameOf),
  query: lazyAccessor(Symbol(), (ctx) => new URL(ctx.req.url).searchParams),
}

export class RequestContext<State> {
  declare req: Request
  declare params: Record<string, string>
  declare state: State
  declare route: string | undefined
  declare server: Bun.Server<any> | undefined
  declare signal: AbortSignal
  declare clientIp: string | undefined
  declare path: string
  declare query: URLSearchParams
  declare log?: ChildLogger

  constructor(
    req: Request,
    params: Record<string, string> | null,
    state: State | null,
    server: Bun.Server<any> | undefined,
    route: string | undefined,
  ) {
    this.req = req
    this.route = route
    this.server = server
    if (params !== null) (this as any)[PARAMS_VALUE] = params
    if (state !== null) (this as any)[STATE_VALUE] = state
  }
}

// Prototype accessors are installed once per process instead of defining own
// properties on every request context.
Object.defineProperties(RequestContext.prototype, CONTEXT_ACCESSORS)

// Clone non-empty route params so mutating ctx.params cannot rewrite
// req.params. Empty params (the common exact-route case) are left to the lazy
// accessor, which allocates a fresh object only if ctx.params is read.
export function cloneRouteParams(
  req: Request,
  cloneParams: boolean,
): Record<string, string> | null {
  if (!cloneParams) return null
  const params = (req as Request & { params?: Record<string, string> }).params
  if (!params) return null
  for (const _ in params) return { ...params }
  return null
}

export function makeContext<State>(
  req: Request,
  server: Bun.Server<any> | undefined,
  initialState: ResolvedInitialState<State>,
  cloneParams: boolean,
  route: string | undefined,
): Context<State> {
  return new RequestContext(
    req,
    cloneRouteParams(req, cloneParams),
    initialState === (EMPTY_INITIAL_STATE as unknown as () => State)
      ? null
      : initialState(),
    server,
    route,
  ) as unknown as Context<State>
}

// --- Middleware composition and finalizers ---------------------------------

export type ContextRestorer = (ctx: Context<any>, replacement: Context<any>) => void

// Spreading a RequestContext only copies own fields, so restore lazy
// prototype accessors on replacement contexts without overwriting explicit
// fields supplied by the replacement.
export const restoreReplacedContext: ContextRestorer = (ctx, c) => {
  for (const key in CONTEXT_ACCESSORS) {
    if (key in c) continue
    const value = (ctx as any)[key]
    if (key === "clientIp" && value === undefined) continue
    ;(c as any)[key] = value
  }
  const log = (ctx as any).log
  if (log === undefined) return
  if (!("log" in c)) c.log = log
  const state = c.state
  if (state && typeof state === "object" && !("log" in state)) {
    try {
      state.log = log
    } catch {
      // A frozen replacement state keeps ctx.log as the primary accessor.
    }
  }
}

export type ComposedHandler = (
  req: Request,
  server?: Bun.Server<any>,
  runtime?: unknown,
  epoch?: number,
  onContext?: (ctx: Context<any>) => void,
) => Response | Promise<Response>

/**
 * Link a middleware chain over a terminal handler. Built-in middleware marked
 * single-next skips the per-request double-call guard closure.
 */
export function linkMiddlewareChain<State>(
  terminal: Next<State> | Handler<State>,
  chain: readonly Middleware<State>[],
  restoreContext: ContextRestorer,
): Next<State> {
  // Invariant: the chain always invokes the terminal with a context
  // (`inner(c ?? ctx)` below), so a Handler is safe where Next is expected.
  let next: Next<State> = terminal as Next<State>
  for (let i = chain.length - 1; i >= 0; i--) {
    const middleware = chain[i]!
    const inner = next
    if (isSingleNext(middleware)) {
      next = (ctx) => middleware(ctx!, inner)
      continue
    }
    next = (ctx) => {
      let called = false
      return middleware(ctx!, (c?) => {
        if (called) {
          throw new Error("next() called multiple times in the same middleware")
        }
        called = true
        if (c !== undefined && c !== ctx && c.req === ctx!.req) {
          restoreContext(ctx!, c)
        }
        return inner(c ?? ctx)
      })
    }
  }
  return next
}

export function compose<State>(
  terminal: Next<State> | Handler<State>,
  chain: Middleware<State>[],
  handleError: ErrorSink<State>,
  initialState: ResolvedInitialState<State>,
  cloneParams: boolean,
  route: string | undefined,
  restoreContext: ContextRestorer,
  createContext: (
    req: Request,
    server: Bun.Server<any> | undefined,
    initialState: ResolvedInitialState<State>,
    cloneParams: boolean,
    route: string | undefined,
    runtime?: unknown,
    epoch?: number,
  ) => Context<State> = makeContext,
): RouteHandler {
  const next = linkMiddlewareChain(terminal, chain, restoreContext)
  const composed: ComposedHandler = (req, server, runtime, epoch, onContext) => {
    const ctx = createContext(
      req,
      server,
      initialState,
      cloneParams,
      route,
      runtime,
      epoch,
    )
    onContext?.(ctx)
    try {
      const result = next(ctx)
      if (result instanceof Response) return result
      if (isThenable(result)) {
        return Promise.resolve(result).then(
          (response) => {
            try {
              return assertResponse(response, "handler/middleware", req)
            } catch (error) {
              return handleError(error, ctx)
            }
          },
          (error) => handleError(error, ctx),
        )
      }
      return assertResponse(result, "handler/middleware", req)
    } catch (error) {
      return handleError(error, ctx)
    }
  }
  return composed as RouteHandler
}

export function combineFinalizers<State>(
  base: readonly FinalizeHandler<State>[] | undefined,
  extra: readonly FinalizeHandler<State>[],
): readonly FinalizeHandler<State>[] | undefined {
  if (!extra.length) return base
  if (!base?.length) return extra.length === 1 ? extra : extra.slice()
  return [...base, ...extra]
}

export function makeDrainContext<State>(
  req: Request,
  server: Bun.Server<any> | undefined,
  route: string | undefined,
  initialState?: ResolvedInitialState<State>,
): Context<State> {
  const params = (req as Request & { params?: Record<string, string> }).params
  const drainParams = params ? { ...params } : {}
  return {
    req,
    params: drainParams,
    state: initialState ? initialState() : ({} as State),
    route,
    server,
    signal: req.signal,
  } as unknown as Context<State>
}

// --- Route registration and scope helpers ----------------------------------

export function parseRouteArgs<State>(
  path: string,
  args: any[],
): {
  h: Handler<State> | StaticRouteValue
  m: Middleware<State>[]
  f: FinalizeHandler<State>[]
} {
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new TypeError(`route path must start with "/": ${JSON.stringify(path)}`)
  }
  if (args.length === 0) {
    throw new TypeError(`${path} needs handler`)
  }
  for (let i = 0; i < args.length - 1; i++) {
    assertFunction(args[i], `middleware for route ${path}`)
  }
  const handler = args.at(-1) as Handler<State> | StaticRouteValue
  if (
    typeof handler !== "function" &&
    !(handler instanceof Response || handler instanceof Blob) &&
    (typeof handler !== "object" || handler === null)
  ) {
    throw new TypeError(`${path}: handler must be a function or static route value`)
  }
  if (isDirRoute(handler) && !path.endsWith("/*")) {
    throw new TypeError(`static dir route ${path} must end with "/*"`)
  }
  const middlewares = args.slice(0, -1) as Middleware<State>[]
  const finalizers: FinalizeHandler<State>[] = []
  for (const middleware of middlewares) {
    const hook = getFinalizeHook(middleware)
    if (hook) finalizers.push(hook as FinalizeHandler<State>)
  }
  return { h: handler, m: middlewares, f: finalizers }
}

type PathnameResolver = (ctx: Context<any>) => string

export function pathnameOf(ctx: Context<any>): string {
  const cached = (ctx as Record<symbol, string | undefined>)[PATHNAME]
  if (typeof cached === "string") return cached
  const url = ctx.req.url
  let pathname: string
  try {
    pathname = new URL(url).pathname
  } catch {
    pathname = url
  }
  pathname = pathname.replace(/^\/+/, "/")
  ;(ctx as Record<symbol, string>)[PATHNAME] = pathname
  return pathname
}

export function inScopePath(scope: string, pathname: string, prefix: string): boolean {
  return scope === "/" || pathname === scope || pathname.startsWith(prefix)
}

/**
 * Wrap a path-scoped middleware with a request-path check. Scope is matched
 * against the actual request pathname, not the declared route pattern, so
 * dynamic/wildcard routes (e.g. `/:tenant/admin`, `/*`) cannot bypass
 * `use("/api", auth)` when the request is under `/api`.
 */
function scoped<State>(
  entry: MiddlewareEntry<State>,
  resolvePathname: PathnameResolver,
): Middleware<State> {
  if (entry.scope === undefined || entry.scope === "/") return entry.fn
  const scope = entry.scope
  const prefix = scope + "/"
  const fn = entry.fn
  const wrapper: Middleware<State> = (ctx, next) =>
    inScopePath(scope, resolvePathname(ctx), prefix) ? fn(ctx, next) : next(ctx)
  // Safe to elide the guard only when the wrapped middleware is itself
  // trusted single-next; user middleware keeps the runtime guard.
  const singleNext =
    entry.singleNext || (entry.singleNext = isSingleNext(fn))
  return singleNext ? markSingleNext(wrapper) : wrapper
}

const LITERAL_SEGMENT = /^[A-Za-z0-9_~-]+$/

/**
 * True when every request that can reach `routePath` is guaranteed to be
 * under `scope` (all scope segments are URL-invariant literals matching the
 * same route-pattern segments). Such middleware needs no runtime pathname
 * check or wrapper at all.
 */
function scopeAlwaysMatchesRoute(scope: string, routePath: string): boolean {
  if (scope === "/") return true
  const scopeSegments = scope.split("/").filter(Boolean)
  const routeSegments = routePath.split("/").filter(Boolean)
  if (routeSegments.length < scopeSegments.length) return false
  for (let i = 0; i < scopeSegments.length; i++) {
    const scopeSegment = scopeSegments[i]!
    if (!LITERAL_SEGMENT.test(scopeSegment)) return false
    if (routeSegments[i] !== scopeSegment) return false
  }
  return true
}

export function normalizeScope(scope: string): string {
  if (!scope.startsWith("/")) {
    throw new TypeError(`middleware scope must start with "/"`)
  }
  // "/api/*" and "/api/" both mean the "/api" subtree; "///" means root.
  let normalized = scope.replace(/\/{2,}/g, "/").replace(/\/\*$/, "")
  normalized = normalized.replace(/\/+$/, "")
  return normalized || "/"
}

export function routeMiddlewareChain<State>(
  middlewares: readonly MiddlewareEntry<State>[],
  path: string,
  resolvePathname: PathnameResolver,
): Middleware<State>[] {
  const chain: Middleware<State>[] = []
  for (let i = 0; i < middlewares.length; i++) {
    const entry = middlewares[i]!
    if (entry.scope === undefined) {
      chain.push(entry.fn)
      continue
    }
    if (!patternMayMatchScope(entry.scope, path)) continue
    chain.push(
      scopeAlwaysMatchesRoute(entry.scope, path)
        ? entry.fn
        : scoped(entry, resolvePathname),
    )
  }
  return chain
}

export function fetchMiddlewareChain<State>(
  middlewares: readonly MiddlewareEntry<State>[],
  resolvePathname: PathnameResolver,
): Middleware<State>[] {
  const chain: Middleware<State>[] = []
  for (let i = 0; i < middlewares.length; i++) {
    chain.push(scoped(middlewares[i]!, resolvePathname))
  }
  return chain
}

// --- Static route value helpers --------------------------------------------

const STATIC_RESPONSE_BODIES = new WeakMap<Response, Uint8Array | Blob>()

/**
 * Snapshot a static Response body once so each request gets a fresh Response
 * without `clone()`/tee buffering. Buffered and file-backed bodies resolve
 * synchronously via Bun.peek; a live streaming body cannot be replayed safely
 * and is rejected.
 */
export function staticResponseBody(snapshot: Response): Uint8Array | Blob {
  const cached = STATIC_RESPONSE_BODIES.get(snapshot)
  if (cached !== undefined) return cached
  let body: Uint8Array | Blob
  if (snapshot.body === null) {
    body = new Uint8Array(0)
  } else {
    // Clone so the shared original (which Bun may still serve directly) is
    // not consumed. Buffered/file-backed Responses resolve synchronously.
    const blob = Bun.peek(snapshot.clone().blob())
    if (!(blob instanceof Blob)) {
      throw new Error(
        "Static Response routes with streaming bodies cannot be wrapped by middleware/finalize",
      )
    }
    const buffer = Bun.peek(blob.arrayBuffer())
    body = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : blob
  }
  STATIC_RESPONSE_BODIES.set(snapshot, body)
  return body
}

export function responseWithSnapshotBody(
  snapshot: Response,
  body: Uint8Array | Blob | null,
): Response {
  const response = new Response(body, snapshot)
  // Constructing from a Blob adds its type as content-type; keep the
  // snapshot's original headers exactly.
  if (!snapshot.headers.has("content-type")) response.headers.delete("content-type")
  return response
}

export function freshStaticResponse(snapshot: Response): Response {
  if (snapshot.body === null) return responseWithSnapshotBody(snapshot, null)
  return responseWithSnapshotBody(snapshot, staticResponseBody(snapshot))
}

export function isDirRoute(value: unknown): value is Bun.Serve.DirectoryRouteOptions {
  if (typeof value !== "object" || value === null) return false
  if (value instanceof Response || value instanceof Blob) return false
  return typeof (value as { dir?: unknown }).dir === "string"
}
