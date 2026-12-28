import {
  ALL_METHODS,
  assertFunction,
  assertResponse,
  combineFinalizers,
  compose,
  fetchMiddlewareChain,
  freshStaticResponse,
  EMPTY_INITIAL_STATE,
  inScopePath,
  isDirRoute,
  isThenable,
  isWebSocketUpgrade,
  linkMiddlewareChain,
  makeDrainContext,
  makeErrorHandler,
  normalizeScope,
  parseRouteArgs,
  PATHNAME,
  RequestContext,
  RESOLVED_SIGNAL,
  resolveInitialState,
  responseWithSnapshotBody,
  routeMiddlewareChain,
  staticResponseBody,
  type ComposedHandler,
  type Context,
  type ContextRestorer,
  type ErrorHandler,
  type ErrorSink,
  type FallbackHandler,
  type FinalizeHandler,
  type Handler,
  type InitialState,
  type Method,
  type Middleware,
  type MiddlewareEntry,
  type MiddlewareState,
  type MergeMiddlewareStates,
  type Next,
  type ResolvedInitialState,
  type RouteHandler,
  type Routes,
  type ServeConfig,
  type ServeConfigWithoutWebSocket,
  type ServeConfigWithWebSocket,
  type StaticRouteValue,
} from "./middleware/core.ts"
export type {
  Context,
  ErrorHandler,
  FallbackHandler,
  FinalizeHandler,
  Handler,
  InitialState,
  Method,
  Middleware,
  Next,
  RouteHandler,
  Routes,
  ServeConfig,
  ServeConfigWithoutWebSocket,
  ServeConfigWithWebSocket,
  StaticRouteValue,
} from "./middleware/core.ts"
import {
  combineRoutePrefixes,
  expandRoutePaths,
  expandRouteRedirectPaths,
  getFinalizeHook,
  isAllowDuringDrain,
  joinRoutePath,
  joinScopePrefix,
  normalizeRoutePrefix,
} from "./middleware/internal.ts"
import {
  getStaticDirHandler,
  HTTP_ERROR_RESPONSE,
  LIFECYCLE_EPOCH,
  LIFECYCLE_RUNTIME,
  STATIC_DIR_HANDLER,
  type StaticDirHandler,
} from "./middleware/symbols.ts"
import {
  DEFAULT_ERROR_HEADERS,
  escapeJson,
} from "./middleware/error-envelope.ts"
import {
  cancelScope,
  failRouteRequest,
  finishRouteResponse,
  finishRouteResponseSync,
  runAppFinalizers,
  signalForContext,
  type LifecycleRuntime,
  type RequestScope,
  type WaitUntilErrorHandler,
} from "./middleware/lifecycle.ts"
import {
  prepareHeaderPatch,
  withPreparedHeaders,
  type HeaderPatch,
} from "./middleware/headers.ts"
import {
  CronScheduler,
  type CronErrorHandler,
  type CronHandler,
  type CronOptions,
  type CronSchedule,
} from "./middleware/cron.ts"
import {
  currentInspectionRevision,
  inspectRoutes,
  pluginRouteMetaSavepoint,
  setRouteMeta,
  type CanonicalResponseStatusKey,
  type RouteInspection,
  type RouteMeta,
} from "./middleware/route-meta.ts"
import {
  PLUGIN_SAVEPOINT,
  PluginRegistry,
  type DuplicatePluginOption,
  type Plugin,
} from "./middleware/plugin.ts"
import type {
  ClientMethod,
  ClientRoutes,
  HandlerResponseBody,
  PathParams,
} from "./middleware/client.ts"

export type ResponseHeadersPatch<State = {}> =
  | HeaderPatch
  | ((
      ctx: Context<State>,
      response: Response,
    ) => HeaderPatch | Promise<HeaderPatch>)

export type TrailingSlashMode = "strict" | "ignore" | "redirect"

/** Raw Fetch-style handler accepted by `mount(prefix, handler)`. */
export type FetchHandler = (
  req: Request,
) => Response | Promise<Response>

/** Handler or Fetch-like object (`{ fetch(req) }`) accepted by `mount()`. */
export type MountHandler = FetchHandler | { fetch: FetchHandler }

type RouteMethodInput = Method | Lowercase<Method>
type ClientMethodFromInput<M> = Lowercase<Extract<M, string>> extends ClientMethod
  ? Lowercase<Extract<M, string>>
  : never
type ClientMethodsFromInput<M> = M extends readonly unknown[]
  ? ClientMethodFromInput<M[number]>
  : ClientMethodFromInput<M>

/** A duplicate explicit route detected at registration time. */
export type DuplicateRouteDiagnostic = {
  type: "duplicate_route"
  /** Concrete (expanded) route path, including trailing-slash variants. */
  path: string
  methods: Method[]
  /** Route path as declared, after group/basePath/mount prefixes. */
  declaredPath: string
  /** Earlier declaration path(s) overwritten by this registration. */
  previousDeclaredPaths: string[]
  message: string
}

export type DuplicateRouteOption =
  | "warn"
  | "error"
  | "ignore"
  | ((diagnostic: DuplicateRouteDiagnostic) => void)

/** Application-level options accepted by `createApp()`. */
export type AppOptions<State = {}, Base extends string = string> = {
  /**
   * `"strict"` (default) keeps `/x` and `/x/` distinct; `"ignore"` matches
   * both; `"redirect"` matches both and 308-redirects non-canonical slash
   * variants to the declared route path.
   */
  trailingSlash?: TrailingSlashMode
  /** Alias for `trailingSlash`: `true` = strict, `false` = ignore. */
  strict?: boolean
  /** Base path applied to subsequently registered routes/middleware/groups. */
  basePath?: Base
  /** Duplicate-route handling; defaults to `"warn"`. Later registrations win. */
  duplicateRoutes?: DuplicateRouteOption
  /** Alias for `duplicateRoutes`. */
  onDuplicateRoute?: DuplicateRouteOption
  /**
   * Duplicate handling for plugins defined with an explicit id via
   * `definePlugin()`. Defaults to `"skip"` (idempotent registration).
   */
  duplicatePlugins?: DuplicatePluginOption
  /** Initial state when using the options-object form of `createApp()`. */
  initialState?: InitialState<State>
}

/** Message payload delivered to a WebSocket route's `message` handler. */
export type WsMessage = Parameters<Bun.WebSocketHandler<any>["message"]>[1]
/** Payload delivered to a WebSocket route's `ping`/`pong` handlers. */
export type WsPingData = Parameters<NonNullable<Bun.WebSocketHandler<any>["ping"]>>[1]

/**
 * Per-connection `ws.data` for a WebSocket route: the HTTP upgrade context
 * (request, decoded params, middleware state, route, signal, clientIp, server)
 * plus the value initialized by the route's `data` option.
 */
export type WsData<State = {}, Data = undefined> = Context<State> & {
  /** Matched route pattern (e.g. `"/chat/:room"`). */
  route: string
  /** Per-connection value from the route's `data` factory/value. */
  data: Data
}

/** Bun server socket whose `data` is the typed route connection context. */
export type WsSocket<State = {}, Data = undefined> = Bun.ServerWebSocket<
  WsData<State, Data>
>

/**
 * Per-path WebSocket handlers. The upgrade handshake is an HTTP GET route, so
 * global, scoped, and route-level middleware run first and may reject the
 * request with a normal `Response` (e.g. `401`). On success the connection's
 * `ws.data` carries the upgrade context and the initialized `data` value.
 */
export type WsHandlers<State = {}, Data = undefined> = {
  /**
   * Per-connection data. Pass a factory `(ctx) => data` to derive it from the
   * upgrade request's params/state/headers, or a plain value to share it.
   */
  data?: Data | ((ctx: Context<State>) => Data)
  open?: (ws: WsSocket<State, Data>) => void | Promise<void>
  message?: (ws: WsSocket<State, Data>, message: WsMessage) => void | Promise<void>
  close?: (
    ws: WsSocket<State, Data>,
    code: number,
    reason: string,
  ) => void | Promise<void>
  drain?: (ws: WsSocket<State, Data>) => void | Promise<void>
  ping?: (ws: WsSocket<State, Data>, data: WsPingData) => void | Promise<void>
  pong?: (ws: WsSocket<State, Data>, data: WsPingData) => void | Promise<void>
  /**
   * Called when any of this route's callbacks throws or rejects (including
   * async rejections). Failures are isolated so a bad handler cannot crash
   * the server; without this hook they are logged with `console.error`.
   */
  error?: (error: unknown, ws: WsSocket<State, Data>) => void | Promise<void>
}

export type LifecycleHook = (server: Bun.Server<any>) => void | Promise<void>
export type ShutdownHook = () => void | Promise<void>

export type ShutdownOptions = {
  /** How long to wait for in-flight requests before aborting/force-closing. Default 10000ms. */
  drainTimeoutMs?: number
  /** Per-hook timeout; a timed-out hook is isolated like a throwing one. Default 10000ms. */
  hookTimeoutMs?: number
  /** Bound on draining waitUntil work during shutdown. Default 5000ms. */
  waitUntilTimeoutMs?: number
  /** Skip draining and force-close immediately. */
  force?: boolean
}

const DEFAULT_DRAIN_TIMEOUT_MS = 10_000
const DEFAULT_HOOK_TIMEOUT_MS = 10_000
const DEFAULT_WAIT_UNTIL_TIMEOUT_MS = 5_000

function shutdownReason(message: string): unknown {
  return typeof DOMException === "function"
    ? new DOMException(message, "AbortError")
    : new Error(message)
}

function drainResponse(): Response {
  return new Response("Service Unavailable", {
    status: 503,
    headers: { "cache-control": "no-store", connection: "close" },
  })
}

/** `Bun.serve()` options Mushiki does not own; `routes`/`fetch`/`error` come from `toBun()`. */
export type ServeOptions = Omit<
  Parameters<typeof Bun.serve>[0],
  "routes" | "fetch" | "error"
>

// Deterministic Allow header ordering for 405 responses (GET/HEAD paired,
// OPTIONS last), independent of route registration order.
const ALLOW_METHOD_ORDER = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const satisfies readonly Method[]

type ExpandedRouteEntry = {
  path: string
  meta: RoutePatternMeta
  redirectTo?: string
}

type Route<State> = {
  path: string
  methods: Method[]
  middlewares: Middleware<State>[]
  finalizers: FinalizeHandler<State>[]
  handler: Handler<State> | StaticRouteValue
  wsHandlers?: WsHandlers<State, any>
  /** Expanded concrete paths + parsed pattern metadata cached at registration. */
  expanded: ExpandedRouteEntry[]
  /** Positive ALLOW_DURING_DRAIN cache; absent re-checks live at chain build. */
  allowDuringDrain?: boolean
}

type FinalizerEntry<State> = {
  handler: FinalizeHandler<State>
  /** Normalized scope for middleware finalizer hooks; undefined = app-wide. */
  scope?: string
}

const PRODUCTION_INTERNAL_ERROR_BODY =
  '{"error":{"code":"internal_error","message":"Internal server error"}}'

function internalErrorResponse(message: string, stack?: string): Response {
  const error =
    stack === undefined
      ? { code: "internal_error", message }
      : { code: "internal_error", message, stack }
  const body = escapeJson(JSON.stringify({ error }))
  return new Response(body, { status: 500, headers: DEFAULT_ERROR_HEADERS })
}

const defaultErrorHandler: ErrorHandler<any> = (error, _ctx) => {
  if (error !== null && typeof error === "object") {
    const respond = (error as Record<symbol, unknown>)[HTTP_ERROR_RESPONSE]
    if (typeof respond === "function") {
      return respond.call(error) as Response | Promise<Response>
    }
  }

  console.error(error)

  if (process.env.NODE_ENV === "production") {
    return new Response(PRODUCTION_INTERNAL_ERROR_BODY, {
      status: 500,
      headers: DEFAULT_ERROR_HEADERS,
    })
  }

  const message = error instanceof Error ? error.message : String(error)
  const stack = error instanceof Error ? error.stack : undefined
  return internalErrorResponse(message, stack)
}

type CollapseBasePathSlashes<P extends string> = P extends `${infer Head}//${infer Tail}`
  ? CollapseBasePathSlashes<`${Head}/${Tail}`>
  : P

type StripTrailingBasePathSlash<P extends string> = P extends "/"
  ? ""
  : P extends `${infer Rest}/`
    ? StripTrailingBasePathSlash<Rest>
    : P

type NormalizeBasePath<P extends string> = string extends P
  ? P
  : StripTrailingBasePathSlash<CollapseBasePathSlashes<P>>

type NormalizeAppBase<P extends string> = string extends P ? "" : NormalizeBasePath<P>

type JoinRoutePath<Base extends string, P extends string> = NormalizeBasePath<Base> extends ""
  ? P extends `/${string}`
    ? P
    : `/${P}`
  : NormalizeBasePath<Base> extends infer Normalized extends string
    ? P extends "/"
      ? Normalized
      : P extends `/${string}`
        ? `${Normalized}${P}`
        : `${Normalized}/${P}`
    : never

type RoutePathEntry<RouteMap extends ClientRoutes, P extends string> = P extends keyof RouteMap
  ? RouteMap[P]
  : {}

type RoutePathMeta<RouteMap extends ClientRoutes, P extends string> = "meta" extends keyof RoutePathEntry<
  RouteMap,
  P
>
  ? NonNullable<RoutePathEntry<RouteMap, P>["meta"]>
  : never

type CanonicalizeResponseMap<R> = {
  [K in keyof R as CanonicalResponseStatusKey<K>]: R[K]
}

type MergeResponseMaps<A, B> = Omit<
  CanonicalizeResponseMap<A>,
  keyof CanonicalizeResponseMap<B>
> &
  CanonicalizeResponseMap<B>

type CanonicalizeRouteMeta<M> = M extends object
  ? "responses" extends keyof M
    ? Omit<M, "responses"> & {
        responses: CanonicalizeResponseMap<NonNullable<M["responses"]>>
      }
    : M
  : M

type MergeRouteMetaTypes<A, B> = [A] extends [never]
  ? CanonicalizeRouteMeta<B>
  : A extends object
    ? B extends object
      ? Omit<A, keyof B | "responses"> &
          Omit<B, "responses"> &
          ("responses" extends keyof B
            ? {
                responses: "responses" extends keyof A
                  ? MergeResponseMaps<NonNullable<A["responses"]>, NonNullable<B["responses"]>>
                  : CanonicalizeResponseMap<NonNullable<B["responses"]>>
              }
            : "responses" extends keyof A
              ? { responses: CanonicalizeResponseMap<NonNullable<A["responses"]>> }
              : {})
      : CanonicalizeRouteMeta<B>
    : CanonicalizeRouteMeta<B>

type MiddlewareResponseSchema<M> = M extends {
  readonly __mushikiResponseSchema?: infer R
}
  ? [NonNullable<R>] extends [never]
    ? never
    : NonNullable<R>
  : never

type MiddlewaresResponseSchema<Ms extends readonly unknown[]> = Ms extends readonly [
  ...infer Rest,
  infer Last,
]
  ? [MiddlewareResponseSchema<Last>] extends [never]
    ? Rest extends readonly unknown[]
      ? MiddlewaresResponseSchema<Rest>
      : never
    : MiddlewareResponseSchema<Last>
  : never

type HandlerReturn<H> = H extends (...args: any[]) => infer R ? Awaited<R> : H

type ResponseBodyField<H> = [HandlerResponseBody<H>] extends [never]
  ? {}
  : [unknown] extends [HandlerResponseBody<H>]
    ? {}
    : { responseBody: HandlerResponseBody<H> }

type RouteSpecEntry<
  FullPath extends string,
  H,
  ResponseSchema,
  RouteState,
  ExistingMeta,
> = {
  pathParams: PathParams<FullPath>
  handler: HandlerReturn<H>
  state: RouteState
} & ([ResponseSchema] extends [never] ? {} : { response: ResponseSchema }) &
  ResponseBodyField<H> &
  ([ExistingMeta] extends [never] ? {} : { meta: ExistingMeta })

type AddRouteAt<
  RouteMap extends ClientRoutes,
  FullPath extends string,
  MethodKey extends ClientMethod,
  H,
  ResponseSchema,
  RouteState,
> = RouteMap & {
  [K in FullPath]: {
    [MK in MethodKey]: RouteSpecEntry<
      K,
      H,
      ResponseSchema,
      RouteState,
      RoutePathMeta<RouteMap, FullPath>
    >
  }
}

type AddRoute<
  RouteMap extends ClientRoutes,
  Base extends string,
  P extends string,
  MethodKey extends ClientMethod,
  H,
  ResponseSchema,
  RouteState,
> = string extends P
  ? RouteMap
  : string extends Base
    ? RouteMap
    : AddRouteAt<
        RouteMap,
        JoinRoutePath<Base, P>,
        MethodKey,
        H,
        ResponseSchema,
        RouteState
      >

type ExistingRouteMethods<RouteMap extends ClientRoutes, P extends string> = Extract<
  keyof RoutePathEntry<RouteMap, P>,
  ClientMethod
>

type MergeRouteSpecMeta<Spec, NewMeta> = "meta" extends keyof Spec
  ? Spec & { meta: MergeRouteMetaTypes<NonNullable<Spec["meta"]>, NewMeta> }
  : Spec & { meta: NewMeta }

type RoutePathWs<RouteMap extends ClientRoutes, P extends string> = "ws" extends keyof RoutePathEntry<
  RouteMap,
  P
>
  ? NonNullable<RoutePathEntry<RouteMap, P>["ws"]>
  : never

type AddPathMeta<
  RouteMap extends ClientRoutes,
  P extends string,
  M extends RouteMeta,
> = string extends P
  ? RouteMap
  : Omit<RouteMap, P> & {
      [K in P]: {
        meta: MergeRouteMetaTypes<RoutePathMeta<RouteMap, P>, M>
      } & {
        [MK in ExistingRouteMethods<RouteMap, P>]: MergeRouteSpecMeta<
          NonNullable<RoutePathEntry<RouteMap, P>[MK]>,
          M
        >
      } & ([RoutePathWs<RouteMap, P>] extends [never]
          ? {}
          : { ws: MergeRouteSpecMeta<RoutePathWs<RouteMap, P>, M> })
    }

type WsRouteSpecEntry<
  FullPath extends string,
  Handler,
  Data,
  RouteState,
  ExistingMeta,
> = {
  pathParams: PathParams<FullPath>
  handler: Handler
  data: Data
  state: RouteState
} & ([ExistingMeta] extends [never] ? {} : { meta: ExistingMeta })

type AddWsRouteAt<
  RouteMap extends ClientRoutes,
  FullPath extends string,
  Handler,
  Data,
  RouteState,
> = RouteMap & {
  [K in FullPath]: {
    ws: WsRouteSpecEntry<
      K,
      Handler,
      Data,
      RouteState,
      RoutePathMeta<RouteMap, FullPath>
    >
  }
}

type AddWsRoute<
  RouteMap extends ClientRoutes,
  Base extends string,
  P extends string,
  Handler,
  Data,
  RouteState,
> = string extends P
  ? RouteMap
  : string extends Base
    ? RouteMap
    : AddWsRouteAt<
        RouteMap,
        JoinRoutePath<Base, P>,
        Handler,
        Data,
        RouteState
      >

type PrefixRouteMap<Prefix extends string, RouteMap extends ClientRoutes> = string extends Prefix
  ? RouteMap
  : {
      [K in keyof RouteMap as K extends string ? JoinRoutePath<Prefix, K> : K]: RouteMap[K]
    }

type UnionToIntersection<U> = (
  U extends unknown ? (value: U) => void : never
) extends (value: infer I) => void
  ? I
  : never

type FragmentRouteMap<F> = F extends App<any, infer Routes extends ClientRoutes, any>
  ? Routes
  : {}

/**
 * Merge route maps from an array/tuple of route apps returned by a
 * `group`/`plugin`/`defineRoutes` callback. Non-app entries contribute
 * nothing, so returning arbitrary values cannot widen the phantom map.
 */
type MergeRouteFragments<F extends readonly unknown[]> = [F[number]] extends [never]
  ? {}
  : UnionToIntersection<FragmentRouteMap<F[number]>> extends infer M
    ? M extends ClientRoutes
      ? M
      : {}
    : {}

type DefinedRoutesApp<State, Base extends string, R> = [R] extends [
  App<any, infer Routes extends ClientRoutes, any>,
]
  ? App<State, Routes, Base>
  : [R] extends [readonly unknown[]]
    ? [keyof MergeRouteFragments<R>] extends [never]
      ? App<State, {}, Base>
      : App<State, MergeRouteFragments<R>, Base>
    : App<State, {}, Base>

type RouteApp<
  State,
  RouteMap extends ClientRoutes,
  Base extends string,
  P extends string,
  MethodKey extends ClientMethod,
  H,
  ResponseSchema,
  RouteState,
> = App<
  State,
  AddRoute<RouteMap, Base, P, MethodKey, H, ResponseSchema, RouteState>,
  Base
>

type WsRouteApp<
  State,
  RouteMap extends ClientRoutes,
  Base extends string,
  P extends string,
  Handler,
  Data,
  RouteState,
> = App<State, AddWsRoute<RouteMap, Base, P, Handler, Data, RouteState>, Base>

/** Extracts the application state type from an `App` type. */
export type StateOf<T> = T extends { readonly __mushikiState?: infer S } ? S : never

function mountedRequestInit(req: Request): RequestInit {
  const init: RequestInit = {
    method: req.method,
    headers: req.headers,
    redirect: req.redirect,
    signal: req.signal,
  }
  if (req.body !== null && req.method !== "GET" && req.method !== "HEAD") {
    init.body = req.body
  }
  return init
}

/** Build the request adapter for `mount()` specialized for root vs prefix. */
function makeMountedHandler<State>(
  mountPrefix: string,
  handler: FetchHandler,
): Handler<State> {
  if (mountPrefix === "") {
    return (ctx) => {
      const req = ctx.req
      return handler(new Request(req.url, mountedRequestInit(req)))
    }
  }
  return (ctx) => {
    const req = ctx.req
    const pathname = rootPathnameOf(ctx)
    let rest =
      pathname === mountPrefix
        ? "/"
        : pathname.startsWith(mountPrefix + "/")
          ? pathname.slice(mountPrefix.length)
          : "/"
    if (!rest.startsWith("/")) rest = "/" + rest
    const parsed = new URL(req.url)
    parsed.pathname = rest
    return handler(new Request(parsed.href, mountedRequestInit(req)))
  }
}

type RouteMapBivariant<RouteMap extends ClientRoutes> = {
  bivarianceHack(route: RouteMap): void
}["bivarianceHack"]

export class App<State = {}, RouteMap extends ClientRoutes = {}, Base extends string = ""> {
  declare readonly __mushikiState?: State
  declare readonly __mushikiRoutes?: RouteMapBivariant<RouteMap>

  private routes: Route<State>[] = []
  private middlewares: MiddlewareEntry<State>[] = []
  private responseFinalizers: FinalizerEntry<State>[] = []
  private errorHandler: ErrorHandler<State> = defaultErrorHandler
  private fallback?: FallbackHandler<State>
  private wsHandler?: Bun.WebSocketHandler<any>
  private startHooks: LifecycleHook[] = []
  private shutdownHooks: ShutdownHook[] = []
  private readonly cronScheduler = new CronScheduler()
  private readonly initialState: ResolvedInitialState<State>
  private server?: Bun.Server<any>
  private stoppingServer?: Bun.Server<any>
  private shutdownPromise?: Promise<boolean>
  private drainingState = false
  private rejectingRequests = false
  private shutdownController = new AbortController()
  private activeScopes = new Set<RequestScope>()
  private activeRequests = 0
  private requestEpoch = 0
  private drainWaiters: Array<() => void> = []
  private waitUntilPending = new Set<Promise<unknown>>()
  private waitUntilErrorHandler?: WaitUntilErrorHandler
  private forceRequested = false
  private requestPlan?: {
    routes: Routes
    fetch: RouteHandler
    matcher: RequestMatcher
    needsPathname: boolean
  }
  private readonly trailingSlashMode: TrailingSlashMode
  private readonly duplicateRouteMode: DuplicateRouteOption
  private readonly pluginRegistry: PluginRegistry
  private duplicateRouteDiagnostics: DuplicateRouteDiagnostic[] = []
  private routeMethodIndex = new Map<string, Map<Method, string>>()
  private routePatterns = new Map<string, RoutePatternMeta>()
  private basePathPrefix = ""
  private groupPrefix = ""
  private readonly lifecycle: LifecycleRuntime = {
    draining: () => this.drainingState,
    rejecting: () => this.rejectingRequests,
    shutdownSignal: () => this.shutdownController.signal,
    beginRequest: () => {
      this.activeRequests++
      return this.requestEpoch
    },
    endRequest: (epoch) => {
      if (epoch !== this.requestEpoch) return
      if (this.activeRequests > 0) this.activeRequests--
      if (this.activeRequests === 0 && this.drainWaiters.length > 0) {
        this.wakeDrainWaiters()
      }
    },
    addScope: (scope) => {
      this.activeScopes.add(scope)
    },
    removeScope: (scope) => {
      this.activeScopes.delete(scope)
      this.lifecycle.endRequest(scope.epoch)
    },
    trackWaitUntil: (promise) => {
      this.waitUntilPending.add(promise)
      promise.then(() => {
        this.waitUntilPending.delete(promise)
      })
    },
    reportWaitUntilError: (error, ctx) => {
      this.reportWaitUntilError(error, ctx)
    },
  }
  private readonly signalShutdown = () => {
    if (this.shutdownPromise) {
      this.forceShutdown()
      return
    }
    void this.shutdown().then((ok) => process.exit(ok ? 0 : 1))
  }

  /** True from the synchronous start of graceful shutdown until restart. */
  get draining(): boolean {
    return this.drainingState
  }

  private wakeDrainWaiters(): void {
    if (this.drainWaiters.length === 0) return
    const waiters = this.drainWaiters
    this.drainWaiters = []
    for (const waiter of waiters) waiter()
  }

  private abortActiveScopes(reason: unknown): void {
    for (const scope of [...this.activeScopes]) {
      cancelScope(scope, reason)
    }
  }

  private forceShutdown(): void {
    this.forceRequested = true
    const reason = shutdownReason("shutdown forced")
    if (!this.shutdownController.signal.aborted) {
      this.shutdownController.abort(reason)
    }
    this.abortActiveScopes(reason)
    this.stoppingServer?.stop(true)
    this.wakeDrainWaiters()
  }

  private reportWaitUntilError(error: unknown, ctx: Context<any>): void {
    const handler = this.waitUntilErrorHandler
    if (!handler) {
      console.error("waitUntil failed", error)
      return
    }
    try {
      const result = handler(error, ctx)
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        Promise.resolve(result).catch((handlerError) => {
          console.error("waitUntil error handler failed", handlerError)
        })
      }
    } catch (handlerError) {
      console.error("waitUntil error handler failed", handlerError)
    }
  }

  onWaitUntilError(handler: WaitUntilErrorHandler): this {
    assertFunction(handler, "waitUntil error handler")
    this.waitUntilErrorHandler = handler
    return this
  }

  /**
   * Await all pending waitUntil work. Useful in tests; shutdown uses a
   * bounded version so background work cannot block exit forever.
   */
  async drainWaitUntil(options: { timeoutMs?: number } = {}): Promise<void> {
    const timeoutMs = options.timeoutMs
    const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined
    while (this.waitUntilPending.size > 0) {
      const pending = [...this.waitUntilPending]
      if (deadline === undefined) {
        await Promise.all(pending)
        continue
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return
      const completed = await waitAtMost(Promise.all(pending).then(() => true), remaining)
      if (!completed) return
    }
  }

  constructor(initialState?: InitialState<State>, options?: AppOptions<State>) {
    this.trailingSlashMode = resolveTrailingSlashMode(options)
    const duplicateOption = options?.duplicateRoutes ?? options?.onDuplicateRoute ?? "warn"
    if (
      duplicateOption !== "warn" &&
      duplicateOption !== "error" &&
      duplicateOption !== "ignore" &&
      typeof duplicateOption !== "function"
    ) {
      throw new TypeError(
        `duplicateRoutes must be "warn", "error", "ignore", or a callback (got ${typeof duplicateOption})`,
      )
    }
    this.duplicateRouteMode = duplicateOption
    this.pluginRegistry = new PluginRegistry(options?.duplicatePlugins)
    if (options?.basePath !== undefined) {
      this.basePathPrefix = normalizeRoutePrefix(options.basePath, "basePath")
    }
    this.initialState = resolveInitialState(initialState)
  }

  use(...middlewares: [Middleware<State>, ...Middleware<State>[]]): this
  use<Ms extends readonly [Middleware<any>, ...Middleware<any>[]]>(
    ...middlewares: Ms
  ): App<State & MergeMiddlewareStates<Ms>, RouteMap, Base>
  use(
    scope: string,
    ...middlewares: [Middleware<any>, ...Middleware<any>[]]
  ): this
  use(scope: any, ...middlewares: any[]): any {
    this.requestPlan = undefined
    if (typeof scope === "string") {
      if (middlewares.length === 0) {
        throw new TypeError(`app.use("${scope}") requires at least one middleware`)
      }
      const normalized = joinScopePrefix(
        this.effectivePrefix(),
        normalizeScope(scope),
      )
      for (const middleware of middlewares) {
        assertFunction(middleware, "middleware")
        this.middlewares.push({ scope: normalized, fn: middleware })
        this.attachMiddlewareFinalizer(middleware, normalized)
      }
    } else {
      const all = [scope, ...middlewares]
      const groupScope =
        this.groupPrefix !== "" ? this.effectivePrefix() : undefined
      for (const middleware of all) {
        assertFunction(middleware, "middleware")
        this.middlewares.push(
          groupScope === undefined
            ? { fn: middleware }
            : { scope: groupScope, fn: middleware },
        )
        this.attachMiddlewareFinalizer(middleware, groupScope)
      }
    }
    return this
  }

  private effectivePrefix(): string {
    return combineRoutePrefixes(this.basePathPrefix, this.groupPrefix)
  }

  /**
   * Set the base path for subsequently registered routes, scopes, groups, and
   * mounts. Prefixes are normalized (collapsed slashes, no trailing slash);
   * "/" clears the base path.
   */
  basePath<const Prefix extends string>(
    prefix: Prefix,
  ): App<State, RouteMap, NormalizeAppBase<Prefix>>
  basePath(prefix: string): any {
    this.basePathPrefix = normalizeRoutePrefix(prefix, "basePath")
    this.requestPlan = undefined
    return this
  }

  /**
   * Register routes, scoped middleware, nested groups, and plugins under a
   * path prefix. Registrations are flattened into full paths at definition
   * time; the callback runs synchronously with the prefix active. Return the
   * chained group app or an array/tuple of chained route/group apps from the
   * callback to widen the phantom route map; void callbacks cannot be
   * observed at the type level and keep the current map.
   */
  group<const Prefix extends string, const R>(
    prefix: Prefix,
    register: (group: App<State, {}, JoinRoutePath<Base, Prefix>>) => R,
  ): [R] extends [App<any, infer GroupRoutes extends ClientRoutes, any>]
    ? App<State, RouteMap & GroupRoutes, Base>
    : [R] extends [readonly unknown[]]
      ? [keyof MergeRouteFragments<R>] extends [never]
        ? this
        : App<State, RouteMap & MergeRouteFragments<R>, Base>
      : this
  group(prefix: string, register: (group: any) => any): any {
    assertFunction(register, "group callback")
    const normalized = normalizeRoutePrefix(prefix, "group prefix")
    const previous = this.groupPrefix
    this.groupPrefix = combineRoutePrefixes(previous, normalized)
    try {
      const result: unknown = register(this)
      if (isThenable(result)) {
        throw new TypeError(
          "group callbacks must be synchronous; an async callback's registrations would race toBun()/start()",
        )
      }
    } finally {
      this.groupPrefix = previous
    }
    this.requestPlan = undefined
    return this
  }

  /**
   * Flatten another App's routes, scoped middleware, and response finalizers
   * under a mount prefix. Parent-level global middleware, notFound, onError,
   * and trailing-slash mode apply to the mounted routes.
   */
  route<const Prefix extends string, SubRoutes extends ClientRoutes>(
    prefix: Prefix,
    subApp: App<any, SubRoutes, any>,
  ): App<State, RouteMap & PrefixRouteMap<JoinRoutePath<Base, Prefix>, SubRoutes>, Base>
  route(prefix: string, subApp: App<any>): any {
    if (!(subApp instanceof App)) {
      throw new TypeError("app.route()/mount() requires an App instance")
    }
    if (subApp === this) {
      throw new TypeError("cannot mount an app onto itself")
    }
    const normalized = normalizeRoutePrefix(prefix, "mount prefix")
    const mountPrefix = combineRoutePrefixes(this.effectivePrefix(), normalized)
    this.requestPlan = undefined

    for (const entry of subApp.middlewares) {
      const subScope =
        entry.scope === undefined || entry.scope === "/" ? "" : entry.scope
      const scope = combineRoutePrefixes(mountPrefix, subScope)
      this.middlewares.push(scope === "" ? { fn: entry.fn } : { scope, fn: entry.fn })
    }
    for (const entry of subApp.responseFinalizers) {
      const subScope = entry.scope === undefined || entry.scope === "/" ? "" : entry.scope
      const scope = combineRoutePrefixes(mountPrefix, subScope)
      this.responseFinalizers.push(
        scope === "" ? { handler: entry.handler } : { handler: entry.handler, scope },
      )
    }
    for (const route of subApp.routes) {
      this.registerRoute(
        route.methods.slice(),
        joinRoutePath(mountPrefix, route.path),
        route.handler,
        route.middlewares.slice(),
        route.finalizers.slice(),
        route.wsHandlers,
      )
    }
    return this
  }

  /**
   * Alias for `route()`, or mount an arbitrary Fetch-style handler
   * (`(req) => Response | Promise<Response>` or `{ fetch(req) }`) under a
   * prefix. The request URL path has the prefix stripped while query/hash,
   * method, headers, signal, and streaming body are preserved without
   * buffering. WebSocket upgrades are not supported through mounted fetch
   * handlers; register `ws()`/`websocket()` routes directly.
   */
  mount<const Prefix extends string, SubRoutes extends ClientRoutes>(
    prefix: Prefix,
    subApp: App<any, SubRoutes, any>,
  ): App<State, RouteMap & PrefixRouteMap<JoinRoutePath<Base, Prefix>, SubRoutes>, Base>
  mount<const Prefix extends string>(
    prefix: Prefix,
    handler: MountHandler,
  ): this
  mount(prefix: string, subApp: any): any {
    if (subApp instanceof App) return this.route(prefix, subApp)
    const handler =
      typeof subApp === "function"
        ? subApp
        : subApp !== null && typeof subApp === "object"
          ? subApp.fetch
          : undefined
    if (typeof handler !== "function") {
      throw new TypeError(
        "app.mount() requires an App instance, a fetch handler function, or an object with fetch()",
      )
    }
    const normalized = normalizeRoutePrefix(prefix, "mount prefix")
    const mountPrefix = combineRoutePrefixes(this.effectivePrefix(), normalized)
    this.requestPlan = undefined
    const mounted = makeMountedHandler<State>(mountPrefix, handler as FetchHandler)
    const exactPath = mountPrefix === "" ? "/" : mountPrefix
    const wildcardPath = mountPrefix === "" ? "/*" : mountPrefix + "/*"
    this.registerRoute([...ALL_METHODS], exactPath, mounted, [], [])
    this.registerRoute([...ALL_METHODS], wildcardPath, mounted, [], [])
    return this
  }

  /** Snapshot of duplicate explicit routes detected during registration. */
  diagnostics(): DuplicateRouteDiagnostic[] {
    return this.duplicateRouteDiagnostics.map((entry) => ({
      ...entry,
      methods: entry.methods.slice(),
      previousDeclaredPaths: entry.previousDeclaredPaths.slice(),
    }))
  }

  /** Alias for `diagnostics()`. */
  routeDiagnostics(): DuplicateRouteDiagnostic[] {
    return this.diagnostics()
  }

  private attachMiddlewareFinalizer(
    middleware: Middleware<any>,
    scope?: string,
  ): void {
    const hook = getFinalizeHook(middleware)
    if (!hook) return
    if (scope === undefined || scope === "/") {
      this.responseFinalizers.push({ handler: hook as FinalizeHandler<State> })
      return
    }
    this.responseFinalizers.push({
      handler: hook as FinalizeHandler<State>,
      scope,
    })
  }

  /**
   * Register a response finalizer that runs exactly once on every response
   * exit (routes, notFound/fetch fallback, error responses, auto HEAD/OPTIONS,
   * static routes, and `app.request()`). It receives the request context and
   * the final Response, and may mutate the response and return undefined or
   * return a replacement Response (sync or async). Finalizers run in
   * registration order before lifecycle finalizers (so metrics records the
   * final status) and after all middleware post-processing.
   *
   * If a finalizer throws, rejects, or returns a non-Response, the error is
   * logged with `console.error`, `onError` is not re-entered, remaining
   * finalizers are skipped, and a bare plain-text `500` (with
   * `Cache-Control: no-store`) is returned.
   */
  finalize(handler: FinalizeHandler<State>): this {
    assertFunction(handler, "finalize handler")
    this.responseFinalizers.push({ handler })
    this.requestPlan = undefined
    return this
  }

  /**
   * Sugar for `app.finalize()`: apply a header patch (the same forms as
   * `withHeaders(response, patch)`) to every response, including error and
   * notFound responses. Pass a callback `(ctx, response) => patch` for
   * per-request or async headers.
   */
  responseHeaders(patch: ResponseHeadersPatch<State>): this {
    if (typeof patch === "function") {
      return this.finalize((ctx, response) => {
        const apply = (value: HeaderPatch) =>
          withPreparedHeaders(response, prepareHeaderPatch(value))
        const resolved = patch(ctx, response)
        if (resolved instanceof Promise) {
          return resolved.then(apply)
        }
        if (
          resolved !== null &&
          (typeof resolved === "object" || typeof resolved === "function") &&
          typeof (resolved as { then?: unknown }).then === "function"
        ) {
          return Promise.resolve(resolved).then(apply)
        }
        return apply(resolved)
      })
    }
    const prepared = prepareHeaderPatch(patch)
    return this.finalize((_ctx, response) => withPreparedHeaders(response, prepared))
  }

  /**
   * Attach OpenAPI/MCP metadata (summary, description, tags, operationId,
   * responses, ...) to a route path. May be called before or after route
   * registration and merges with earlier metadata for the same path.
   */
  describe<const P extends string, const M extends RouteMeta>(
    path: P,
    meta: M,
  ): App<State, AddPathMeta<RouteMap, P, M>, Base>
  describe(path: string, meta: RouteMeta): any {
    setRouteMeta(this, path, meta)
    return this
  }

  /** Alias for `describe()`. */
  routeMeta<const P extends string, const M extends RouteMeta>(
    path: P,
    meta: M,
  ): App<State, AddPathMeta<RouteMap, P, M>, Base>
  routeMeta(path: string, meta: RouteMeta): any {
    return this.describe(path, meta)
  }

  /**
   * Inspect registered routes in registration order with effective validation
   * metadata from global, scoped, and route-level middleware, plus duplicate
   * and ambiguity diagnostics.
   */
  inspect(): RouteInspection[] {
    return inspectRoutes({
      app: this,
      routes: this.routes,
      middlewares: this.middlewares,
    })
  }

  /** Cheap revision token for cache checks without running `inspect()`. */
  inspectRevision(): string {
    return currentInspectionRevision(this.routes.length, this.middlewares.length)
  }

  /** Alias for `inspect()`. */
  routesMeta(): RouteInspection[] {
    return this.inspect()
  }

  get<const P extends string, H extends Handler<State> | StaticRouteValue>(
    path: P,
    handler: H,
  ): RouteApp<State, RouteMap, Base, P, "get", H, never, State>
  get<
    const P extends string,
    M1 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "get",
    H,
    MiddlewaresResponseSchema<[M1]>,
    State & MiddlewareState<M1>
  >
  get<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "get",
    H,
    MiddlewaresResponseSchema<[M1, M2]>,
    State & MiddlewareState<M1> & MiddlewareState<M2>
  >
  get<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "get",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>
  >
  get<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "get",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>
  >
  get<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "get",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>
  >
  get<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>, M6 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5, mw6: M6,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "get",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5, M6]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>
  >
  get<
    const P extends string,
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: P,
    ...args: [...middlewares: Ms, handler: H]
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "get",
    H,
    MiddlewaresResponseSchema<Ms>,
    State & MergeMiddlewareStates<Ms>
  >
  get(path: string, ...args: any[]): any {
    return this.add(["GET"], path, args)
  }

  post<const P extends string, H extends Handler<State> | StaticRouteValue>(
    path: P,
    handler: H,
  ): RouteApp<State, RouteMap, Base, P, "post", H, never, State>
  post<
    const P extends string,
    M1 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "post",
    H,
    MiddlewaresResponseSchema<[M1]>,
    State & MiddlewareState<M1>
  >
  post<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "post",
    H,
    MiddlewaresResponseSchema<[M1, M2]>,
    State & MiddlewareState<M1> & MiddlewareState<M2>
  >
  post<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "post",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>
  >
  post<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "post",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>
  >
  post<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "post",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>
  >
  post<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>, M6 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5, mw6: M6,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "post",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5, M6]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>
  >
  post<
    const P extends string,
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: P,
    ...args: [...middlewares: Ms, handler: H]
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "post",
    H,
    MiddlewaresResponseSchema<Ms>,
    State & MergeMiddlewareStates<Ms>
  >
  post(path: string, ...args: any[]): any {
    return this.add(["POST"], path, args)
  }

  put<const P extends string, H extends Handler<State> | StaticRouteValue>(
    path: P,
    handler: H,
  ): RouteApp<State, RouteMap, Base, P, "put", H, never, State>
  put<
    const P extends string,
    M1 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "put",
    H,
    MiddlewaresResponseSchema<[M1]>,
    State & MiddlewareState<M1>
  >
  put<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "put",
    H,
    MiddlewaresResponseSchema<[M1, M2]>,
    State & MiddlewareState<M1> & MiddlewareState<M2>
  >
  put<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "put",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>
  >
  put<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "put",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>
  >
  put<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "put",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>
  >
  put<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>, M6 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5, mw6: M6,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "put",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5, M6]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>
  >
  put<
    const P extends string,
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: P,
    ...args: [...middlewares: Ms, handler: H]
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "put",
    H,
    MiddlewaresResponseSchema<Ms>,
    State & MergeMiddlewareStates<Ms>
  >
  put(path: string, ...args: any[]): any {
    return this.add(["PUT"], path, args)
  }

  patch<const P extends string, H extends Handler<State> | StaticRouteValue>(
    path: P,
    handler: H,
  ): RouteApp<State, RouteMap, Base, P, "patch", H, never, State>
  patch<
    const P extends string,
    M1 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "patch",
    H,
    MiddlewaresResponseSchema<[M1]>,
    State & MiddlewareState<M1>
  >
  patch<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "patch",
    H,
    MiddlewaresResponseSchema<[M1, M2]>,
    State & MiddlewareState<M1> & MiddlewareState<M2>
  >
  patch<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "patch",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>
  >
  patch<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "patch",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>
  >
  patch<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "patch",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>
  >
  patch<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>, M6 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5, mw6: M6,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "patch",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5, M6]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>
  >
  patch<
    const P extends string,
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: P,
    ...args: [...middlewares: Ms, handler: H]
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "patch",
    H,
    MiddlewaresResponseSchema<Ms>,
    State & MergeMiddlewareStates<Ms>
  >
  patch(path: string, ...args: any[]): any {
    return this.add(["PATCH"], path, args)
  }

  delete<const P extends string, H extends Handler<State> | StaticRouteValue>(
    path: P,
    handler: H,
  ): RouteApp<State, RouteMap, Base, P, "delete", H, never, State>
  delete<
    const P extends string,
    M1 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "delete",
    H,
    MiddlewaresResponseSchema<[M1]>,
    State & MiddlewareState<M1>
  >
  delete<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "delete",
    H,
    MiddlewaresResponseSchema<[M1, M2]>,
    State & MiddlewareState<M1> & MiddlewareState<M2>
  >
  delete<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "delete",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>
  >
  delete<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "delete",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>
  >
  delete<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "delete",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>
  >
  delete<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>, M6 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5, mw6: M6,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "delete",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5, M6]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>
  >
  delete<
    const P extends string,
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: P,
    ...args: [...middlewares: Ms, handler: H]
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "delete",
    H,
    MiddlewaresResponseSchema<Ms>,
    State & MergeMiddlewareStates<Ms>
  >
  delete(path: string, ...args: any[]): any {
    return this.add(["DELETE"], path, args)
  }

  head<const P extends string, H extends Handler<State> | StaticRouteValue>(
    path: P,
    handler: H,
  ): RouteApp<State, RouteMap, Base, P, "head", H, never, State>
  head<
    const P extends string,
    M1 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "head",
    H,
    MiddlewaresResponseSchema<[M1]>,
    State & MiddlewareState<M1>
  >
  head<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "head",
    H,
    MiddlewaresResponseSchema<[M1, M2]>,
    State & MiddlewareState<M1> & MiddlewareState<M2>
  >
  head<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "head",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>
  >
  head<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "head",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>
  >
  head<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "head",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>
  >
  head<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>, M6 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5, mw6: M6,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "head",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5, M6]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>
  >
  head<
    const P extends string,
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: P,
    ...args: [...middlewares: Ms, handler: H]
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "head",
    H,
    MiddlewaresResponseSchema<Ms>,
    State & MergeMiddlewareStates<Ms>
  >
  head(path: string, ...args: any[]): any {
    return this.add(["HEAD"], path, args)
  }

  options<const P extends string, H extends Handler<State> | StaticRouteValue>(
    path: P,
    handler: H,
  ): RouteApp<State, RouteMap, Base, P, "options", H, never, State>
  options<
    const P extends string,
    M1 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "options",
    H,
    MiddlewaresResponseSchema<[M1]>,
    State & MiddlewareState<M1>
  >
  options<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "options",
    H,
    MiddlewaresResponseSchema<[M1, M2]>,
    State & MiddlewareState<M1> & MiddlewareState<M2>
  >
  options<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "options",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>
  >
  options<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "options",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>
  >
  options<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "options",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>
  >
  options<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>, M6 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5, mw6: M6,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "options",
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5, M6]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>
  >
  options<
    const P extends string,
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: P,
    ...args: [...middlewares: Ms, handler: H]
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    "options",
    H,
    MiddlewaresResponseSchema<Ms>,
    State & MergeMiddlewareStates<Ms>
  >
  options(path: string, ...args: any[]): any {
    return this.add(["OPTIONS"], path, args)
  }

  all<const P extends string, H extends Handler<State> | StaticRouteValue>(
    path: P,
    handler: H,
  ): RouteApp<State, RouteMap, Base, P, ClientMethod, H, never, State>
  all<
    const P extends string,
    M1 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    ClientMethod,
    H,
    MiddlewaresResponseSchema<[M1]>,
    State & MiddlewareState<M1>
  >
  all<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    ClientMethod,
    H,
    MiddlewaresResponseSchema<[M1, M2]>,
    State & MiddlewareState<M1> & MiddlewareState<M2>
  >
  all<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    ClientMethod,
    H,
    MiddlewaresResponseSchema<[M1, M2, M3]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3>
  >
  all<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    ClientMethod,
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4>
  >
  all<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    ClientMethod,
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5>
  >
  all<
    const P extends string,
    M1 extends Middleware<any>, M2 extends Middleware<any>, M3 extends Middleware<any>, M4 extends Middleware<any>, M5 extends Middleware<any>, M6 extends Middleware<any>,
    H extends Handler<State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>> | StaticRouteValue,
  >(
    path: P,
    mw1: M1, mw2: M2, mw3: M3, mw4: M4, mw5: M5, mw6: M6,
    handler: H,
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    ClientMethod,
    H,
    MiddlewaresResponseSchema<[M1, M2, M3, M4, M5, M6]>,
    State & MiddlewareState<M1> & MiddlewareState<M2> & MiddlewareState<M3> & MiddlewareState<M4> & MiddlewareState<M5> & MiddlewareState<M6>
  >
  all<
    const P extends string,
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: P,
    ...args: [...middlewares: Ms, handler: H]
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    ClientMethod,
    H,
    MiddlewaresResponseSchema<Ms>,
    State & MergeMiddlewareStates<Ms>
  >
  all(path: string, ...args: any[]): any {
    return this.add([...ALL_METHODS], path, args)
  }

  /** Register one or more HTTP methods on a path (`app.on(["GET", "POST"], ...)`). */
  on<
    const P extends string,
    const M extends RouteMethodInput | readonly RouteMethodInput[],
    H extends Handler<State> | StaticRouteValue,
  >(
    methods: M,
    path: P,
    handler: H,
  ): RouteApp<State, RouteMap, Base, P, ClientMethodsFromInput<M>, H, never, State>
  on<
    const P extends string,
    const M extends RouteMethodInput | readonly RouteMethodInput[],
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    methods: M,
    path: P,
    ...args: [...middlewares: Ms, handler: H]
  ): RouteApp<
    State,
    RouteMap,
    Base,
    P,
    ClientMethodsFromInput<M>,
    H,
    MiddlewaresResponseSchema<Ms>,
    State & MergeMiddlewareStates<Ms>
  >
  on(methods: RouteMethodInput | readonly RouteMethodInput[], path: string, ...args: any[]): any {
    const list = typeof methods === "string" ? [methods] : methods
    if (!Array.isArray(list) || list.length === 0) {
      throw new TypeError("app.on() requires at least one HTTP method")
    }
    const normalized: Method[] = []
    for (const method of list) {
      if (typeof method !== "string") {
        throw new TypeError(`app.on() method must be a string (got ${typeof method})`)
      }
      const upper = method.toUpperCase() as Method
      if (!ALL_METHODS.includes(upper)) {
        throw new TypeError(`app.on() unsupported HTTP method: ${JSON.stringify(method)}`)
      }
      if (!normalized.includes(upper)) normalized.push(upper)
    }
    return this.add(normalized, path, args)
  }

  onError(handler: ErrorHandler<State>): this {
    assertFunction(handler, "error handler")
    this.errorHandler = handler
    this.requestPlan = undefined
    return this
  }

  /**
   * Set the 404 fallback. The handler receives `(req, ctx)` with middleware
   * state, params, and the original Request; legacy `(req) => Response`
   * callbacks keep working. The fallback runs after global and path-scoped
   * middleware, so auth still short-circuits unmatched paths before it runs.
   */
  notFound(handler: FallbackHandler<State>): this {
    assertFunction(handler, "notFound handler")
    this.fallback = handler
    this.requestPlan = undefined
    return this
  }

  /** Register the global Bun WebSocket handler used by `toBun()`/`start()`. */
  websocket(handler: Bun.WebSocketHandler<any>): this
  websocket<Data = undefined, const P extends string = string>(
    path: P,
    handlers: WsHandlers<State, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State, Data>, Data, State>
  websocket<S1 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>,
    handlers: WsHandlers<State & S1, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1, Data>, Data, State & S1>
  websocket<S1 extends object, S2 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>,
    handlers: WsHandlers<State & S1 & S2, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2, Data>, Data, State & S1 & S2>
  websocket<S1 extends object, S2 extends object, S3 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>,
    handlers: WsHandlers<State & S1 & S2 & S3, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3, Data>, Data, State & S1 & S2 & S3>
  websocket<S1 extends object, S2 extends object, S3 extends object, S4 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>,
    handlers: WsHandlers<State & S1 & S2 & S3 & S4, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3 & S4, Data>, Data, State & S1 & S2 & S3 & S4>
  websocket<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>,
    handlers: WsHandlers<State & S1 & S2 & S3 & S4 & S5, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3 & S4 & S5, Data>, Data, State & S1 & S2 & S3 & S4 & S5>
  websocket<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, S6 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, mw6: Middleware<S6>,
    handlers: WsHandlers<State & S1 & S2 & S3 & S4 & S5 & S6, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3 & S4 & S5 & S6, Data>, Data, State & S1 & S2 & S3 & S4 & S5 & S6>
  websocket(
    pathOrHandler: string | Bun.WebSocketHandler<any>,
    ...args: any[]
  ): this {
    if (typeof pathOrHandler === "string") {
      return this.addWsRoute(pathOrHandler, args)
    }
    if (args.length > 0) {
      throw new TypeError("websocket(handler) accepts a single handler")
    }
    this.wsHandler = pathOrHandler
    this.requestPlan = undefined
    return this
  }

  /** Alias for `websocket()`, including path-scoped WebSocket routes. */
  ws(handler: Bun.WebSocketHandler<any>): this
  ws<Data = undefined, const P extends string = string>(
    path: P,
    handlers: WsHandlers<State, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State, Data>, Data, State>
  ws<S1 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>,
    handlers: WsHandlers<State & S1, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1, Data>, Data, State & S1>
  ws<S1 extends object, S2 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>,
    handlers: WsHandlers<State & S1 & S2, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2, Data>, Data, State & S1 & S2>
  ws<S1 extends object, S2 extends object, S3 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>,
    handlers: WsHandlers<State & S1 & S2 & S3, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3, Data>, Data, State & S1 & S2 & S3>
  ws<S1 extends object, S2 extends object, S3 extends object, S4 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>,
    handlers: WsHandlers<State & S1 & S2 & S3 & S4, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3 & S4, Data>, Data, State & S1 & S2 & S3 & S4>
  ws<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>,
    handlers: WsHandlers<State & S1 & S2 & S3 & S4 & S5, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3 & S4 & S5, Data>, Data, State & S1 & S2 & S3 & S4 & S5>
  ws<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, S6 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, mw6: Middleware<S6>,
    handlers: WsHandlers<State & S1 & S2 & S3 & S4 & S5 & S6, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3 & S4 & S5 & S6, Data>, Data, State & S1 & S2 & S3 & S4 & S5 & S6>
  ws(
    pathOrHandler: string | Bun.WebSocketHandler<any>,
    ...args: any[]
  ): this {
    if (typeof pathOrHandler === "string") {
      return this.addWsRoute(pathOrHandler, args)
    }
    if (args.length > 0) {
      throw new TypeError("ws(handler) accepts a single handler")
    }
    this.wsHandler = pathOrHandler
    this.requestPlan = undefined
    return this
  }

  /** Explicit alias for the path-scoped `websocket(path, handlers)` overload. */
  wsRoute<Data = undefined, const P extends string = string>(
    path: P,
    handlers: WsHandlers<State, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State, Data>, Data, State>
  wsRoute<S1 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>,
    handlers: WsHandlers<State & S1, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1, Data>, Data, State & S1>
  wsRoute<S1 extends object, S2 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>,
    handlers: WsHandlers<State & S1 & S2, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2, Data>, Data, State & S1 & S2>
  wsRoute<S1 extends object, S2 extends object, S3 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>,
    handlers: WsHandlers<State & S1 & S2 & S3, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3, Data>, Data, State & S1 & S2 & S3>
  wsRoute<S1 extends object, S2 extends object, S3 extends object, S4 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>,
    handlers: WsHandlers<State & S1 & S2 & S3 & S4, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3 & S4, Data>, Data, State & S1 & S2 & S3 & S4>
  wsRoute<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>,
    handlers: WsHandlers<State & S1 & S2 & S3 & S4 & S5, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3 & S4 & S5, Data>, Data, State & S1 & S2 & S3 & S4 & S5>
  wsRoute<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, S6 extends object, Data = undefined, const P extends string = string>(
    path: P,
    mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, mw6: Middleware<S6>,
    handlers: WsHandlers<State & S1 & S2 & S3 & S4 & S5 & S6, Data>,
  ): WsRouteApp<State, RouteMap, Base, P, WsHandlers<State & S1 & S2 & S3 & S4 & S5 & S6, Data>, Data, State & S1 & S2 & S3 & S4 & S5 & S6>
  wsRoute(path: string, ...args: any[]): any {
    return this.addWsRoute(path, args)
  }

  private addWsRoute(path: string, args: any[]): this {
    if (typeof path !== "string" || !path.startsWith("/")) {
      throw new TypeError(`route path must start with "/": ${JSON.stringify(path)}`)
    }
    if (args.length === 0) {
      throw new TypeError(`WebSocket route ${path} requires a handlers object`)
    }
    for (let i = 0; i < args.length - 1; i++) {
      assertFunction(args[i], `middleware for route ${path}`)
    }
    const handlers = args.at(-1) as WsHandlers<State, any>
    if (
      handlers === null ||
      typeof handlers !== "object" ||
      Array.isArray(handlers)
    ) {
      throw new TypeError(`WebSocket route ${path} requires a handlers object`)
    }
    for (const name of [
      "open",
      "message",
      "close",
      "drain",
      "ping",
      "pong",
      "error",
    ] as const) {
      const callback = (handlers as Record<string, unknown>)[name]
      if (callback !== undefined && typeof callback !== "function") {
        throw new TypeError(
          `WebSocket route ${path} ${name} handler must be a function`,
        )
      }
    }
    const middlewares = args.slice(0, -1) as Middleware<State>[]
    const finalizers: FinalizeHandler<State>[] = []
    for (const middleware of middlewares) {
      const hook = getFinalizeHook(middleware)
      if (hook) finalizers.push(hook as FinalizeHandler<State>)
    }
    const fullPath = joinRoutePath(this.effectivePrefix(), path)
    this.registerRoute(
      ["GET"],
      fullPath,
      makeWsHandshakeHandler(handlers),
      middlewares,
      finalizers,
      handlers,
    )
    return this
  }

  plugin<const R>(
    plugin: (app: App<State, {}, Base>) => R,
  ): [R] extends [App<any, infer PluginRoutes extends ClientRoutes, any>]
    ? App<State, RouteMap & PluginRoutes, Base>
    : [R] extends [readonly unknown[]]
      ? [keyof MergeRouteFragments<R>] extends [never]
        ? this
        : App<State, RouteMap & MergeRouteFragments<R>, Base>
      : this
  plugin(plugin: Plugin<State>): this
  plugin(plugin: (app: any) => any): any {
    this.pluginRegistry.run(this, plugin)
    return this
  }

  /**
   * Capture every mutable definition-time registration field so a failing
   * plugin body can be rolled back atomically. Request-time runtime state is
   * intentionally excluded.
   */
  private [PLUGIN_SAVEPOINT](): () => void {
    const routes = this.routes.slice()
    const middlewares = this.middlewares.slice()
    const responseFinalizers = this.responseFinalizers.slice()
    const errorHandler = this.errorHandler
    const fallback = this.fallback
    const wsHandler = this.wsHandler
    const startHooks = this.startHooks.slice()
    const shutdownHooks = this.shutdownHooks.slice()
    const waitUntilErrorHandler = this.waitUntilErrorHandler
    const basePathPrefix = this.basePathPrefix
    const groupPrefix = this.groupPrefix
    const duplicateRouteDiagnostics = this.duplicateRouteDiagnostics.slice()
    const routePatterns = new Map(this.routePatterns)
    const routeMethodIndex = new Map(
      [...this.routeMethodIndex].map(([path, methods]) => [path, new Map(methods)]),
    )
    const restoreRouteMeta = pluginRouteMetaSavepoint(this)
    const cron = this.cronScheduler as unknown as {
      entries: unknown[]
      errorHandler: unknown
    }
    const cronEntries = cron.entries.slice()
    const cronErrorHandler = cron.errorHandler
    return () => {
      this.routes = routes
      this.middlewares = middlewares
      this.responseFinalizers = responseFinalizers
      this.errorHandler = errorHandler
      this.fallback = fallback
      this.wsHandler = wsHandler
      this.startHooks = startHooks
      this.shutdownHooks = shutdownHooks
      this.waitUntilErrorHandler = waitUntilErrorHandler
      this.basePathPrefix = basePathPrefix
      this.groupPrefix = groupPrefix
      this.duplicateRouteDiagnostics = duplicateRouteDiagnostics
      this.routePatterns = routePatterns
      this.routeMethodIndex = routeMethodIndex
      restoreRouteMeta()
      cron.entries = cronEntries
      cron.errorHandler = cronErrorHandler
      this.requestPlan = undefined
    }
  }

  onStart(hook: LifecycleHook): this {
    assertFunction(hook, "onStart hook")
    this.startHooks.push(hook)
    return this
  }

  onShutdown(hook: ShutdownHook): this {
    assertFunction(hook, "onShutdown hook")
    this.shutdownHooks.push(hook)
    return this
  }

  /**
   * Register a Bun-native in-process scheduled job (`Bun.cron`). The schedule
   * and timezone are validated immediately; the job is registered when
   * `app.start()` runs and stopped by `app.stop()`/shutdown. Neither
   * `toBun()` nor `app.request()` starts timers.
   */
  cron(schedule: CronSchedule, handler: CronHandler, options?: CronOptions): this {
    this.cronScheduler.add(schedule, handler, options)
    return this
  }

  /** Route errors thrown or rejected by cron handlers to a callback. */
  onCronError(handler: CronErrorHandler): this {
    assertFunction(handler, "cron error handler")
    this.cronScheduler.onError(handler)
    return this
  }

  async start(
    options: ServeOptions & { handleSignals?: boolean } = {},
  ): Promise<Bun.Server<any>> {
    if (this.server) {
      throw new Error("app is already started; call app.stop() before starting it again")
    }
    const { handleSignals = true, ...serveOptions } = options
    this.drainingState = false
    this.rejectingRequests = false
    this.forceRequested = false
    this.stoppingServer = undefined
    this.shutdownController = new AbortController()
    this.requestEpoch++
    this.activeRequests = 0
    this.activeScopes.clear()
    this.drainWaiters = []
    this.waitUntilPending.clear()
    const server = Bun.serve({ ...serveOptions, ...this.toBun() } as Parameters<typeof Bun.serve>[0])
    this.server = server
    this.shutdownPromise = undefined
    if (handleSignals) {
      process.on("SIGINT", this.signalShutdown)
      process.on("SIGTERM", this.signalShutdown)
    }

    try {
      for (const hook of this.startHooks) {
        await hook(server)
      }
      this.cronScheduler.start()
    } catch (error) {
      this.cronScheduler.stop()
      this.removeSignalHandlers()
      this.server = undefined
      server.stop(true)
      throw error
    }

    return server
  }

  /**
   * Gracefully drain in-flight requests (new requests get 503 from the start
   * of draining), force-close at the deadline, bounded-drain waitUntil work,
   * run shutdown hooks (each isolated with a timeout), and remove the signal
   * handlers installed by `start()`. Throws an `AggregateError` if any hook
   * failed or timed out, after cleanup. A second SIGINT/SIGTERM forces the
   * drain/close immediately while still running the hooks.
   */
  async stop(options: ShutdownOptions = {}): Promise<void> {
    if (!this.server && !this.shutdownPromise) return
    const ok = await this.shutdown(options)
    if (!ok) {
      throw new AggregateError(this.shutdownErrors, "one or more shutdown hooks failed")
    }
  }

  private shutdownErrors: unknown[] = []

  private removeSignalHandlers(): void {
    process.removeListener("SIGINT", this.signalShutdown)
    process.removeListener("SIGTERM", this.signalShutdown)
  }

  private waitForDrain(timeoutMs: number): Promise<boolean> {
    if (this.activeRequests === 0) return Promise.resolve(true)
    if (timeoutMs <= 0) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const check = () => {
        if (this.activeRequests === 0 || this.forceRequested) finish(true)
      }
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        const index = this.drainWaiters.indexOf(check)
        if (index !== -1) this.drainWaiters.splice(index, 1)
        resolve(ok)
      }
      timer = setTimeout(() => finish(false), timeoutMs)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      this.drainWaiters.push(check)
    })
  }

  /** Idempotent: concurrent SIGINT/SIGTERM/stop() share one shutdown. */
  /**
   * Swap static route values (Response/BunFile/staticDir) for drain handlers
   * while shutting down. Function routes already check lifecycle.rejecting();
   * static values bypass the wrapper and would otherwise keep serving 200.
   * The normal zero-copy route table is untouched outside shutdown.
   */
  private reloadForDrain(server: Bun.Server<any> | undefined): void {
    if (!server || typeof (server as any).reload !== "function") return
    try {
      const config = this.toBun()
      const routes: Record<string, Record<string, unknown>> = {}
      for (const [path, entry] of Object.entries(config.routes)) {
        const methods: Record<string, unknown> = {}
        for (const [method, value] of Object.entries(entry)) {
          methods[method] = typeof value === "function" ? value : () => drainResponse()
        }
        routes[path] = methods
      }
      ;(server as any).reload({ ...config, routes })
    } catch {
      // Older runtimes without Server.reload keep the rejecting function
      // routes; static routes are best-effort during shutdown.
    }
  }

  private shutdown(options: ShutdownOptions = {}): Promise<boolean> {
    if (this.shutdownPromise) {
      if (options.force === true) this.forceShutdown()
      return this.shutdownPromise
    }
    this.shutdownPromise = (async () => {
      const server = this.server
      this.server = undefined
      this.stoppingServer = server
      this.drainingState = true
      this.rejectingRequests = true
      this.shutdownErrors = []
      this.cronScheduler.stop()
      this.reloadForDrain(server)
      const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS
      const hookTimeoutMs = options.hookTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS
      const waitUntilTimeoutMs = options.waitUntilTimeoutMs ?? DEFAULT_WAIT_UNTIL_TIMEOUT_MS

      if (options.force === true) {
        this.forceShutdown()
      } else {
        const drained = await this.waitForDrain(drainTimeoutMs)
        if (!drained) {
          this.forceShutdown()
        }
      }

      // Keep rejecting new requests through waitUntil draining and shutdown
      // hooks; the server stays listening until stop(false) completes, and
      // only allow-during-drain handlers (health) should still run.
      if (!this.forceRequested) {
        await this.drainWaitUntil({ timeoutMs: waitUntilTimeoutMs })
      }

      for (const hook of this.shutdownHooks) {
        try {
          await runWithTimeout(hook, hookTimeoutMs)
        } catch (error) {
          console.error(error)
          this.shutdownErrors.push(error)
        }
      }
      if (this.forceRequested) server?.stop(true)
      else await server?.stop(false)
      this.stoppingServer = undefined
      this.removeSignalHandlers()
      return this.shutdownErrors.length === 0
    })()
    return this.shutdownPromise
  }

  toBun(): ServeConfig {
    // Snapshot: later onError()/notFound()/use()/route registrations do not
    // mutate an already-produced config.
    const errorHandler = this.errorHandler
    const fallback = this.fallback
    const wsHandler = this.wsHandler
    const handleError = makeErrorHandler(errorHandler, defaultErrorHandler)
    const lifecycle = this.lifecycle
    const appFinalizers = resolveFinalizers(this.responseFinalizers)
    const routes: Routes = {}
    let hasWsRoutes = false
    const info = new Map<
      string,
      {
        chain: Middleware<State>[]
        getValue?: RouteHandler | StaticRouteValue
        routeMiddlewares: Middleware<State>[]
        routeFinalizers: FinalizeHandler<State>[]
        cloneParams: boolean
      }
    >()

    for (const route of this.routes) {
      if (route.wsHandlers !== undefined) hasWsRoutes = true
      const baseAllowDuringDrain =
        typeof route.handler === "function" &&
        (route.allowDuringDrain === true || isAllowDuringDrain(route.handler))
      if (baseAllowDuringDrain) route.allowDuringDrain = true
      const expanded = route.expanded
      for (let pathIndex = 0; pathIndex < expanded.length; pathIndex++) {
        const { path, redirectTo } = expanded[pathIndex]!
        let pathInfo = info.get(path)
        if (!pathInfo) {
          const chain = routeMiddlewareChain(this.middlewares, path, rootPathnameOf)
          pathInfo = {
            chain,
            routeMiddlewares: [],
            routeFinalizers: [],
            cloneParams: path.includes(":"),
          }
          info.set(path, pathInfo)
        }

        for (const middleware of route.middlewares) {
          if (!pathInfo.routeMiddlewares.includes(middleware)) {
            pathInfo.routeMiddlewares.push(middleware)
          }
        }
        for (const finalizer of route.finalizers) {
          if (!pathInfo.routeFinalizers.includes(finalizer)) {
            pathInfo.routeFinalizers.push(finalizer)
          }
        }

        const chain = [...pathInfo.chain, ...route.middlewares]
        const routeHandler =
          redirectTo === undefined
            ? route.handler
            : makeTrailingSlashRedirect(path, redirectTo)
        const allowDuringDrain =
          redirectTo === undefined && baseAllowDuringDrain
        const value = toRouteValue(
          routeHandler,
          chain,
          handleError,
          this.initialState,
          pathInfo.cloneParams,
          path,
          lifecycle,
          combineFinalizers(appFinalizers, route.finalizers),
          allowDuringDrain,
        )
        const entry = (routes[path] ??= {})
        for (const method of route.methods) {
          entry[method] = value
          if (method === "GET") pathInfo.getValue = value
        }
      }
    }

    for (const path of info.keys()) {
      const pathInfo = info.get(path)!
      const entry = (routes[path] ??= {})

      // Auto HEAD mirrors the GET route, including its route-level middleware.
      if (!entry.HEAD && pathInfo.getValue) {
        entry.HEAD = pathInfo.getValue
      }

      // Auto OPTIONS runs the path's middleware chain (global, scoped, and
      // route-level) so e.g. a route-level cors() can answer preflight;
      // the terminal is 404 when nothing short-circuits.
      if (!entry.OPTIONS) {
        entry.OPTIONS = wrapRoute(
          compose(
            () => new Response("Not Found", { status: 404 }),
            [...pathInfo.chain, ...pathInfo.routeMiddlewares],
            handleError,
            this.initialState,
            pathInfo.cloneParams,
            path,
            restoreReplacedContext,
            rootMakeContext,
          ),
          path,
          lifecycle,
          false,
          combineFinalizers(appFinalizers, pathInfo.routeFinalizers),
          this.initialState,
        )
      }
    }

    // Always provide fetch: unmatched paths and method mismatches run
    // through global middleware and any path-scoped middleware matching the
    // request path. A path that matches a registered route pattern but has
    // no handler for the method gets a 405 with Allow; otherwise the
    // fallback (or a default 404) answers. This also keeps an app with no
    // routes servable instead of failing inside Bun.serve().
    const routeAllows = compileRouteAllows(routes, this.routePatterns)
    const fetchChain = fetchMiddlewareChain(this.middlewares, rootPathnameOf)
    const fetchTerminal: Handler<State> = (ctx) => {
      const notAllowed = methodNotAllowedForPath(routeAllows, rootPathnameOf(ctx))
      if (notAllowed) return notAllowed
      return fallback
        ? fallback(ctx.req, ctx)
        : new Response("Not Found", { status: 404 })
    }
    const hasAppFinalizers = appFinalizers !== undefined && appFinalizers.length > 0
    let fetch: RouteHandler
    if (!hasAppFinalizers) {
      if (fetchChain.length === 0 && fallback === undefined) {
        fetch = wrapDefaultFallback(routeAllows, lifecycle)
      } else {
        fetch = wrapMiddlewareHandler(
          fetchTerminal,
          fetchChain,
          handleError,
          this.initialState,
          true,
          undefined,
          lifecycle,
          false,
        )
      }
    } else {
      fetch = wrapRoute(
        compose(
          fetchTerminal,
          fetchChain,
          handleError,
          this.initialState,
          true,
          undefined,
          restoreReplacedContext,
          rootMakeContext,
        ),
        undefined,
        lifecycle,
        false,
        appFinalizers,
        this.initialState,
      )
    }

    const base: ServeConfigWithoutWebSocket = {
      routes,
      error: (error) => {
        const response = handleError(error)
        if (appFinalizers === undefined || appFinalizers.length === 0) return response
        const finalize = (res: Response) =>
          runAppFinalizers(
            appFinalizers,
            makeDrainContext(
              new Request("http://localhost/"),
              undefined,
              undefined,
              this.initialState,
            ),
            res,
          )
        return response instanceof Promise ? response.then(finalize) : finalize(response)
      },
      fetch,
    }

    if (hasWsRoutes) {
      return { ...base, websocket: makeCompositeWebSocketHandler(wsHandler) }
    }
    if (wsHandler) {
      return { ...base, websocket: wsHandler }
    }

    return base
  }

  /**
   * Dispatch a request in-process, without starting a server — the test
   * harness entry point (like Hono's `app.request`). The request runs
   * through the same composed chains `toBun()` produces, including the
   * automatic HEAD/OPTIONS entries, so middleware, error handling, and the
   * fallback behave as they do under `Bun.serve()`. Each call takes a
   * fresh `toBun()` snapshot, so routes registered between calls apply.
   *
   * Route matching mirrors Bun's native router (verified against a real
   * server): exact segments beat `:param` segments, which beat a trailing
   * `/*` wildcard, compared segment by segment; patterns of identical
   * shape resolve to the later registration, as in Bun. A `:param` matches
   * one non-empty segment and is percent-decoded (lossily, like Bun); the
   * wildcard consumes the remaining segments (possibly one empty segment,
   * so `/files/*` matches `/files/` but not `/files`) and, like Bun,
   * contributes no entry to `ctx.params`. A path whose pattern matches but
   * has no handler for the method goes to the `fetch` fallback like Bun, and
   * the fallback returns `405 Method Not Allowed` with an `Allow` header
   * listing the effective methods for that path (including auto HEAD/OPTIONS);
   * an unmatched path goes to the fallback (`notFound()` or `404`). Both run
   * through global and path-scoped middleware, and route-level middleware is
   * not run for the fallback/405 path.
   *
   * Relative inputs resolve against `http://localhost`. `ctx.server` and
   * `ctx.clientIp` are undefined (there is no socket). HEAD responses have
   * their body stripped with `content-length` preserved, as Bun does on
   * the wire. Other wire-only headers Bun synthesizes when sending
   * (`date`, `content-length`, and a default `content-type` for
   * string/binary bodies, which Bun's `Response` constructor leaves
   * unset) are absent in-process. WebSocket upgrades are not supported
   * in-process.
   */
  request(input: string | Request, init?: RequestInit): Promise<Response> {
    try {
      let req: Request
      let knownPathname: string | undefined
      if (typeof input === "string") {
        let url: string
        // Treat a leading "//" as a path, not a protocol-relative URL: real
        // Bun.serve() sees "//users" as a pathname, not host "users". Common
        // single-slash paths build the absolute URL directly when the WHATWG
        // parser would leave them byte-for-byte unchanged; anything the parser
        // normalizes (dot segments, backslashes, percent escapes, spaces, ...)
        // falls back to `new URL()`.
        if (input.charCodeAt(0) === 47 && input.charCodeAt(1) !== 47) {
          const pathEnd = safeRelativePathEnd(input)
          if (pathEnd !== -1) {
            url = `http://localhost${input}`
            knownPathname = input.slice(0, pathEnd)
          } else {
            url = new URL(input, "http://localhost").href
          }
        } else if (input.startsWith("//")) {
          url = `http://localhost${input}`
        } else {
          url = new URL(input, "http://localhost").href
        }
        req = new Request(url, init)
      } else {
        req = init ? new Request(input, init) : input
      }
      let plan = this.requestPlan
      if (!plan) {
        const { routes, fetch } = this.toBun()
        let needsPathname = false
        for (let i = 0; i < this.middlewares.length; i++) {
          const scope = this.middlewares[i]!.scope
          if (scope !== undefined && scope !== "/") {
            needsPathname = true
            break
          }
        }
        if (!needsPathname) {
          for (let i = 0; i < this.responseFinalizers.length; i++) {
            const scope = this.responseFinalizers[i]!.scope
            if (scope !== undefined && scope !== "/") {
              needsPathname = true
              break
            }
          }
        }
        plan = {
          routes,
          fetch,
          matcher: compileRequestMatcher(routes, this.routePatterns),
          needsPathname,
        }
        this.requestPlan = plan
      }
      const { fetch } = plan
      if (this.rejectingRequests) {
        const response = drainResponse()
        const finalizers = resolveFinalizers(this.responseFinalizers)
        if (finalizers === undefined || finalizers.length === 0) {
          return Promise.resolve(response)
        }
        const finalized = runAppFinalizers(
          finalizers,
          makeDrainContext(req, undefined, undefined, this.initialState),
          response,
        )
        return finalized instanceof Promise ? finalized : Promise.resolve(finalized)
      }
      let pathname: string
      if (knownPathname !== undefined) {
        pathname = knownPathname
      } else {
        const fast = fastPathname(req.url)
        if (fast !== undefined) {
          pathname = fast
        } else {
          try {
            pathname = new URL(req.url).pathname
          } catch {
            pathname = req.url
          }
        }
      }
      // Bun's router collapses repeated leading slashes when matching
      // ("//users" matches "/users"), while interior double slashes stay
      // distinct ("/a//b" is not "/a/b"). Normalize once here and cache it on
      // the request so scoped middleware and the fallback reuse it.
      while (pathname.startsWith("//")) {
        pathname = pathname.slice(1)
      }
      const method = req.method
      const match = matchCompiledRoute(plan.matcher, method, pathname, req)
      if (match === undefined || plan.needsPathname) {
        ;(req as Request & { [REQUEST_PATHNAME]?: string })[REQUEST_PATHNAME] =
          pathname
      }
      const result = match
        ? invokeRouteValue(match.handler, req, match.pattern)
        : fetch(req)
      if (result instanceof Promise) {
        if (method !== "HEAD") return result
        return result.then(stripHeadBody)
      }
      return method === "HEAD" ? stripHeadBody(result) : Promise.resolve(result)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  private add(methods: Method[], path: string, args: any[]): this {
    const {
      h: handler,
      m: middlewares,
      f: finalizers,
    } = parseRouteArgs<State>(path, args)
    const fullPath = joinRoutePath(this.effectivePrefix(), path)
    this.registerRoute(methods, fullPath, handler, middlewares, finalizers)
    return this
  }

  private expandRoute(path: string): ExpandedRouteEntry[] {
    const redirectExpansion =
      this.trailingSlashMode === "redirect"
        ? expandRouteRedirectPaths(path)
        : undefined
    const expandedPaths =
      redirectExpansion !== undefined
        ? redirectExpansion.paths
        : expandRoutePaths(path, this.trailingSlashMode)
    const expanded: ExpandedRouteEntry[] = []
    for (let i = 0; i < expandedPaths.length; i++) {
      const concretePath = expandedPaths[i]!
      let meta = this.routePatterns.get(concretePath)
      if (meta === undefined) {
        meta = parseRoutePattern(concretePath)
        this.routePatterns.set(concretePath, meta)
      }
      expanded.push({
        path: concretePath,
        meta,
        redirectTo: redirectExpansion?.redirects.get(concretePath),
      })
    }
    return expanded
  }

  private registerRoute(
    methods: Method[],
    path: string,
    handler: Handler<State> | StaticRouteValue,
    middlewares: Middleware<State>[],
    finalizers: FinalizeHandler<State>[],
    wsHandlers?: WsHandlers<State, any>,
  ): void {
    const expanded = this.expandRoute(path)
    const diagnostics: DuplicateRouteDiagnostic[] = []
    for (const { path: concretePath } of expanded) {
      const existing = this.routeMethodIndex.get(concretePath)
      if (!existing) continue
      const conflictingMethods: Method[] = []
      const previousPaths = new Set<string>()
      for (const method of methods) {
        const previous = existing.get(method)
        if (previous !== undefined) {
          conflictingMethods.push(method)
          previousPaths.add(previous)
        }
      }
      if (conflictingMethods.length === 0) continue
      const previousDeclaredPaths = [...previousPaths]
      const message =
        `duplicate route ${conflictingMethods.join("/")} ${concretePath} ` +
        `declared as ${JSON.stringify(path)} conflicts with earlier ` +
        `${previousDeclaredPaths.map((item) => JSON.stringify(item)).join(", ")}; ` +
        "the later registration wins"
      diagnostics.push({
        type: "duplicate_route",
        path: concretePath,
        methods: conflictingMethods,
        declaredPath: path,
        previousDeclaredPaths,
        message,
      })
    }
    for (const diagnostic of diagnostics) {
      this.duplicateRouteDiagnostics.push(diagnostic)
      this.emitDuplicateRoute(diagnostic)
    }
    for (const { path: concretePath } of expanded) {
      let methodsByPath = this.routeMethodIndex.get(concretePath)
      if (!methodsByPath) {
        methodsByPath = new Map()
        this.routeMethodIndex.set(concretePath, methodsByPath)
      }
      for (const method of methods) methodsByPath.set(method, path)
    }
    this.routes.push({
      path,
      methods,
      handler,
      middlewares,
      finalizers,
      wsHandlers,
      expanded,
    })
    this.requestPlan = undefined
  }

  private emitDuplicateRoute(diagnostic: DuplicateRouteDiagnostic): void {
    const mode = this.duplicateRouteMode
    if (mode === "ignore") return
    if (mode === "error") throw new TypeError(diagnostic.message)
    if (typeof mode === "function") {
      mode(diagnostic)
      return
    }
    console.warn(diagnostic.message)
  }
}

const APP_OPTION_KEYS = new Set([
  "trailingSlash",
  "strict",
  "basePath",
  "duplicateRoutes",
  "onDuplicateRoute",
  "duplicatePlugins",
  "initialState",
])

function isAppOptions(value: unknown): value is AppOptions<any> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const keys = Object.keys(value)
  // Any non-empty object whose own keys are all AppOptions keys (including
  // the lone `initialState` key from the options overload) is options. State
  // objects with any non-option key fall through to the state-value overload.
  return keys.length > 0 && keys.every((key) => APP_OPTION_KEYS.has(key))
}

function resolveTrailingSlashMode(options?: AppOptions<any>): TrailingSlashMode {
  const trailingSlash = options?.trailingSlash
  if (
    trailingSlash !== undefined &&
    trailingSlash !== "strict" &&
    trailingSlash !== "ignore" &&
    trailingSlash !== "redirect"
  ) {
    throw new TypeError(
      `trailingSlash must be "strict", "ignore", or "redirect" (got ${JSON.stringify(trailingSlash)})`,
    )
  }
  if (options?.strict !== undefined) {
    if (typeof options.strict !== "boolean") {
      throw new TypeError("strict must be a boolean")
    }
    const fromStrict: TrailingSlashMode = options.strict ? "strict" : "ignore"
    if (trailingSlash !== undefined && trailingSlash !== fromStrict) {
      throw new TypeError(
        `conflicting options: trailingSlash="${trailingSlash}" and strict=${options.strict}`,
      )
    }
    return fromStrict
  }
  return trailingSlash ?? "strict"
}

export function createApp<State extends object = {}, const Base extends string = string>(
  options: AppOptions<State, Base>,
): App<State, {}, NormalizeAppBase<Base>>
export function createApp<State extends object = {}, const Base extends string = string>(
  initialState?: InitialState<State>,
  options?: AppOptions<State, Base>,
): App<State, {}, NormalizeAppBase<Base>>
export function createApp<State extends object = {}>(
  initialStateOrOptions?: InitialState<State> | AppOptions<State>,
  options?: AppOptions<State>,
): App<State, any, any> {
  if (arguments.length < 2 && isAppOptions(initialStateOrOptions)) {
    return new App<State>(initialStateOrOptions.initialState, initialStateOrOptions)
  }
  return new App<State>(
    initialStateOrOptions as InitialState<State> | undefined,
    options,
  )
}

/**
 * Create an app from an explicit `AppOptions` object without the runtime
 * options/state key heuristic used by `createApp()`. Use this when state has
 * option-like keys or when `{ initialState }` must always mean options.
 */
export function createAppWithOptions<
  State extends object = {},
  const Base extends string = string,
>(
  options: AppOptions<State, Base> = {},
): App<State, {}, NormalizeAppBase<Base>> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("createAppWithOptions options must be an object")
  }
  return new App<State>(
    options.initialState,
    options,
  ) as App<State, {}, NormalizeAppBase<Base>>
}

/**
 * Create an app through a route-definition callback. Return the chained app
 * or an array/tuple of chained route/group apps from the callback to preserve
 * its typed route map; returning void keeps the app with an empty route map
 * (runtime registrations still apply). Passing a prefix as the first argument
 * bakes a base path into the returned app, acting as a typed group builder.
 */
export function defineRoutes<State extends object = {}, const R = unknown>(
  register: (app: App<State, {}, "">) => R,
): DefinedRoutesApp<State, "", R>
export function defineRoutes<
  State extends object = {},
  const Prefix extends string = string,
  const R = unknown,
>(
  prefix: Prefix,
  register: (app: App<State, {}, NormalizeAppBase<Prefix>>) => R,
): DefinedRoutesApp<State, NormalizeAppBase<Prefix>, R>
export function defineRoutes<State extends object = {}>(
  prefixOrRegister: string | ((app: App<State, {}, any>) => unknown),
  maybeRegister?: (app: App<State, {}, any>) => unknown,
): App<State, any, any> {
  const prefixed = typeof prefixOrRegister === "string"
  const register = prefixed ? maybeRegister : prefixOrRegister
  if (typeof register !== "function") {
    throw new TypeError(`defineRoutes callback must be a function (got ${typeof register})`)
  }
  const app = prefixed
    ? new App<State>(undefined, { basePath: prefixOrRegister })
    : createApp<State>()
  const result = register(app)
  if (isThenable(result)) {
    throw new TypeError(
      "defineRoutes callbacks must be synchronous; an async callback's registrations would race toBun()/start()",
    )
  }
  return (result instanceof App ? result : app) as App<State, any, any>
}

const WS_HANDLERS = Symbol("mushiki.wsHandlers")

function makeWsData<State>(
  ctx: Context<State>,
  handlers: WsHandlers<State, any>,
): WsData<State, any> {
  const init = handlers.data
  const data =
    typeof init === "function"
      ? (init as (ctx: Context<State>) => unknown)(ctx)
      : init
  const wsData: WsData<State, any> = {
    req: ctx.req,
    params: ctx.params,
    state: ctx.state,
    route: ctx.route ?? "",
    signal: ctx.signal,
    clientIp: ctx.clientIp,
    server: ctx.server,
    path: ctx.path,
    query: ctx.query,
    log: ctx.log,
    data,
  } as WsData<State, any>
  Object.defineProperty(wsData, WS_HANDLERS, {
    value: handlers,
    enumerable: false,
  })
  return wsData
}

function makeWsHandshakeHandler<State>(
  handlers: WsHandlers<State, any>,
): Handler<State> {
  return (ctx) => {
    if (!isWebSocketUpgrade(ctx.req)) {
      return new Response("Upgrade Required", {
        status: 426,
        headers: { upgrade: "websocket", connection: "Upgrade" },
      })
    }
    if (!ctx.server) {
      return new Response("WebSocket upgrade failed", { status: 400 })
    }
    const data = makeWsData(ctx, handlers)
    const server = ctx.server as Bun.Server<WsData<State, any>>
    const upgraded = server.upgrade(ctx.req, { data } as any)
    if (!upgraded) {
      return new Response("WebSocket upgrade failed", { status: 400 })
    }
    return undefined as unknown as Response
  }
}

type WsCallbackName = "open" | "message" | "close" | "drain" | "ping" | "pong"

const WS_CALLBACK_NAMES = new Set<PropertyKey>([
  "open",
  "message",
  "close",
  "drain",
  "ping",
  "pong",
  "data",
])

function reportWsError(
  source: WsHandlers<any, any>,
  ws: Bun.ServerWebSocket<any>,
  error: unknown,
  phase: WsCallbackName,
): void {
  const onError = (source as WsHandlers<any, any>).error
  if (typeof onError === "function") {
    try {
      const result = onError(error, ws as WsSocket<any, any>)
      if (isThenable(result)) {
        Promise.resolve(result).catch((handlerError) => {
          console.error(`WebSocket error handler failed after ${phase}`, handlerError)
        })
      }
    } catch (handlerError) {
      console.error(`WebSocket error handler failed after ${phase}`, handlerError)
    }
    return
  }
  console.error(`WebSocket ${phase} handler failed`, error)
}

function dispatchWsCallback(
  source: WsHandlers<any, any> | undefined,
  ws: Bun.ServerWebSocket<any>,
  phase: WsCallbackName,
  args: unknown[],
): void {
  if (!source) return
  const callback = (source as Record<string, unknown>)[phase]
  if (typeof callback !== "function") return
  try {
    const result = (callback as (...values: unknown[]) => unknown).call(
      source,
      ws,
      ...args,
    )
    if (isThenable(result)) {
      Promise.resolve(result).catch((error) =>
        reportWsError(source, ws, error, phase),
      )
    }
  } catch (error) {
    reportWsError(source, ws, error, phase)
  }
}

function makeCompositeWebSocketHandler(
  globalHandler: Bun.WebSocketHandler<any> | undefined,
): Bun.WebSocketHandler<any> {
  const dispatch = (
    phase: WsCallbackName,
    ws: Bun.ServerWebSocket<any>,
    args: unknown[],
  ) => {
    const endpoint = (ws.data as Record<symbol, unknown> | undefined)?.[
      WS_HANDLERS
    ] as WsHandlers<any, any> | undefined
    dispatchWsCallback(endpoint ?? globalHandler, ws, phase, args)
  }

  const handler: Bun.WebSocketHandler<any> = {
    message(ws, message) {
      dispatch("message", ws, [message])
    },
    open(ws) {
      dispatch("open", ws, [])
    },
    close(ws, code, reason) {
      dispatch("close", ws, [code, reason])
    },
    drain(ws) {
      dispatch("drain", ws, [])
    },
    ping(ws, data) {
      dispatch("ping", ws, [data])
    },
    pong(ws, data) {
      dispatch("pong", ws, [data])
    },
  }

  if (globalHandler) {
    const target = handler as unknown as Record<string, unknown>
    const source = globalHandler as unknown as Record<string, unknown>
    for (const key of Object.keys(source)) {
      if (WS_CALLBACK_NAMES.has(key)) continue
      target[key] = source[key]
    }
  }

  return handler
}

function waitAtMost<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  if (ms <= 0) return Promise.resolve(undefined)
  return new Promise<T | undefined>((resolve) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      resolve(undefined)
    }, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    promise.then((value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(value)
    })
  })
}

async function runWithTimeout(
  hook: () => void | Promise<void>,
  ms: number,
): Promise<void> {
  if (ms <= 0) {
    await Promise.resolve().then(hook)
    return
  }
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      reject(new Error(`shutdown hook timed out after ${ms}ms`))
    }, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })
  try {
    await Promise.race([Promise.resolve().then(hook), timeout])
  } finally {
    if (!timedOut && timer !== undefined) clearTimeout(timer)
  }
}

// Root contexts resolve `ctx.signal` through the lifecycle runtime so graceful
// shutdown and timeout signals compose with client disconnect. The shared core
// context provides the remaining lazy prototype accessors.
function getRootContextSignal(this: RequestContext<any>): AbortSignal {
  const existing = (this as any)[RESOLVED_SIGNAL] as AbortSignal | undefined
  if (existing !== undefined) return existing
  const signal = signalForContext(this as unknown as Context<any>)
  ;(this as any)[RESOLVED_SIGNAL] = signal
  return signal
}

function setRootContextSignal(this: RequestContext<any>, value: AbortSignal): void {
  ;(this as any)[RESOLVED_SIGNAL] = value
}

Object.defineProperty(RequestContext.prototype, "signal", {
  enumerable: true,
  configurable: true,
  get: getRootContextSignal,
  set: setRootContextSignal,
})

function rootMakeContext<State>(
  req: Request,
  server: Bun.Server<any> | undefined,
  initialState: ResolvedInitialState<State>,
  cloneParams: boolean,
  route: string | undefined,
  runtime?: unknown,
  epoch?: number,
): Context<State> {
  const params = cloneParams
    ? (req as Request & { params?: Record<string, string> }).params
    : undefined
  const ctx = new RequestContext<State>(
    req,
    params ? { ...params } : null,
    initialState === (EMPTY_INITIAL_STATE as unknown as () => State)
      ? null
      : initialState(),
    server,
    route,
  ) as unknown as Context<State>
  ;(ctx as any)[LIFECYCLE_RUNTIME] = runtime
  if (epoch !== undefined && epoch !== 0) {
    ;(ctx as any)[LIFECYCLE_EPOCH] = epoch
  }
  return ctx
}

// Spreading a RequestContext only copies own fields, so restore lazy
// prototype accessors on replacement contexts.
const restoreReplacedContext: ContextRestorer = (ctx, c) => {
  if (!("signal" in (c as any))) (c as Context<any>).signal = ctx.signal
  if (!("clientIp" in (c as any))) {
    const ip = ctx.clientIp
    if (ip !== undefined) (c as Context<any>).clientIp = ip
  }
  if (!("params" in (c as any))) (c as any).params = ctx.params
  if (!("state" in (c as any))) (c as any).state = ctx.state
  if (!("path" in (c as any))) (c as any).path = ctx.path
  if (!("query" in (c as any))) (c as any).query = ctx.query
  const log = (ctx as any).log
  if (log !== undefined) {
    if (!("log" in (c as any))) (c as any).log = log
    const state = (c as any).state
    if (state !== null && typeof state === "object" && !("log" in state)) {
      try {
        state.log = log
      } catch {
        // A frozen replacement state keeps ctx.log as the primary accessor.
      }
    }
  }
}

const REQUEST_PATHNAME = Symbol("mushiki.requestPathname")

function rootPathnameOf(ctx: Context<any>): string {
  const cached = (ctx as Record<symbol, string | undefined>)[PATHNAME]
  if (typeof cached === "string") return cached
  const preset = (ctx.req as Request & { [REQUEST_PATHNAME]?: unknown })[
    REQUEST_PATHNAME
  ]
  if (typeof preset === "string") {
    ;(ctx as Record<symbol, string>)[PATHNAME] = preset
    return preset
  }
  const rawUrl = ctx.req.url
  const url = typeof rawUrl === "string" ? rawUrl : String(rawUrl)
  let pathname: string
  const fast = fastPathname(url)
  if (fast !== undefined) {
    pathname = fast
  } else {
    try {
      const parsed = new URL(url)
      const p = parsed.pathname
      pathname = typeof p === "string" ? p : String(p)
    } catch {
      pathname = url
    }
  }
  // Bun.serve() collapses repeated leading slashes in the request target
  // (`//api/x` arrives as `/api/x`), and the route matcher does the same.
  // Normalize here too so scoped middleware cannot be skipped by a leading
  // slash while Bun's router still dispatches the route.
  while (pathname.startsWith("//")) {
    pathname = pathname.slice(1)
  }
  ;(ctx as Record<symbol, string>)[PATHNAME] = pathname
  return pathname
}

function trailingSlashSuffix(path: string): string {
  let index = path.length
  while (index > 0 && path.charCodeAt(index - 1) === 47) index--
  return path.slice(index)
}

function requestQuery(url: string): string {
  const hash = url.indexOf("#")
  const end = hash === -1 ? url.length : hash
  const query = url.indexOf("?")
  if (query === -1 || query > end) return ""
  return url.slice(query, end)
}

/**
 * Build the handler for a non-canonical slash variant in "redirect" mode.
 * Redirects are permanent and method-preserving (308 for every method), keep
 * the query string, and preserve the matched concrete path (including params
 * and optional-expansion shapes) while toggling the declared trailing slash.
 */
function makeTrailingSlashRedirect<State>(
  aliasPath: string,
  canonicalPath: string,
): Handler<State> {
  const fromSuffix = trailingSlashSuffix(aliasPath)
  const toSuffix = trailingSlashSuffix(canonicalPath)
  const fromLength = fromSuffix.length
  return (ctx) => {
    let pathname = rootPathnameOf(ctx)
    if (fromLength > 0) {
      pathname = pathname.slice(0, pathname.length - fromLength) || "/"
    }
    if (toSuffix !== "") pathname += toSuffix
    const query = requestQuery(ctx.req.url)
    return new Response(null, {
      status: 308,
      headers: { location: query === "" ? pathname : pathname + query },
    })
  }
}

function isSafeRelativeUrlChar(code: number): boolean {
  if (code >= 48 && code <= 57) return true // 0-9
  if (code >= 65 && code <= 90) return true // A-Z
  if (code >= 97 && code <= 122) return true // a-z
  switch (code) {
    case 33: // !
    case 35: // #
    case 36: // $
    case 37: // %
    case 38: // &
    case 40: // (
    case 41: // )
    case 42: // *
    case 43: // +
    case 44: // ,
    case 45: // -
    case 46: // .
    case 47: // /
    case 58: // :
    case 59: // ;
    case 61: // =
    case 63: // ?
    case 64: // @
    case 91: // [
    case 93: // ]
    case 95: // _
    case 126: // ~
      return true
    default:
      return false
  }
}

function isDotSegment(input: string, start: number, end: number): boolean {
  const length = end - start
  if (length === 1) return input.charCodeAt(start) === 46
  if (length === 2) {
    return input.charCodeAt(start) === 46 && input.charCodeAt(start + 1) === 46
  }
  return false
}

/**
 * Returns the pathname end offset when `http://localhost${input}` is exactly
 * what `new URL(input, "http://localhost").href` would produce, or -1 to use
 * the URL parser. Caller guarantees a single leading slash. Conservative:
 * dot segments, backslashes, path percent escapes, whitespace/control/non-
 * ASCII characters, and other percent-encoded bytes all take the fallback.
 */
function safeRelativePathEnd(input: string): number {
  const length = input.length
  let segmentStart = 1
  let pathEnd = length
  let inPath = true
  for (let i = 1; i < length; i++) {
    const code = input.charCodeAt(i)
    if (inPath) {
      if (code === 63 || code === 35) {
        if (isDotSegment(input, segmentStart, i)) return -1
        pathEnd = i
        inPath = false
        continue
      }
      if (code === 47) {
        if (isDotSegment(input, segmentStart, i)) return -1
        segmentStart = i + 1
        continue
      }
      if (code === 37) return -1
    }
    if (!isSafeRelativeUrlChar(code)) return -1
  }
  if (inPath && isDotSegment(input, segmentStart, length)) return -1
  return pathEnd
}

/**
 * Allocation-light pathname extraction for the common absolute-URL case.
 * Returns undefined for inputs where the WHATWG URL parser would rewrite
 * the path (dot segments, backslashes, percent-encoded dots) or when the
 * URL is not absolute, so callers fall back to `new URL()`.
 */
function fastPathname(url: string): string | undefined {
  let i: number
  if (url.startsWith("http://")) i = 7
  else if (url.startsWith("https://")) i = 8
  else {
    const scheme = url.indexOf("://")
    if (scheme === -1) return undefined
    i = scheme + 3
  }
  const length = url.length
  while (i < length) {
    const code = url.charCodeAt(i)
    if (code === 47) break
    if (code === 63 || code === 35) return "/"
    i++
  }
  if (i >= length) return "/"
  const start = i
  let end = length
  for (; i < length; i++) {
    const code = url.charCodeAt(i)
    if (code === 63 || code === 35) {
      end = i
      break
    }
    if (code === 92) return undefined
    if (code === 47 && i + 1 < length && url.charCodeAt(i + 1) === 46) {
      return undefined
    }
    if (code === 37 && i + 2 < length) {
      const c1 = url.charCodeAt(i + 1) | 32
      const c2 = url.charCodeAt(i + 2) | 32
      if (c1 === 50 && c2 === 101) return undefined
    }
  }
  return url.slice(start, end)
}

function resolveFinalizers<State>(
  entries: readonly FinalizerEntry<State>[],
): FinalizeHandler<State>[] | undefined {
  if (entries.length === 0) return undefined
  const handlers: FinalizeHandler<State>[] = []
  for (const entry of entries) {
    if (entry.scope === undefined || entry.scope === "/") {
      handlers.push(entry.handler)
      continue
    }
    const scope = entry.scope
    const prefix = scope + "/"
    const hook = entry.handler
    handlers.push((ctx, response) => {
      const pathname = rootPathnameOf(ctx)
      return inScopePath(scope, pathname, prefix) ? hook(ctx, response) : response
    })
  }
  return handlers
}

function finishErrorResult<State>(
  result: Response | Promise<Response>,
  req: Request,
  lifecycle: LifecycleRuntime,
  route: string | undefined,
  epoch: number,
  ctx?: Context<State>,
  finalizers?: readonly FinalizeHandler<any>[],
  initialState?: () => State,
): Response | Promise<Response> {
  if (result instanceof Promise) {
    return result.then(
      (response) =>
        finishRouteResponse(
          req,
          lifecycle,
          route,
          epoch,
          response,
          ctx,
          finalizers,
          initialState,
        ),
      (error) => {
        failRouteRequest(req, lifecycle, epoch, error)
        throw error
      },
    )
  }
  return finishRouteResponse(
    req,
    lifecycle,
    route,
    epoch,
    result,
    ctx,
    finalizers,
    initialState,
  )
}

/**
 * Fast path for the default 404/405 fallback with no middleware, finalizers,
 * or custom notFound handler: no RequestContext allocation is needed.
 */
function wrapDefaultFallback(
  routeAllows: RouteAllowTable,
  lifecycle: LifecycleRuntime,
): RouteHandler {
  const notFoundSnapshot = new Response("Not Found", {
    status: 404,
    headers: { "cache-control": "no-store" },
  })
  return (req) => {
    if (lifecycle.rejecting()) return drainResponse()
    const epoch = lifecycle.beginRequest()
    let pathname: string
    const preset = (req as Request & { [REQUEST_PATHNAME]?: unknown })[
      REQUEST_PATHNAME
    ]
    if (typeof preset === "string") {
      pathname = preset
    } else {
      const fast = fastPathname(req.url)
      if (fast !== undefined) {
        pathname = fast
      } else {
        try {
          pathname = new URL(req.url).pathname
        } catch {
          pathname = req.url
        }
      }
      while (pathname.startsWith("//")) {
        pathname = pathname.slice(1)
      }
    }
    const notAllowed = methodNotAllowedForPath(routeAllows, pathname)
    const response =
      notAllowed ?? new Response("Not Found", notFoundSnapshot)
    return finishRouteResponseSync(req, lifecycle, undefined, epoch, response, true)
  }
}

function handleErrorResult<State>(
  error: unknown,
  ctx: Context<State>,
  req: Request,
  lifecycle: LifecycleRuntime,
  route: string | undefined,
  epoch: number,
  handleError: ErrorSink<State>,
  finalizers?: readonly FinalizeHandler<any>[],
  initialState?: () => State,
): Response | Promise<Response> {
  return finishErrorResult(
    handleError(error, ctx),
    req,
    lifecycle,
    route,
    epoch,
    ctx,
    finalizers,
    initialState,
  )
}

function completeResponseResult<State>(
  result: Response | Promise<Response>,
  ctx: Context<State>,
  req: Request,
  lifecycle: LifecycleRuntime,
  route: string | undefined,
  epoch: number,
  handleError: ErrorSink<State>,
  finalizers?: readonly FinalizeHandler<any>[],
  initialState?: () => State,
): Response | Promise<Response> {
  if (result instanceof Response) {
    return finishRouteResponse(
      req,
      lifecycle,
      route,
      epoch,
      result,
      ctx,
      finalizers,
      initialState,
    )
  }
  if (result instanceof Promise || isThenable(result)) {
    const promise = result instanceof Promise ? result : Promise.resolve(result)
    return promise.then(
      (response) => {
        let checked: Response
        try {
          checked = assertResponse(response, "handler/middleware", req)
        } catch (error) {
          return handleErrorResult(
            error,
            ctx,
            req,
            lifecycle,
            route,
            epoch,
            handleError,
            finalizers,
            initialState,
          )
        }
        return finishRouteResponse(
          req,
          lifecycle,
          route,
          epoch,
          checked,
          ctx,
          finalizers,
          initialState,
        )
      },
      (error) =>
        handleErrorResult(
          error,
          ctx,
          req,
          lifecycle,
          route,
          epoch,
          handleError,
          finalizers,
          initialState,
        ),
    )
  }
  let checked: Response
  try {
    checked = assertResponse(result, "handler/middleware", req)
  } catch (error) {
    return handleErrorResult(
      error,
      ctx,
      req,
      lifecycle,
      route,
      epoch,
      handleError,
      finalizers,
      initialState,
    )
  }
  return finishRouteResponse(
    req,
    lifecycle,
    route,
    epoch,
    checked,
    ctx,
    finalizers,
    initialState,
  )
}

/**
 * Specialized path for middleware chains (including bare handlers with an
 * empty chain): prebuilds the chain once and merges lifecycle/error completion
 * into a single promise hop (the generic compose + wrapRoute path adds an
 * extra .then layer).
 */
function wrapMiddlewareHandler<State>(
  handler: Handler<State>,
  chain: Middleware<State>[],
  handleError: ErrorSink<State>,
  initialState: ResolvedInitialState<State>,
  cloneParams: boolean,
  route: string | undefined,
  lifecycle: LifecycleRuntime,
  allowDuringDrain: boolean,
  finalizers?: readonly FinalizeHandler<any>[],
): RouteHandler {
  const next = linkMiddlewareChain(handler, chain, restoreReplacedContext)
  const hasFinalizers = finalizers !== undefined && finalizers.length > 0
  return (req, server) => {
    if (!allowDuringDrain && lifecycle.rejecting()) {
      if (!hasFinalizers) return drainResponse()
      return runAppFinalizers(
        finalizers!,
        makeDrainContext(req, server, route, initialState),
        drainResponse(),
      )
    }
    const epoch = lifecycle.beginRequest()
    let ctx: Context<State>
    try {
      ctx = rootMakeContext<State>(
        req,
        server,
        initialState,
        cloneParams,
        route,
        lifecycle,
        epoch,
      )
    } catch (error) {
      failRouteRequest(req, lifecycle, epoch, error)
      throw error
    }
    let result: Response | Promise<Response>
    try {
      result = next(ctx)
    } catch (error) {
      return handleErrorResult(
        error,
        ctx,
        req,
        lifecycle,
        route,
        epoch,
        handleError,
        finalizers,
        initialState,
      )
    }
    if (result instanceof Response && !hasFinalizers) {
      return finishRouteResponseSync(req, lifecycle, route, epoch, result)
    }
    return completeResponseResult(
      result,
      ctx,
      req,
      lifecycle,
      route,
      epoch,
      handleError,
      finalizers,
      initialState,
    )
  }
}

function wrapRoute<State>(
  handler: RouteHandler,
  route: string | undefined,
  lifecycle: LifecycleRuntime,
  allowDuringDrain = false,
  finalizers?: readonly FinalizeHandler<any>[],
  initialState?: ResolvedInitialState<State>,
): RouteHandler {
  const composed = handler as unknown as ComposedHandler
  if (finalizers === undefined || finalizers.length === 0) {
    return (req, server) => {
      if (!allowDuringDrain && lifecycle.rejecting()) return drainResponse()
      const epoch = lifecycle.beginRequest()
      let result: Response | Promise<Response>
      try {
        result = composed(req, server, lifecycle, epoch)
      } catch (error) {
        failRouteRequest(req, lifecycle, epoch, error)
        throw error
      }
      if (result instanceof Promise) {
        return result.then(
          (response) => finishRouteResponse(req, lifecycle, route, epoch, response),
          (error) => {
            failRouteRequest(req, lifecycle, epoch, error)
            throw error
          },
        )
      }
      return finishRouteResponse(req, lifecycle, route, epoch, result)
    }
  }
  return (req, server) => {
    if (!allowDuringDrain && lifecycle.rejecting()) {
      return runAppFinalizers(
        finalizers,
        makeDrainContext(req, server, route, initialState),
        drainResponse(),
      )
    }
    const epoch = lifecycle.beginRequest()
    let ctx: Context<any> | undefined
    const capture = (context: Context<any>) => {
      ctx = context
    }
    let result: Response | Promise<Response>
    try {
      result = composed(req, server, lifecycle, epoch, capture)
    } catch (error) {
      failRouteRequest(req, lifecycle, epoch, error)
      throw error
    }
    if (result instanceof Promise) {
      return result.then(
        (response) =>
          finishRouteResponse(
            req,
            lifecycle,
            route,
            epoch,
            response,
            ctx,
            finalizers,
            initialState,
          ),
        (error) => {
          failRouteRequest(req, lifecycle, epoch, error)
          throw error
        },
      )
    }
    return finishRouteResponse(
      req,
      lifecycle,
      route,
      epoch,
      result,
      ctx,
      finalizers,
      initialState,
    )
  }
}

function toRouteValue<State>(
  handler: Handler<State> | StaticRouteValue,
  chain: Middleware<State>[],
  handleError: ErrorSink<State>,
  initialState: ResolvedInitialState<State>,
  cloneParams: boolean,
  route: string,
  lifecycle: LifecycleRuntime,
  finalizers?: readonly FinalizeHandler<any>[],
  allowDuringDrain = typeof handler === "function" && isAllowDuringDrain(handler),
): RouteHandler | StaticRouteValue {
  if (typeof handler === "function") {
    return wrapMiddlewareHandler(
      handler,
      chain,
      handleError,
      initialState,
      cloneParams,
      route,
      lifecycle,
      allowDuringDrain,
      finalizers,
    )
  }
  // Bun-native fast path: no middleware and no finalize hooks, Bun serves the
  // value directly (zero-copy files, HTML live reload, directory routes).
  if (chain.length === 0 && (finalizers === undefined || finalizers.length === 0)) {
    return handler
  }
  return wrapRoute(
    compose(
      staticTerminal(handler, route),
      chain,
      handleError,
      initialState,
      cloneParams,
      route,
      restoreReplacedContext,
      rootMakeContext,
    ),
    route,
    lifecycle,
    false,
    finalizers,
    initialState,
  )
}

// A static value as a per-request factory, so middleware still runs.
// HTMLBundle can only be served by Bun itself — no factory exists.
function staticTerminal<State>(value: StaticRouteValue, route: string): Next<State> {
  if (value instanceof Response) {
    const snapshot = value
    const body = snapshot.body === null ? null : staticResponseBody(snapshot)
    return () => responseWithSnapshotBody(snapshot, body)
  }

  if (value instanceof Blob) {
    const file = value as Bun.BunFile
    return () => new Response(file)
  }

  if (isDirRoute(value)) {
    return (ctx) => serveStaticDirValue(value, ctx!.req, route)
  }

  throw new Error(
    "Static HTMLBundle routes cannot have middleware or finalize; use a function handler instead",
  )
}

// --- In-process route matching for App.request() and 405 detection -------
//
// Under Bun.serve() Bun's own router dispatches successful requests. The
// rules below reproduce Bun's observable behavior for App.request() (see
// its docs) and for the fetch-fallback 405 check, which only needs to know
// whether a path matched any route pattern: segment kinds rank exact <
// :param < trailing /*, compared left to right, and identical shapes
// resolve to the later registration.

type SegmentKind = 0 | 1 | 2 // exact, param, wildcard

type RoutePatternMeta = {
  /** Pattern segments split on "/". */
  s: string[]
  /** Segment kinds: 0 exact, 1 :param, 2 trailing * wildcard. */
  k: SegmentKind[]
  /** Param name per segment index (undefined for non-params). */
  p: Array<string | undefined>
  /** True when any segment is a param or trailing wildcard. */
  d: boolean
  /** Fast descriptor for a single trailing :param. */
  n?: string
  st?: number
  pr?: string
}

/** Parse a concrete route pattern once; shared by route tables and matchers. */
function parseRoutePattern(pattern: string): RoutePatternMeta {
  const segments = pattern.split("/")
  const kinds: SegmentKind[] = []
  const paramNames: Array<string | undefined> = new Array(segments.length)
  let dynamic = false
  let paramCount = 0
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    const isLast = i === segments.length - 1
    if (segment === "*" && isLast) {
      kinds.push(2)
      dynamic = true
    } else if (segment.startsWith(":")) {
      kinds.push(1)
      dynamic = true
      paramCount++
      const name = segment.slice(1)
      if (name !== "") paramNames[i] = name
    } else {
      kinds.push(0)
    }
  }
  const lastSegment = segments[segments.length - 1]!
  const singleParamName =
    paramCount === 1 &&
    kinds[kinds.length - 1] === 1 &&
    paramNames[paramNames.length - 1] !== undefined
      ? paramNames[paramNames.length - 1]
      : undefined
  const singleParamStart =
    singleParamName !== undefined
      ? pattern.length - lastSegment.length
      : undefined
  const singleParamPrefix =
    singleParamStart !== undefined ? pattern.slice(0, singleParamStart) : undefined
  return {
    s: segments,
    k: kinds,
    p: paramNames,
    d: dynamic,
    n: singleParamName,
    st: singleParamStart,
    pr: singleParamPrefix,
  }
}

type RouteAllowTable = {
  exact: Map<string, Method[]>
  dynamic: Array<{ s: string[]; k: SegmentKind[]; m: Method[] }>
  cache: Map<string, Response | null>
}

/**
 * Snapshot the effective route table (including auto HEAD/OPTIONS) for 405
 * detection. Literal patterns use an exact pathname map; param/wildcard
 * patterns are checked with the same matcher as App.request().
 */
function compileRouteAllows(
  routes: Routes,
  patternMeta?: ReadonlyMap<string, RoutePatternMeta>,
): RouteAllowTable {
  const exact = new Map<string, Method[]>()
  const dynamic: RouteAllowTable["dynamic"] = []
  for (const [pattern, entry] of Object.entries(routes)) {
    const methods: Method[] = []
    for (const method of ALLOW_METHOD_ORDER) {
      if (entry[method] !== undefined) methods.push(method)
    }
    if (methods.length === 0) continue
    const meta = patternMeta?.get(pattern) ?? parseRoutePattern(pattern)
    if (meta.d) {
      dynamic.push({ s: meta.s, k: meta.k, m: methods })
    } else {
      exact.set(pattern, methods)
    }
  }
  return { exact, dynamic, cache: new Map() }
}

/**
 * Union of methods from every route pattern matching the pathname. A method
 * is allowed if any matching pattern registers it, because Bun's method-first
 * dispatch would route that method to the best matching pattern.
 */
function methodNotAllowedForPath(
  table: RouteAllowTable,
  pathname: string,
): Response | undefined {
  const cached = table.cache.get(pathname)
  if (cached !== undefined) {
    if (cached === null) return undefined
    return new Response("Method Not Allowed", cached)
  }
  let allow: Set<Method> | undefined
  const exact = table.exact.get(pathname)
  if (exact !== undefined) allow = new Set(exact)
  if (table.dynamic.length > 0) {
    for (let i = 0; i < table.dynamic.length; i++) {
      const route = table.dynamic[i]!
      if (!matchSegments(route.s, route.k, pathname)) continue
      if (allow === undefined) allow = new Set()
      for (let j = 0; j < route.m.length; j++) {
        allow.add(route.m[j]!)
      }
    }
  }
  if (allow === undefined) {
    if (table.cache.size < 1024) table.cache.set(pathname, null)
    return undefined
  }
  let header = ""
  for (const method of ALLOW_METHOD_ORDER) {
    if (!allow.has(method)) continue
    header = header === "" ? method : `${header}, ${method}`
  }
  const template = new Response("Method Not Allowed", {
    status: 405,
    headers: { allow: header, "cache-control": "no-store" },
  })
  if (table.cache.size < 1024) table.cache.set(pathname, template)
  return new Response("Method Not Allowed", template)
}

type CompiledRouteMatch = {
  pattern: string
  handler: RouteHandler | StaticRouteValue
}

type CompiledDynamicRoute = CompiledRouteMatch &
  RoutePatternMeta & {
    order: number
  }

type RequestMatcher = {
  exactByMethod: Record<string, Map<string, CompiledRouteMatch>>
  dynamicByMethod: Record<string, CompiledDynamicRoute[]>
}

function compileRequestMatcher(
  routes: Routes,
  patternMeta?: ReadonlyMap<string, RoutePatternMeta>,
): RequestMatcher {
  const exactByMethod = Object.create(null) as Record<
    string,
    Map<string, CompiledRouteMatch>
  >
  const dynamicByMethod = Object.create(null) as Record<
    string,
    CompiledDynamicRoute[]
  >
  let order = 0
  for (const [pattern, handlers] of Object.entries(routes)) {
    const meta = patternMeta?.get(pattern) ?? parseRoutePattern(pattern)
    for (const method of Object.keys(handlers)) {
      const handler = handlers[method as Method]
      if (handler === undefined) continue
      const match: CompiledRouteMatch = { pattern, handler }
      if (meta.d) {
        let list = dynamicByMethod[method]
        if (list === undefined) {
          list = []
          dynamicByMethod[method] = list
        }
        list.push({ pattern, handler, order, ...meta })
      } else {
        let map = exactByMethod[method]
        if (map === undefined) {
          map = new Map()
          exactByMethod[method] = map
        }
        map.set(pattern, match)
      }
    }
    order++
  }
  // Sort once so the first matching dynamic route for a method is the
  // winner: exact segments beat params beat a trailing wildcard, and an
  // identical shape resolves to the later registration (as in Bun).
  for (const method of Object.keys(dynamicByMethod)) {
    dynamicByMethod[method]!.sort((a, b) => {
      const kinds = compareKinds(a.k, b.k)
      return kinds !== 0 ? kinds : b.order - a.order
    })
  }
  return { exactByMethod, dynamicByMethod }
}

/**
 * Match a compiled pattern against a raw pathname without splitting it.
 * Segments are compared in place so failed candidates allocate nothing.
 */
function matchSegments(
  segments: string[],
  kinds: SegmentKind[],
  pathname: string,
): boolean {
  const length = segments.length
  const pathLength = pathname.length
  let start = 0
  let exists = true
  for (let i = 0; i < length; i++) {
    const kind = kinds[i]!
    if (kind === 2) {
      // Trailing wildcard: consumes the remaining segments, but at least
      // one must be present — "/files/*" matches "/files/" (one empty
      // segment) and "/files/a/b", never "/files".
      return exists
    }
    if (!exists) return false
    const slash = pathname.indexOf("/", start)
    const end = slash === -1 ? pathLength : slash
    if (kind === 1) {
      // A param matches exactly one non-empty segment.
      if (end === start) return false
    } else {
      // Exact segments compare against the raw (percent-encoded) pathname,
      // so a route registered as "/a%20b" matches "/a%20b", not "/a b".
      const segment = segments[i]!
      if (end - start !== segment.length) return false
      if (segment.length !== 0 && !pathname.startsWith(segment, start)) return false
    }
    if (slash === -1) exists = false
    else start = slash + 1
  }
  return !exists
}

function buildParams(
  route: CompiledDynamicRoute,
  pathname: string,
): Record<string, string> {
  const singleStart = route.st
  if (singleStart !== undefined) {
    const name = route.n!
    const value =
      pathname.indexOf("%", singleStart) === -1
        ? pathname.slice(singleStart)
        : decodeParam(pathname.slice(singleStart))
    const params: Record<string, string> = {}
    if (name === "__proto__") {
      Object.defineProperty(params, name, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    } else {
      params[name] = value
    }
    return params
  }
  const kinds = route.k
  const paramNames = route.p
  const length = kinds.length
  const pathLength = pathname.length
  let start = 0
  let params: Record<string, string> | undefined
  for (let i = 0; i < length; i++) {
    const kind = kinds[i]!
    if (kind === 2) break
    const slash = pathname.indexOf("/", start)
    const end = slash === -1 ? pathLength : slash
    if (kind === 1) {
      const name = paramNames[i]
      if (name !== undefined) {
        if (params === undefined) params = {}
        const value = decodeParam(pathname.slice(start, end))
        if (name === "__proto__") {
          // Define an own data property instead of invoking the prototype
          // setter, so dangerous names cannot pollute Object.prototype.
          Object.defineProperty(params, name, {
            value,
            enumerable: true,
            configurable: true,
            writable: true,
          })
        } else {
          params[name] = value
        }
      }
    }
    if (slash === -1) break
    start = slash + 1
  }
  return params ?? {}
}

function matchCompiledRoute(
  matcher: RequestMatcher,
  method: string,
  pathname: string,
  req: Request,
): CompiledRouteMatch | undefined {
  const reqWithParams = req as Request & { params?: Record<string, string> }
  const exactMap = matcher.exactByMethod[method]
  if (exactMap !== undefined) {
    const exact = exactMap.get(pathname)
    if (exact !== undefined) {
      reqWithParams.params = {}
      return exact
    }
  }
  const dynamic = matcher.dynamicByMethod[method]
  if (dynamic !== undefined) {
    for (let i = 0; i < dynamic.length; i++) {
      const route = dynamic[i]!
      const start = route.st
      if (start !== undefined) {
        if (
          pathname.length <= start ||
          !pathname.startsWith(route.pr!) ||
          pathname.indexOf("/", start) !== -1
        ) {
          continue
        }
      } else if (!matchSegments(route.s, route.k, pathname)) {
        continue
      }
      reqWithParams.params = buildParams(route, pathname)
      return route
    }
  }
  reqWithParams.params = {}
  return undefined
}

function compareKinds(a: SegmentKind[], b: SegmentKind[]): number {
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!
  }
  return a.length - b.length
}

/**
 * Percent-decode a param segment the way Bun's router does (Bun 1.5):
 * valid `%XX` sequences become bytes decoded as UTF-8 (invalid UTF-8
 * becomes U+FFFD), while malformed escapes (bad hex, truncated `%`)
 * stay literal instead of throwing like `decodeURIComponent`.
 */
function decodeParam(segment: string): string {
  if (!segment.includes("%")) return segment
  try {
    return decodeURIComponent(segment)
  } catch {
    const bytes: number[] = []
    const encoder = new TextEncoder()
    for (let i = 0; i < segment.length; ) {
      const char = segment.charCodeAt(i)
      if (char === 0x25) {
        const hex = segment.slice(i + 1, i + 3)
        if (hex.length === 2 && /^[0-9a-fA-F]{2}$/.test(hex)) {
          bytes.push(parseInt(hex, 16))
          i += 3
          continue
        }
        bytes.push(0x25)
        i += 1
        continue
      }
      const codePoint = segment.codePointAt(i)!
      const literal = String.fromCodePoint(codePoint)
      for (const byte of encoder.encode(literal)) bytes.push(byte)
      i += literal.length
    }
    return new TextDecoder().decode(new Uint8Array(bytes))
  }
}

function invokeRouteValue(
  value: RouteHandler | StaticRouteValue,
  req: Request,
  pattern: string,
): Response | Promise<Response> {
  if (typeof value === "function") return value(req)
  if (value instanceof Response) return freshStaticResponse(value)
  if (value instanceof Blob) return new Response(value as Bun.BunFile)
  if (isDirRoute(value)) return serveStaticDirValue(value, req, pattern)
  throw new Error("Static HTMLBundle routes are not supported by app.request()")
}

function serveStaticDirValue(
  value: Bun.Serve.DirectoryRouteOptions,
  req: Request,
  pattern: string,
): Promise<Response> {
  const branded = (value as unknown as Record<symbol, unknown>)[STATIC_DIR_HANDLER]
  const handler =
    typeof branded === "function"
      ? (branded as StaticDirHandler)
      : getStaticDirHandler()
  if (handler === undefined) {
    throw new Error(
      "static directory route JS fallback requires importing staticDir from mushiki/static-dir (or using staticDir()); raw { dir } routes remain Bun-native only without middleware or app.request()",
    )
  }
  return handler(value, req, pattern)
}


type HeadRead = { done: boolean; value?: Uint8Array }

const MAX_HEAD_SETTLE_STEPS = 8

/**
 * Bun strips HEAD response bodies on the wire while preserving headers,
 * including a `content-length` describing the body a GET would have sent.
 * Mirror that in-process so tests observe the same response shape.
 */
async function stripHeadBody(response: Response): Promise<Response> {
  if (!(response instanceof Response) || response.body === null) return response
  const headers = new Headers(response.headers)
  if (!headers.has("content-length")) {
    const reader = response.body.getReader()
    let total = 0
    let complete = false
    let settleSteps = 0
    try {
      while (true) {
        const pending = reader.read()
        let result = Bun.peek(pending) as HeadRead | Promise<HeadRead>
        if (result instanceof Promise) {
          // No synchronously available bytes: a live stream. Buffered
          // Responses can deliver chunks synchronously and close on a later
          // microtask, so give those a bounded number of microtask settles.
          if (total === 0 || settleSteps >= MAX_HEAD_SETTLE_STEPS) {
            pending.catch(() => {})
            break
          }
          settleSteps++
          await Promise.resolve()
          await Promise.resolve()
          result = Bun.peek(pending) as HeadRead | Promise<HeadRead>
          if (result instanceof Promise) {
            pending.catch(() => {})
            break
          }
        }
        if (result.done) {
          complete = true
          headers.set("content-length", String(total))
          break
        }
        total += result.value!.byteLength
      }
    } finally {
      if (!complete) {
        reader.cancel().catch(() => {})
      }
    }
  } else {
    // Body is discarded for HEAD; release streaming resources without reading.
    response.body.cancel().catch(() => {})
  }
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

export { forkContext } from "./middleware/internal.ts"
export { definePlugin } from "./middleware/plugin.ts"
export type {
  DuplicatePluginOption,
  IdentifiedPlugin,
  Plugin,
  PluginDefinition,
} from "./middleware/plugin.ts"
export { errorResponse, HttpError, isHttpError } from "./middleware/http-error.ts"
export type {
  ErrorEnvelope,
  ErrorResponseOptions,
  HttpErrorInit,
  HttpErrorOptions,
} from "./middleware/http-error.ts"
export { cors } from "./middleware/cors.ts"
export type { CorsOptions, CorsOrigin } from "./middleware/cors.ts"
export { helmet } from "./middleware/helmet.ts"
export type { HelmetOptions } from "./middleware/helmet.ts"
export { withHeaders } from "./middleware/headers.ts"
export type { HeaderPatch, HeaderPatchValue } from "./middleware/headers.ts"
export { html, json, redirect, stream, text, textStream } from "./middleware/response.ts"
export type {
  RedirectStatus,
  StreamChunk,
  StreamInit,
  StreamSource,
  TypedResponse,
} from "./middleware/response.ts"
export { health } from "./middleware/health.ts"
export type { HealthOptions } from "./middleware/health.ts"
export { body } from "./middleware/body.ts"
export type {
  BodyParser,
  BodyParserInfo,
  BodyParserOptions,
  BodyState,
  BodyVerify,
  MultipartBody,
  MultipartFile,
  MultipartValue,
  RawBodyState,
} from "./middleware/body.ts"
export { logger } from "./middleware/logger.ts"
export type {
  ChildLogEntry,
  ChildLogger,
  ChildLoggerState,
  LogEntry,
  LogFields,
  LogLevel,
  LoggerOptions,
  LoggerState,
} from "./middleware/logger.ts"
export { validate, withJsonSchema } from "./middleware/validate.ts"
export type {
  OutputOf,
  StandardIssue,
  StandardResult,
  StandardSchemaV1,
  ValidateOptions,
  ValidationSource,
  ValidationState,
} from "./middleware/validate.ts"
export { validateResponse } from "./middleware/validate-response.ts"
export type {
  ResponseJsonSchemaMap,
  ResponseStatusClass,
  ResponseValidationMap,
  ResponseValidationSelector,
  ValidateResponseError,
  ValidateResponseJsonSchema,
  ValidateResponseOptions,
  ValidateResponseParse,
} from "./middleware/validate-response.ts"
export { validateRequest } from "./middleware/validate-request.ts"
export type {
  ValidateRequestBodyOption,
  ValidateRequestMiddleware,
  ValidateRequestOptions,
  ValidateRequestResponse,
  ValidateRequestResponseMap,
  ValidateRequestResponseStatus,
  ValidateRequestSource,
  ValidateRequestState,
} from "./middleware/validate-request.ts"
export { derive } from "./middleware/derive.ts"
export type { DeriveCallback } from "./middleware/derive.ts"
export { accepts, defineMediaTypes, mediaType, parseAccept } from "./middleware/accepts.ts"
export type { AcceptEntry, AcceptsSource, MediaType } from "./middleware/accepts.ts"
export { combine, except, unless, when } from "./middleware/combine.ts"
export type {
  CombineInput,
  MiddlewarePredicate,
} from "./middleware/combine.ts"
export type {
  Client,
  ClientBody,
  ClientError,
  ClientErrorInit,
  ClientMethod,
  ClientMethodInput,
  ClientOf,
  ClientOptions,
  ClientPathRoutes,
  ClientRequestOptions,
  ClientRequestOptionsFor,
  ClientResponse,
  ClientRouteSource,
  ClientRouteSpec,
  ClientRoutes,
  ClientSseEvent,
  ClientSseRequestOptionsFor,
  ClientWsRouteSpec,
  ExtractParams,
  FetchLike,
  HandlerResponseBody,
  InputOf,
  ParseMode,
  ParseResult,
  PathParamValue,
  PathParams,
  QueryInput,
  QueryValue,
  ResponseOfRouteMeta,
  ResponseOfSchema,
  ResponseOfValidation,
  RoutesOf,
} from "./middleware/client.ts"
export {
  defineRequestBodyMeta,
  defineResponseMeta,
  getMiddlewareMeta,
  getResponseValidationMeta,
  getRouteMeta,
  getRouteMetaMap,
  getValidationMeta,
  inspectRoutes,
  markResponseValidationMeta,
  markValidationMeta,
  mergeOperationMeta,
  mergeRouteMeta,
  resolveOperationMeta,
  setMiddlewareMeta,
  setRouteMeta,
} from "./middleware/route-meta.ts"
export type {
  BrandedRouteRequestBodyMeta,
  BrandedRouteResponseMeta,
  InspectRoutesOptions,
  InspectableMiddleware,
  InspectableRoute,
  JsonSchema,
  MiddlewareMetadata,
  RouteDiagnostic,
  RouteDiagnosticCode,
  RouteInspection,
  RouteMcpMeta,
  RouteMeta,
  RouteMiddlewareInfo,
  RouteOperationMeta,
  RouteRequestBodyMeta,
  RouteResponseHeaderMeta,
  RouteResponseMeta,
  RouteResponseValidation,
  RouteValidation,
  ResponseValidationMetadata,
  ValidationMetadata,
} from "./middleware/route-meta.ts"
export { generateOpenApi } from "./middleware/openapi.ts"
export type {
  OpenApiContent,
  OpenApiDocument,
  OpenApiInfo,
  OpenApiOperation,
  OpenApiOptions,
  OpenApiParameter,
  OpenApiRequestBody,
  OpenApiResponse,
  OpenApiServer,
  OpenApiTag,
} from "./middleware/openapi.ts"
export {
  openApiDocs,
  openApiDocsResponse,
  renderOpenApiDocs,
} from "./middleware/openapi-docs.ts"
export type {
  OpenApiDocsApp,
  OpenApiDocsOptions,
  OpenApiDocsPlugin,
  OpenApiDocsRender,
  OpenApiDocsRenderContext,
  OpenApiDocsRenderResult,
  OpenApiDocsResponseOptions,
  OpenApiDocsUi,
  RenderOpenApiDocsOptions,
} from "./middleware/openapi-docs.ts"
export { generateLlmsTxt } from "./middleware/llms.ts"
export type { LlmsTxtOptions } from "./middleware/llms.ts"
export { generateMcpTools } from "./middleware/mcp.ts"
export type { McpTool, McpToolsOptions } from "./middleware/mcp.ts"
export { createMcpHandler, mcpEndpoint } from "./middleware/mcp-endpoint.ts"
export type {
  McpEndpointApp,
  McpEndpointForwardHeaders,
  McpEndpointOptions,
  McpRequestContext,
  McpRequestHandler,
  McpServerInfo,
} from "./middleware/mcp-endpoint.ts"
export { apiKey, authenticate, authorize, basicAuth } from "./middleware/auth.ts"
export type {
  ApiKeyOptions,
  ApiKeyUser,
  ApiKeyVerify,
  AuthState,
  AuthenticateOptions,
  AuthorizeOptions,
  BasicAuthCredentials,
  BasicAuthOptions,
  BasicAuthUser,
  BasicAuthVerify,
} from "./middleware/auth.ts"
export { createJwtVerifier, jwt, verifyJwt } from "./middleware/jwt.ts"
export type {
  JwksOptions,
  JwtAlgorithm,
  JwtClaims,
  JwtFetcher,
  JwtOptions,
  JwtVerifier,
  JwtVerifyOptions,
} from "./middleware/jwt.ts"
export { clearCookie, cookie, getCookie, setCookie } from "./middleware/cookie.ts"
export type { CookieState, SetCookieOptions } from "./middleware/cookie.ts"
export { compress } from "./middleware/compress.ts"
export type { CompressOptions } from "./middleware/compress.ts"
export { etag } from "./middleware/etag.ts"
export type { EtagDigest, EtagOptions, ETagDigest, ETagOptions } from "./middleware/etag.ts"
export { memoryStore, rateLimit } from "./middleware/rate-limit.ts"
export type {
  MemoryStoreOptions,
  RateLimitBucket,
  RateLimitInfo,
  RateLimitOptions,
  RateLimitStore,
} from "./middleware/rate-limit.ts"
export { timeout } from "./middleware/timeout.ts"
export type { TimeoutState } from "./middleware/timeout.ts"
export { csrf, csrfToken } from "./middleware/csrf.ts"
export type {
  CsrfMode,
  CsrfOptions,
  CsrfSessionId,
  CsrfTokenAlgorithm,
  CsrfTokenEncoding,
  CsrfTokenExtractor,
  CsrfTokenOptions,
  CsrfTokenSource,
  CsrfTokenSourceMode,
  CsrfTokenSourceOptions,
} from "./middleware/csrf.ts"
export { memorySessionStore, session } from "./middleware/session.ts"
export type {
  MemorySessionStoreOptions,
  Session,
  SessionData,
  SessionOptions,
  SessionRecord,
  SessionState,
  SessionStore,
} from "./middleware/session.ts"
export {
  absoluteUrl,
  clientIp,
  isSecure,
  proxyTrust,
  resolveClientIp,
  resolveForwardedHost,
  resolveForwardedProto,
} from "./middleware/client-ip.ts"
export type { ClientIpOptions, TrustProxy } from "./middleware/client-ip.ts"
export { ipRestriction } from "./middleware/ip-restriction.ts"
export type { IpRestrictionOptions } from "./middleware/ip-restriction.ts"
export { proxy, proxyMiddleware } from "./middleware/proxy.ts"
export type {
  ProxyAllowRule,
  ProxyBaseOptions,
  ProxyErrorInfo,
  ProxyForwarded,
  ProxyForwardedValue,
  ProxyHeaders,
  ProxyInit,
  ProxyMiddlewareOptions,
  ProxyTarget,
} from "./middleware/proxy.ts"
export {
  abortableStream,
  bindSignal,
  onCancel,
  onClose,
  onFinish,
  waitUntil,
} from "./middleware/lifecycle.ts"
export type {
  LifecycleCallback,
  LifecycleInfo,
  WaitUntilErrorHandler,
} from "./middleware/lifecycle.ts"
export {
  ensureRequestId,
  ensureTrace,
  formatTraceparent,
  observe,
  parseTraceparent,
  traceHeaders,
} from "./middleware/observe.ts"
export type { ObserveOptions, ObserveState, ParsedTraceparent } from "./middleware/observe.ts"
export { requestId } from "./middleware/request-id.ts"
export type { RequestIdOptions, RequestIdState } from "./middleware/request-id.ts"
export { createMetrics } from "./middleware/metrics.ts"
export type { Metrics, MetricsEvent, MetricsOptions, MetricsSink } from "./middleware/metrics.ts"
export { cache, memoryCacheStore } from "./middleware/cache.ts"
export type {
  CacheEntry,
  CacheMiddleware,
  CacheOptions,
  CacheStore,
  CacheTagSource,
  MemoryCacheStore,
  MemoryCacheStoreOptions,
} from "./middleware/cache.ts"
export { cachePolicy, noStore, noStoreError } from "./middleware/cache-policy.ts"
export type { CachePolicyOptions } from "./middleware/cache-policy.ts"
export { cron, parseCron } from "./middleware/cron.ts"
export type {
  CronContext,
  CronErrorHandler,
  CronHandler,
  CronJob,
  CronOptions,
  CronParseOptions,
  CronSchedule,
} from "./middleware/cron.ts"
export { idleTimeout } from "./middleware/idle-timeout.ts"
export { formatSSEEvent, sse } from "./middleware/sse.ts"
export type {
  SSEEvent,
  SSEEventSource,
  SSEOptions,
  SSEProducer,
  SSEStream,
} from "./middleware/sse.ts"
export { serveStatic } from "./middleware/static.ts"
export type { ServeStaticHandler, ServeStaticOptions } from "./middleware/static.ts"
export { staticDir } from "./middleware/static-dir.ts"
export type { StaticDirOptions } from "./middleware/static-dir.ts"
export { file } from "./middleware/file.ts"
export type { FileHandler, FileInput, FileOptions } from "./middleware/file.ts"
export { createOverloadGuard } from "./middleware/overload.ts"
export type {
  OverloadGuard,
  OverloadGuardOptions,
  OverloadStats,
} from "./middleware/overload.ts"
export {
  endTime,
  serverTiming,
  setMetric,
  startTime,
  wrapTime,
} from "./middleware/server-timing.ts"
export type {
  ServerTimingCrossOrigin,
  ServerTimingOptions,
  TimingData,
  TimingMetric,
  TimingState,
} from "./middleware/server-timing.ts"
