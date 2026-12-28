/**
 * Type-level tests. Checked with `bun run test:types`
 * (tsc --noEmit -p test-d/tsconfig.json, strict) and as part of the
 * root typecheck. Nothing here runs; every assertion is either an
 * assignment that must compile or an @ts-expect-error that must not.
 *
 * Seeded from generated proposals; two needed adaptation to the real
 * types: ctx.params values are `string | undefined` under
 * noUncheckedIndexedAccess, and the onError context is optional
 * (errors outside a request have no context). State-widening,
 * handler-context, and negative cases were added on top.
 */
import { createApp, createAppWithOptions, defineRoutes, type AcceptEntry, type AcceptsSource, type ApiKeyUser, type App, type AppOptions, type AuthState, type BasicAuthUser, type BodyVerify, type CacheEntry, type CacheMiddleware, type CacheOptions, type CacheStore, type CombineInput, type Context, type CronContext, type CronErrorHandler, type CronHandler, type CronJob, type CronOptions, type CronParseOptions, type CronSchedule, type CsrfOptions, type DeriveCallback, type DuplicatePluginOption, type DuplicateRouteDiagnostic, type CsrfTokenOptions, type CsrfTokenSource, type ErrorEnvelope, type ErrorResponseOptions, type EtagDigest, type EtagOptions, type FallbackHandler, type FinalizeHandler, type Handler, type HeaderPatch, type HeaderPatchValue, type HttpErrorInit, type InputOf, type HttpErrorOptions, type IdentifiedPlugin, type IpRestrictionOptions, type JsonSchema, type JwtClaims, type JwtVerifier, type MediaType, type MemoryCacheStore, type MemoryCacheStoreOptions, type Middleware, type MultipartBody, type MultipartFile, type OutputOf, type PluginDefinition, type ProxyAllowRule, type ProxyBaseOptions, type ProxyHeaders, type ProxyInit, type ProxyMiddlewareOptions, type ProxyTarget, type RawBodyState, type ResponseHeadersPatch, type ResponseJsonSchemaMap, type ResponseOfSchema, type ResponseStatusClass, type ResponseValidationMap, type RoutesOf, type ResponseValidationSelector, type ServeConfig, type ServerTimingOptions, type StandardSchemaV1, type StaticDirOptions, type StateOf, type StaticRouteValue, type TimingData, type TimingMetric, type TimingState, type TrailingSlashMode, type ValidateOptions, type ValidateRequestBodyOption, type ValidateRequestMiddleware, type ValidateRequestOptions, type ValidateRequestResponse, type ValidateRequestResponseMap, type ValidateRequestSource, type ValidateRequestState, type ValidateResponseError, type ValidateResponseOptions, type ValidateResponseParse, type ValidationSource, type ValidationState, type WsData, type WsHandlers, type WsMessage, type WsSocket } from "../index.ts"
import type {
  CanonicalResponseStatusKey,
  CookieJar,
  CronScheduleFn,
  FollowRedirectsOptions,
  IdentifiedOpenApiDocsPlugin,
  InspectableApp,
  TestClient,
  TestClientOptions,
  TestableApp,
} from "../index.ts"
import { accepts, defineMediaTypes, mediaType, parseAccept } from "../middleware/accepts.ts"
import { apiKey, authenticate, basicAuth } from "../middleware/auth.ts"
import { body } from "../middleware/body.ts"
import { cache, memoryCacheStore } from "../middleware/cache.ts"
import { combine } from "../middleware/combine.ts"
import { cron, parseCron } from "../middleware/cron.ts"
import { csrf, csrfToken } from "../middleware/csrf.ts"
import { derive } from "../middleware/derive.ts"
import { etag } from "../middleware/etag.ts"
import { withHeaders } from "../middleware/headers.ts"
import { health } from "../middleware/health.ts"
import { errorResponse, HttpError, isHttpError } from "../middleware/http-error.ts"
import { ipRestriction } from "../middleware/ip-restriction.ts"
import { createJwtVerifier, jwt, verifyJwt } from "../middleware/jwt.ts"
import { mcpEndpoint } from "../middleware/mcp-endpoint.ts"
import { openApiDocs } from "../middleware/openapi-docs.ts"
import { createOverloadGuard } from "../middleware/overload.ts"
import { definePlugin } from "../middleware/plugin.ts"
import { proxy, proxyMiddleware } from "../middleware/proxy.ts"
import { endTime, serverTiming, setMetric, startTime, wrapTime } from "../middleware/server-timing.ts"
import { session } from "../middleware/session.ts"
import { formatSSEEvent, sse } from "../middleware/sse.ts"
import { staticDir } from "../middleware/static-dir.ts"
import { serveStatic } from "../middleware/static.ts"
import { validateRequest } from "../middleware/validate-request.ts"
import { validateResponse } from "../middleware/validate-response.ts"
import { validate, withJsonSchema } from "../middleware/validate.ts"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

// Root type-only exports stay available alongside subpath types.
type _RootPublicTypeExports = [
  CanonicalResponseStatusKey<"2xx">,
  CookieJar,
  CronScheduleFn,
  FollowRedirectsOptions,
  IdentifiedOpenApiDocsPlugin,
  InspectableApp,
  TestClient,
  TestClientOptions,
  TestableApp,
]
type _CanonicalStatusKey = Expect<Equal<CanonicalResponseStatusKey<"2xx">, "2XX">>
void (null as unknown as _RootPublicTypeExports)

const app = createApp<{ count: number }>({ count: 0 })

// Handler ctx.state is typed from the app state.
app.get("/state", (ctx) => {
  const count: number = ctx.state.count
  return new Response(String(count))
})

// Unknown state fields are rejected.
app.get("/state-bad", (ctx) => {
  // @ts-expect-error unknown state field
  ctx.state.missing
  return new Response()
})

// State fields keep their declared types on assignment.
app.get("/state-assign", (ctx) => {
  // @ts-expect-error count is a number, not a string
  ctx.state.count = "many"
  return new Response()
})

// Middleware receives the same typed state through use().
const withUse = app.use((ctx, next) => {
  const count: number = ctx.state.count
  void count
  return next()
})

withUse.get("/after-use", (ctx) => {
  const count: number = ctx.state.count
  return new Response(String(count))
})

// next() accepts an optional replacement context.
app.use((ctx, next) => next(ctx))

// Middleware must return a Response or Promise<Response>.
// @ts-expect-error middleware return type must be Response or Promise<Response>
app.use(() => "bad")

// Handlers must return a Response or Promise<Response>.
// @ts-expect-error handler return type must be Response or Promise<Response>
app.get("/bad-return", () => "bad")

// Scoped use() requires at least one middleware.
// @ts-expect-error use(scope) without middleware is an error
app.use("/api")

// Scoped middleware state must not leak into the app-wide state type.
const scopedApp = createApp<{ count: number }>({ count: 0 }).use(
  "/api",
  authenticate(async () => ({ name: "scoped" })),
)
type _ScopedDoesNotWiden = Expect<Equal<typeof scopedApp, App<{ count: number }>>>
scopedApp.get("/public", (ctx) => {
  const count: number = ctx.state.count
  void count
  // @ts-expect-error scoped middleware state is not visible outside its scope
  ctx.state.user
  return new Response()
})

// Route methods chain, preserve the app state, and accumulate the route map.
const chained = app.get("/chain-a", () => new Response()).post("/chain-b", () => new Response())
type _ChainReturnsApp = Expect<Equal<StateOf<typeof chained>, StateOf<typeof app>>>
type _ChainRoutes = Expect<Equal<keyof RoutesOf<typeof chained>, "/chain-a" | "/chain-b">>

// createApp accepts an initial state factory.
const factoryApp = createApp<{ count: number }>(() => ({ count: 0 }))
factoryApp.get("/factory", (ctx) => {
  const count: number = ctx.state.count
  return new Response(String(count))
})

// Options-object form accepts initialState value and factory.
const optionsInitialStateApp = createApp<{ count: number }>({
  initialState: { count: 0 },
})
const optionsInitialStateFactoryApp = createApp<{ count: number }>({
  initialState: () => ({ count: 0 }),
})
optionsInitialStateApp.get("/", (ctx) => new Response(String(ctx.state.count)))
optionsInitialStateFactoryApp.get("/", (ctx) => new Response(String(ctx.state.count)))

// Initial state must match the declared State type.
// @ts-expect-error initial state count must be a number
createApp<{ count: number }>({ count: "zero" })

// @ts-expect-error options initialState count must be a number
createApp<{ count: number }>({ initialState: { count: "zero" } })

// @ts-expect-error factory result must match the declared State type
createApp<{ count: number }>(() => ({ count: "zero" }))

// Inferred initial state is widened for handler use.
const inferredApp = createApp({ count: 0 })
inferredApp.get("/inferred", (ctx) => {
  const count: number = ctx.state.count
  return new Response(String(count))
})

// Route groups, mounts, basePath, and options preserve the app state type.
const routesOptionsApp = createApp<{ count: number }>(
  { count: 0 },
  { trailingSlash: "ignore", duplicateRoutes: "error" },
)
const mode: TrailingSlashMode = "ignore"
const redirectMode: TrailingSlashMode = "redirect"
const redirectOptionsApp = createApp({ trailingSlash: redirectMode }).get(
  "/redirected",
  () => new Response("ok"),
)
const options: AppOptions<{ count: number }> = {
  trailingSlash: mode,
  strict: false,
  basePath: "/v1",
  duplicateRoutes: (diagnostic: DuplicateRouteDiagnostic) => {
    const path: string = diagnostic.path
    void path
  },
}
const optionsOnlyApp = createApp(options)
const explicitOptionsApp = createAppWithOptions<{ count: number }, "/v1">({
  initialState: { count: 0 },
  basePath: "/v1",
})
type _ExplicitOptionsApp = Expect<
  Equal<typeof explicitOptionsApp, App<{ count: number }, {}, "/v1">>
>
const matchingOptionsApp = createApp<{ count: number }, "/v1">({
  initialState: { count: 0 },
  basePath: "/v1",
})
type _ExplicitOptionsMatchesCreateApp = Expect<
  Equal<typeof explicitOptionsApp, typeof matchingOptionsApp>
>
const explicitOptionsRoutedApp = explicitOptionsApp.get(
  "/items",
  (ctx) => new Response(String(ctx.state.count)),
)
type _ExplicitOptionsRoutes = Expect<
  Equal<keyof RoutesOf<typeof explicitOptionsRoutedApp>, "/v1/items">
>
void explicitOptionsRoutedApp
const inferredOptionsApp = createAppWithOptions({
  initialState: { count: 0 },
  basePath: "/api",
})
const inferredOptionsRoutedApp = inferredOptionsApp.get(
  "/items",
  (ctx) => new Response(String(ctx.state.count)),
)
type _InferredOptionsState = Expect<
  Equal<StateOf<typeof inferredOptionsApp>, { count: number }>
>
type _InferredOptionsRoutes = Expect<
  Equal<keyof RoutesOf<typeof inferredOptionsRoutedApp>, "/api/items">
>
void inferredOptionsRoutedApp
const explicitStateOnlyApp = createAppWithOptions<{ count: number }>({
  initialState: { count: 0 },
  basePath: "/v1",
})
const explicitStateOnlyRoutedApp = explicitStateOnlyApp.get(
  "/items",
  (ctx) => new Response(String(ctx.state.count)),
)
type _ExplicitStateOnlyRoutes = Expect<
  Equal<keyof RoutesOf<typeof explicitStateOnlyRoutedApp>, "/items">
>
void explicitStateOnlyRoutedApp
const optionLikeStateApp = createAppWithOptions<{
  basePath: string
  trailingSlash: "ignore"
  initialState: boolean
}>({
  initialState: {
    basePath: "/state",
    trailingSlash: "ignore",
    initialState: true,
  },
})
optionLikeStateApp.get("/state", (ctx) => {
  const basePath: string = ctx.state.basePath
  const trailingSlash: "ignore" = ctx.state.trailingSlash
  const initialState: boolean = ctx.state.initialState
  void basePath
  void trailingSlash
  void initialState
  return new Response()
})
const defaultOptionsApp = createAppWithOptions()
type _DefaultOptionsApp = Expect<Equal<typeof defaultOptionsApp, App<{}, {}, "">>>
// @ts-expect-error initialState count must be a number
createAppWithOptions<{ count: number }>({ initialState: { count: "zero" } })
// @ts-expect-error options trailingSlash is restricted
createAppWithOptions({ trailingSlash: "loose" })
// @ts-expect-error options must be an object
createAppWithOptions(123)
void explicitOptionsApp
void inferredOptionsApp
void optionLikeStateApp
void defaultOptionsApp
const basePathApp = createApp<{ count: number }>({ basePath: "/v1" }).basePath("/v2")
const groupedApp = basePathApp.group("/api", (group) => {
  group.use((ctx, next) => next(ctx))
  group.get("/users/:id?", (ctx) => {
    const count: number = ctx.state.count
    void count
    return new Response(ctx.params.id ?? "none")
  })
  group.group("/admin", (admin) => {
    admin.get("/stats", () => new Response("ok"))
  })
})
const subApp = createApp().get("/ping", () => new Response("pong"))
const mountedApp = groupedApp.route("/sub", subApp).mount("/sub2", subApp)
const diagnostics: DuplicateRouteDiagnostic[] = mountedApp.diagnostics()
type _MountedBasePathRoutes = Expect<
  Equal<keyof RoutesOf<typeof mountedApp>, "/v2/sub/ping" | "/v2/sub2/ping">
>
const bakedBasePathApp = createApp({ basePath: "/v1/" }).get(
  "/users/:id",
  (ctx) => new Response(ctx.params.id ?? "ok"),
)
type _BakedBasePathRoutes = Expect<Equal<keyof RoutesOf<typeof bakedBasePathApp>, "/v1/users/:id">>
const explicitBasePathApp = createApp<{ count: number }, "/v1">({ basePath: "/v1" }).get(
  "/explicit",
  (ctx) => new Response(String(ctx.state.count)),
)
type _ExplicitBasePathRoutes = Expect<
  Equal<keyof RoutesOf<typeof explicitBasePathApp>, "/v1/explicit">
>
const normalizedBasePathApp = createApp({ basePath: "//v1//" })
  .get("/a", () => new Response("a"))
  .basePath("/v2/")
  .get("/b", () => new Response("b"))
  .basePath("/")
  .get("/root", () => new Response("root"))
type _BasePathReplacedRoutes = Expect<
  Equal<keyof RoutesOf<typeof normalizedBasePathApp>, "/v1/a" | "/v2/b" | "/root">
>
const groupedBasePathApp = createApp({ basePath: "/v1" }).group("/api", (group) =>
  group.get("/items/:id", () => new Response("item")),
)
type _GroupedBasePathRoutes = Expect<
  Equal<keyof RoutesOf<typeof groupedBasePathApp>, "/v1/api/items/:id">
>
const subBasedApp = createApp({ basePath: "/sub" }).get("/ping", () => new Response("pong"))
const mountedBasedApp = createApp({ basePath: "/v1" }).mount("/m", subBasedApp)
type _MountedBasedRoutes = Expect<
  Equal<keyof RoutesOf<typeof mountedBasedApp>, "/v1/m/sub/ping">
>
void routesOptionsApp
void optionsOnlyApp
void redirectOptionsApp
void diagnostics

// @ts-expect-error trailingSlash accepts only strict, ignore, or redirect
const badTrailingSlash: AppOptions = { trailingSlash: "loose" }
// @ts-expect-error basePath must be a string
const badBasePath: AppOptions = { basePath: 123 }
void badTrailingSlash
void badBasePath
// @ts-expect-error group callback receives an App
createApp().group("/api", (group: string) => { void group })

// Context params are a string record; values may be absent.
app.get("/users/:id", (ctx) => {
  const id: string | undefined = ctx.params.id
  const params: Record<string, string> = ctx.params
  void params
  return new Response(id)
})

// Handler context exposes req, clientIp, and server with real types.
app.get("/ctx", (ctx) => {
  const req: Request = ctx.req
  const clientIp: string | undefined = ctx.clientIp
  const server: Bun.Server<unknown> | undefined = ctx.server
  void req
  void clientIp
  void server
  return new Response()
})

// onError receives the error and an optional typed context.
app.onError((err: unknown, ctx) => {
  const count: number = ctx?.state.count ?? 0
  return new Response(`${String(err)}:${count}`, { status: 500 })
})

// onError must return a Response or Promise<Response>.
// @ts-expect-error onError return type must be Response or Promise<Response>
app.onError(() => "bad")

// notFound receives the typed context (state, params, route, request).
app.notFound((req, ctx) => {
  const count: number = ctx.state.count
  const route: string | undefined = ctx.route
  const params: Record<string, string> = ctx.params
  const url: string = req.url
  const sameReq: Request = ctx.req
  void count
  void route
  void params
  void url
  void sameReq
  return new Response()
})

// Unknown state fields are rejected in the fallback too.
app.notFound((_req, ctx) => {
  // @ts-expect-error unknown state field
  ctx.state.missing
  return new Response()
})

// Legacy one-argument callbacks remain assignable.
app.notFound((req) => new Response(req.method))

// FallbackHandler is generic over App state and supports both shapes.
const typedFallback: FallbackHandler<{ count: number }> = (req, ctx) => {
  const count: number = ctx.state.count
  void count
  return new Response(req.url)
}
const legacyFallback: FallbackHandler = (req) => new Response(req.url)
void typedFallback
void legacyFallback

// notFound must return a Response or Promise<Response>.
// @ts-expect-error notFound return type must be Response or Promise<Response>
app.notFound(() => "bad")

// --- HttpError and unified error envelope ----------------------------------

const httpError = new HttpError(404, "User not found")
const httpStatus: number = httpError.status
const httpCode: string = httpError.code
const httpHeaders: Headers = httpError.headers
const httpCause: unknown = httpError.cause
void httpStatus
void httpCode
void httpHeaders
void httpCause

const httpErrorFromInit = new HttpError(429, {
  message: "Slow down",
  code: "rate_limited",
  headers: { "Retry-After": "30" },
  cause: new Error("limit"),
})
void httpErrorFromInit

const httpErrorOptions: HttpErrorOptions = {
  code: "bad_request",
  headers: new Headers({ "x-reason": "test" }),
  cause: "cause",
}
const httpErrorInit: HttpErrorInit = { ...httpErrorOptions, message: "Bad input" }
const httpErrorWithOptions = new HttpError(400, "Bad input", httpErrorOptions)
void httpErrorWithOptions

const envelope: ErrorEnvelope = {
  error: { code: "bad_request", message: "Bad input", issues: [{ message: "x" }] },
}
void envelope
const errorResponseOptions: ErrorResponseOptions = {
  code: "bad_request",
  headers: { "x-extra": "1" },
  issues: [{ message: "x" }],
  stack: "stack",
}
const errorRes: Response = errorResponse(400, "Bad input", errorResponseOptions)
const isHttp: boolean = isHttpError(httpError)
void errorRes
void isHttp
app.get("/http-error", () => {
  throw httpError
})

// @ts-expect-error HttpError status must be a number
new HttpError("404")
// @ts-expect-error HttpError message must be a string or options object
new HttpError(404, 123)
// @ts-expect-error HttpError code must be a string
new HttpError(404, "x", { code: 123 })
// @ts-expect-error HttpError headers must be HeadersInit
new HttpError(404, "x", { headers: 123 })
// @ts-expect-error errorResponse status must be a number
errorResponse("400")
// @ts-expect-error errorResponse code must be a string
errorResponse(400, "x", { code: 1 })

// --- response finalize / withHeaders ---------------------------------------

const finalizer: FinalizeHandler<{ count: number }> = (ctx, response) => {
  const count: number = ctx.state.count
  return withHeaders(response, { "x-count": String(count) })
}
app.finalize(finalizer)
app.finalize((ctx, response) => {
  const count: number = ctx.state.count
  void count
  response.headers.set("x-mutated", "1")
})
app.finalize(async (_ctx, response) => response)
app.finalize(() => undefined)
// @ts-expect-error finalize requires a function
app.finalize(123)
// @ts-expect-error finalize must return a Response, void, or a promise of them
app.finalize(() => "bad")

const patch: HeaderPatch = { "x-a": "1", "x-b": null, "x-c": ["1", "2"] }
const patchValue: HeaderPatchValue = ["1", "2"]
void patchValue
const responseHeadersPatch: ResponseHeadersPatch<{ count: number }> = (ctx) => ({
  "x-count": String(ctx.state.count),
})
app.responseHeaders(patch)
app.responseHeaders([["x-a", "1"]])
app.responseHeaders(new Headers({ "x-a": "1" }))
app.responseHeaders(responseHeadersPatch)
app.responseHeaders(async (ctx, response) => {
  const count: number = ctx.state.count
  const status: number = response.status
  void status
  return { "x-count": String(count) }
})
// @ts-expect-error responseHeaders patch must be HeadersInit-like or a callback
app.responseHeaders(123)
// @ts-expect-error responseHeaders callback must return a patch
app.responseHeaders(() => 123)

const patched: Response = withHeaders(new Response("ok"), { "x-a": "1" })
void patched
withHeaders(new Response("ok"), [["set-cookie", "a=1"]])
withHeaders(new Response("ok"), new Headers({ "x-a": "1" }))
withHeaders(new Response("ok"), { "x-del": undefined })
// @ts-expect-error header patch value must be string, string[], null, or undefined
withHeaders(new Response("ok"), { "x-a": 1 })

// Plugin receives the typed app.
app.plugin((pluginApp) => {
  pluginApp.get("/plugin", (ctx) => {
    const count: number = ctx.state.count
    return new Response(String(count))
  })
})

// Plugin must be a function.
// @ts-expect-error plugin must be a plugin function
app.plugin(123)

// Explicit plugin identity preserves the id literal and metadata types.
const typedPlugin = definePlugin({
  id: "typed-plugin",
  version: "1.0.0",
  dependsOn: ["base"],
  fn: (pluginApp: App<{ count: number }>) => {
    pluginApp.get("/typed-plugin", (ctx) => {
      const count: number = ctx.state.count
      return new Response(String(count))
    })
  },
})
type _TypedPluginId = Expect<Equal<typeof typedPlugin.id, "typed-plugin">>
const typedPluginId: "typed-plugin" = typedPlugin.id
const typedPluginVersion: string | undefined = typedPlugin.version
const typedPluginDeps: readonly string[] = typedPlugin.dependsOn
const identifiedPlugin: IdentifiedPlugin<{ count: number }, "typed-plugin"> = typedPlugin
const pluginDefinition: PluginDefinition<{ count: number }, "typed-plugin"> = {
  id: "typed-plugin",
  dependsOn: ["base"],
  fn: (pluginApp) => {
    pluginApp.get("/defined", () => new Response("ok"))
  },
}
const pluginOptions: AppOptions<{ count: number }> = {
  duplicatePlugins: "error",
}
const pluginPolicy: DuplicatePluginOption = "skip"
app.plugin(typedPlugin)

// Plugin identity metadata is read-only at the type level too.
// @ts-expect-error plugin id is read-only
typedPlugin.id = "other"
// @ts-expect-error plugin version is read-only
typedPlugin.version = "2.0.0"
// @ts-expect-error plugin dependsOn is read-only
typedPlugin.dependsOn = []
// @ts-expect-error plugin dependsOn array is readonly
typedPlugin.dependsOn.push("other")
const readonlyDepsPlugin = definePlugin({
  id: "readonly-deps",
  dependsOn: ["base"] as const,
  fn: () => {},
})
type _ReadonlyDepsPluginId = Expect<Equal<typeof readonlyDepsPlugin.id, "readonly-deps">>
const healthPluginId: "mushiki/health" = health().id
const openApiDocsPluginId: "mushiki/openapi-docs" = openApiDocs().id
const mcpEndpointPluginId: "mushiki/mcp-endpoint" = mcpEndpoint().id
void healthPluginId
void openApiDocsPluginId
void mcpEndpointPluginId
void readonlyDepsPlugin

// definePlugin preserves expression-returning plugin types for route-map widening.
const expressionPlugin = definePlugin({
  id: "expression-plugin",
  fn: (pluginApp) =>
    pluginApp.get("/expression-plugin", () => new Response("ok")),
})
const appWithExpressionPlugin = app.plugin(expressionPlugin)
type _ExpressionPluginRoutes = Expect<
  Equal<keyof RoutesOf<typeof appWithExpressionPlugin>, "/expression-plugin">
>
const inlineExpressionApp = app.plugin(
  definePlugin({
    id: "inline-expression-plugin",
    fn: (pluginApp) =>
      pluginApp.post("/inline-expression", () => new Response("ok")),
  }),
)
type _InlineExpressionPluginRoutes = Expect<
  Equal<keyof RoutesOf<typeof inlineExpressionApp>, "/inline-expression">
>
// Route-fragment arrays returned from group/plugin/defineRoutes callbacks merge
// exact literal paths for block-style registration.
const fragmentGroupedApp = createApp<{ count: number }>({ count: 0 }).group(
  "/api",
  (group) => {
    const users = group.get("/users", () => new Response("users"))
    const user = group.get("/users/:id", () => new Response("user"))
    const admin = group.group("/admin", (admin) => [
      admin.get("/stats", () => new Response("stats")),
      admin.post("/reset", () => new Response("reset")),
    ])
    return [users, user, admin]
  },
)
type _FragmentGroupedRoutes = Expect<
  Equal<
    keyof RoutesOf<typeof fragmentGroupedApp>,
    "/api/users" | "/api/users/:id" | "/api/admin/stats" | "/api/admin/reset"
  >
>
type _FragmentGroupedState = Expect<
  Equal<StateOf<typeof fragmentGroupedApp>, { count: number }>
>
const fragmentPlugin = definePlugin({
  id: "fragment-plugin",
  fn: (pluginApp) => [
    pluginApp.get("/fragment-plugin-a", () => new Response("a")),
    pluginApp.post("/fragment-plugin-b", () => new Response("b")),
  ],
})
const fragmentPluginApp = createApp().plugin(fragmentPlugin)
type _FragmentPluginRoutes = Expect<
  Equal<
    keyof RoutesOf<typeof fragmentPluginApp>,
    "/fragment-plugin-a" | "/fragment-plugin-b"
  >
>
const anonymousFragmentPluginApp = createApp().plugin((pluginApp) => [
  pluginApp.get("/anonymous-a", () => new Response("a")),
  pluginApp.get("/anonymous-b", () => new Response("b")),
])
type _AnonymousFragmentPluginRoutes = Expect<
  Equal<
    keyof RoutesOf<typeof anonymousFragmentPluginApp>,
    "/anonymous-a" | "/anonymous-b"
  >
>
const definedFragmentApp = defineRoutes((route) => [
  route.get("/defined-fragment-a", () => new Response("a")),
  route.post("/defined-fragment-b", () => new Response("b")),
])
type _DefinedFragmentRoutes = Expect<
  Equal<
    keyof RoutesOf<typeof definedFragmentApp>,
    "/defined-fragment-a" | "/defined-fragment-b"
  >
>
const definedPrefixedApp = defineRoutes("/v1/api", (route) => {
  return [
    route.get("/items", () => new Response("items")),
    route.get("/items/:id", () => new Response("item")),
  ]
})
type _DefinedPrefixedRoutes = Expect<
  Equal<
    keyof RoutesOf<typeof definedPrefixedApp>,
    "/v1/api/items" | "/v1/api/items/:id"
  >
>
const definedPrefixedExpression = defineRoutes("/v1", (route) =>
  route.get("/ping", () => new Response("pong")),
)
type _DefinedPrefixedExpressionRoutes = Expect<
  Equal<keyof RoutesOf<typeof definedPrefixedExpression>, "/v1/ping">
>

// Void-returning block callbacks cannot widen the phantom route map, and
// non-app array entries do not widen to arbitrary string paths.
const voidGroupApp = createApp()
  .get("/known", () => new Response("known"))
  .group("/api", (group) => {
    group.get("/hidden", () => new Response("hidden"))
  })
type _VoidGroupRoutes = Expect<Equal<keyof RoutesOf<typeof voidGroupApp>, "/known">>
const voidPluginApp = createApp()
  .get("/known", () => new Response("known"))
  .plugin((pluginApp) => {
    pluginApp.get("/hidden-plugin", () => new Response("hidden"))
  })
type _VoidPluginRoutes = Expect<Equal<keyof RoutesOf<typeof voidPluginApp>, "/known">>
const voidDefinedPlugin = definePlugin({
  id: "void-defined-plugin",
  fn: (pluginApp) => {
    pluginApp.get("/hidden-defined-plugin", () => new Response("hidden"))
  },
})
const voidDefinedPluginApp = createApp()
  .get("/known", () => new Response("known"))
  .plugin(voidDefinedPlugin)
type _VoidDefinedPluginRoutes = Expect<
  Equal<keyof RoutesOf<typeof voidDefinedPluginApp>, "/known">
>
const voidDefinedRoutesApp = defineRoutes((route) => {
  route.get("/hidden-defined-routes", () => new Response("hidden"))
})
type _VoidDefinedRoutes = Expect<
  Equal<keyof RoutesOf<typeof voidDefinedRoutesApp>, never>
>
const voidPrefixedDefinedRoutesApp = defineRoutes("/api", (route) => {
  route.get("/hidden", () => new Response("hidden"))
})
type _VoidPrefixedDefinedRoutes = Expect<
  Equal<keyof RoutesOf<typeof voidPrefixedDefinedRoutesApp>, never>
>
const stringFragmentApp = defineRoutes(() => ["/not-a-route"] as const)
type _StringFragmentRoutes = Expect<Equal<keyof RoutesOf<typeof stringFragmentApp>, never>>
const mixedFragmentApp = createApp().group("/api", (group) => {
  const ok = group.get("/ok", () => new Response("ok"))
  return [ok, "/not-a-route"] as const
})
type _MixedFragmentRoutes = Expect<
  Equal<keyof RoutesOf<typeof mixedFragmentApp>, "/api/ok">
>
// @ts-expect-error defineRoutes prefix overload requires a callback function
defineRoutes("/api", "nope")
// @ts-expect-error defineRoutes requires a callback or prefix plus callback
defineRoutes(123, () => {})

void appWithExpressionPlugin
void inlineExpressionApp
void typedPluginId
void typedPluginVersion
void typedPluginDeps
void identifiedPlugin
void pluginDefinition
void pluginOptions
void pluginPolicy

// @ts-expect-error duplicatePlugins only accepts "skip" or "error"
const badPluginOptions: AppOptions<{}> = { duplicatePlugins: "warn" }
void badPluginOptions
// @ts-expect-error plugin definition requires id
definePlugin({ fn: () => {} })
// @ts-expect-error plugin definition requires fn
definePlugin({ id: "missing-fn" })
// @ts-expect-error dependsOn entries must be strings
definePlugin({ id: "bad-deps", dependsOn: [1], fn: () => {} })
// @ts-expect-error version must be a string
definePlugin({ id: "bad-version", version: 1, fn: () => {} })

// --- state widening -------------------------------------------------------

// use() with a state-adding middleware widens the App type: downstream
// handlers see both the original state and the added fields.
const widened = app.use(authenticate(async () => ({ name: "noda" })))
type _Widened = Expect<
  Equal<typeof widened, App<{ count: number } & AuthState<{ name: string }>>>
>
widened.get("/me", (ctx) => {
  const count: number = ctx.state.count
  const name: string | undefined = ctx.state.user?.name
  return new Response(`${count}:${name}`)
})

// Widening does not leak back into the original app type.
app.get("/not-widened", (ctx) => {
  // @ts-expect-error user only exists after authenticate() widens the state
  ctx.state.user
  return new Response()
})

// State widening applies to notFound on the widened app.
widened.notFound((_req, ctx) => {
  const count: number = ctx.state.count
  const name: string | undefined = ctx.state.user?.name
  void count
  void name
  return new Response()
})

// Route-level middleware widens the handler state for that route only.
app.get("/route-widened", authenticate(async () => ({ id: 1 })), (ctx) => {
  const count: number = ctx.state.count
  const id: number | undefined = ctx.state.user?.id
  return new Response(`${count}:${id}`)
})

// Multiple route-level middleware state shapes compose in registration order.
app.get(
  "/route-composed",
  authenticate(async () => ({ id: 1 })),
  body(),
  (ctx) => {
    const count: number = ctx.state.count
    const id: number | undefined = ctx.state.user?.id
    void ctx.state.body
    return new Response(`${count}:${id}`)
  },
)

// Route methods accept more than three route-level middleware consistently.
const routeMw1: Middleware<{ one: string }> = (ctx, next) => next(ctx)
const routeMw2: Middleware<{ two: number }> = (ctx, next) => next(ctx)
const routeMw3: Middleware<{ three: boolean }> = (ctx, next) => next(ctx)
const routeMw4: Middleware<{ four: string }> = (ctx, next) => next(ctx)
const routeMw5: Middleware<{ five: number }> = (ctx, next) => next(ctx)
const routeMw6: Middleware<{ six: boolean }> = (ctx, next) => next(ctx)
const sixMwHandler = (ctx: Context<{
  one: string
  two: number
  three: boolean
  four: string
  five: number
  six: boolean
}>) => {
  const one: string = ctx.state.one
  const two: number = ctx.state.two
  const three: boolean = ctx.state.three
  const four: string = ctx.state.four
  const five: number = ctx.state.five
  const six: boolean = ctx.state.six
  void one
  void two
  void three
  void four
  void five
  void six
  return new Response("ok")
}
const manyMwApp = createApp()
  .get("/six-get", routeMw1, routeMw2, routeMw3, routeMw4, routeMw5, routeMw6, sixMwHandler)
  .post("/six-post", routeMw1, routeMw2, routeMw3, routeMw4, routeMw5, routeMw6, sixMwHandler)
  .put("/six-put", routeMw1, routeMw2, routeMw3, routeMw4, routeMw5, routeMw6, sixMwHandler)
  .patch("/six-patch", routeMw1, routeMw2, routeMw3, routeMw4, routeMw5, routeMw6, sixMwHandler)
  .delete("/six-delete", routeMw1, routeMw2, routeMw3, routeMw4, routeMw5, routeMw6, sixMwHandler)
  .head("/six-head", routeMw1, routeMw2, routeMw3, routeMw4, routeMw5, routeMw6, sixMwHandler)
  .options("/six-options", routeMw1, routeMw2, routeMw3, routeMw4, routeMw5, routeMw6, sixMwHandler)
  .all("/six-all", routeMw1, routeMw2, routeMw3, routeMw4, routeMw5, routeMw6, sixMwHandler)
type _ManyMwGetState = Expect<
  Equal<
    RoutesOf<typeof manyMwApp>["/six-get"]["get"]["state"],
    { one: string } & { two: number } & { three: boolean } & { four: string } & { five: number } & { six: boolean }
  >
>
type _ManyMwAllState = Expect<
  Equal<
    RoutesOf<typeof manyMwApp>["/six-all"]["get"]["state"],
    { one: string } & { two: number } & { three: boolean } & { four: string } & { five: number } & { six: boolean }
  >
>
type _ManyMwRoutes = Expect<
  Equal<
    keyof RoutesOf<typeof manyMwApp>,
    | "/six-get"
    | "/six-post"
    | "/six-put"
    | "/six-patch"
    | "/six-delete"
    | "/six-head"
    | "/six-options"
    | "/six-all"
  >
>

// Response-schema inference stays last-wins with many route middleware.
const responseSchemaA: StandardSchemaV1<unknown, { a: string }> = null as unknown as StandardSchemaV1<
  unknown,
  { a: string }
>
const responseSchemaB: StandardSchemaV1<unknown, { b: number }> = null as unknown as StandardSchemaV1<
  unknown,
  { b: number }
>
const manyValidateSchema: StandardSchemaV1<unknown, { name: string }> = null as unknown as StandardSchemaV1<
  unknown,
  { name: string }
>
const manySchemaApp = createApp().post(
  "/many-schema",
  validate(manyValidateSchema, { source: "body", responseSchema: responseSchemaA }),
  validate(manyValidateSchema, { source: "query", stateKey: "query" }),
  validate(manyValidateSchema, { source: "params", stateKey: "params" }),
  validate(manyValidateSchema, { source: "headers", stateKey: "headers" }),
  validate(manyValidateSchema, { source: "cookie", stateKey: "cookies", responseSchema: responseSchemaB }),
  (ctx) => {
    const bodyName: string | undefined = ctx.state.body?.name
    const queryName: string | undefined = ctx.state.query?.name
    const paramsName: string | undefined = ctx.state.params?.name
    const headersName: string | undefined = ctx.state.headers?.name
    const cookiesName: string | undefined = ctx.state.cookies?.name
    void bodyName
    void queryName
    void paramsName
    void headersName
    void cookiesName
    return new Response("ok")
  },
)
type _ManySchemaResponse = Expect<
  Equal<RoutesOf<typeof manySchemaApp>["/many-schema"]["post"]["response"], typeof responseSchemaB>
>

// body() and session() widen with their own state shapes.
const withBody = app.use(body())
withBody.post("/body", (ctx) => {
  const count: number = ctx.state.count
  void ctx.state.body
  const rawBody: Uint8Array | undefined = ctx.state.rawBody
  void rawBody
  return new Response(String(count))
})

const verify: BodyVerify = async (raw, ctx) => {
  const bytes: Uint8Array = raw
  void bytes
  void ctx.req
  return true
}

const withRawBody = app.use(body({ raw: true, verify }))
withRawBody.post("/raw-body", (ctx) => {
  const count: number = ctx.state.count
  const rawBody: Uint8Array = ctx.state.rawBody
  const parsed: MultipartBody | undefined = ctx.state.body
  const file: MultipartFile | undefined = parsed?.files.upload as MultipartFile | undefined
  void file?.data
  return new Response(String(count + rawBody.byteLength))
})

const rawState: RawBodyState = { rawBody: new Uint8Array(0) }
void rawState

const withSession = app.use(session({ secret: "type-test-secret-0123456789abcdef" }))
withSession.get("/session", (ctx) => {
  const count: number = ctx.state.count
  const sessionId: string | undefined = ctx.state.session?.id
  return new Response(`${count}:${sessionId}`)
})

// Session secret is required.
// @ts-expect-error session() requires a secret
session({})

// --- auth helpers -----------------------------------------------------------

const withBasicStatic = app.use(basicAuth({ username: "alice", password: "s3cret" }))
type _BasicStatic = Expect<
  Equal<typeof withBasicStatic, App<{ count: number } & AuthState<BasicAuthUser>>>
>
withBasicStatic.get("/basic", (ctx) => {
  const username: string | undefined = ctx.state.user?.username
  return new Response(String(username))
})

const withBasicVerify = app.use(
  basicAuth(async (username, password) => ({ id: username.length + password.length })),
)
withBasicVerify.get("/basic-verify", (ctx) => {
  const id: number | undefined = ctx.state.user?.id
  return new Response(String(id))
})

const withApiKeyStatic = app.use(apiKey({ key: ["k1", "k2"] }))
type _ApiKeyStatic = Expect<
  Equal<typeof withApiKeyStatic, App<{ count: number } & AuthState<ApiKeyUser>>>
>
withApiKeyStatic.get("/api-key", (ctx) => {
  const isApiKey: true | undefined = ctx.state.user?.apiKey
  return new Response(String(isApiKey))
})

const withApiKeyVerify = app.use(
  apiKey({ verify: async (key) => ({ id: key.length }) }),
)
withApiKeyVerify.get("/api-key-verify", (ctx) => {
  const id: number | undefined = ctx.state.user?.id
  return new Response(String(id))
})

const withJwt = app.use(jwt({ secret: "secret" }))
withJwt.get("/jwt", (ctx) => {
  const claims: JwtClaims | undefined = ctx.state.user
  const sub: string | undefined = ctx.state.user?.sub
  void claims
  return new Response(String(sub))
})

const withJwtVerify = app.use(
  jwt({
    secret: "secret",
    verify: (claims) => ({ id: String(claims.sub) }),
  }),
)
withJwtVerify.get("/jwt-verify", (ctx) => {
  const id: string | undefined = ctx.state.user?.id
  return new Response(String(id))
})

const jwtVerifier: JwtVerifier = createJwtVerifier({ jwks: "https://example.test/jwks" })
const verified: Promise<JwtClaims | null> = verifyJwt("token", { secret: "secret" })
void jwtVerifier
void verified

// @ts-expect-error apiKey requires key or verify
apiKey({})
// @ts-expect-error basicAuth credentials require strings
basicAuth({ username: 1, password: "b" })
// @ts-expect-error jwt requires a key source
jwt({})
// @ts-expect-error unsupported JWT algorithm
jwt({ secret: "secret", algorithms: ["none"] })
// @ts-expect-error apiKey header must be a string or false/null
apiKey({ key: "k", header: 1 })

// --- exported type shapes ---------------------------------------------------

const handler: Handler<{ count: number }> = (ctx) => new Response(String(ctx.state.count))
const middleware: Middleware<{ count: number }> = (_ctx, next) => next()
const contextState = (ctx: Context<{ count: number }>) => ctx.state.count
void handler
void middleware
void contextState

// toBun() returns a ServeConfig with per-method route handlers.
const config: ServeConfig = app.toBun()
const routeHandler = config.routes["/state"]?.GET
void routeHandler

// --- delivery features -------------------------------------------------------

const overloadGuard = createOverloadGuard({ maxConcurrent: 2, maxQueue: 1 })
const overloadStats: { active: number; queued: number; shed: number } = overloadGuard.stats()
void overloadStats
app.use(overloadGuard.middleware)

const staticMiddleware = serveStatic({ root: "./public", prefix: "/assets" })
app.use("/assets", staticMiddleware)
const staticRoute = serveStatic("./public", { prefix: "/files" })
app.get("/files/*", staticRoute)

const staticDirOptions: StaticDirOptions = { statCache: false }
const nativeDirRoute: Bun.Serve.DirectoryRouteOptions = staticDir("./public", staticDirOptions)
const nativeDirRouteValue: StaticRouteValue = staticDir("./public")
app.get("/native/*", nativeDirRoute)
app.get("/native-cached/*", nativeDirRouteValue)
// @ts-expect-error staticDir dir must be a string
staticDir(123)
// @ts-expect-error statCache must be a boolean
staticDir("./public", { statCache: "yes" })

const streamHandler = sse<{ count: number }>((stream, ctx) => {
  const count: number = ctx.state.count
  const closed: boolean = stream.closed
  stream.write({ data: String(count), event: "tick", id: "1", retry: 100 })
  const writeResult: boolean = stream.write("plain")
  const writeAsyncResult: Promise<boolean> = stream.writeAsync({ data: "async" })
  const commentResult: boolean = stream.comment("note")
  const commentAsyncResult: Promise<boolean> = stream.commentAsync("note")
  stream.onClose(() => {})
  void closed
  void writeResult
  void writeAsyncResult
  void commentResult
  void commentAsyncResult
})
app.get("/events", streamHandler)
const iterableHandler = sse(
  (async function* () {
    yield { data: "a" }
    yield "b"
  })(),
)
app.get("/events-iterable", iterableHandler)
const producerIterableHandler = sse<{ count: number }>(async (stream, ctx) => {
  const count: number = ctx.state.count
  return (async function* () {
    yield { data: String(count) }
  })()
})
app.get("/events-producer-iterable", producerIterableHandler)
const syncProducerIterableHandler = sse(() =>
  (async function* () {
    yield "x"
  })(),
)
app.get("/events-sync-iterable", syncProducerIterableHandler)
const frame: string = formatSSEEvent({ data: "x" })
void frame

const ipOptions: IpRestrictionOptions = {
  allowList: ["192.0.2.0/24", "2001:db8::/32", "*"],
  denyList: ["198.51.100.7", "::ffff:203.0.113.0/120"],
  allowMissingIp: false,
  onDenied: (ctx, ip) => {
    const req: Request = ctx.req
    const address: string | undefined = ip
    void req
    void address
    return Response.json({ error: "forbidden" }, { status: 403 })
  },
}
const withIpRestriction = app.use(ipRestriction(ipOptions))
withIpRestriction.get("/ip", (ctx) => {
  const count: number = ctx.state.count
  const address: string | undefined = ctx.clientIp
  void address
  return new Response(String(count))
})
app.use(ipRestriction({ allowList: ["*"] }))
// @ts-expect-error allowList entries must be strings
ipRestriction({ allowList: [1] })
// @ts-expect-error allowList must be an array
ipRestriction({ allowList: "192.0.2.0/24" })
// @ts-expect-error allowMissingIp must be a boolean
ipRestriction({ allowMissingIp: "yes" })
// @ts-expect-error onDenied must return a Response or Promise<Response>
ipRestriction({ onDenied: () => "denied" })

// --- server timing -----------------------------------------------------------

const timingOptions: ServerTimingOptions = {
  enabled: (ctx) => ctx.req.method === "GET",
  total: true,
  totalName: "app",
  description: "total",
  crossOrigin: ["https://example.test"],
  timingAllowOrigin: true,
}
const withTiming = app.use(serverTiming(timingOptions))
type _TimingState = Expect<
  Equal<typeof withTiming, App<{ count: number } & TimingState>>
>
withTiming.get("/timing", (ctx) => {
  const start: number = startTime(ctx, "db")
  const elapsed: number | undefined = endTime(ctx, "db")
  setMetric(ctx, "cache", 1.5, "hit")
  const syncValue: string = wrapTime(ctx, "sync", () => "ok")
  const asyncValue: Promise<number> = wrapTime(ctx, "async", async () => 1)
  const metrics: TimingMetric[] | undefined = ctx.state.timing?.metrics
  const timing: TimingData | undefined = ctx.state.timing
  void start
  void elapsed
  void syncValue
  void asyncValue
  void metrics
  void timing
  return new Response()
})

// @ts-expect-error serverTiming enabled must be a boolean or predicate
serverTiming({ enabled: "yes" })
// @ts-expect-error serverTiming total must be a boolean
serverTiming({ total: 1 })
// @ts-expect-error serverTiming crossOrigin must be boolean, string, or string[]
serverTiming({ crossOrigin: 1 })

withTiming.get("/timing-bad", (ctx) => {
  // @ts-expect-error setMetric value must be a number
  setMetric(ctx, "x", "1")
  // @ts-expect-error wrapTime requires a callback
  wrapTime(ctx, "x", 1)
  return new Response()
})

// --- csrf token mode ---------------------------------------------------------

const csrfOrigin = csrf()
const csrfTokenMode = csrf({ mode: "token", secret: "csrf-type-test-secret" })
const csrfBothMode = csrf({
  mode: "both",
  secret: ["new-secret", "old-secret"],
  allowedOrigins: ["https://app.example"],
  sessionId: (ctx) => (ctx.state as { session?: { id?: string } }).session?.id,
  maxAge: 60_000,
  expiresIn: 30_000,
  encoding: "base64url",
  algorithm: "sha256",
  tokenSource: { header: "x-csrf-token", formField: "_csrf" },
  onForbidden: async () => new Response("Forbidden", { status: 403 }),
})
void csrfOrigin
void csrfTokenMode
void csrfBothMode

const csrfOptions: CsrfOptions = { mode: "origin", allowSameSite: true }
void csrfOptions
const csrfTokenSource: CsrfTokenSource = (ctx) => ctx.req.headers.get("x-csrf-token")
void csrfTokenSource

app.get("/csrf-form", (ctx) => {
  const token: string = csrfToken(ctx)
  const explicit: string = csrfToken(ctx, {
    secret: "csrf-type-test-secret",
    sessionId: (c) => (c.state as { session?: { id?: string } }).session?.id,
    expiresIn: 60_000,
  })
  const tokenOptions: CsrfTokenOptions = { secret: "csrf-type-test-secret" }
  void tokenOptions
  return new Response(`${token}:${explicit}`)
})

// @ts-expect-error csrf mode is restricted
csrf({ mode: "invalid" })
// @ts-expect-error token source mode is restricted
csrf({ mode: "token", secret: "s", tokenSource: "cookie" })
// @ts-expect-error encoding is restricted
csrf({ mode: "token", secret: "s", encoding: "utf8" })
// @ts-expect-error algorithm is restricted
csrf({ mode: "token", secret: "s", algorithm: "md5" })
// @ts-expect-error maxAge is a number
csrf({ mode: "token", secret: "s", maxAge: "1h" })
// @ts-expect-error csrfToken secret must be a string or array
csrfToken(app as unknown as Context, { secret: 1 })

// --- etag middleware ---------------------------------------------------------

const etagOptions: EtagOptions = {
  weak: true,
  maxSize: 4096,
  retainedHeaders: ["cache-control", "etag"],
  generateDigest: (body, ctx, res) => {
    const bytes: Uint8Array = body
    const method: string = ctx.req.method
    const status: number = res.status
    void method
    void status
    return `len-${bytes.byteLength}`
  },
}
const etagMiddleware: Middleware = etag(etagOptions)
app.use(etagMiddleware)
app.use(etag())

const asyncDigest: EtagDigest = async (body) => `len-${body.byteLength}`
const asyncEtag: Middleware = etag({ generateDigest: asyncDigest })
app.use(asyncEtag)

// @ts-expect-error etag weak must be a boolean
etag({ weak: "yes" })
// @ts-expect-error etag maxSize must be a number
etag({ maxSize: "4096" })
// @ts-expect-error etag retainedHeaders must be strings
etag({ retainedHeaders: [1] })
// @ts-expect-error etag digest body is Uint8Array
etag({ generateDigest: (body: string) => body })

// --- cron --------------------------------------------------------------------

const cronJobHandler: CronHandler = (ctx) => {
  const expression: string = ctx.cron
  const tz: string | undefined = ctx.tz
  const name: string | undefined = ctx.name
  const scheduledTime: number = ctx.scheduledTime
  const job: CronJob = ctx.job
  const running: boolean = job.running
  const chained: CronJob = job.unref().ref()
  void expression
  void tz
  void name
  void scheduledTime
  void running
  void chained
  return Promise.resolve()
}
const cronErrorHandler: CronErrorHandler = (error, ctx) => {
  const failure: unknown = error
  const context: CronContext = ctx
  const job: CronJob = context.job
  void failure
  void job
}
const cronOptions: CronOptions = {
  tz: "America/New_York",
  unref: true,
  name: "cleanup",
  onError: cronErrorHandler,
}
const withCron = app.plugin(cron("* * * * *", cronJobHandler, cronOptions))
type _CronPluginChain = Expect<Equal<typeof withCron, typeof app>>
const withCronError = app.plugin(cron.onError(cronErrorHandler))
type _CronErrorPluginChain = Expect<Equal<typeof withCronError, typeof app>>
const cronSchedule: CronSchedule = "0 9 * * MON-FRI"
app.plugin(cron(cronSchedule, () => {}))
app.plugin(cron("@hourly", (ctx) => {
  const expression: string = ctx.cron
  void expression
}))
const cronParseOptions: CronParseOptions = { tz: "UTC" }
const nextRun: Date | null = cron.parse("0 9 * * *", Date.now(), cronParseOptions)
const nextRunFromHelper: Date | null = parseCron("@daily", new Date(), { tz: "UTC" })
void nextRun
void nextRunFromHelper

// @ts-expect-error cron handler must be a function
cron("* * * * *", "nope")
// @ts-expect-error cron tz must be a string
cron("* * * * *", () => {}, { tz: 1 })
// @ts-expect-error cron unref must be a boolean
cron("* * * * *", () => {}, { unref: "yes" })
// @ts-expect-error cron onError must be a function
cron("* * * * *", () => {}, { onError: "no" })
// @ts-expect-error unknown cron option
cron("* * * * *", () => {}, { bogus: true })
// @ts-expect-error cron.onError requires a function
cron.onError("nope")
// @ts-expect-error parseCron returns Date | null, not string
const badNextRun: string = parseCron("@daily")

// --- proxy helper/middleware -------------------------------------------------

const proxyResult: Promise<Response> = proxy("http://upstream.test/path")
const proxyWithInit: Promise<Response> = proxy("http://upstream.test/path", {
  method: "POST",
  body: "payload",
  headers: { "x-test": "1", cookie: null },
  forwarded: { for: "203.0.113.1", host: "api.example.test", proto: "https" },
  timeoutMs: 1000,
  redirect: "manual",
  allowlist: ["http://upstream.test", /^https:\/\//, (url) => url.protocol === "http:"],
  buildUrl: (target, req, ctx) => `${target.origin}${new URL(req.url).pathname}`,
  errorStatus: 502,
  timeoutStatus: 504,
  onError: async (_error, info) => new Response(info.url.href, { status: 502 }),
})
const proxyWithRequest: Promise<Response> = proxy("http://upstream.test/", new Request("http://local.test/"))
void proxyResult
void proxyWithInit
void proxyWithRequest

app.get("/proxy", async (ctx) => {
  const response: Response = await proxy(ctx, "http://upstream.test/", {
    request: ctx.req,
    forwarded: true,
    signal: ctx.signal,
    headers: new Headers({ "x-test": "1" }),
  })
  return response
})

const proxyOptions: ProxyMiddlewareOptions = {
  target: (ctx) => `http://upstream.test${new URL(ctx.req.url).pathname}`,
  prefix: "/api",
  methods: ["GET", "POST"],
  fallthrough: false,
  forwarded: {
    for: (ctx) => ctx.clientIp,
    host: "public.example.test",
    proto: "https",
  },
  allowlist: ["http://upstream.test"],
  timeoutMs: 5000,
  acceptEncoding: "identity",
  headers: [["x-test", "1"]],
  onTimeout: () => new Response("Gateway Timeout", { status: 504 }),
}
const proxyMw: Middleware = proxyMiddleware(proxyOptions)
app.use(proxyMw)
const proxyBase: ProxyBaseOptions = { timeoutMs: 10, redirect: "follow" }
void proxyBase
const proxyHeaders: ProxyHeaders = { "x-a": "1", "x-b": null }
void proxyHeaders
const proxyInit: ProxyInit = { method: "GET", headers: { "x-a": "1" } }
void proxyInit
const proxyRule: ProxyAllowRule = /upstream\.test/
void proxyRule
const proxyTarget: ProxyTarget = new URL("http://upstream.test/")
void proxyTarget

// @ts-expect-error proxy target must be a URL or function
proxyMiddleware({ target: 123 })
// @ts-expect-error proxy timeoutMs must be a number
proxy("http://upstream.test/", { timeoutMs: "1s" })
// @ts-expect-error proxy redirect policy is restricted
proxy("http://upstream.test/", { redirect: "sometimes" })
// @ts-expect-error proxy allowlist entries are origins/RegExp/predicates
proxy("http://upstream.test/", { allowlist: [123] })
// @ts-expect-error proxy forwarded.for must be a string or resolver
proxy("http://upstream.test/", { forwarded: { for: 123 } })
// @ts-expect-error proxyMiddleware prefix must be a string
proxyMiddleware({ target: "http://upstream.test", prefix: 1 })

// --- cache middleware --------------------------------------------------------

const cacheStoreOptions: MemoryCacheStoreOptions = { maxEntries: 100, maxBytes: 4096 }
const cacheStore: MemoryCacheStore = memoryCacheStore(cacheStoreOptions)
const cacheStoreAsInterface: CacheStore = cacheStore
const cacheOptions: CacheOptions = {
  ttlMs: 30_000,
  maxEntries: 10,
  maxBytes: 1024,
  maxBodyBytes: 4096,
  vary: ["accept-language", "accept-encoding"],
  keyGenerator: (ctx) => `${ctx.req.method} ${ctx.req.url}`,
  bypass: (ctx) => ctx.req.headers.has("x-no-cache"),
  store: cacheStoreAsInterface,
  onHit: (ctx, key) => {
    const method: string = ctx.req.method
    void method
    void key
  },
  onMiss: (_ctx, key) => void key,
  tags: (ctx, res) => [`status:${res.status}`, ctx.req.url],
  cacheAuthenticated: false,
}
const cacheMiddleware: CacheMiddleware = cache({ ...cacheOptions, tags: ["all"] })
const cacheAsMiddleware: Middleware = cacheMiddleware
app.use(cacheAsMiddleware)
app.use(cache())
app.use(cache({ vary: "accept-language" }))
void cacheMiddleware.invalidate("key")
void cacheMiddleware.invalidateTag("tag")
void cacheMiddleware.clear()
const asyncCacheStore: CacheStore = {
  get: async (key) => cacheStore.get(key),
  set: async (key, entry) => cacheStore.set(key, entry),
  delete: async (key) => cacheStore.delete(key),
}
app.use(cache({ store: asyncCacheStore }))

// @ts-expect-error cache ttlMs must be a number
cache({ ttlMs: "1m" })
// @ts-expect-error cache vary must be header names
cache({ vary: [1] })
// @ts-expect-error cache keyGenerator must return a string
cache({ keyGenerator: () => 1 })
// @ts-expect-error cache store requires get/set/delete
cache({ store: {} })
// @ts-expect-error cache tags must be strings or a function
cache({ tags: "all" })
const cacheEntryCheck = (entry: CacheEntry) => {
  const status: number = entry.status
  const body: Uint8Array = entry.body
  const expiresAt: number = entry.expiresAt
  void status
  void body
  void expiresAt
}
void cacheEntryCheck


// --- validate middleware -----------------------------------------------------

type TypedOutputSchema = {
  readonly "~standard": {
    readonly version: 1
    readonly vendor: "test"
    readonly validate: (value: unknown) => { readonly value: unknown }
    readonly types: {
      readonly input: { name: string }
      readonly output: { name: string; age: number }
    }
  }
}
declare const typedOutputSchema: TypedOutputSchema
type _OutputOfTypes = Expect<Equal<OutputOf<TypedOutputSchema>, { name: string; age: number }>>

type InferredOutputSchema = {
  readonly "~standard": {
    readonly version: 1
    readonly vendor: "test"
    readonly validate: (value: unknown) => { readonly value: { id: number } }
  }
}
type _OutputOfInferred = Expect<Equal<OutputOf<InferredOutputSchema>, { id: number }>>

const typedSchema: StandardSchemaV1<unknown, { name: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value: value as { name: string } }),
    types: { input: {} as unknown, output: {} as { name: string } },
  },
}

const legacyValidate: Middleware<{ body?: any }> = validate(typedSchema)
void legacyValidate

const bodyValidate = validate(typedSchema)
type _BodyValidate = Expect<Equal<typeof bodyValidate, Middleware<{ body?: { name: string } }>>>
const queryValidate = validate(typedSchema, { source: "query" })
type _QueryValidate = Expect<Equal<typeof queryValidate, Middleware<{ body?: { name: string } }>>>
const paramsValidate = validate(typedSchema, { source: "params" })
type _ParamsValidate = Expect<
  Equal<typeof paramsValidate, Middleware<{ params?: { name: string } }>>
>
const headersValidate = validate(typedSchema, { source: "headers" })
type _HeadersValidate = Expect<
  Equal<typeof headersValidate, Middleware<{ headers?: { name: string } }>>
>
const cookieValidate = validate(typedSchema, { source: "cookie" })
type _CookieValidate = Expect<
  Equal<typeof cookieValidate, Middleware<{ cookies?: { name: string } }>>
>
const keyedValidate = validate(typedSchema, { stateKey: "validated" })
type _KeyedValidate = Expect<
  Equal<typeof keyedValidate, Middleware<{ validated?: { name: string } }>>
>
const keyedParamsValidate = validate(typedSchema, { source: "params", stateKey: "routeParams" })
type _KeyedParamsValidate = Expect<
  Equal<typeof keyedParamsValidate, Middleware<{ routeParams?: { name: string } }>>
>

createApp()
  .post("/validated-body", validate(typedSchema), (ctx) => {
    const name: string | undefined = ctx.state.body?.name
    void name
    return new Response()
  })
  .get("/validated-query", validate(typedSchema, { source: "query" }), (ctx) => {
    const name: string | undefined = ctx.state.body?.name
    void name
    return new Response()
  })
  .get("/validated-params", validate(typedSchema, { source: "params" }), (ctx) => {
    const name: string | undefined = ctx.state.params?.name
    void name
    return new Response()
  })
  .get("/validated-headers", validate(typedSchema, { source: "headers" }), (ctx) => {
    const name: string | undefined = ctx.state.headers?.name
    void name
    return new Response()
  })
  .get("/validated-cookie", validate(typedSchema, { source: "cookie" }), (ctx) => {
    const name: string | undefined = ctx.state.cookies?.name
    void name
    return new Response()
  })
  .post("/validated-key", validate(typedSchema, { stateKey: "input" }), (ctx) => {
    const name: string | undefined = ctx.state.input?.name
    void name
    return new Response()
  })

const validationSource: ValidationSource = "headers"
void validationSource
const validateOptions: ValidateOptions = {
  source: "params",
  stateKey: "routeParams",
  onError: () => new Response(null, { status: 400 }),
}
void validateOptions
const validationState: ValidationState<typeof typedSchema, "input"> = {
  input: { name: "x" },
}
void validationState
// @ts-expect-error ValidationState output is typed from the schema
const badValidationState: ValidationState<typeof typedSchema, "input"> = { input: { name: 1 } }
void badValidationState
// @ts-expect-error validate source must be a ValidationSource
validate(typedSchema, { source: "form" })
const unionSourceValidate = validate(typedSchema, {
  source: "params" as "params" | "query",
})
type _UnionSourceValidate = Expect<
  Equal<
    typeof unionSourceValidate,
    Middleware<{ params?: { name: string }; body?: { name: string } }>
  >
>
const maybeSourceOptions: { source?: "params" } = {}
const maybeSourceValidate = validate(typedSchema, maybeSourceOptions)
type _MaybeSourceValidate = Expect<
  Equal<
    typeof maybeSourceValidate,
    Middleware<{ params?: { name: string }; body?: { name: string } }>
  >
>
const undefinedSourceOptions: { source?: undefined } = {}
const undefinedSourceValidate = validate(typedSchema, undefinedSourceOptions)
type _UndefinedSourceValidate = Expect<
  Equal<typeof undefinedSourceValidate, Middleware<{ body?: { name: string } }>>
>
const maybeStateKeyOptions: { stateKey?: "validated" } = {}
const maybeStateKeyValidate = validate(typedSchema, maybeStateKeyOptions)
type _MaybeStateKeyValidate = Expect<
  Equal<
    typeof maybeStateKeyValidate,
    Middleware<{ validated?: { name: string }; body?: { name: string } }>
  >
>
const maybeStateKeyWithSourceOptions: {
  source: "params"
  stateKey?: "validated"
} = { source: "params" }
const maybeStateKeyWithSourceValidate = validate(
  typedSchema,
  maybeStateKeyWithSourceOptions,
)
type _MaybeStateKeyWithSourceValidate = Expect<
  Equal<
    typeof maybeStateKeyWithSourceValidate,
    Middleware<{ validated?: { name: string }; params?: { name: string } }>
  >
>

// --- withJsonSchema and validateRequest ------------------------------------

const wrappedSchema = withJsonSchema(typedSchema, {
  type: "object",
  properties: { name: { type: "string" } },
})
type _WithJsonSchemaPreservesType = Expect<Equal<typeof wrappedSchema, typeof typedSchema>>
type _WithJsonSchemaOutput = Expect<
  Equal<OutputOf<typeof wrappedSchema>, { name: string }>
>
type _WithJsonSchemaInput = Expect<Equal<InputOf<typeof wrappedSchema>, unknown>>
const withJsonResponseApp = createApp().post(
  "/with-json-response",
  validate(typedSchema, { responseSchema: wrappedSchema }),
  () => new Response("ok"),
)
type _WithJsonResponseInference = Expect<
  Equal<
    RoutesOf<typeof withJsonResponseApp>["/with-json-response"]["post"]["response"],
    typeof typedSchema
  >
>
// @ts-expect-error withJsonSchema requires a Standard Schema V1 schema
withJsonSchema({}, { type: "object" })
// @ts-expect-error withJsonSchema jsonSchema must be an object or boolean
withJsonSchema(typedSchema, "nope")
// @ts-expect-error withJsonSchema jsonSchema cannot be null
withJsonSchema(typedSchema, null)

const requestBodyOnly = validateRequest({ body: typedSchema })
type _RequestBodyOnly = Expect<
  Equal<typeof requestBodyOnly, Middleware<{ body?: { name: string } }>>
>
const requestQueryOnly = validateRequest({ query: typedSchema })
type _RequestQueryOnly = Expect<
  Equal<typeof requestQueryOnly, Middleware<{ query?: { name: string } }>>
>
const requestParamsOnly = validateRequest({ params: typedSchema })
type _RequestParamsOnly = Expect<
  Equal<typeof requestParamsOnly, Middleware<{ params?: { name: string } }>>
>
const requestHeadersOnly = validateRequest({ headers: typedSchema })
type _RequestHeadersOnly = Expect<
  Equal<typeof requestHeadersOnly, Middleware<{ headers?: { name: string } }>>
>
const requestCookieOnly = validateRequest({ cookie: typedSchema })
type _RequestCookieOnly = Expect<
  Equal<typeof requestCookieOnly, Middleware<{ cookies?: { name: string } }>>
>
const requestAllSources = validateRequest({
  params: typedSchema,
  query: typedSchema,
  headers: typedSchema,
  cookie: typedSchema,
  body: typedSchema,
})
type _RequestAllSources = Expect<
  Equal<
    typeof requestAllSources,
    Middleware<{
      params?: { name: string }
      query?: { name: string }
      headers?: { name: string }
      cookies?: { name: string }
      body?: { name: string }
    }>
  >
>
const requestWrappedBody = validateRequest({
  body: typedSchema,
  raw: true,
  limit: 1024,
})
type _RequestRawBody = Expect<
  Equal<
    typeof requestWrappedBody,
    Middleware<{ body?: { name: string }; rawBody?: Uint8Array }>
  >
>
const requestRawFalse = validateRequest({ body: typedSchema, raw: false })
type _RequestRawFalse = Expect<
  Equal<typeof requestRawFalse, Middleware<{ body?: { name: string } }>>
>
const widenedRaw: boolean = true
const requestWidenedRaw = validateRequest({ body: typedSchema, raw: widenedRaw })
type _RequestWidenedRaw = Expect<
  Equal<
    typeof requestWidenedRaw,
    Middleware<{ body?: { name: string }; rawBody?: Uint8Array }>
  >
>
const optionalRaw: { raw?: boolean } = {}
const requestOptionalRaw = validateRequest({ body: typedSchema, ...optionalRaw })
type _RequestOptionalRaw = Expect<
  Equal<
    typeof requestOptionalRaw,
    Middleware<{ body?: { name: string }; rawBody?: Uint8Array }>
  >
>
const optionalRawState: ValidateRequestState<{
  body: typeof typedSchema
  raw?: boolean
}> = { body: { name: "x" }, rawBody: new Uint8Array(0) }
void optionalRawState
const wrappedRawState: ValidateRequestState<{ body: typeof typedSchema; raw: true }> =
  { body: { name: "x" }, rawBody: new Uint8Array(0) }
void wrappedRawState
const rawFalseState: ValidateRequestState<{ body: typeof typedSchema; raw: false }> =
  { body: { name: "x" } }
// @ts-expect-error raw: false does not contribute rawBody state
rawFalseState.rawBody
// @ts-expect-error raw is a top-level option, not a body wrapper
validateRequest({ body: { raw: true } })
const requestOptions: ValidateRequestOptions = {
  params: typedSchema,
  query: typedSchema,
  headers: typedSchema,
  cookie: typedSchema,
  body: typedSchema,
  limit: 1024,
  raw: true,
  response: { 200: typedSchema, 404: withJsonSchema(typedSchema, { type: "object" }) },
  onError: () => new Response(null, { status: 400 }),
}
void requestOptions
const requestBodyOption: ValidateRequestBodyOption = typedSchema
const requestResponse: ValidateRequestResponse = { 200: typedSchema }
const requestResponseMap: ValidateRequestResponseMap = {
  200: typedSchema,
  "201": typedSchema,
  "2XX": typedSchema,
  DEFAULT: typedSchema,
}
const requestResponseStringMap: ValidateRequestResponseMap = {
  "200": typedSchema,
}
const requestResponseMapWithUndefined: ValidateRequestResponseMap = {
  200: typedSchema,
  201: undefined,
}
const requestResponseJsonDefault: ValidateRequestResponse = {
  type: "string",
  default: "x",
}
const requestSource: ValidateRequestSource = "cookie"
void requestBodyOption
void requestResponse
void requestResponseMap
void requestResponseStringMap
void requestResponseMapWithUndefined
void requestResponseJsonDefault
void requestSource
// @ts-expect-error validateRequest response map keys must be valid selectors
const badRequestResponseKey: ValidateRequestResponse = { 99: typedSchema }
// @ts-expect-error validateRequest response map values must be Standard Schema
const badRequestResponseValue: ValidateRequestResponse = { 200: "nope" }
void badRequestResponseKey
void badRequestResponseValue

const requestResponseApp = createApp().post(
  "/request-response",
  validateRequest({ body: typedSchema, response: typedSchema }),
  () => new Response("ok"),
)
type _RequestResponseInference = Expect<
  Equal<
    RoutesOf<typeof requestResponseApp>["/request-response"]["post"]["response"],
    typeof typedSchema
  >
>
const requestResponseMapApp = createApp().post(
  "/request-response-map",
  validateRequest({
    body: typedSchema,
    response: { 200: typedSchema, 404: typedSchema },
  }),
  () => new Response("ok"),
)
type _RequestResponseMapInference = Expect<
  Equal<
    RoutesOf<typeof requestResponseMapApp>["/request-response-map"]["post"]["response"],
    typeof typedSchema
  >
>
const requestResponseJsonApp = createApp().post(
  "/request-response-json",
  validateRequest({ body: typedSchema, response: { type: "object" } }),
  () => new Response("ok"),
)
const requestResponseJsonDefaultApp = createApp().post(
  "/request-response-json-default",
  validateRequest({ body: typedSchema, response: { type: "string", default: "x" } }),
  () => new Response("ok"),
)
void requestResponseJsonDefaultApp
const requestRawOnly = validateRequest({ raw: true })
type _RequestRawOnly = Expect<Equal<typeof requestRawOnly, Middleware<{}>>>
const requestQueryRaw = validateRequest({ query: typedSchema, raw: true })
type _RequestQueryRaw = Expect<
  Equal<typeof requestQueryRaw, Middleware<{ query?: { name: string } }>>
>
const rawOnlyState: ValidateRequestState<{ raw: true }> = {}
// @ts-expect-error rawBody requires a body option
rawOnlyState.rawBody

type RequestResponseJsonRoutes = RoutesOf<typeof requestResponseJsonApp>
type RequestResponseJsonSchema =
  RequestResponseJsonRoutes["/request-response-json"]["post"]["response"]
const requestResponseJsonType: JsonSchema = null as unknown as RequestResponseJsonSchema
type _RequestResponseJsonClient = Expect<
  Equal<ResponseOfSchema<RequestResponseJsonSchema>, unknown>
>
void requestResponseJsonType
const requestMiddlewareType: ValidateRequestMiddleware<{ body: typeof typedSchema }> =
  validateRequest({ body: typedSchema })
void requestMiddlewareType

createApp().post(
  "/request-handler-state",
  validateRequest({ query: typedSchema, body: typedSchema }),
  (ctx) => {
    const name: string | undefined = ctx.state.body?.name
    const queryName: string | undefined = ctx.state.query?.name
    void name
    void queryName
    // @ts-expect-error params was not provided
    ctx.state.params
    // @ts-expect-error cookies was not provided
    ctx.state.cookies
    return new Response("ok")
  },
)
// @ts-expect-error validateRequest query must be a Standard Schema
validateRequest({ query: "nope" })
// @ts-expect-error validateRequest body must be a schema
validateRequest({ body: { schema: "nope" } })
// @ts-expect-error validateRequest response must be a schema, JSON Schema, or status map
validateRequest({ response: 123 })
// @ts-expect-error validateRequest response map keys must be valid selectors
validateRequest({ response: { 99: typedSchema } })
// @ts-expect-error validateRequest response map values must be Standard Schema
validateRequest({ response: { 200: "nope" } })
// @ts-expect-error validateRequest response map values must be Standard Schema
validateRequest({ response: { "200": "nope" } })


// --- response validation and derive ----------------------------------------

const responseValidate = validateResponse(typedSchema)
type _ResponseValidate = Expect<Equal<typeof responseValidate, Middleware<{}>>>
const responseValidateOptions: ValidateResponseOptions = {
  maxSize: 1024 * 1024,
  parse: "json",
  onError: (issues, ctx, response, status) => {
    const first: string | undefined = issues[0]?.message
    const method: string = ctx.req.method
    const code: number = response.status
    const exact: number = status
    void first
    void method
    void code
    void exact
    return new Response(null, { status: 502 })
  },
}
const responseParse: ValidateResponseParse = "auto"
const responseStatusClass: ResponseStatusClass = "2xx"
const responseSelector: ResponseValidationSelector = 201
const responseSelectorString: ResponseValidationSelector = "201"
const responseSelectorUpperClass: ResponseValidationSelector = "2XX"
const responseSelectorMixedClass: ResponseValidationSelector = "2xX"
const responseSelectorDefault: ResponseValidationSelector = "default"
const responseSelectorDefaultUpper: ResponseValidationSelector = "DEFAULT"
const responseSelectorDefaultMixed: ResponseValidationSelector = "dEfAuLt"
const arbitraryStatus: number = 200
// @ts-expect-error exact response status codes must be 100-599
const responseSelectorTooLow: ResponseValidationSelector = 99
// @ts-expect-error exact response status codes must be 100-599
const responseSelectorTooHigh: ResponseValidationSelector = 600
// @ts-expect-error arbitrary numbers are not valid response selectors
const responseSelectorArbitrary: ResponseValidationSelector = arbitraryStatus
// @ts-expect-error invalid status class is rejected
const responseSelectorBadClass: ResponseValidationSelector = "6xx"
const responseMap: ResponseValidationMap = {
  200: typedSchema,
  "2xx": typedSchema,
  default: typedSchema,
}
const responseStringMap: ResponseValidationMap = {
  "200": typedSchema,
  "2XX": typedSchema,
  DEFAULT: typedSchema,
}
const responseMapWithUndefined: ResponseValidationMap = {
  200: typedSchema,
  201: undefined,
}
// @ts-expect-error response map status codes must be 100-599
const invalidResponseMap: ResponseValidationMap = { 600: typedSchema }
const responseJsonSchemaMap: ResponseJsonSchemaMap = {
  200: { type: "object" },
  "2XX": true,
  "4xx": false,
  default: { type: "string" },
}
const responseJsonSchemaStringMap: ResponseJsonSchemaMap = {
  "200": { type: "object" },
  DEFAULT: false,
}
const responseJsonSchemaMapWithUndefined: ResponseJsonSchemaMap = {
  200: { type: "object" },
  201: undefined,
}
const responseValidateMap = validateResponse(responseMap, responseValidateOptions)
const responseValidateByStatus = validateResponse(
  { "2xx": typedSchema, "4XX": typedSchema, default: typedSchema },
  {
    jsonSchemaByStatus: {
      200: { type: "object" },
      "2XX": true,
      "4xx": false,
      default: { type: "string" },
    },
  },
)
void responseValidateMap
void responseValidateByStatus
void responseJsonSchemaMap
void responseParse
void responseStatusClass
void responseSelector
void responseSelectorString
void responseSelectorUpperClass
void responseSelectorMixedClass
void responseSelectorDefault
void responseSelectorDefaultUpper
void responseSelectorDefaultMixed
void responseStringMap
void responseMapWithUndefined
void responseJsonSchemaStringMap
void responseJsonSchemaMapWithUndefined
void responseSelectorTooLow
void responseSelectorTooHigh
void responseSelectorArbitrary
void responseSelectorBadClass
void invalidResponseMap
const responseError: ValidateResponseError = () => new Response(null, { status: 500 })
void responseError

createApp().get("/response-validated", validateResponse(typedSchema), () => Response.json({ name: "ok" }))

// @ts-expect-error response schema must be a Standard Schema
validateResponse({ 200: { nope: true } })
// @ts-expect-error response map status codes must be 100-599
validateResponse({ 600: typedSchema })
// @ts-expect-error parse mode is restricted
validateResponse(typedSchema, { parse: "xml" })
// @ts-expect-error onError must be a function
validateResponse(typedSchema, { onError: "nope" })
// @ts-expect-error jsonSchemaByStatus requires a status map, not a single schema
validateResponse(typedSchema, { jsonSchemaByStatus: { type: "object" } })
// @ts-expect-error jsonSchemaByStatus rejects boolean JSON Schema values
validateResponse(typedSchema, { jsonSchemaByStatus: true })
// @ts-expect-error jsonSchemaByStatus rejects invalid status keys
validateResponse(typedSchema, { jsonSchemaByStatus: { "6xx": true } })
// @ts-expect-error jsonSchemaByStatus values must be JSON Schema values
validateResponse(typedSchema, { jsonSchemaByStatus: { 200: "nope" } })

const derivedMiddleware = derive(({ req }) => ({
  derivedUser: req.headers.get("x-user") ?? "anonymous",
  derivedCount: 1,
}))
type _DerivedMiddleware = Expect<
  Equal<typeof derivedMiddleware, Middleware<{ derivedUser: string; derivedCount: number }>>
>
const derivedAsync = derive(async () => ({ asyncFlag: true }))
type _DerivedAsync = Expect<Equal<typeof derivedAsync, Middleware<{ asyncFlag: boolean }>>>
const deriveCallback: DeriveCallback<{ ok: boolean }> = () => ({ ok: true })
void deriveCallback

createApp()
  .use(derivedMiddleware)
  .get("/derived", (ctx) => {
    const user: string = ctx.state.derivedUser
    const count: number = ctx.state.derivedCount
    void user
    void count
    return new Response()
  })
  .get("/derived-route", derivedAsync, (ctx) => {
    const flag: boolean = ctx.state.asyncFlag
    void flag
    return new Response()
  })

// @ts-expect-error derive callback must return an object
derive(() => null)
// @ts-expect-error derive callback must return an object
derive(() => "nope")
interface DerivedInterface {
  ok: boolean
}
const derivedInterface = derive((): DerivedInterface => ({ ok: true }))
type _DerivedInterface = Expect<
  Equal<typeof derivedInterface, Middleware<DerivedInterface>>
>
// @ts-expect-error derive callback must not return an array
derive(() => [1, 2])
// @ts-expect-error derive callback must not return a function
derive(() => () => 1)
// @ts-expect-error derive callback must not return a Promise of an array
derive(async () => [1, 2])
// @ts-expect-error derive callback must not return a Promise of a function
derive(async () => () => 1)
// @ts-expect-error DeriveCallback rejects array state
const badArrayCallback: DeriveCallback<string[]> = () => ["x"]
void badArrayCallback

// --- accepts / combine helpers ---------------------------------------------

const accepted = accepts("text/html", ["application/json", "text/html"] as const)
type _Accepted = Expect<Equal<typeof accepted, "application/json" | "text/html" | false>>
const acceptedLiteral = accepts("text/html", ["application/json", "text/html"])
type _AcceptedLiteral = Expect<
  Equal<typeof acceptedLiteral, "application/json" | "text/html" | false>
>
const acceptedParams = accepts("text/html", ["text/html;charset=utf-8", "application/json"] as const)
type _AcceptedParams = Expect<
  Equal<typeof acceptedParams, "text/html;charset=utf-8" | "application/json" | false>
>
const acceptedWildcard = accepts("*/*", ["text/*", "*/*"] as const)
type _AcceptedWildcard = Expect<Equal<typeof acceptedWildcard, "text/*" | "*/*" | false>>
const acceptsFromRequest: "application/json" | false = accepts(
  new Request("http://test.local"),
  ["application/json"] as const,
)
const acceptsSource: AcceptsSource = "application/json"
const parsedAccept: AcceptEntry[] = parseAccept("application/json;q=0.5")
const mediaTypeLiteral: MediaType = "application/json"
const mediaTypeWildcard: MediaType = "text/*"
const mediaTypeFullWildcard: MediaType = "*/*"
const mediaTypeShorthand: MediaType = "*"
const mediaTypeParams: MediaType = "text/html;charset=utf-8"
const mediaTypeWildcardParams: MediaType = "text/*;level=1"
const mediaTypeConcreteParams: MediaType = 'application/json;profile="a,b;c"'
const mediaTypeValue = mediaType("application/json")
type _MediaTypeValue = Expect<Equal<typeof mediaTypeValue, "application/json">>
const mediaTypeShorthandValue = mediaType("*")
type _MediaTypeShorthandValue = Expect<Equal<typeof mediaTypeShorthandValue, "*">>
const mediaTypeNormalized = mediaType("Text/HTML")
type _MediaTypeNormalized = Expect<Equal<typeof mediaTypeNormalized, "text/html">>
const mediaTypeNormalizedParams = mediaType("Text/HTML;Charset=UTF-8")
type _MediaTypeNormalizedParams = Expect<
  Equal<typeof mediaTypeNormalizedParams, "text/html;Charset=UTF-8">
>
const acceptedShorthand = accepts("*/*", ["*"] as const)
type _AcceptedShorthand = Expect<Equal<typeof acceptedShorthand, "*" | false>>
const acceptedShorthandDefault = accepts(null, ["*"] as const)
type _AcceptedShorthandDefault = Expect<Equal<typeof acceptedShorthandDefault, "*" | false>>
const definedShorthand = defineMediaTypes(["*"])
type _DefinedShorthand = Expect<Equal<typeof definedShorthand, readonly ["*"]>>
const dynamicTypes: string[] = ["application/json", "text/html"]
const dynamicMedia: MediaType = mediaType(dynamicTypes[0]!)
const acceptedDynamic = accepts("*/*", dynamicTypes)
type _AcceptedDynamic = Expect<Equal<typeof acceptedDynamic, string | false>>
const readonlyDynamicTypes: readonly string[] = dynamicTypes
const acceptedReadonlyDynamic = accepts("*/*", readonlyDynamicTypes)
type _AcceptedReadonlyDynamic = Expect<Equal<typeof acceptedReadonlyDynamic, string | false>>
const acceptedFromHelper = accepts("text/html", [mediaType(dynamicTypes[0]!)])
type _AcceptedFromHelper = Expect<Equal<typeof acceptedFromHelper, MediaType | false>>
const definedTypes = defineMediaTypes(["application/json", "text/html"])
type _DefinedTypes = Expect<
  Equal<typeof definedTypes, readonly ["application/json", "text/html"]>
>
const acceptedDefined = accepts("text/html", definedTypes)
type _AcceptedDefined = Expect<Equal<typeof acceptedDefined, "application/json" | "text/html" | false>>
const definedDynamic = defineMediaTypes(dynamicTypes)
type _DefinedDynamic = Expect<Equal<typeof definedDynamic, string[]>>
void accepts({} as Context, ["text/html"] as const)
void acceptsFromRequest
void acceptsSource
void parsedAccept
void mediaTypeLiteral
void mediaTypeWildcard
void mediaTypeFullWildcard
void mediaTypeShorthand
void mediaTypeParams
void mediaTypeWildcardParams
void mediaTypeConcreteParams
void acceptedShorthand
void acceptedShorthandDefault
void definedShorthand
void dynamicMedia
// @ts-expect-error invalid accepts source
accepts(123, ["application/json"])
// @ts-expect-error accepts types must be strings
accepts("*/*", [123])
// @ts-expect-error media type literals must have a type/subtype
accepts("*/*", ["json"])
// @ts-expect-error mixed arrays reject invalid media type literals
accepts("*/*", ["application/json", "json"])
// @ts-expect-error wildcard type requires */* subtype
accepts("*/*", ["*/json"])
// @ts-expect-error accepts rejects extra slash in media type literals
accepts("*/*", ["application/json/extra"])
// @ts-expect-error accepts rejects whitespace in media type literals
accepts("*/*", ["text/plain extra"])
// @ts-expect-error accepts rejects multiple slashes in media type literals
accepts("*/*", ["a/b/c/d"])
// @ts-expect-error media types need a non-empty subtype
const invalidMediaTypeSubtype: MediaType = "text/"
// @ts-expect-error media types need a type/subtype shape
const invalidMediaType: MediaType = "json"
// @ts-expect-error mediaType rejects invalid literals
mediaType("json")
// @ts-expect-error mediaType rejects extra slash in media type literals
mediaType("application/json/extra")
// @ts-expect-error mediaType rejects whitespace in media type literals
mediaType("text/plain extra")
// @ts-expect-error mediaType rejects multiple slashes in media type literals
mediaType("a/b/c/d")
// @ts-expect-error mediaType requires a string
mediaType(123)
// @ts-expect-error defineMediaTypes rejects invalid literals
defineMediaTypes(["json"])
// @ts-expect-error defineMediaTypes rejects extra slash in media type literals
defineMediaTypes(["application/json/extra"])
// @ts-expect-error defineMediaTypes rejects whitespace in media type literals
defineMediaTypes(["text/plain extra"])
// @ts-expect-error defineMediaTypes requires strings
defineMediaTypes([123])

const combineMwA: Middleware<{ a: number }> = (ctx, next) => next(ctx)
const combineMwB: Middleware<{ b: string }> = (ctx, next) => next(ctx)
const combinedMiddleware = combine(combineMwA, combineMwB)
type _CombinedMiddleware = Expect<
  Equal<typeof combinedMiddleware, Middleware<{ a: number } & { b: string }>>
>
const combinedHandler = combine(combineMwA, combineMwB, (ctx) => {
  const a: number = ctx.state.a
  const b: string = ctx.state.b
  void a
  void b
  return new Response()
})
type _CombinedHandler = Expect<Equal<typeof combinedHandler, Handler<{}>>>
app.use(combinedMiddleware)
app.get("/combined", combinedMiddleware, (ctx) => {
  const a: number = ctx.state.a
  const b: string = ctx.state.b
  void a
  void b
  return new Response()
})
app.get("/combined-handler", combinedHandler)
app.get(
  "/combined-app-state",
  combine(combineMwA, (ctx) => {
    const count: number = ctx.state.count
    const a: number = ctx.state.a
    void count
    void a
    return new Response()
  }),
)
const combinedSoloHandler: Handler<{ count: number }> = combine(
  (ctx: Context<{ count: number }>) => {
    const count: number = ctx.state.count
    void count
    return new Response()
  },
)
void combinedSoloHandler
const combineInput: CombineInput = combineMwA
void combineInput
// @ts-expect-error combine requires at least one argument
combine()
// @ts-expect-error combine arguments must be functions
combine(combineMwA, 123)

// --- WebSocket endpoint contract -------------------------------------------

const wsApp = createApp<{ user: string }>({ user: "alice" })

wsApp.wsRoute("/rooms/:room", {
  data: (ctx) => ({
    room: ctx.params.room ?? "",
    user: ctx.state.user,
  }),
  open(ws) {
    const room: string = ws.data.data.room
    const user: string = ws.data.data.user
    const param: string | undefined = ws.data.params.room
    const route: string = ws.data.route
    const stateUser: string = ws.data.state.user
    const req: Request = ws.data.req
    void room
    void user
    void param
    void route
    void stateUser
    void req
  },
  message(ws, message) {
    const payload: WsMessage = message
    ws.send(payload)
  },
  close(ws, code, reason) {
    const room: string = ws.data.data.room
    void room
    void code
    void reason
  },
  error(error, ws) {
    const room: string = ws.data.data.room
    void error
    void room
  },
})

// ws() and websocket() accept the same path-scoped overloads.
wsApp.ws("/a", {
  data: { tag: "a" },
  message(ws, message) {
    const tag: string = ws.data.data.tag
    void tag
    ws.send(message)
  },
})
wsApp.websocket("/b", {
  message(ws) {
    const user: string = ws.data.state.user
    void user
  },
})

// Middleware state is merged into ws.data.state and the data factory ctx.
const wsAuth: Middleware<{ user: string }> = (ctx, next) => {
  const user: string = ctx.state.user
  void user
  return next(ctx)
}
wsApp.wsRoute("/authed/:id", wsAuth, {
  data: (ctx) => ({ id: ctx.params.id ?? "" }),
  open(ws) {
    const id: string = ws.data.data.id
    const user: string = ws.data.state.user
    void id
    void user
  },
})

// The existing global Bun.WebSocketHandler overload remains valid.
const globalWsReturn: typeof wsApp = wsApp.ws({ message(_ws, message) { void message } })
const globalWebsocketReturn: typeof wsApp = wsApp.websocket({ open() {}, message() {} })
void globalWsReturn
void globalWebsocketReturn

// Path-scoped WebSocket routes populate the phantom route map without
// becoming HTTP client methods.
const wsTenant: Middleware<{ tenant: string }> = (ctx, next) => next(ctx)
const typedWsApp = createApp<{ user: string }>({ user: "alice" })
  .wsRoute("/rooms/:room", {
    data: (ctx) => ({
      room: ctx.params.room ?? "",
      user: ctx.state.user,
    }),
    open(ws) {
      const room: string = ws.data.data.room
      void room
    },
  })
  .ws("/a", {
    data: { tag: "a" },
    message(ws, message) {
      const tag: string = ws.data.data.tag
      void tag
      ws.send(message)
    },
  })
  .websocket("/b", {
    message(ws) {
      const user: string = ws.data.state.user
      void user
    },
  })
  .wsRoute("/tenant/:id", wsTenant, {
    data: (ctx) => ({ id: ctx.params.id ?? "", tenant: ctx.state.tenant }),
    open(ws) {
      const id: string = ws.data.data.id
      const tenant: string = ws.data.data.tenant
      const user: string = ws.data.state.user
      void id
      void tenant
      void user
    },
  })
  .ws("/deep/:id", wsTenant, wsAuth, {
    message(ws) {
      const user: string = ws.data.state.user
      const tenant: string = ws.data.state.tenant
      void user
      void tenant
    },
  })
type _TypedWsRoutes = Expect<
  Equal<
    keyof RoutesOf<typeof typedWsApp>,
    "/rooms/:room" | "/a" | "/b" | "/tenant/:id" | "/deep/:id"
  >
>
type _TypedWsParams = Expect<
  Equal<RoutesOf<typeof typedWsApp>["/rooms/:room"]["ws"]["pathParams"], { room: string }>
>
type _TypedWsState = Expect<
  Equal<RoutesOf<typeof typedWsApp>["/rooms/:room"]["ws"]["state"], { user: string }>
>
type _TypedWsComposedState = Expect<
  Equal<
    RoutesOf<typeof typedWsApp>["/tenant/:id"]["ws"]["state"],
    { user: string } & { tenant: string }
  >
>
type _TypedWsData = Expect<
  Equal<
    RoutesOf<typeof typedWsApp>["/rooms/:room"]["ws"]["data"],
    { room: string; user: string }
  >
>
type _TypedWsHandler = Expect<
  Equal<
    RoutesOf<typeof typedWsApp>["/a"]["ws"]["handler"],
    WsHandlers<{ user: string }, { tag: string }>
  >
>
const wsBasedApp = createApp<{ user: string }>({ user: "alice" })
  .basePath("/v1")
  .wsRoute("/rooms/:room", {
    message(ws) {
      const user: string = ws.data.state.user
      void user
    },
  })
type _WsBasedRoute = Expect<
  Equal<keyof RoutesOf<typeof wsBasedApp>, "/v1/rooms/:room">
>

// Unknown data/state fields are rejected.
wsApp.wsRoute("/bad", {
  data: () => ({ id: 1 }),
  open(ws) {
    const id: number = ws.data.data.id
    void id
    // @ts-expect-error unknown connection data field
    ws.data.data.missing
    // @ts-expect-error unknown state field
    ws.data.state.missing
  },
})

const wsHandlers: WsHandlers<{ user: string }, { room: string }> = {
  data: (ctx) => ({ room: ctx.params.room ?? "" }),
  message(ws, message) {
    const data: WsData<{ user: string }, { room: string }> = ws.data
    const socket: WsSocket<{ user: string }, { room: string }> = ws
    void data
    void socket
    void message
  },
}
void wsHandlers

// @ts-expect-error data factory must return the declared Data shape
const badWsHandlers: WsHandlers<{}, { room: string }> = { data: () => ({ room: 1 }) }
void badWsHandlers

// --- Lazy context, conditional helpers, redirects, cookies, mount, on ---
import { type BodyParser, type ChildLogEntry, type ChildLogger, type ChildLoggerState, type CookieState, type FetchHandler, type LogEntry, type LogFields, type LogLevel, type LoggerState, type MiddlewarePredicate, type MountHandler, type RedirectStatus, type RequestIdOptions, type RequestIdState, type SetCookieOptions, type TypedResponse } from "../index.ts"
import { except, unless, when } from "../middleware/combine.ts"
import { clearCookie, getCookie } from "../middleware/cookie.ts"
import { logger } from "../middleware/logger.ts"
import { requestId } from "../middleware/request-id.ts"
import { redirect } from "../middleware/response.ts"

const lazyContextApp = createApp().get("/lazy", (ctx) => {
  const path: string = ctx.path
  const query: URLSearchParams = ctx.query
  void path
  void query
  return new Response("ok")
})
void lazyContextApp

const redirectResponse: TypedResponse<null> = redirect("/next")
const redirectStatus: RedirectStatus = 307
void redirectResponse
void redirectStatus

const cookieResponse: Response = clearCookie(new Response("ok"), "sid", {
  path: "/",
  httpOnly: true,
} satisfies Omit<SetCookieOptions, "maxAge" | "expires">)
const cookieValue: string | undefined = getCookie("a=1", "a")
void cookieResponse
void cookieValue

const reqIdOptions: RequestIdOptions = { header: "x-id", responseHeader: false }
const reqIdState: RequestIdState = { requestId: "id" }
const reqIdMiddleware: Middleware<RequestIdState> = requestId(reqIdOptions)
void reqIdState
void reqIdMiddleware

const predicate: MiddlewarePredicate<{ user?: string }> = (ctx) => ctx.state.user === "a"
const conditional1: Middleware<{ user?: string }> = when(predicate, (ctx, next) => next(ctx))
const conditional2: Middleware<{ user?: string }> = unless(predicate, (ctx, next) => next(ctx))
const conditional3: Middleware<{ user?: string }> = except(
  (ctx, next) => next(ctx),
  "/health",
  "/api/*",
)
const conditional4: Middleware<{ user?: string }> = except(["/a", "/b"], (ctx, next) => next(ctx))
void conditional1
void conditional2
void conditional3
void conditional4

const customParser: BodyParser<{ body?: unknown }> = (raw, ctx, info) => ({
  size: raw.byteLength,
  essence: info.essence,
  hasState: ctx.state !== undefined,
})
const customParsedApp = createApp<{ body?: unknown }>()
  .use(body({ parsers: { "application/x-custom": customParser } }))
  .post("/parse", ({ state }) => Response.json(state.body))
void customParsedApp

const fetchHandler: FetchHandler = async (req) => new Response(new URL(req.url).pathname)
const mountHandler: MountHandler = { fetch: fetchHandler }
const rawMountedApp = createApp()
  .mount("/raw", fetchHandler)
  .mount("/obj", mountHandler)
  .mount("/app", createApp().get("/x", () => new Response("x")))
void rawMountedApp

const multiApp = createApp()
  .on(["GET", "POST"], "/multi", () => new Response("ok"))
  .on("delete", "/one", () => new Response("ok"))
type _OnRouteMap = Expect<
  Equal<
    keyof RoutesOf<typeof multiApp>,
    "/multi" | "/one"
  >
>
type _OnMethods = Expect<
  Equal<
    Extract<keyofRoutes<typeof multiApp, "/multi">, "get" | "post" | "delete">,
    "get" | "post"
  >
>
type keyofRoutes<A, P extends string> = P extends keyof RoutesOf<A>
  ? keyof RoutesOf<A>[P]
  : never

// --- logger child ---
const baseLoggerMiddleware: Middleware<LoggerState> = logger({ sink: () => {} })
const childLoggerMiddleware: Middleware<ChildLoggerState> = logger({ child: true })
void baseLoggerMiddleware
void childLoggerMiddleware

const childLoggerApp = createApp()
  .use(logger({ child: true }))
  .get("/child", (ctx) => {
    const maybeLog: ChildLogger | undefined = ctx.log
    const log: ChildLogger = ctx.log
    ctx.log.info("hello", { count: 1 })
    ctx.log.warn("warn")
    ctx.log.error("error", { code: "E" })
    ctx.log.debug("debug")
    ctx.state.log.info("from state", { ok: true })
    const stateLog: ChildLogger = ctx.state.log
    void maybeLog
    void log
    void stateLog
    return new Response("ok")
  })
void childLoggerApp

const plainLoggerApp = createApp().get("/plain", (ctx) => {
  // @ts-expect-error ctx.log is optional when logger({ child: true }) is not used
  ctx.log.info("missing")
  return new Response("ok")
})
void plainLoggerApp

const logFields: LogFields = { count: 1 }
const logLevel: LogLevel = "debug"
const childEntry: ChildLogEntry = {
  level: "info",
  msg: "hello",
  requestId: "id",
  method: "GET",
  path: "/",
  status: 0,
  ms: 0,
  fields: logFields,
}
const requestEntry: LogEntry = {
  level: "info",
  msg: "request",
  requestId: "id",
  method: "GET",
  path: "/",
  status: 200,
  ms: 0,
}
void logLevel
void childEntry
void requestEntry
