/**
 * Minimal core entry (`mushiki/tiny`).
 *
 * Exposes the route-definition core (`createApp`/`App` and core types) without
 * the in-process `request()` matcher, 405 tables, lifecycle/shutdown runtime,
 * cron scheduler, static-directory serving, or `HttpError` envelope. Use the
 * root `mushiki` entry when you need those features; both entries share the
 * same `toBun()` contract and middleware model.
 */
import {
  combineRoutePrefixes,
  expandRoutePaths,
  getFinalizeHook,
  isSingleNext,
  joinRoutePath,
  joinScopePrefix,
  markSingleNext,
  normalizeRoutePrefix,
} from "./middleware/internal.ts"
import {
  inspectRoutes,
  setRouteMeta,
  type RouteInspection,
  type RouteMeta,
} from "./middleware/route-meta.ts"
import type {
  AppOptions,
  Context,
  DuplicateRouteDiagnostic,
  DuplicateRouteOption,
  ErrorHandler,
  FallbackHandler,
  FinalizeHandler,
  Handler,
  InitialState,
  Method,
  Middleware,
  Next,
  ResponseHeadersPatch,
  RouteHandler,
  Routes,
  ServeConfig,
  ServeConfigWithoutWebSocket,
  ServeConfigWithWebSocket,
  ServeOptions,
  StaticRouteValue,
  TrailingSlashMode,
} from "./index.ts"

export type {
  AppOptions,
  Context,
  DuplicateRouteDiagnostic,
  DuplicateRouteOption,
  ErrorHandler,
  FallbackHandler,
  FinalizeHandler,
  Handler,
  InitialState,
  Method,
  Middleware,
  Next,
  ResponseHeadersPatch,
  RouteHandler,
  Routes,
  ServeConfig,
  ServeConfigWithoutWebSocket,
  ServeConfigWithWebSocket,
  ServeOptions,
  StaticRouteValue,
  TrailingSlashMode,
}
export type { RouteInspection, RouteMeta } from "./middleware/route-meta.ts"

export type Plugin<State = {}> = (app: App<State>) => void

const ALL_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const satisfies readonly Method[]

type Route<State> = {
  path: string
  methods: Method[]
  middlewares: Middleware<State>[]
  finalizers: FinalizeHandler<State>[]
  handler: Handler<State> | StaticRouteValue
}

type MiddlewareEntry<State> = {
  scope?: string
  fn: Middleware<State>
}

type FinalizerEntry<State> = {
  handler: FinalizeHandler<State>
  scope?: string
}

type MiddlewareState<M> = M extends Middleware<infer S> ? S : unknown
type MergeMiddlewareStates<Ms extends readonly unknown[]> = Ms extends readonly [
  infer Head,
  ...infer Tail,
] ? MiddlewareState<Head> & MergeMiddlewareStates<Tail> : unknown

const defaultErrorHandler: ErrorHandler<any> = (error, _ctx) => {
  console.error(error)
  if (process.env.NODE_ENV === "production") {
    return new Response("Internal Server Error", {
      status: 500,
      headers: { "cache-control": "no-store" },
    })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new Response(message, {
    status: 500,
    headers: { "cache-control": "no-store" },
  })
}

export class App<State = {}> {
  private routes: Route<State>[] = []
  private middlewares: MiddlewareEntry<State>[] = []
  private responseFinalizers: FinalizerEntry<State>[] = []
  private errorHandler: ErrorHandler<State> = defaultErrorHandler
  private fallback?: FallbackHandler<State>
  private wsHandler?: Bun.WebSocketHandler<any>
  private readonly initialState: () => State
  private readonly trailingSlashMode: TrailingSlashMode
  private readonly duplicateRouteMode: DuplicateRouteOption
  private readonly duplicateRouteDiagnostics: DuplicateRouteDiagnostic[] = []
  private readonly routeMethodIndex = new Map<string, Map<Method, string>>()
  private basePathPrefix = ""
  private groupPrefix = ""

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
    if (options?.basePath !== undefined) {
      this.basePathPrefix = normalizeRoutePrefix(options.basePath, "basePath")
    }
    if (typeof initialState === "function") {
      this.initialState = initialState as () => State
    } else if (initialState !== undefined) {
      const nested = Object.values(initialState as object).some(
        (value) => value !== null && typeof value === "object",
      )
      if (nested) {
        try {
          structuredClone(initialState)
        } catch (error) {
          throw new TypeError(
            "initialState with nested values must be structured-cloneable; pass a factory instead",
            { cause: error },
          )
        }
        this.initialState = () => structuredClone(initialState) as State
      } else {
        this.initialState = () => ({ ...initialState })
      }
    } else {
      this.initialState = () => ({}) as State
    }
  }

  use(...middlewares: [Middleware<State>, ...Middleware<State>[]]): this
  use<Ms extends readonly [Middleware<any>, ...Middleware<any>[]]>(
    ...middlewares: Ms
  ): App<State & MergeMiddlewareStates<Ms>>
  use(
    scope: string,
    ...middlewares: [Middleware<any>, ...Middleware<any>[]]
  ): this
  use(
    scope: string | Middleware<any>,
    ...middlewares: Middleware<any>[]
  ): this {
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
      const groupScope =
        this.groupPrefix !== "" ? this.effectivePrefix() : undefined
      for (const middleware of [scope, ...middlewares]) {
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

  basePath(prefix: string): this {
    this.basePathPrefix = normalizeRoutePrefix(prefix, "basePath")
    return this
  }

  group(prefix: string, register: (group: App<State>) => void): this {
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
    return this
  }

  route(prefix: string, subApp: App<any>): this {
    if (!(subApp instanceof App)) {
      throw new TypeError("app.route()/mount() requires an App instance")
    }
    if (subApp === this) {
      throw new TypeError("cannot mount an app onto itself")
    }
    const normalized = normalizeRoutePrefix(prefix, "mount prefix")
    const mountPrefix = combineRoutePrefixes(this.effectivePrefix(), normalized)
    for (const entry of subApp.middlewares) {
      const subScope =
        entry.scope === undefined || entry.scope === "/" ? "" : entry.scope
      const scope = combineRoutePrefixes(mountPrefix, subScope)
      this.middlewares.push(scope === "" ? { fn: entry.fn } : { scope, fn: entry.fn })
    }
    for (const entry of subApp.responseFinalizers) {
      const subScope =
        entry.scope === undefined || entry.scope === "/" ? "" : entry.scope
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
      )
    }
    return this
  }

  mount(prefix: string, subApp: App<any>): this {
    return this.route(prefix, subApp)
  }

  diagnostics(): DuplicateRouteDiagnostic[] {
    return this.duplicateRouteDiagnostics.map((entry) => ({
      ...entry,
      methods: entry.methods.slice(),
      previousDeclaredPaths: entry.previousDeclaredPaths.slice(),
    }))
  }

  routeDiagnostics(): DuplicateRouteDiagnostic[] {
    return this.diagnostics()
  }

  private attachMiddlewareFinalizer(middleware: Middleware<any>, scope?: string): void {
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

  finalize(handler: FinalizeHandler<State>): this {
    assertFunction(handler, "finalize handler")
    this.responseFinalizers.push({ handler })
    return this
  }

  /** Attach OpenAPI/MCP metadata to a route path (see root `App.describe`). */
  describe(path: string, meta: RouteMeta): this {
    setRouteMeta(this, path, meta)
    return this
  }

  /** Alias for `describe()`. */
  routeMeta(path: string, meta: RouteMeta): this {
    return this.describe(path, meta)
  }

  /** Inspect registered routes with validation metadata and diagnostics. */
  inspect(): RouteInspection[] {
    return inspectRoutes({
      app: this,
      routes: this.routes,
      middlewares: this.middlewares,
    })
  }

  /** Alias for `inspect()`. */
  routesMeta(): RouteInspection[] {
    return this.inspect()
  }

  get(path: string, handler: Handler<State> | StaticRouteValue): this
  get<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  get<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  get<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  get(path: string, ...args: any[]): this { return this.add(["GET"], path, args) }

  post(path: string, handler: Handler<State> | StaticRouteValue): this
  post<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  post<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  post<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  post(path: string, ...args: any[]): this { return this.add(["POST"], path, args) }

  put(path: string, handler: Handler<State> | StaticRouteValue): this
  put<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  put<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  put<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  put(path: string, ...args: any[]): this { return this.add(["PUT"], path, args) }

  patch(path: string, handler: Handler<State> | StaticRouteValue): this
  patch<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  patch<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  patch<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  patch(path: string, ...args: any[]): this { return this.add(["PATCH"], path, args) }

  delete(path: string, handler: Handler<State> | StaticRouteValue): this
  delete<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  delete<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  delete<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  delete(path: string, ...args: any[]): this { return this.add(["DELETE"], path, args) }

  head(path: string, handler: Handler<State> | StaticRouteValue): this
  head<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  head<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  head<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  head(path: string, ...args: any[]): this { return this.add(["HEAD"], path, args) }

  options(path: string, handler: Handler<State> | StaticRouteValue): this
  options<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  options<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  options<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  options(path: string, ...args: any[]): this { return this.add(["OPTIONS"], path, args) }

  all(path: string, handler: Handler<State> | StaticRouteValue): this
  all<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  all<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  all<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  all(path: string, ...args: any[]): this { return this.add([...ALL_METHODS], path, args) }

  onError(handler: ErrorHandler<State>): this {
    assertFunction(handler, "error handler")
    this.errorHandler = handler
    return this
  }

  notFound(handler: FallbackHandler<State>): this {
    assertFunction(handler, "notFound handler")
    this.fallback = handler
    return this
  }

  websocket(handler: Bun.WebSocketHandler<any>): this {
    this.wsHandler = handler
    return this
  }

  ws(handler: Bun.WebSocketHandler<any>): this {
    return this.websocket(handler)
  }

  plugin(plugin: Plugin<State>): this {
    assertFunction(plugin, "plugin")
    const result: unknown = plugin(this)
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as { then?: unknown }).then === "function"
    ) {
      throw new TypeError(
        "plugins must be synchronous; an async plugin's registrations would race toBun()/start()",
      )
    }
    return this
  }

  toBun(): ServeConfig {
    const errorHandler = this.errorHandler
    const fallback = this.fallback
    const wsHandler = this.wsHandler
    const handleError = makeErrorHandler(errorHandler)
    const appFinalizers = resolveFinalizers(this.responseFinalizers)
    const routes: Routes = {}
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
      const expandedPaths = expandRoutePaths(route.path, this.trailingSlashMode)
      for (const path of expandedPaths) {
        let pathInfo = info.get(path)
        if (!pathInfo) {
          const chain: Middleware<State>[] = []
          for (let i = 0; i < this.middlewares.length; i++) {
            const entry = this.middlewares[i]!
            if (entry.scope === undefined) {
              chain.push(entry.fn)
              continue
            }
            if (!patternMayMatchScope(entry.scope, path)) continue
            chain.push(scopeAlwaysMatchesRoute(entry.scope, path) ? entry.fn : scoped(entry))
          }
          pathInfo = {
            chain,
            routeMiddlewares: [],
            routeFinalizers: [],
            cloneParams: path.includes(":"),
          }
          info.set(path, pathInfo)
        }
        for (const middleware of route.middlewares) {
          if (!pathInfo.routeMiddlewares.includes(middleware)) pathInfo.routeMiddlewares.push(middleware)
        }
        for (const finalizer of route.finalizers) {
          if (!pathInfo.routeFinalizers.includes(finalizer)) pathInfo.routeFinalizers.push(finalizer)
        }
        const chain = [...pathInfo.chain, ...route.middlewares]
        const value = toRouteValue(
          route.handler,
          chain,
          handleError,
          this.initialState,
          pathInfo.cloneParams,
          path,
          combineFinalizers(appFinalizers, route.finalizers),
        )
        const entry = (routes[path] ??= {})
        for (const method of route.methods) {
          entry[method] = value
          if (method === "GET") pathInfo.getValue = value
        }
      }
    }

    for (const [path, pathInfo] of info) {
      const entry = (routes[path] ??= {})
      if (!entry.HEAD && pathInfo.getValue) entry.HEAD = pathInfo.getValue
      if (!entry.OPTIONS) {
        entry.OPTIONS = wrapRoute(
          compose(
            () => new Response("Not Found", { status: 404 }),
            [...pathInfo.chain, ...pathInfo.routeMiddlewares],
            handleError,
            this.initialState,
            pathInfo.cloneParams,
            path,
          ),
          combineFinalizers(appFinalizers, pathInfo.routeFinalizers),
          this.initialState,
        )
      }
    }

    const fetchChain: Middleware<State>[] = []
    for (let i = 0; i < this.middlewares.length; i++) {
      fetchChain.push(scoped(this.middlewares[i]!))
    }
    const fetch = wrapRoute(
      compose(
        (ctx: Context<State>) =>
          fallback ? fallback(ctx.req, ctx) : new Response("Not Found", { status: 404 }),
        fetchChain,
        handleError,
        this.initialState,
        true,
        undefined,
      ),
      appFinalizers,
      this.initialState,
    )

    const base: ServeConfigWithoutWebSocket = {
      routes,
      error: (error) => {
        const response = handleError(error)
        if (appFinalizers === undefined || appFinalizers.length === 0) return response
        const finalize = (res: Response) =>
          runFinalizers(appFinalizers, makeDrainContext(new Request("http://localhost/"), this.initialState), res)
        return response instanceof Promise ? response.then(finalize) : finalize(response)
      },
      fetch,
    }
    return wsHandler ? { ...base, websocket: wsHandler } : base
  }

  private add(methods: Method[], path: string, args: any[]): this {
    if (typeof path !== "string" || !path.startsWith("/")) {
      throw new TypeError(`route path must start with "/": ${JSON.stringify(path)}`)
    }
    if (args.length === 0) {
      throw new TypeError(`route ${path} requires a handler`)
    }
    for (let i = 0; i < args.length - 1; i++) {
      assertFunction(args[i], `middleware for route ${path}`)
    }
    const handler = args.at(-1) as Handler<State> | StaticRouteValue
    if (
      typeof handler !== "function" &&
      !(handler instanceof Response) &&
      !(handler instanceof Blob) &&
      (typeof handler !== "object" || handler === null)
    ) {
      throw new TypeError(`route ${path} handler must be a function or static route value`)
    }
    if (isDirRoute(handler) && !path.endsWith("/*")) {
      throw new TypeError(`static directory route ${path} must end with "/*"`)
    }
    const middlewares = args.slice(0, -1) as Middleware<State>[]
    const finalizers: FinalizeHandler<State>[] = []
    for (const middleware of middlewares) {
      const hook = getFinalizeHook(middleware)
      if (hook) finalizers.push(hook as FinalizeHandler<State>)
    }
    const fullPath = joinRoutePath(this.effectivePrefix(), path)
    this.registerRoute(methods, fullPath, handler, middlewares, finalizers)
    return this
  }

  private registerRoute(
    methods: Method[],
    path: string,
    handler: Handler<State> | StaticRouteValue,
    middlewares: Middleware<State>[],
    finalizers: FinalizeHandler<State>[],
  ): void {
    const expandedPaths = expandRoutePaths(path, this.trailingSlashMode)
    const diagnostics: DuplicateRouteDiagnostic[] = []
    for (const concretePath of expandedPaths) {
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
    for (const concretePath of expandedPaths) {
      let methodsByPath = this.routeMethodIndex.get(concretePath)
      if (!methodsByPath) {
        methodsByPath = new Map()
        this.routeMethodIndex.set(concretePath, methodsByPath)
      }
      for (const method of methods) methodsByPath.set(method, path)
    }
    this.routes.push({ path, methods, handler, middlewares, finalizers })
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
  "initialState",
])

function isAppOptions(value: unknown): value is AppOptions<any> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const keys = Object.keys(value)
  if (keys.length === 0) return false
  let hasOption = false
  for (const key of keys) {
    if (!APP_OPTION_KEYS.has(key)) return false
    if (key !== "initialState") hasOption = true
  }
  return hasOption
}

function resolveTrailingSlashMode(options?: AppOptions<any>): TrailingSlashMode {
  const trailingSlash = options?.trailingSlash
  if (
    trailingSlash !== undefined &&
    trailingSlash !== "strict" &&
    trailingSlash !== "ignore"
  ) {
    throw new TypeError(
      `trailingSlash must be "strict" or "ignore" (got ${JSON.stringify(trailingSlash)})`,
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

export function createApp<State extends object = {}>(
  options: AppOptions<State>,
): App<State>
export function createApp<State extends object = {}>(
  initialState?: InitialState<State>,
  options?: AppOptions<State>,
): App<State>
export function createApp<State extends object = {}>(
  initialStateOrOptions?: InitialState<State> | AppOptions<State>,
  options?: AppOptions<State>,
): App<State> {
  if (isAppOptions(initialStateOrOptions)) {
    return new App<State>(initialStateOrOptions.initialState, initialStateOrOptions)
  }
  return new App<State>(
    initialStateOrOptions as InitialState<State> | undefined,
    options,
  )
}

type ErrorSink<State> = (error: unknown, ctx?: Context<State>) => Response | Promise<Response>

function makeErrorHandler<State>(handler: ErrorHandler<State>): ErrorSink<State> {
  return (error, ctx) => {
    try {
      const result = handler(error, ctx)
      if (result instanceof Response) return result
      if (result instanceof Promise) {
        return result.then(
          (response) => assertResponse(response, "error handler"),
          (handlerError) => defaultErrorHandler(handlerError),
        )
      }
      if (isThenable(result)) {
        return Promise.resolve(result).then(
          (response) => assertResponse(response, "error handler"),
          (handlerError) => defaultErrorHandler(handlerError),
        )
      }
      return assertResponse(result, "error handler")
    } catch (handlerError) {
      return defaultErrorHandler(handlerError)
    }
  }
}

type ComposedHandler = (
  req: Request,
  server?: Bun.Server<any>,
  runtime?: unknown,
  epoch?: number,
  onContext?: (ctx: Context<any>) => void,
) => Response | Promise<Response>

function compose<State>(
  terminal: Next<State> | Handler<State>,
  chain: Middleware<State>[],
  handleError: ErrorSink<State>,
  initialState: () => State,
  cloneParams: boolean,
  route: string | undefined,
): RouteHandler {
  if (chain.length === 0) {
    const handler = terminal as Handler<State>
    const composed: ComposedHandler = (req, server, _runtime, _epoch, onContext) => {
      const ctx = makeContext(req, server, initialState, cloneParams, route)
      onContext?.(ctx)
      try {
        const result = handler(ctx)
        if (result instanceof Response) return result
        if (result instanceof Promise) {
          return result.then(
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
        if (isThenable(result)) {
          return Promise.resolve(result)
            .then((response) => assertResponse(response, "handler/middleware", req))
            .catch((error) => handleError(error, ctx))
        }
        return assertResponse(result, "handler/middleware", req)
      } catch (error) {
        return handleError(error, ctx)
      }
    }
    return composed as RouteHandler
  }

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
        if (called) throw new Error("next() called multiple times in the same middleware")
        called = true
        return inner(c ?? ctx)
      })
    }
  }
  const composed: ComposedHandler = (req, server, _runtime, _epoch, onContext) => {
    const ctx = makeContext(req, server, initialState, cloneParams, route)
    onContext?.(ctx)
    try {
      const result = next(ctx)
      if (result instanceof Response) return result
      if (result instanceof Promise) {
        return result.then(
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
      if (isThenable(result)) {
        return Promise.resolve(result)
          .then((response) => assertResponse(response, "handler/middleware", req))
          .catch((error) => handleError(error, ctx))
      }
      return assertResponse(result, "handler/middleware", req)
    } catch (error) {
      return handleError(error, ctx)
    }
  }
  return composed as RouteHandler
}

function assertResponse(response: unknown, who: string, req?: Request): Response {
  if (response === undefined && req?.headers.get("upgrade")?.toLowerCase() === "websocket") {
    return undefined as unknown as Response
  }
  if (!(response instanceof Response)) {
    throw new TypeError(`${who} must return a Response (got ${typeof response})`)
  }
  return response
}

function isThenable(value: unknown): value is PromiseLike<Response> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

function assertFunction(value: unknown, who: string): void {
  if (typeof value !== "function") {
    throw new TypeError(`${who} must be a function (got ${typeof value})`)
  }
}

const RESOLVED_SIGNAL = Symbol("mushiki.signal")
const CLIENT_IP = Symbol("mushiki.clientIp")

function getContextSignal(this: RequestContext<any>): AbortSignal {
  let value = (this as any)[RESOLVED_SIGNAL] as AbortSignal | undefined
  if (value === undefined) {
    value = this.req.signal
    ;(this as any)[RESOLVED_SIGNAL] = value
  }
  return value
}

function getContextClientIp(this: RequestContext<any>): string | undefined {
  let value = (this as any)[CLIENT_IP] as string | undefined
  if (value !== undefined || (this as any)[CLIENT_IP] === null) return value
  const server = this.server
  if (server !== undefined) {
    try {
      const info = server.requestIP(this.req)
      const address = info?.address
      if (typeof address === "string" && address) value = address
    } catch {
      // ignore server-like objects without requestIP
    }
  }
  ;(this as any)[CLIENT_IP] = value === undefined ? null : value
  Object.defineProperty(this, "clientIp", {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  })
  return value
}

const CONTEXT_ACCESSORS: PropertyDescriptorMap = {
  signal: {
    enumerable: true,
    configurable: true,
    get: getContextSignal,
    set(this: RequestContext<any>, value: AbortSignal) {
      ;(this as any)[RESOLVED_SIGNAL] = value
    },
  },
  clientIp: {
    enumerable: true,
    configurable: true,
    get: getContextClientIp,
    set(this: RequestContext<any>, value: string | undefined) {
      Object.defineProperty(this, "clientIp", {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    },
  },
}

class RequestContext<State> {
  req: Request
  params: Record<string, string>
  state: State
  route: string | undefined
  server: Bun.Server<any> | undefined
  declare signal: AbortSignal
  declare clientIp: string | undefined

  constructor(
    req: Request,
    params: Record<string, string>,
    state: State,
    server: Bun.Server<any> | undefined,
    route: string | undefined,
  ) {
    this.req = req
    this.params = params
    this.state = state
    this.route = route
    this.server = server
    Object.defineProperties(this, CONTEXT_ACCESSORS)
  }
}

function makeContext<State>(
  req: Request,
  server: Bun.Server<any> | undefined,
  initialState: () => State,
  cloneParams: boolean,
  route: string | undefined,
): Context<State> {
  const params = cloneParams
    ? (req as Request & { params?: Record<string, string> }).params
    : undefined
  return new RequestContext(
    req,
    params ? { ...params } : {},
    initialState(),
    server,
    route,
  ) as unknown as Context<State>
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
      const pathname = pathnameOf(ctx)
      return inScopePath(scope, pathname, prefix) ? hook(ctx, response) : response
    })
  }
  return handlers
}

function combineFinalizers<State>(
  base: readonly FinalizeHandler<State>[] | undefined,
  extra: readonly FinalizeHandler<State>[],
): readonly FinalizeHandler<State>[] | undefined {
  if (extra.length === 0) return base
  if (base === undefined || base.length === 0) return extra.length === 1 ? extra : extra.slice()
  return [...base, ...extra]
}

function makeDrainContext<State>(
  req: Request,
  initialState: () => State,
): Context<State> {
  return {
    req,
    params: {},
    state: initialState(),
    signal: req.signal,
  } as unknown as Context<State>
}

function runFinalizers<State>(
  handlers: readonly FinalizeHandler<State>[],
  ctx: Context<State>,
  response: Response,
): Response | Promise<Response> {
  let current = response
  const runFrom = (start: number): Response | Promise<Response> => {
    for (let i = start; i < handlers.length; i++) {
      let result: Response | void | Promise<Response | void>
      try {
        result = handlers[i]!(ctx, current)
      } catch (error) {
        return finalizeFailure(error)
      }
      if (result === undefined) continue
      if (result instanceof Response) {
        current = result
        continue
      }
      if (isThenable(result as unknown)) {
        const index = i + 1
        return Promise.resolve(result).then(
          (value) => {
            if (value === undefined) return runFrom(index)
            if (value instanceof Response) {
              current = value
              return runFrom(index)
            }
            return finalizeFailure(
              new TypeError("finalize handler must return a Response or undefined"),
            )
          },
          (error) => finalizeFailure(error),
        )
      }
      return finalizeFailure(
        new TypeError("finalize handler must return a Response or undefined"),
      )
    }
    return current
  }
  return runFrom(0)
}

function finalizeFailure(error: unknown): Response {
  console.error("response finalize failed", error)
  return new Response("Internal Server Error", {
    status: 500,
    headers: { "cache-control": "no-store" },
  })
}

function wrapRoute<State>(
  handler: RouteHandler,
  finalizers?: readonly FinalizeHandler<any>[],
  initialState?: () => State,
): RouteHandler {
  if (finalizers === undefined || finalizers.length === 0) return handler
  const composed = handler as unknown as ComposedHandler
  return (req, server) => {
    let ctx: Context<any> | undefined
    const result = composed(req, server, undefined, 0, (context) => {
      ctx = context
    })
    const finalContext = () => ctx ?? makeDrainContext(req, initialState!)
    if (result instanceof Promise) {
      return result.then((response) => runFinalizers(finalizers, finalContext(), response))
    }
    return runFinalizers(finalizers, finalContext(), result)
  }
}

function toRouteValue<State>(
  handler: Handler<State> | StaticRouteValue,
  chain: Middleware<State>[],
  handleError: ErrorSink<State>,
  initialState: () => State,
  cloneParams: boolean,
  route: string,
  finalizers?: readonly FinalizeHandler<any>[],
): RouteHandler | StaticRouteValue {
  if (typeof handler === "function") {
    return wrapRoute(
      compose(handler, chain, handleError, initialState, cloneParams, route),
      finalizers,
      initialState,
    )
  }
  if (chain.length === 0 && (finalizers === undefined || finalizers.length === 0)) {
    return handler
  }
  return wrapRoute(
    compose(staticTerminal(handler, route), chain, handleError, initialState, cloneParams, route),
    finalizers,
    initialState,
  )
}

const STATIC_RESPONSE_BODIES = new WeakMap<Response, Uint8Array | Blob>()

function staticResponseBody(snapshot: Response): Uint8Array | Blob {
  const cached = STATIC_RESPONSE_BODIES.get(snapshot)
  if (cached !== undefined) return cached
  if (snapshot.body === null) {
    const empty = new Uint8Array(0)
    STATIC_RESPONSE_BODIES.set(snapshot, empty)
    return empty
  }
  const blob = Bun.peek(snapshot.clone().blob())
  if (!(blob instanceof Blob)) {
    throw new Error(
      "Static Response routes with streaming bodies cannot be wrapped by middleware/finalize; use a function handler instead",
    )
  }
  const buffer = Bun.peek(blob.arrayBuffer())
  if (buffer instanceof ArrayBuffer) {
    const bytes = new Uint8Array(buffer)
    STATIC_RESPONSE_BODIES.set(snapshot, bytes)
    return bytes
  }
  STATIC_RESPONSE_BODIES.set(snapshot, blob)
  return blob
}

function responseWithSnapshotBody(snapshot: Response, body: Uint8Array | Blob | null): Response {
  const response = new Response(body, {
    status: snapshot.status,
    statusText: snapshot.statusText,
    headers: snapshot.headers,
  })
  if (!snapshot.headers.has("content-type")) response.headers.delete("content-type")
  return response
}

function freshStaticResponse(snapshot: Response): Response {
  if (snapshot.body === null) return responseWithSnapshotBody(snapshot, null)
  return responseWithSnapshotBody(snapshot, staticResponseBody(snapshot))
}

function isDirRoute(value: unknown): value is Bun.Serve.DirectoryRouteOptions {
  if (typeof value !== "object" || value === null) return false
  if (value instanceof Response || value instanceof Blob) return false
  return typeof (value as { dir?: unknown }).dir === "string"
}

function staticTerminal<State>(value: StaticRouteValue, _route: string): Next<State> {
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
    throw new Error(
      "Static directory routes with middleware/finalize require the full mushiki entry; use mushiki/static-dir or a function handler with mushiki/tiny",
    )
  }
  throw new Error(
    "Static HTMLBundle routes cannot have middleware or finalize; use a function handler instead",
  )
}

const PATHNAME = Symbol("mushiki.pathname")

function pathnameOf(ctx: Context<any>): string {
  const cached = (ctx as Record<symbol, string | undefined>)[PATHNAME]
  if (typeof cached === "string") return cached
  const rawUrl = ctx.req.url
  const url = typeof rawUrl === "string" ? rawUrl : String(rawUrl)
  let pathname: string
  try {
    pathname = new URL(url).pathname
  } catch {
    pathname = url
  }
  while (pathname.length > 1 && pathname.charCodeAt(1) === 47) pathname = pathname.slice(1)
  ;(ctx as Record<symbol, string>)[PATHNAME] = pathname
  return pathname
}

function inScopePath(scope: string, pathname: string, prefix: string): boolean {
  return scope === "/" || pathname === scope || pathname.startsWith(prefix)
}

function scoped<State>(entry: MiddlewareEntry<State>): Middleware<State> {
  if (entry.scope === undefined || entry.scope === "/") return entry.fn
  const scope = entry.scope
  const prefix = scope + "/"
  const fn = entry.fn
  const wrapper: Middleware<State> = (ctx, next) =>
    inScopePath(scope, pathnameOf(ctx), prefix) ? fn(ctx, next) : next(ctx)
  return isSingleNext(fn) ? markSingleNext(wrapper) : wrapper
}

const LITERAL_SEGMENT = /^[A-Za-z0-9_~-]+$/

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

function patternMayMatchScope(scope: string, routePath: string): boolean {
  if (scope === "/") return true
  const scopeSegments = scope.split("/").filter(Boolean)
  const routeSegments = routePath.split("/").filter(Boolean)
  for (let i = 0; i < scopeSegments.length; i++) {
    const segment = routeSegments[i]
    if (segment === undefined) return false
    if (segment === "*") return true
    if (segment.startsWith(":")) continue
    if (segment !== scopeSegments[i]) return false
  }
  return true
}

function normalizeScope(scope: string): string {
  if (!scope.startsWith("/")) {
    throw new TypeError(`middleware scope must start with "/": ${JSON.stringify(scope)}`)
  }
  let normalized = scope.replace(/\/{2,}/g, "/").replace(/\/\*$/, "")
  normalized = normalized.replace(/\/+$/, "")
  return normalized === "" ? "/" : normalized
}
