/**
 * Minimal core entry (`mushiki/tiny`).
 *
 * Exposes the route-definition core (`createApp`/`App` and core types) without
 * the in-process `request()` matcher, 405 tables, lifecycle/shutdown runtime,
 * cron scheduler, static-directory serving, or `HttpError` envelope. Use the
 * root `mushiki` entry when you need those features; both entries share the
 * same `toBun()` contract and middleware model.
 */
import { getFinalizeHook } from "./middleware/internal.ts"
import { runFinalizers } from "./middleware/finalize.ts"
import {
  inspectRoutes,
  setRouteMeta,
  type RouteInspection,
  type RouteMeta,
} from "./middleware/route-meta.ts"
import type { DuplicatePluginOption } from "./middleware/plugin.ts"
import {
  ALL_METHODS,
  assertFunction,
  combineFinalizers,
  compose,
  fetchMiddlewareChain,
  inScopePath,
  isDirRoute,
  isThenable,
  makeDrainContext,
  makeErrorHandler,
  normalizeScope,
  parseRouteArgs,
  pathnameOf,
  resolveInitialState,
  responseWithSnapshotBody,
  routeMiddlewareChain,
  staticResponseBody,
  type ComposedHandler,
  type Context,
  type ErrorHandler,
  type ErrorSink,
  type FallbackHandler,
  type FinalizeHandler,
  type Handler,
  type InitialState,
  type Method,
  type Middleware,
  type MiddlewareEntry,
  type MergeMiddlewareStates,
  type Next,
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
export type { ResponseHeadersPatch, ServeOptions } from "./index.ts"
export type { RouteInspection, RouteMeta } from "./middleware/route-meta.ts"
export type { DuplicatePluginOption } from "./middleware/plugin.ts"

export type Plugin<State = {}> = (app: App<State>) => void

export type PluginDefinition<State = {}, Id extends string = string> = {
  /** Stable identity used for duplicate detection on an App. */
  id: Id
  /** Optional informational version. Identity is the `id` alone. */
  version?: string
  /** Plugin ids that must already be registered on the same App. */
  dependsOn?: readonly string[]
  /** Synchronous plugin body. */
  fn: Plugin<State>
}

/** A plugin function carrying explicit identity metadata from `definePlugin()`. */
export type IdentifiedPlugin<State = {}, Id extends string = string> =
  Plugin<State> & {
    readonly id: Id
    readonly version: string | undefined
    readonly dependsOn: readonly string[]
  }

export function definePlugin<
  const Id extends string,
  State = any,
>(
  definition: PluginDefinition<State, Id>,
): IdentifiedPlugin<State, Id> {
  const plugin = ((app: App<State>) => definition.fn(app)) as IdentifiedPlugin<
    State,
    Id
  >
  Object.assign(plugin, {
    id: definition.id,
    version: definition.version,
    dependsOn: definition.dependsOn ?? [],
  })
  return plugin
}

export type TinyAppOptions = {
  /** Duplicate handling for plugins defined with an explicit id. Defaults to `"skip"`. */
  duplicatePlugins?: DuplicatePluginOption
}

type Route<State> = {
  path: string
  methods: Method[]
  middlewares: Middleware<State>[]
  finalizers: FinalizeHandler<State>[]
  handler: Handler<State> | StaticRouteValue
}

const defaultErrorHandler: ErrorHandler<any> = (error) => {
  console.error(error)
  const message =
    process.env.NODE_ENV === "production"
      ? "Internal Server Error"
      : error instanceof Error
        ? error.message
        : String(error)
  return new Response(message, {
    status: 500,
    headers: { "cache-control": "no-store" },
  })
}

export class App<State = {}> {
  private routes: Route<State>[] = []
  private middlewares: MiddlewareEntry<State>[] = []
  private responseFinalizers: FinalizeHandler<State>[] = []
  private errorHandler: ErrorHandler<State> = defaultErrorHandler
  private fallback?: FallbackHandler<State>
  private wsHandler?: Bun.WebSocketHandler<any>
  private readonly initialState: () => State
  // Short private field names keep the tiny bundle within its size budget.
  private readonly dup: DuplicatePluginOption
  private readonly pids = new Set<string>()

  constructor(initialState?: InitialState<State>, options?: TinyAppOptions) {
    this.dup = options?.duplicatePlugins ?? "skip"
    this.initialState = resolveInitialState(initialState)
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
      const normalized = normalizeScope(scope)
      for (const middleware of middlewares) {
        assertFunction(middleware, "middleware")
        this.middlewares.push({ scope: normalized, fn: middleware })
        this.attachMiddlewareFinalizer(middleware, normalized)
      }
    } else {
      for (const middleware of [scope, ...middlewares]) {
        assertFunction(middleware, "middleware")
        this.middlewares.push({ fn: middleware })
        this.attachMiddlewareFinalizer(middleware)
      }
    }
    return this
  }

  private attachMiddlewareFinalizer(middleware: Middleware<any>, scope?: string): void {
    const hook = getFinalizeHook(middleware)
    if (!hook) return
    if (scope === undefined || scope === "/") {
      this.responseFinalizers.push(hook as FinalizeHandler<State>)
      return
    }
    const scopePrefix = scope + "/"
    this.responseFinalizers.push((ctx, response) =>
      inScopePath(scope, pathnameOf(ctx), scopePrefix) ? hook(ctx, response) : response,
    )
  }

  finalize(handler: FinalizeHandler<State>): this {
    assertFunction(handler, "finalize handler")
    this.responseFinalizers.push(handler)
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
  get<S1 extends object, S2 extends object, S3 extends object, S4 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, handler: Handler<State & S1 & S2 & S3 & S4> | StaticRouteValue): this
  get<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, handler: Handler<State & S1 & S2 & S3 & S4 & S5> | StaticRouteValue): this
  get<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, S6 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, mw6: Middleware<S6>, handler: Handler<State & S1 & S2 & S3 & S4 & S5 & S6> | StaticRouteValue): this
  get<
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: string,
    ...args: [...middlewares: Ms, handler: H]
  ): this
  get(path: string, ...args: any[]): this { return this.add(["GET"], path, args) }

  post(path: string, handler: Handler<State> | StaticRouteValue): this
  post<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  post<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  post<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  post<S1 extends object, S2 extends object, S3 extends object, S4 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, handler: Handler<State & S1 & S2 & S3 & S4> | StaticRouteValue): this
  post<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, handler: Handler<State & S1 & S2 & S3 & S4 & S5> | StaticRouteValue): this
  post<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, S6 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, mw6: Middleware<S6>, handler: Handler<State & S1 & S2 & S3 & S4 & S5 & S6> | StaticRouteValue): this
  post<
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: string,
    ...args: [...middlewares: Ms, handler: H]
  ): this
  post(path: string, ...args: any[]): this { return this.add(["POST"], path, args) }

  put(path: string, handler: Handler<State> | StaticRouteValue): this
  put<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  put<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  put<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  put<S1 extends object, S2 extends object, S3 extends object, S4 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, handler: Handler<State & S1 & S2 & S3 & S4> | StaticRouteValue): this
  put<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, handler: Handler<State & S1 & S2 & S3 & S4 & S5> | StaticRouteValue): this
  put<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, S6 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, mw6: Middleware<S6>, handler: Handler<State & S1 & S2 & S3 & S4 & S5 & S6> | StaticRouteValue): this
  put<
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: string,
    ...args: [...middlewares: Ms, handler: H]
  ): this
  put(path: string, ...args: any[]): this { return this.add(["PUT"], path, args) }

  patch(path: string, handler: Handler<State> | StaticRouteValue): this
  patch<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  patch<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  patch<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  patch<S1 extends object, S2 extends object, S3 extends object, S4 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, handler: Handler<State & S1 & S2 & S3 & S4> | StaticRouteValue): this
  patch<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, handler: Handler<State & S1 & S2 & S3 & S4 & S5> | StaticRouteValue): this
  patch<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, S6 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, mw6: Middleware<S6>, handler: Handler<State & S1 & S2 & S3 & S4 & S5 & S6> | StaticRouteValue): this
  patch<
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: string,
    ...args: [...middlewares: Ms, handler: H]
  ): this
  patch(path: string, ...args: any[]): this { return this.add(["PATCH"], path, args) }

  delete(path: string, handler: Handler<State> | StaticRouteValue): this
  delete<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  delete<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  delete<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  delete<S1 extends object, S2 extends object, S3 extends object, S4 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, handler: Handler<State & S1 & S2 & S3 & S4> | StaticRouteValue): this
  delete<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, handler: Handler<State & S1 & S2 & S3 & S4 & S5> | StaticRouteValue): this
  delete<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, S6 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, mw6: Middleware<S6>, handler: Handler<State & S1 & S2 & S3 & S4 & S5 & S6> | StaticRouteValue): this
  delete<
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: string,
    ...args: [...middlewares: Ms, handler: H]
  ): this
  delete(path: string, ...args: any[]): this { return this.add(["DELETE"], path, args) }

  head(path: string, handler: Handler<State> | StaticRouteValue): this
  head<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  head<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  head<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  head<S1 extends object, S2 extends object, S3 extends object, S4 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, handler: Handler<State & S1 & S2 & S3 & S4> | StaticRouteValue): this
  head<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, handler: Handler<State & S1 & S2 & S3 & S4 & S5> | StaticRouteValue): this
  head<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, S6 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, mw6: Middleware<S6>, handler: Handler<State & S1 & S2 & S3 & S4 & S5 & S6> | StaticRouteValue): this
  head<
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: string,
    ...args: [...middlewares: Ms, handler: H]
  ): this
  head(path: string, ...args: any[]): this { return this.add(["HEAD"], path, args) }

  options(path: string, handler: Handler<State> | StaticRouteValue): this
  options<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  options<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  options<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  options<S1 extends object, S2 extends object, S3 extends object, S4 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, handler: Handler<State & S1 & S2 & S3 & S4> | StaticRouteValue): this
  options<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, handler: Handler<State & S1 & S2 & S3 & S4 & S5> | StaticRouteValue): this
  options<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, S6 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, mw6: Middleware<S6>, handler: Handler<State & S1 & S2 & S3 & S4 & S5 & S6> | StaticRouteValue): this
  options<
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: string,
    ...args: [...middlewares: Ms, handler: H]
  ): this
  options(path: string, ...args: any[]): this { return this.add(["OPTIONS"], path, args) }

  all(path: string, handler: Handler<State> | StaticRouteValue): this
  all<S1 extends object>(path: string, mw1: Middleware<S1>, handler: Handler<State & S1> | StaticRouteValue): this
  all<S1 extends object, S2 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, handler: Handler<State & S1 & S2> | StaticRouteValue): this
  all<S1 extends object, S2 extends object, S3 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, handler: Handler<State & S1 & S2 & S3> | StaticRouteValue): this
  all<S1 extends object, S2 extends object, S3 extends object, S4 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, handler: Handler<State & S1 & S2 & S3 & S4> | StaticRouteValue): this
  all<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, handler: Handler<State & S1 & S2 & S3 & S4 & S5> | StaticRouteValue): this
  all<S1 extends object, S2 extends object, S3 extends object, S4 extends object, S5 extends object, S6 extends object>(path: string, mw1: Middleware<S1>, mw2: Middleware<S2>, mw3: Middleware<S3>, mw4: Middleware<S4>, mw5: Middleware<S5>, mw6: Middleware<S6>, handler: Handler<State & S1 & S2 & S3 & S4 & S5 & S6> | StaticRouteValue): this
  all<
    const Ms extends readonly Middleware<any>[],
    H extends Handler<State & MergeMiddlewareStates<Ms>> | StaticRouteValue,
  >(
    path: string,
    ...args: [...middlewares: Ms, handler: H]
  ): this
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
    const id = (plugin as { id?: string }).id
    if (id && this.pids.has(id)) {
      if (this.dup === "error") {
        throw new TypeError(`duplicate plugin id "${id}"`)
      }
      return this
    }
    const result: unknown = plugin(this)
    if (isThenable(result)) {
      throw new TypeError("plugins must be synchronous")
    }
    if (id) this.pids.add(id)
    return this
  }

  toBun(): ServeConfig {
    const errorHandler = this.errorHandler
    const fallback = this.fallback
    const wsHandler = this.wsHandler
    const handleError = makeErrorHandler(errorHandler, defaultErrorHandler)
    const appFinalizers =
      this.responseFinalizers.length > 0 ? this.responseFinalizers.slice() : undefined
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
      let pathInfo = info.get(route.path)
      if (!pathInfo) {
        const chain = routeMiddlewareChain(this.middlewares, route.path, pathnameOf)
        pathInfo = {
          chain,
          routeMiddlewares: [],
          routeFinalizers: [],
          cloneParams: route.path.includes(":"),
        }
        info.set(route.path, pathInfo)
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
        route.path,
        combineFinalizers(appFinalizers, route.finalizers),
      )
      const entry = (routes[route.path] ??= {})
      for (const method of route.methods) {
        entry[method] = value
        if (method === "GET") pathInfo.getValue = value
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

    const fetchChain = fetchMiddlewareChain(this.middlewares, pathnameOf)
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
          runFinalizers(
            appFinalizers,
            makeDrainContext(new Request("http://localhost/"), undefined, undefined, this.initialState),
            res,
          )
        return response instanceof Promise ? response.then(finalize) : finalize(response)
      },
      fetch,
    }
    return wsHandler ? { ...base, websocket: wsHandler } : base
  }

  private add(methods: Method[], path: string, args: any[]): this {
    const { handler, middlewares, finalizers } = parseRouteArgs<State>(path, args)
    this.routes.push({ path, methods, handler, middlewares, finalizers })
    return this
  }
}

export function createApp<State extends object = {}>(
  initialState?: InitialState<State>,
  options?: TinyAppOptions,
): App<State> {
  return new App<State>(initialState, options)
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
    const finalContext = () =>
      ctx ?? makeDrainContext(req, server, undefined, initialState)
    if (result instanceof Promise) {
      return result.then((response) =>
        runFinalizers(finalizers, finalContext(), response),
      )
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

