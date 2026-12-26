/**
 * Type-level tests for the minimal `mushiki/tiny` entry. Checked with
 * `bun run test:types` and the root typecheck; nothing here runs.
 */
import {
  App,
  createApp,
  definePlugin,
  type Context,
  type ErrorHandler,
  type FallbackHandler,
  type FinalizeHandler,
  type Handler,
  type InitialState,
  type Method,
  type Middleware,
  type Next,
  type Plugin,
  type ResponseHeadersPatch,
  type RouteHandler,
  type Routes,
  type ServeConfig,
  type ServeOptions,
  type StaticRouteValue,
  type TinyAppOptions,
  type IdentifiedPlugin,
} from "../tiny.ts"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const app = createApp<{ count: number }>({ count: 0 })
const typedApp: App<{ count: number }> = app

app.get("/state", (ctx) => {
  const count: number = ctx.state.count
  void count
  return new Response(String(count))
})

app.get("/state-bad", (ctx) => {
  // @ts-expect-error unknown state field
  ctx.state.missing
  return new Response()
})

const handler: Handler<{ count: number }> = (ctx) =>
  new Response(ctx.route ?? ctx.req.url)
const middleware: Middleware<{ count: number }> = (ctx, next) => next(ctx)
const next: Next<{ count: number }> = (ctx) => new Response(String(ctx?.state.count))
const routeHandler: RouteHandler = () => new Response()
const staticValue: StaticRouteValue = new Response("static")
const routes: Routes = { "/": { GET: routeHandler } }
const fallback: FallbackHandler<{ count: number }> = (req, ctx) =>
  new Response(`${req.method}:${ctx.state.count}`)
const onError: ErrorHandler<{ count: number }> = (error, ctx) =>
  new Response(String(error) + String(ctx?.state.count), { status: 500 })
const finalizer: FinalizeHandler<{ count: number }> = (_ctx, response) => response
const plugin: Plugin<{ count: number }> = (pluginApp) => {
  pluginApp.get("/plugin", () => new Response("ok"))
}
const identifiedPlugin = definePlugin({
  id: "tiny-identified",
  fn: (pluginApp) => {
    pluginApp.get("/identified", () => new Response("ok"))
  },
})
type _TinyPluginId = Expect<Equal<typeof identifiedPlugin.id, "tiny-identified">>
const tinyIdentified: IdentifiedPlugin<{}, "tiny-identified"> = identifiedPlugin
const expressionPlugin = definePlugin({
  id: "tiny-expression",
  fn: (pluginApp: App<{ count: number }>) =>
    pluginApp.get("/expression", () => new Response("ok")),
})
type _TinyExpressionReturn = Expect<
  Equal<ReturnType<typeof expressionPlugin>, App<{ count: number }>>
>
const tinyExpressionAsPlugin: Plugin<{ count: number }> = expressionPlugin
const tinyExpressionResult: App<{ count: number }> = expressionPlugin(app)
const chainedExpressionPlugin = app.plugin(expressionPlugin)
type _TinyExpressionPluginChain = Expect<
  Equal<typeof chainedExpressionPlugin, typeof app>
>
void tinyExpressionAsPlugin
void tinyExpressionResult
void chainedExpressionPlugin
const tinyOptions: TinyAppOptions = { duplicatePlugins: "error" }
const tinyWithOptions = createApp(undefined, tinyOptions)
void tinyIdentified
void tinyWithOptions
const initial: InitialState<{ count: number }> = () => ({ count: 1 })
const method: Method = "GET"
const serveOptions: ServeOptions = {}
const responseHeadersPatch: ResponseHeadersPatch<{ count: number }> = { "x-test": "1" }

const chained = app
  .use(middleware)
  .get("/a", handler)
  .post("/b", handler)
  .put("/c", staticValue)
  .patch("/d", (ctx) => new Response(ctx.req.method))
  .delete("/e", () => new Response())
  .head("/f", () => new Response())
  .options("/g", () => new Response())
  .all("/h", () => new Response())
  .notFound(fallback)
  .onError(onError)
  .finalize(finalizer)
  .plugin(plugin)
  .plugin(identifiedPlugin)
  .websocket({} as Bun.WebSocketHandler<any>)

type _ChainReturnsApp = Expect<Equal<typeof chained, typeof app>>
type _TypedApp = Expect<Equal<typeof typedApp, App<{ count: number }>>>

const authMiddleware: Middleware<{ user: { name: string } }> = async (ctx, next) => {
  ctx.state.user = { name: "a" }
  return next(ctx)
}
const withMiddlewareState = createApp().use(authMiddleware)
withMiddlewareState.get("/me", (ctx) => {
  const name: string = ctx.state.user.name
  void name
  return new Response()
})

const scoped = createApp<{ count: number }>().use(
  "/api",
  async (ctx, next) => {
    ctx.state.count = 1
    return next(ctx)
  },
)
scoped.get("/api/x", (ctx) => {
  const count: number = ctx.state.count
  void count
  return new Response()
})

const tinyMw1: Middleware<{ one: string }> = (ctx, next) => next(ctx)
const tinyMw2: Middleware<{ two: number }> = (ctx, next) => next(ctx)
const tinyMw3: Middleware<{ three: boolean }> = (ctx, next) => next(ctx)
const tinyMw4: Middleware<{ four: string }> = (ctx, next) => next(ctx)
const tinyMw5: Middleware<{ five: number }> = (ctx, next) => next(ctx)
const tinyMw6: Middleware<{ six: boolean }> = (ctx, next) => next(ctx)
const tinyManyMwHandler: Handler<{
  count: number
  one: string
  two: number
  three: boolean
  four: string
  five: number
  six: boolean
}> = (ctx) => {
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
  return new Response()
}
app
  .get("/many-get", tinyMw1, tinyMw2, tinyMw3, tinyMw4, tinyMw5, tinyMw6, tinyManyMwHandler)
  .post("/many-post", tinyMw1, tinyMw2, tinyMw3, tinyMw4, tinyMw5, tinyMw6, tinyManyMwHandler)
  .put("/many-put", tinyMw1, tinyMw2, tinyMw3, tinyMw4, tinyMw5, tinyMw6, tinyManyMwHandler)
  .patch("/many-patch", tinyMw1, tinyMw2, tinyMw3, tinyMw4, tinyMw5, tinyMw6, tinyManyMwHandler)
  .delete("/many-delete", tinyMw1, tinyMw2, tinyMw3, tinyMw4, tinyMw5, tinyMw6, tinyManyMwHandler)
  .head("/many-head", tinyMw1, tinyMw2, tinyMw3, tinyMw4, tinyMw5, tinyMw6, tinyManyMwHandler)
  .options("/many-options", tinyMw1, tinyMw2, tinyMw3, tinyMw4, tinyMw5, tinyMw6, tinyManyMwHandler)
  .all("/many-all", tinyMw1, tinyMw2, tinyMw3, tinyMw4, tinyMw5, tinyMw6, tinyManyMwHandler)

const config: ServeConfig = app.toBun()
void config
void middleware
void next
void routes
void initial
void method
void serveOptions
void responseHeadersPatch

// Tiny intentionally omits the full App's request/start/stop/cron surface.
// @ts-expect-error tiny has no in-process request() matcher
app.request("/")
// @ts-expect-error tiny has no start()
app.start()
// @ts-expect-error tiny has no cron()
app.cron("* * * * *", () => {})
