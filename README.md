# Mushiki

Add middlewares for Bun.serve.

Mushiki provides an Express/Hono-like API for defining routes and middleware, then transforms the application into native `Bun.serve()` configuration.

> **Mushiki doesn't replace Bun. It generates the application layer that Bun runs.**

```ts
import { createApp } from "mushiki"
import { logger } from "mushiki/logger"

const app = createApp()

app.use(logger)

app.get("/", () => new Response("Hello, world!"))

app.get("/users/:id", ({ params }) =>
  Response.json({ id: params.id }),
)

Bun.serve({
  ...app.toBun(),
})
```

---

# Install

```bash
bun add mushiki
```

Mushiki is intended to be published on npm as `mushiki` (npm publishing is currently blocked pending a name review; see [`docs/publishing.md`](docs/publishing.md#npm-name-restriction-and-fallback-distribution)). The package ships TypeScript source for Bun plus generated `.d.ts` declarations (no JavaScript build, and Node.js is not a supported runtime).

The root `mushiki` entry exports the core application API only (`App`, `createApp`, `createAppWithOptions`, `defineRoutes`, `forkContext`, and the lifecycle helpers). Middleware, response helpers, and other policies are imported from explicit subpaths; public policy types are also re-exported from the root as type-only exports:

```ts
import { createApp } from "mushiki"
import { cors } from "mushiki/cors"
import { helmet } from "mushiki/helmet"
```

Subpaths are enumerated in `package.json` (the root plus explicit subpaths, covering `mushiki/<middleware>` such as `cors`, `body`, `logger`, `request-id`, `rate-limit`, `session`, `jwt`, `http-error`, plus helpers such as `accepts` at `mushiki/accepts`, `combine` at `mushiki/combine`, `withHeaders` at `mushiki/headers`, the typed response helpers at `mushiki/response`, the single-file response helper at `mushiki/file`, the multi-source validation middleware at `mushiki/validate-request`, and the `definePlugin` helper at `mushiki/plugin`), the metadata/API-doc helpers at `mushiki/route-meta`, `mushiki/openapi`, `mushiki/openapi-docs`, `mushiki/mcp`, `mushiki/mcp-endpoint`, and `mushiki/llms`, the type-safe RPC client at `mushiki/client`, the in-memory test client at `mushiki/testing`, and the server-side JSX runtime at `mushiki/jsx` (with `mushiki/jsx/jsx-runtime` for the automatic JSX transform and `mushiki/jsx/jsx-dev-runtime` for development transforms). Internal helpers are not exported. See [`docs/publishing.md`](docs/publishing.md) for the package and release contract.

---

## Philosophy

Bun already provides a fast HTTP server and a native router.

Mushiki does not try to replace them.

Instead, Mushiki provides a small application-definition layer and transforms it into something `Bun.serve()` already understands.

```text
Application
    │
    │  toBun()
    ▼
Bun.serve() options
    │
    ▼
   Bun
```

The goal is simple:

> **Write your application with a pleasant framework API. Let Bun run it.**

---

# A Meta-Framework

Mushiki is intentionally a **meta-framework**, rather than another HTTP runtime.

The application is a definition:

```ts
const app = createApp()

app.use(logger)
app.use("/api", auth)

app.get("/users/:id", getUser)
```

`toBun()` transforms that definition into Bun-native server configuration:

```ts
const options = app.toBun()

Bun.serve(options)
```

Conceptually:

```text
Mushiki Application
       │
       │ transform
       ▼
Bun.Serve.Options
       │
       ▼
Bun.serve()
```

The `App` object is not intended to become another request-time runtime.

---

# Routes

Routes are the primary API.

```ts
app.get("/", home)

app.get("/users", listUsers)
app.get("/users/:id", getUser)

app.post("/users", createUser)
app.put("/users/:id", updateUser)
app.patch("/users/:id", patchUser)
app.delete("/users/:id", deleteUser)
app.head("/users/:id", headUser)
app.options("/users/:id", preflight)

app.all("/anything", anyMethod)
```

`all()` registers a handler for every HTTP method (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`). `app.on(["GET", "POST"], path, ...middlewares, handler)` registers one or more methods on a single path (case-insensitive, deduplicated, validated against Bun's supported methods).

## Route groups, mounts, and base paths

Group routes and scoped middleware under a prefix with `group()`. Groups nest, and the prefix is flattened into concrete paths at definition time, so Bun's native `routes` table receives full paths with no runtime dispatch layer:

```ts
app.group("/api", (api) => {
  api.use(auth)
  api.get("/users", listUsers)
  api.post("/users", createUser)

  api.group("/admin", (admin) => {
    admin.use(requireAdmin)
    admin.get("/stats", adminStats)
  })
})
```

`group()` callbacks run synchronously; returning a promise throws. Inside a group, unscoped `group.use(mw)` is scoped to the group prefix (and any `basePath`), while `group.use("/sub", mw)` adds a nested scope. Route-level middleware, automatic `HEAD`/`OPTIONS`, `405`/`Allow`, and `notFound()` keep working through the flattened paths. Plugins registered inside the callback also inherit the active prefix. Callback return values are used only for type inference: return the chained group app or an array/tuple of chained route/group apps to widen the phantom route map; a callback that returns `void` still registers routes at runtime but leaves the route map unchanged. `defineRoutes(prefix, register)` provides the same typed group builder as a standalone app.

Mount another `App` with `route(prefix, subApp)` or its alias `mount(prefix, subApp)`:

```ts
const users = createApp()
users.use(rateLimit())
users.get("/:id", getUser)

app.route("/api/users", users) // GET /api/users/:id
```

Mounting copies the sub-app's routes, scoped middleware, route-level middleware, and response finalizers under the prefix (sub-app middleware/finalizers are re-scoped to the mount prefix; sub-app `basePath`/`group` prefixes are preserved). The parent app's global middleware, `notFound()`, `onError()`, and trailing-slash mode apply to mounted routes; the parent `notFound`/`onError` are used rather than the sub-app's. Registration is a snapshot: routes added to the sub-app after mounting are not copied. An app cannot mount itself.

`mount(prefix, handler)` also accepts an arbitrary Fetch-style handler `(req) => Response | Promise<Response>` or a Fetch-like object `{ fetch(req) }` (for incremental migration from Hono apps or raw Bun handlers). The prefix is stripped from the request pathname while query/hash, method, headers, signal, and streaming request body are preserved without buffering; the exact prefix path maps to `/`. Global/scoped middleware, error handling, and finalizers still run around the mounted handler. WebSocket upgrades are not supported through mounted fetch handlers; register `ws()`/`websocket()` routes directly.

`basePath(prefix)` prefixes subsequently registered routes, scopes, groups, and mounts:

```ts
const app = createApp().basePath("/v1")
app.get("/users", listUsers) // GET /v1/users
app.use("/admin", requireAdmin) // scope /v1/admin
```

`basePath` can also be passed as `createApp({ basePath: "/v1" })`. Prefixes for `group()`, `route()`/`mount()`, and `basePath()` are normalized: they must start with `/`, repeated slashes collapse, a trailing slash is removed, and `/` means root (or clears `basePath`). Route paths retain their existing exact semantics (including distinct trailing slashes in strict mode). Literal `basePath` values are baked into type-level route-map keys (including chained `basePath()` calls, groups, and mounts) with the same trailing-slash and repeated-slash normalization. When passing an explicit `State` generic to `createApp`, pass the base path as the second type argument (`createApp<State, "/v1">({ basePath: "/v1" })`) or chain `.basePath("/v1")` so it is captured; a widened `string` base path leaves map keys unprefixed. Runtime prefixing always applies to the generated route table.

## Optional parameters

An optional whole-segment parameter ends with `?` and is expanded at registration into the concrete Bun routes (Hono/Elysia style):

```ts
app.get("/users/:id?", ({ params }) => Response.json(params))
// registers GET /users and GET /users/:id
// /users -> {}, /users/42 -> { id: "42" }
```

Optional segments may appear anywhere (`/a/:x?/b` registers `/a/b` and `/a/:x/b`), and multiple optionals expand to every combination. When an ambiguous request could fill different optional names (for example `/multi/:x?/:y?` with `/multi/42`), the earlier optional wins (`x: "42"`). At most four optional segments per route are supported; more throws a `TypeError` at registration. Invalid optional names (`:?`, `:id??`) also throw `TypeError`. Automatic `HEAD`/`OPTIONS` and `405`/`Allow` apply to every expanded route.

Regex parameters such as `:id{[0-9]+}` are rejected with a clear `TypeError` at registration: Bun's native router has no regex-param syntax, and Mushiki intentionally keeps matching in Bun's route table rather than adding a JavaScript dispatch fallback. Validate constrained params in middleware/handlers or use static segments, `:param`, and trailing `/*` wildcards.

## Trailing slash

Trailing-slash matching defaults to `"strict"`, preserving Bun's native distinction between `/x` and `/x/`. Opt into matching both forms with:

```ts
const app = createApp({ trailingSlash: "ignore" })
// or: createApp({ trailingSlash: "redirect" })
// or: createApp({ strict: false }) // alias for "ignore"
// or: createApp({ count: 0 }, { trailingSlash: "ignore" })
```

In `"ignore"` mode, each registered path also registers its slash/non-slash counterpart at compile time (for example `/users` and `/users/`, `/users/:id` and `/users/:id/`, and both forms of optional expansions). The expansion applies to `Bun.serve()` routes and `app.request()` alike, including `HEAD`/`OPTIONS`, `405`/`Allow`, scoped middleware, groups, and mounted routes. Root `/` is unchanged; trailing `/*` wildcards keep their existing "at least one segment" behavior (so `/files/*` still does not match `/files`). Passing conflicting `trailingSlash` and `strict` options throws `TypeError`.

In `"redirect"` mode, routes match both forms like `"ignore"`, but requests to the non-canonical variant redirect to the declared canonical path. The canonical path is the route path after optional expansion and `basePath`/`group`/`mount` flattening: a route declared as `/users` redirects `/users/` to `/users`, while a route declared as `/users/` redirects `/users` to `/users/`; each optional-param expansion has its own canonical form (so `/users/:id?` redirects `/users/` to `/users` and `/users/42/` to `/users/42`). Redirects are permanent and method-preserving for every method (`308` with `Location`, preserving the query string), and keep the concrete matched path including dynamic params. Root `/` is unchanged, trailing `/*` wildcards keep their existing behavior without a slash redirect, and scoped/global/route middleware and response finalizers run normally on redirect responses. Auto `HEAD` mirrors the `GET` redirect, explicit `OPTIONS` redirects like any other registered method, and auto `OPTIONS`/`405`/`Allow` behavior matches `"ignore"`. `"redirect"` cannot be combined with the `strict` boolean alias (`strict: true` or `strict: false`) and conflicts throw `TypeError`.

## Duplicate route diagnostics

Registering the same method and concrete path twice keeps the existing last-registration-wins behavior, but Mushiki detects collisions caused by direct duplicates, optional expansion, trailing-slash normalization, groups, and mounts. By default it logs a warning with both declarations:

```ts
const app = createApp({
  duplicateRoutes: "warn", // default; "ignore" is silent, "error" throws TypeError
  // or a callback: (diagnostic) => { ... }
})
app.get("/users/:id?", optionalHandler)
app.get("/users", exactHandler) // warns: /users is overwritten
app.diagnostics() // snapshot of detected DuplicateRouteDiagnostic entries
```

`duplicateRoutes` (or the `onDuplicateRoute` alias) accepts `"warn"`, `"ignore"`, `"error"`, or a callback. The diagnostic includes the concrete `path`, conflicting `methods`, the new `declaredPath`, `previousDeclaredPaths`, and a formatted `message`. Same-shape dynamic routes with different param names (for example `/u/:a` and `/u/:b`) continue to use Bun's later-registration rule and are not flagged as exact-path duplicates.

Handlers receive a small context:

```ts
type Context<State = {}> = {
  req: Request
  params: Record<string, string>
  state: State
  signal: AbortSignal // aborts on client disconnect and shutdown deadline/force
  route?: string // matched route pattern (e.g. "/users/:id"); undefined for fallback
  clientIp?: string
  server?: Bun.Server<any> // the Bun server handling this request
}
```

`ctx.server` exposes `upgrade()`, `requestIP()`, `publish()`, etc. — Bun-specific APIs stay Bun-specific:

For example:

```ts
app.get("/users/:id", ({ req, params }) => {
  return Response.json({
    id: params.id,
    method: req.method,
  })
})
```

Mushiki uses the standard Web `Request` and `Response` objects.

---

# Bun's Router First

Mushiki intentionally relies on Bun's native [`Bun.serve()`](https://bun.com/reference/bun/serve) `routes` capability.

Mushiki should not implement another router when Bun already has one.

For example:

```ts
app.get("/users", listUsers)
app.get("/users/:id", getUser)
app.post("/users", createUser)
app.get("/assets/*", staticFiles)
```

is conceptually transformed into:

```ts
{
  routes: {
    "/users": {
      GET: listUsers,
      POST: createUser,
    },

    "/users/:id": {
      GET: getUser,
    },

    "/assets/*": {
      GET: staticFiles,
    },
  },
}
```

Bun remains responsible for:

* static routes
* dynamic route parameters
* wildcard routes
* HTTP method dispatch
* route matching

Mushiki's job is to prepare the handlers and configuration.

> **If Bun can do it, Mushiki should use Bun.**

Route handlers can also be Bun-native static values (`Response`, `Bun.file()`, HTML bundles, and `{ dir }` directory routes). With no middleware and no finalize hooks they pass through untouched (zero-copy / HMR / native directory serving); with middleware or `app.finalize()`/`app.responseHeaders()`, `Response`/`BunFile`/directory routes are wrapped so the chain/finalizer still runs (static `HTMLBundle` routes cannot be wrapped and throw, like middleware-wrapped HTML bundles):

```ts
import { staticDir } from "mushiki/static-dir"

app.get("/logo.png", Bun.file("./logo.png"))
app.get("/about", new Response("static"))
app.get("/assets/*", staticDir("./public"))
```

---

# Middleware

Middleware is function composition.

```ts
type Middleware<State> =
  (
    ctx: Context<State>,
    next: (ctx?: Context<State>) =>
      Response | Promise<Response>,
  ) =>
    Response | Promise<Response>
```

A logger:

```ts
const logger: Middleware = async (ctx, next) => {
  const start = performance.now()

  const response = await next(ctx)

  console.log(
    ctx.req.method,
    ctx.req.url,
    response.status,
    `${performance.now() - start}ms`,
  )

  return response
}

app.use(logger)
```

Middleware share a single per-request context. Call `next(ctx)` to continue (or `next()` — the same context is forwarded; `next(newCtx)` replaces the context for everything downstream). Call `next` at most once per middleware, and always return (or `await`) its result: returning `undefined` or any non-`Response` is an error routed to the error handler, not a silent pass-through. `ctx.signal`, `ctx.clientIp`, `ctx.path`, and `ctx.query` are lazy prototype accessors, so spreading `{ ...ctx }` copies only own fields; passing a replacement context (`next({ ...ctx })`) restores missing lazy accessors (`signal`, `clientIp`, `path`, `query`, `params`, `state`, and the request-scoped child `log`) without overwriting explicit replacement fields. Use `forkContext(ctx, patch)` when creating a derived context that must keep them. `ctx.path` is the normalized pathname and `ctx.query` is a Web `URLSearchParams`, both computed once on first access. Middleware can read and write `ctx.state`:

```ts
const requestId: Middleware<{ requestId: string }> = (ctx, next) => {
  ctx.state.requestId = crypto.randomUUID()
  return next(ctx)
}

app.get("/", ({ state }) => Response.json({ id: state.requestId }))
```

Type the app's state once and it flows to every handler:

```ts
const app = createApp<{ user?: User }>()
```

State starts empty per request unless you seed it: pass `initialState` either as the first argument (`createApp(initialState)`) or in the options object (`createApp({ initialState })`; the options form can combine it with `basePath`, `trailingSlash`, `duplicateRoutes`, and `duplicatePlugins`). It accepts a value or a factory called per request. An object whose own keys are all app-option names is interpreted as options, so pass a state object that only uses those names via `createApp(state, {})`, a factory, or `createAppWithOptions(options)` (which always treats its argument as options and preserves the `State`/`Base` generics of `createApp(options)`). Flat values are copied with a shallow spread; nested mutable values are deep-cloned with `structuredClone` (non-cloneable nested values throw at creation, so use a factory for those). Unscoped and route-level middleware that provides state widens the app type when chained, so `createApp().use(logger()).get("/", ({ state }) => ...)` knows `state.requestId` is a `string`, and multiple route middleware contributions compose in registration order. Scoped `use("/api", mw)` applies at runtime but does not widen the app-wide state type, because its state exists only inside that path scope.

Reserved state keys used by built-in middleware (pre-1.0): `requestId` and `trace` (`observe()`/`logger()`), `log` (`logger({ child: true })`, also exposed as `ctx.log`), `signal` (`timeout()`, kept for backwards compatibility with `ctx.signal`), `body` (`body()`/`validate()` default for `body` and `query`), `params` and `headers` (`validate()` defaults for those sources), `cookies` (`cookie()`/`validate()` cookie source), `user` (`authenticate()`/`authorize()`/`basicAuth()`/`apiKey()`/`jwt()`), and `session` (`session()`). Avoid reusing these names for unrelated data.

Authentication is the same mechanism:

```ts
const auth: Middleware = (ctx, next) => {
  const token = ctx.req.headers.get("authorization")

  if (!token) {
    return new Response("Unauthorized", {
      status: 401,
    })
  }

  return next(ctx)
}

app.use("/api", auth)
```

There is no special authentication abstraction.

Middleware is just a function.

---

# Middleware Compilation

Consider:

```ts
app.use(logger)
app.use("/api", auth)

app.get("/", home)
app.get("/api/users", users)
```

Mushiki resolves the middleware relationships when `toBun()` is called.

Conceptually, the `/api/users` handler becomes:

```ts
const apiUsers = (req: Request) => {
  const ctx = { req, params: req.params, state: {} }

  return logger(ctx, inner =>
    auth(inner, final =>
      users(final),
    ),
  )
}
```

And the resulting handler is placed directly into Bun's route table:

```ts
{
  routes: {
    "/api/users": {
      GET: apiUsers,
    },
  },
}
```

The important property is that Mushiki does not need to interpret a generic middleware array on every request.

The middleware chain can be composed once.

```text
Application definition
        │
        ▼
     toBun()
        │
        ├── route definitions
        ├── middleware scope
        └── handlers
              │
              ▼
        Bun route table
```

---

# `app.use()`

Global middleware:

```ts
app.use(logger())
app.use(cors())
```

Path-scoped middleware:

```ts
app.use("/api", auth)
```

A typical application:

```ts
app.use(logger())
app.use(cors())

app.use("/api", auth)

app.get("/", home)
app.get("/api/users", users)
app.post("/api/users", createUser)
```

Route-level middleware applies only to one route:

```ts
app.get("/admin", requireAdmin, adminPage)
app.post("/users", validate(userSchema), createUser)
```

Route methods accept multiple route-level middleware before the handler; state contributions and response-schema inference compose in registration order. Global and path-scoped middleware run first (outermost); route-level middleware run inside them, just before the handler.

Path scopes match the **request pathname**, not the declared route pattern: `app.use("/api", auth)` also protects a `/:tenant/admin` or `/*` route when the request is under `/api`, and does not run for requests outside it. `use("/", mw)` matches every path; `use("/api/", mw)` and `use("/api/*", mw)` both mean the `/api` subtree. A scope must start with `/` — anything else throws at registration instead of silently never matching. Registration order between `use()` and routes does not matter: relationships are resolved when `toBun()` is called, so middleware registered after a route still applies to it.

Mushiki's middleware API is deliberately small.

---

# Plugins

Mushiki keeps plugins separate from middleware.

Middleware operates on requests:

```text
Request → Response
```

A plugin operates on the application definition:

```text
App → void   (mutates the definition; synchronous)
```

A minimal plugin can therefore look like:

```ts
type Plugin = (app: App) => void
```

For example:

```ts
const healthPlugin = (): Plugin => app => {
  app.get("/health", () =>
    Response.json({
      status: "ok",
    }),
  )
}

app.plugin(healthPlugin())
```

Plugins are intended for application-level extensions that need to inspect or modify the application definition. They must be synchronous: returning a promise throws, because async registrations would race `toBun()`.

## Explicit plugin identity and duplicate registration

Anonymous plugins keep the original behavior: every `app.plugin(fn)` call runs `fn`. To make registration idempotent, give the plugin an explicit id with `definePlugin()` (imported from `mushiki/plugin`):

```ts
import { createApp } from "mushiki"
import { definePlugin } from "mushiki/plugin"

const healthPlugin = definePlugin({
  id: "health",
  version: "1.0.0",
  dependsOn: ["config"],
  fn: (app) => {
    app.get("/health", () => Response.json({ status: "ok" }))
  },
})

const app = createApp({ duplicatePlugins: "skip" })
app.plugin(healthPlugin)
app.plugin(healthPlugin) // skipped: the id "health" is already registered
```

The identity is the `id` string alone. `version` is informational metadata; registering the same id with a different version is still a duplicate, and the `"error"` message shows both versions. Different ids (even with the same function name) are independent plugins and both run. The returned function still has the `Plugin` signature and carries read-only `id`, `version`, and `dependsOn` properties; the `id` literal is preserved in its type.

Duplicate policy is configured per app with `duplicatePlugins`:

- `"skip"` (default): a second registration with the same id is ignored without invoking its body.
- `"error"`: a second registration with the same id throws a `TypeError`.

Dependencies are explicit ids that must already be registered on the same app before the dependent plugin runs. A missing dependency throws before the plugin body runs; self-dependencies and cycles through nested `app.plugin()` calls are reported as errors. Because dependencies must be registered first, an unresolvable mutual dependency fails with a missing-dependency error instead of looping.

A plugin is marked registered only after its synchronous body completes successfully. If it throws or returns a promise/thenable, its definition-time mutations (routes, middleware, finalizers, hooks, metadata, cron registrations, handlers, prefixes, and nested registrations) are rolled back atomically, it is not recorded as registered, and it can be registered again later. `App.plugin()` enforces all of the rules above, including explicit-id dedupe, duplicate policy, dependency validation, definition validation, and failure atomicity (use `createApp({ duplicatePlugins: "error" })` to select `"error"`). When a plugin `fn` returns the chained app expression or an array/tuple of chained route apps, `definePlugin()` preserves that return type so `app.plugin(...)` widens the phantom route map just like an anonymous expression-returning plugin; block-style void plugins remain outside the route map (return the chained app or a route-fragment array to opt in). Built-in `health()`, `openApiDocs()`, and `mcpEndpoint()` carry stable `mushiki/*` ids and are single-instance per app; `cron()` stays anonymous for multiple schedules. See [`docs/plugin-rules.md`](docs/plugin-rules.md) for the full normative rules, transactional rollback contract, built-in policy, executable model, and Fastify/Hono comparison.

Most request-time concerns should simply be middleware.

---

# `toBun()`

`toBun()` is the boundary between Mushiki and Bun.

```ts
const app = createApp()

app.get("/", () =>
  new Response("Hello"),
)

Bun.serve({
  ...app.toBun(),
})
```

`toBun()` produces configuration suitable for [`Bun.serve()`](https://bun.com/reference/bun/serve).

Conceptually:

```text
              Mushiki
                │
        application definition
                │
             toBun()
                │
                ▼
       Bun.Serve.Options
                │
                ▼
           Bun.serve()
```

The transformation happens during application setup. `toBun()` returns a snapshot: registering routes or middleware, or replacing the error/fallback handlers, afterwards does not mutate an already-produced configuration.

The server itself remains entirely Bun's responsibility.

---

# Lifecycle

`app.start()` wraps `Bun.serve()` and wires up startup/shutdown hooks:

```ts
const app = createApp()

app.onStart(async (server) => {
  console.log(`listening on ${server.url}`)
  await db.connect()
})

app.onShutdown(async () => {
  await db.close()
})

await app.start({ port: 3000 })
```

* `onStart(hook)` — `(server: Bun.Server) => void | Promise<void>`, called in order after the server is up. If a hook throws, `start()` rejects and the server is stopped again — nothing is left listening.
* `onShutdown(hook)` — `() => void | Promise<void>`, called in order before the server stops. Hooks are isolated: one failing hook or hook timeout does not skip the rest.
* `start(options)` — returns the running `Bun.Server` and installs `SIGINT`/`SIGTERM` handlers that run graceful shutdown and exit (`0`, or `1` if a hook failed). A second signal during shutdown forces the drain/close immediately (hooks still run). Starting an already-started app throws. Pass `handleSignals: false` to manage signals yourself. `options` is `Bun.serve()` options minus `routes`/`fetch`/`error`, which Mushiki owns — so `port`, `hostname`, `tls`, `idleTimeout`, `websocket`, etc. all pass through.
* `stop(options?)` — graceful shutdown. `stop()` flips `app.draining` synchronously (new requests get `503`; `health()` also reports `503`), waits for in-flight requests up to `drainTimeoutMs` (default 10s), aborts `ctx.signal` and force-closes at the deadline, bounded-drains `waitUntil()` work, runs shutdown hooks with a per-hook `hookTimeoutMs` (default 10s), and removes the signal handlers so the app can be started again. Pass `{ force: true }` to skip draining, or `{ waitUntilTimeoutMs }` to bound post-response work. Throws an `AggregateError` if any hook failed or timed out. Prefer it over `server.stop()`, which cannot remove Mushiki's signal handlers.
* `app.draining` — `true` from the start of shutdown until the next `start()`; use it for readiness checks.
* `websocket(handler)` / `ws(handler)` — registers `Bun.serve`'s global `websocket` handler in the config returned by `toBun()`. Path-scoped overloads `websocket(path, ...middleware?, handlers)`, `ws(path, ...middleware?, handlers)`, and `wsRoute(path, ...middleware?, handlers)` register typed per-route endpoints instead; see WebSockets below.

### Request lifecycle

Every request gets one scope with a `ctx.signal` that composes the client-disconnect signal with shutdown (aborted at the drain deadline/force, **not** at drain start). Standalone helpers register against that scope and survive `next({ ...ctx })`:

```ts
import { onFinish, onCancel, onClose, waitUntil, bindSignal } from "mushiki"

app.use((ctx, next) => {
  const start = performance.now()
  onFinish(ctx, () => metrics.record(performance.now() - start))
  onCancel(ctx, () => audit("client disconnected"))
  onClose(ctx, () => release())
  return next(ctx)
})
```

* `onFinish(ctx, fn)` fires once after the response body is fully consumed.
* `onCancel(ctx, fn)` fires once if the client disconnects / the response body is cancelled.
* `onClose(ctx, fn)` fires once on either outcome. Callbacks are isolated (errors never affect the response) and run LIFO; normal requests with no registrations return their `Response` untouched (error responses still gain `Cache-Control: no-store`).
* `waitUntil(ctx, work)` tracks post-response work (promise or function). It is not linked to `ctx.signal` (disconnects do not cancel audits/mail). `app.drainWaitUntil()` awaits it in tests; shutdown bounded-drains it; failures go to `app.onWaitUntilError(handler)` instead of affecting the response. Calling it outside a request throws.
* `bindSignal(ctx, signal)` composes another `AbortSignal` with `ctx.signal`.
* `abortableStream(source, signal)` wraps a `ReadableStream`/`AsyncIterable` so aborting `signal` cancels the source.
* `idleTimeout(seconds)` overrides the per-request Bun idle timeout via `server.timeout(req, seconds)` (`0` disables it for SSE/streaming).

`timeout(ms)` narrows `ctx.signal` for downstream handlers via `next({ ...ctx, signal })`; `state.signal` remains available for backwards compatibility. Only the timeout timer produces `408` — client aborts and shutdown do not.

### Response finalize

`app.finalize((ctx, response) => ...)` registers a response finalizer that runs exactly once on every response exit: routes, the `notFound`/fetch fallback, `onError` responses (including the default `500` fallback when `onError` throws), automatic `HEAD`/`OPTIONS`, static routes, and `app.request()`. Finalizers run after all middleware post-processing and before lifecycle finalization, so `createMetrics()` records the final status, `onFinish`/`onClose` see the final response, and error responses still receive `Cache-Control: no-store`. A finalizer may mutate the response and return `undefined`, or return a replacement `Response` (sync or async); finalizers run in registration order and later ones see earlier replacements.

```ts
import { withHeaders } from "mushiki/headers"

app.finalize((ctx, res) =>
  withHeaders(res, {
    "x-request-id": ctx.state.requestId ?? "",
    "x-content-type-options": "nosniff",
  }),
)

// Sugar for header patches (static, or per-request/async callback):
app.responseHeaders({ "x-app": "mushiki" })
app.responseHeaders((ctx) => ({ "x-path": new URL(ctx.req.url).pathname }))
```

If a finalizer throws, rejects, or returns a non-`Response`, Mushiki logs the failure with `console.error`, does **not** re-enter `onError` or run remaining finalizers, and returns a bare plain-text `500` with `Cache-Control: no-store`.

`withHeaders(response, patch)` (imported from `mushiki/headers`) applies a header patch in place when the response headers are mutable, or rebuilds the `Response` around the same body/status/statusText when headers are immutable — never `Response.clone()`/`body.tee()`. `patch` accepts a `Headers` instance, an array of `[name, value]` pairs, or a plain object whose values are strings, string arrays, or `null`/`undefined` to delete a header. Header names and values are validated before any mutation (the common single-header object fast path validates without allocating a `Headers` instance). Existing and patch-provided multiple `Set-Cookie` headers are preserved (patch cookies are appended). For `204`/`304` responses, body headers (`Content-Length`, `Content-Type`, `Content-Encoding`, `Transfer-Encoding`, `Content-Range`, `Content-MD5`, `Digest`) are skipped so a patch cannot add a body-forbidden header.

The `health()` plugin turns the readiness signal into an endpoint:

```ts
app.plugin(health()) // GET /health → 200 while ready, 503 while draining/not ready
app.plugin(health({ path: "/healthz", readiness: () => db.connected }))
```

A `readiness` check that returns `false` or throws yields `503`; responses
carry `Cache-Control: no-store`.

### Scheduled jobs

The `cron` plugin wraps Bun 1.5's in-process `Bun.cron()`:

```ts
import { cron } from "mushiki/cron"

app.plugin(cron("*/5 * * * *", async (ctx) => {
  await cleanupTempFiles()
}, { tz: "UTC", name: "cleanup", unref: true }))
```

Schedules, time zones, and options are validated when the plugin is applied — invalid expressions, unknown IANA time zones, and expressions with no future occurrence (e.g. February 30) throw immediately. Jobs register only when `app.start()` runs; `toBun()` and `app.request()` never start timers. They stop during shutdown and register again on restart; repeated start/stop cycles do not leak jobs or timers. Multiple `cron(...)` plugins on one app share a single scheduler and one set of lifecycle hooks.

The handler receives a `CronContext`: `cron` (the expression), optional `tz` and `name`, `scheduledTime` (invocation time in ms since the epoch), and `job` — a `CronJob` handle with `cron`, `tz`, `name`, `running`, `stop()`, `ref()`, and `unref()`. Returning a promise preserves Bun's no-overlap guarantee: the next run is scheduled only after the handler settles. Synchronous throws and rejected promises are caught and reported instead of becoming uncaught exceptions or unhandled rejections, and the job keeps firing. Report failures to the `cron.onError(...)` plugin or a per-job `options.onError`; per-job handlers take precedence over the app-level plugin. The default logs with `console.error`, and a throwing/rejecting error handler is isolated.

`options.unref: true` (or `job.unref()`) lets the process exit while the job is scheduled; the default keeps it alive like Bun. Preview the next fire time with `parseCron(expression, relativeDate?, { tz? })` or `cron.parse(...)`, both wrapping `Bun.cron.parse`. `cron.onError(handler)` returns a plugin that installs the shared error handler. `cron`, `parseCron`, `CronScheduler`, and the cron types are exported from `mushiki/cron`.

```ts
app.plugin(cron.onError((error, ctx) => {
  console.error("cron job failed", ctx.name, error)
}))
```

In-process jobs live only in the current process and do not survive restarts or reboots. Under `bun --hot`, Bun stops all in-process cron jobs immediately before re-evaluating the module graph, so cron plugin registrations re-register on reload without leaking timers. OS-level cron jobs are not registered automatically — call `Bun.cron(path, schedule, title)` and `Bun.cron.remove(title)` explicitly (for example in a setup script) when you need a job that persists across restarts.

---

# Errors

Errors use one JSON envelope across the default error handler and built-in middleware:

```json
{
  "error": {
    "code": "not_found",
    "message": "Not Found"
  }
}
```

Responses are `application/json; charset=utf-8` with `Cache-Control: no-store` by default. HTML-significant characters in messages (`<`, `>`, `&`, line separators) are escaped in the serialized JSON, so a message is never reflected as HTML. Validation failures use code `validation_failed` and add `error.issues`; non-production unknown errors add `error.stack`. Successful responses are never wrapped.

## Throwing `HttpError`

Throw `HttpError` from a handler, middleware, or deep service code to return an expected HTTP error with its own status, code, message, and headers:

```ts
import { createApp } from "mushiki"
import { HttpError } from "mushiki/http-error"

app.get("/users/:id", async ({ params }) => {
  const user = await db.findUser(params.id)
  if (!user) {
    throw new HttpError(404, "User not found", { code: "user_not_found" })
  }
  return Response.json(user)
})

app.get("/limited", () => {
  throw new HttpError(429, "Slow down", {
    headers: { "Retry-After": "30" },
  })
})
```

* `status` must be an integer from `400` through `599`; anything else (including `200` or `999`) throws `RangeError` at construction so an invalid status is never emitted.
* `code` defaults to a snake_case name for the status (`bad_request`, `unauthorized`, `forbidden`, `not_found`, `payload_too_large`, `too_many_requests`, `internal_error`, ...), or `http_<status>` for other statuses.
* `headers` are copied onto the response (custom `Cache-Control`, `WWW-Authenticate`, `Retry-After`, and similar headers are preserved).
* `cause` is passed to `Error` and available as `error.cause`.
* The second argument may be a message string (with options third) or an options object with `message`, `code`, `headers`, and `cause`.

The default error handler renders `HttpError` with its status and envelope and does not log it as an unexpected failure. `HttpError` instances are recognized through a shared symbol method, so the default handler still renders subclasses and separately bundled imports while a minimal app that never uses `HttpError`/`errorResponse` tree-shakes the full `http-error` module out. Unknown errors log with `console.error` and return `500` with code `internal_error`: in production the message is always `Internal server error` with no stack or internal detail; outside production the original message and stack are included to aid debugging.

Customize it. The handler receives the request context when the error came from a handler, middleware, or the fallback:

```ts
import { errorResponse } from "mushiki/http-error"

app.onError((error, ctx) => {
  if (error instanceof HttpError) return errorResponse(error.status, error.message, { code: error.code, headers: error.headers })
  return Response.json(
    { message: (error as Error).message, path: ctx && new URL(ctx.req.url).pathname },
    { status: 503 },
  )
})
```

`errorResponse(status, message?, { code?, headers?, issues?, stack? })` builds the same envelope for custom handlers and middleware hooks. If a custom `onError` itself throws, rejects, or returns a non-`Response`, Mushiki falls back to the default handler (a unified `500`, or the thrown `HttpError`'s status if it threw one) instead of leaking Bun's HTML error page.

## Built-in middleware errors

Built-in middleware failures use the same envelope and preserve their documented status codes and security headers: `authenticate`/`basicAuth`/`apiKey`/`jwt` (`401` with `WWW-Authenticate` where applicable, `403` from `authorize`), `body` (`400` invalid, `413` too large, `415` unsupported encoding), `csrf` (`403`), `rateLimit` (`429` with `Retry-After` and `x-ratelimit-*`), `validate` (`400` with `error.issues`), `validateResponse` (`500` with `error.issues`), `timeout` (`408`), `createOverloadGuard` (`503` with `Retry-After`), `ipRestriction` (`403`), `proxy` (`502`/`504`/`499` and `403`/`404`), `serveStatic` (`400`/`404`), and `file` (`400`/`404`/`405`/`416`). Each middleware's custom hook (`unauthorized`, `onForbidden`, `onLimit`, `onTimeout`, `onDenied`, `onError`, `notFound`) still overrides the default response. `health()` is a readiness endpoint rather than an error handler and keeps its documented `{ "status": "ok" | "unavailable" }` payload with `503` and `Cache-Control: no-store`; native `staticDir()` routes keep Bun's own `404`, and the app's default unmatched-route fallback remains plain-text `Not Found`.

`HttpError`, `isHttpError`, `errorResponse`, and their types are imported from `mushiki/http-error` (the types are also exported type-only from the root).

---

# Typed response helpers

`json`, `text`, `html`, `redirect`, `stream`, and `textStream` build real `Response` instances that carry a phantom body type (`TypedResponse<T>`) for handler return inference in the route map and RPC client. They are imported from the `mushiki/response` subpath.

```ts
import { html, json, stream, text, textStream } from "mushiki/response"

app.get("/users/:id", ({ params }) => json({ id: params.id }))
app.get("/health", () => text("ok"))
app.get("/page", () => html("<h1>Hello</h1>"))
app.get("/events", () => stream(readable))
app.get("/lines", (ctx) => textStream(ctx, lineGenerator()))
```

`redirect(location, status?, init?)` builds a mutable `Location` redirect response (default `302`; accepts `301`/`302`/`303`/`307`/`308`) with optional headers/status text. `json(value, init?)` uses `Response.json` semantics, including serialization and the default `application/json` content type. `text` and `html` default to `text/plain; charset=utf-8` and `text/html; charset=utf-8` only when no `content-type` header is provided. `stream(body, init?)` wraps a `ReadableStream` without buffering or cloning it: byte chunks pass through with their identity preserved, and string chunks from `ReadableStream<string>` are encoded as UTF-8 (the source keeps its identity when its reader can be patched, otherwise a proxy stream is returned); `AsyncIterable<string | Uint8Array>` sources are converted to a pull-based `ReadableStream<Uint8Array>` with backpressure. Cancelling the stream or aborting the optional `signal` in `init`/context calls `iterator.return()`/cancels the source and cleans up, and signal-bound streams remove their abort listener on completion, cancel, or abort (already-aborted signals error the body without pulling). `stream(ctx, body, init?)` binds `ctx.signal` and `req.signal` (and `init.signal`) without buffering. `textStream(body, init?)` accepts string streams/async iterables, defaults to `text/plain; charset=utf-8` and `x-content-type-options: nosniff` unless those headers are provided, and supports the same `(ctx, body, init?)` form. All helpers preserve user headers, status, and status text; null-body statuses (`101`, `204`, `205`, `304`) omit the body safely (and `stream`/`textStream` dispose of their source), while `json()` still rejects non-serializable values for null-body statuses.

Because the helpers return `TypedResponse<T>`, a handler like `() => json({ ok: true })` feeds `{ ok: boolean }` into the app's phantom route map, so `createClient<typeof app>()` and `createTestClient(app)` infer the response body without casting or a separate response schema. Explicit `describe()`/`validate()` response schemas still take precedence.

---

# Single-file responses

`file(input, options?)` (imported from `mushiki/file`, with the `FileInput`, `FileOptions`, and `FileHandler` types also exported type-only from the root) returns a Mushiki route handler for one file. It serves through `Bun.file()`/`BunFile.slice()` and never buffers, clones, or tee-s the body. The handler returns a `TypedResponse<Blob>` (`Promise<TypedResponse<Blob>>`), so the route map and RPC client infer a `Blob` response body.

```ts
import { createApp } from "mushiki"
import { file } from "mushiki/file"

const app = createApp()
  .get("/report", file("report.pdf", { root: "./files", download: true }))
  .get("/preview", file("logo.png", { root: "./files", inline: "logo.png" }))
  .get("/generated", file(Bun.file("./generated/export.csv")))
```

`input` is either a path string or a `BunFile`. String path inputs require `root` for strict containment (relative paths resolve against the canonical `root`); pass `trusted: true` only for constant, developer-controlled paths that should bypass containment. `BunFile` inputs are caller-resolved handles and are treated as trusted; `root` applies to path strings. For path inputs, absolute paths, `.`/`..`/empty segments, backslashes, and NUL bytes return `400`, while missing files, directories, and symlinks resolving outside `root` return `404` without leaking filesystem paths (symlinks inside `root` work, and symlink targets are re-checked on every request). Invalid input/options/root values and setting both `download` and `inline` throw `TypeError` at construction.

Responses include `Content-Type` (Bun's MIME guess or `application/octet-stream`, overridable with `contentType`), `Content-Length`, `Accept-Ranges: bytes`, `Last-Modified`, and `Cache-Control` (`cacheControl` string or `maxAge`/`immutable`, defaulting to `public, max-age=0, must-revalidate`). ETags are enabled by default (`etag: false` disables them) and matching `If-None-Match` requests receive `304` with the entity headers and no body. Single `Range` requests receive `206` slices via `BunFile.slice()`; unsatisfiable ranges receive `416` with `Content-Range: bytes */<size>`, and malformed ranges are ignored (`200`). `HEAD` returns the same headers with no body. `headers` adds or overrides response headers after defaults.

`download` and `inline` accept `true` (use the file's basename) or a filename string and emit a safe `Content-Disposition` header with both an ASCII `filename="..."` fallback and an RFC 5987 `filename*=UTF-8''...` value; `filename` sets a name and implies `inline` when neither disposition option is set. Setting both `download` and `inline` throws `TypeError`. CR/LF, control characters, and path separators in names are sanitized before header emission. Methods other than `GET`/`HEAD` return `405` with `Allow: GET, HEAD`; unexpected stat failures propagate to `onError` rather than returning a partial `200`.

---

# RPC client and test client

`mushiki/client` provides a small path-literal HTTP client. It has no runtime imports from the server entry (only type-only imports), so it does not pull the Mushiki server runtime into a client bundle.

```ts
import { createClient, defineClientRoutes } from "mushiki/client"

const client = createClient({ baseUrl: "https://api.example.com/api/v1" })

const res = await client.get("/users/:id", { params: { id: 42 } })
const user = await res.json<{ id: number; name: string }>()

const created = await client.post("/users", {
  body: { name: "alice" },
  parse: "json",
})
```

Path literals use whole-segment `:name` parameters; values are URL-encoded and missing, extra, or dot-segment (`.` / `..`) parameter values are rejected before the request is sent. A trailing `?` on a whole-segment parameter (`/users/:id?`) marks it optional and omits the segment when its value is undefined. Wildcards (`/*`) contribute no path parameters. Paths must start with `/` and must not contain a `#` fragment or inline `?query` (only the whole-segment `:name?` optional marker may contain `?`); query parameters go through `query` (plain objects with string/number/boolean/Date/array values, `URLSearchParams`, or a raw string). `baseUrl` is trimmed and may be absolute or relative; its origin, credentials, path prefix, query, and hash are preserved when joining the request path, with base query parameters joined before request query parameters using `&`.

Methods `get`, `post`, `put`, `patch`, `delete`, `head`, and `options` accept `{ params?, query?, body?, headers?, signal?, parse?, throwOnError?, credentials?, mode?, redirect?, cache?, referrer?, referrerPolicy?, integrity?, keepalive? }`; `call(method, path, options)` is the generic form and accepts either method case. Request bodies support JSON objects/arrays/primitives (auto `application/json`), `FormData` (boundary left to fetch), `URLSearchParams`, strings (`text/plain`), `Blob`, `ArrayBuffer`/typed arrays (`application/octet-stream`), and streams. Default headers (`options.headers`) are snapshotted at client creation and merged per request: per-request `Headers`, object entries, or pair-array entries replace same-name defaults case-insensitively (object array values and multiple pairs for one name append multiple values; `null`/`undefined` object values are ignored). `credentials` and other request init options are forwarded. GET/HEAD requests reject bodies. Option objects reject unknown keys with `TypeError` (route-map objects whose keys start with `/` and branded `defineClientRoutes()` maps remain accepted).

`createClient` accepts a route map as the first argument with optional options (`createClient(routes, options?)`), options with a `routes` field (`createClient({ routes, ...options })`), or options alone (`createClient(options)`).

By default the client returns the real `Response` typed as `ClientResponse<T>` whose `json()` resolves to `T`; pass `parse: "json" | "text" | "blob" | "arrayBuffer" | "raw"` to receive the parsed value directly. Helpers `parseResponse(response, mode)`, `parseJson`, `parseText`, `parseBlob`, and `parseArrayBuffer` are also exported. For HTTP `4xx`/`5xx` responses, `throwOnError` (default `true`) reads Mushiki's unified error envelope and throws `ClientError` with `status`, `code`, `message`, `issues`, `body`, and the original `response`; pass `throwOnError: false` to inspect the response instead. `isClientError` is exported for narrowing.

`client.sse(path, options?)` consumes a GET `text/event-stream` response as an async iterable of parsed `{ event?, data, id?, retry? }` events. `client.stream(path, options?)` consumes a GET response body as an async iterable of raw `Uint8Array` chunks. Both share the same request building as the other methods (path params, query, headers, credentials, `signal`, etc.; GET bodies are rejected), and typed clients infer GET paths and required params from the route map.

```ts
for await (const event of client.sse("/events", {
  lastEventId: "evt-42",
  signal: controller.signal,
})) {
  console.log(event.event, event.data, event.id, event.retry)
}

for await (const chunk of client.stream("/download")) {
  // chunk is a Uint8Array; no buffering or tee
}
```

`sse()` checks that the response media type is `text/event-stream` (otherwise it cancels the body and throws `TypeError`), decodes chunks incrementally with `TextDecoder` across UTF-8 and line-ending boundaries, supports CRLF/LF/CR line endings, joins multi-line `data:` fields with `\n`, strips a leading BOM, ignores comments and malformed fields, and yields an event on each blank line with data. `lastEventId` sets the `Last-Event-ID` request header. `retry:` values are parsed onto the event; the client never reconnects automatically. Non-2xx responses follow the existing `throwOnError`/`ClientError` behavior. Cancelling through the `AbortSignal` or calling `return()` on the iterator cancels the response body.

Route types are additive and opt-in. Declare a `ClientRoutes` map with Standard Schema V1 schemas for `query`/`body`/`headers` and an optional `response` schema (Standard Schema or JSON Schema, or route `meta` responses), then pass it as a type argument, in options, or as a phantom value:

```ts
import { createClient, defineClientRoutes } from "mushiki/client"
import type { PathParams, ExtractParams, InputOf, ResponseOfSchema } from "mushiki"

const routes = defineClientRoutes({
  "/users/:id": {
    get: { response: userSchema },
    put: { body: updateUserSchema, response: userSchema },
  },
})

const client = createClient<typeof routes>({ baseUrl: "https://api.example.com" })
const user = await client.get("/users/:id", { params: { id: "42" }, parse: "json" })
// user is typed from userSchema's Standard Schema output
```

`PathParams<"/users/:id">` (alias `ExtractParams`) infers `{ id: string }` from path literals; `PathParams<"/users/:id?">` makes `id` optional, repeated parameters merge, trailing slashes are ignored, static percent-encoded segments stay literal, and wildcards produce `{}`. Request schema inputs use `~standard.types.input` (falling back to the schema output) and responses use `OutputOf<S>` / `ResponseOfSchema<S>`. `ResponseOfRouteMeta<M>` and `ResponseOfValidation<V>` extract response types from route metadata and validation metadata shapes. Type-level params reject missing and extra keys, and runtime substitution performs the same checks. `defineClientRoutes()` returns the same object and literal type tagged with a non-enumerable symbol brand, so runtime route-map/options discrimination (in both `createClient` and `createTestClient`) is unambiguous even when route keys look like option names, while plain route-map objects remain accepted. Validation remains Standard Schema V1 only (no Zod/Valibot/TypeBox dependency).

`App<State, Routes>` carries an additive phantom route map, so chained route registration (`get`/`post`/`put`/`patch`/`delete`/`head`/`options`/`all`), `describe`/`routeMeta`, `group` callbacks returning the chained app or an array/tuple of chained route/group apps, `mount`/`route`, `defineRoutes` (including `defineRoutes(prefix, register)`), `plugin` callbacks and `definePlugin` returning the chained app or a route-fragment array, and path-scoped WebSocket routes (`wsRoute`/`ws(path, ...)`/`websocket(path, ...)`) accumulate paths, methods, path params, handler/response types, metadata, and composed route middleware state at the type level. The client can read that map directly without importing the server runtime:

```ts
import { createApp, defineRoutes } from "mushiki"
import { validate } from "mushiki/validate"
import { createClient } from "mushiki/client"
import type { ClientOf, RoutesOf, StateOf, TypedResponse } from "mushiki"

const app = createApp<{ userId?: string }>()
  .describe("/users/:id", {
    responses: { "200": { schema: userSchema } },
  })
  .get("/users/:id", (ctx) => Response.json({ id: ctx.params.id }))
  .post(
    "/users",
    validate(bodySchema, { responseSchema: userSchema }),
    (ctx) => Response.json({ ok: true }, { status: 201 }),
  )
  .get("/typed", () => Response.json({ ok: true }) as TypedResponse<{ ok: boolean }>)

const client = createClient<typeof app>({ baseUrl: "https://api.example.com" })
const user = await client.get("/users/:id", { params: { id: "42" }, parse: "json" })
// user is inferred from the route metadata/response schema

const app2 = defineRoutes((route) =>
  route.get("/health", () => new Response("ok")),
)
const client2: ClientOf<typeof app2> = createClient<typeof app2>({})
const app3 = defineRoutes("/api", (route) => {
  return [
    route.get("/users", () => new Response("users")),
    route.post("/users", () => new Response("created")),
  ]
})
type AppRoutes = RoutesOf<typeof app>
type AppState = StateOf<typeof app>
type GroupedRoutes = RoutesOf<typeof app3>
void client2
void app3
```

Callbacks that return `void` cannot be observed by TypeScript: block-style `group` callbacks and void-returning plugins still register routes at runtime, but they do not widen the phantom route map. To opt into typed block-style registration, return the chained app or an array/tuple of chained route/group apps from the callback; `group`, `plugin`, and `defineRoutes` merge the returned route fragments, and `defineRoutes(prefix, register)` bakes a literal prefix into a standalone app's route-map keys. Non-app array entries are ignored, so returning arbitrary strings never widens the map.

`createClient<typeof app>()` and `createTestClient(app)` infer allowed paths, methods, path params, and response types from the app's route map; explicit `createClient<typeof routes>()` maps remain compatible. `describe()` metadata (`responses` 2xx schemas), `validate(..., { responseSchema })`, and `TypedResponse<T>` handler returns feed response inference in that order. Route map paths include the app's normalized `basePath`/`group`/`mount` prefixes (for example `createApp({ basePath: "/api" }).get("/users/:id", ...)` maps to `/api/users/:id`), so pair that map with `baseUrl: "https://api.example.com"` rather than repeating the prefix in `baseUrl`. Pass a literal `basePath` (or chain `.basePath("/api")`; with an explicit `State` generic, also pass it as the second type argument or chain the method) to bake it into the type-level keys; a widened `string` base path leaves keys unprefixed. Path-scoped WebSocket routes add a `ws` entry on their path with `pathParams`, composed `state`, `handler`, and `data` metadata without adding a client HTTP method; `ws(handler)`/`websocket(handler)` remain global handlers. Block-style `group` callbacks and void-returning plugins cannot be reflected in the phantom map because TypeScript does not observe mutations from a `void` callback; return the chained app or a route-fragment array, or use `defineRoutes`/`defineRoutes(prefix, register)`, when you need typed routes from them.

`mushiki/testing` provides `createTestClient(app, options?)` (alias `testClient`) with the same path-literal API and parsing/error behavior, dispatching in-memory through `app.request()` with no server or socket:

```ts
import { createTestClient } from "mushiki/testing"

const app = createApp().get("/users/:id", ({ params }) => Response.json({ id: params.id }))
const client = createTestClient(app)
const user = await client.get("/users/:id", { params: { id: "1" }, parse: "json" })
```

`createTestClient(app)` infers the app's phantom route map automatically; explicit `createTestClient<typeof routes>(app)`, `createTestClient(app, routes, options?)`, and `{ routes }` options remain supported, and `defineClientRoutes()` maps are recognized by their non-enumerable symbol brand before key-shape heuristics. It accepts the same `baseUrl`, `headers`, `throwOnError`, `routes`, and type-map options, plus an optional `fetch` override (defaults to `app.request`), and rejects unknown option keys with `TypeError`. `app.inspect()` remains available for asserting the registered route table alongside client calls. Each test client keeps a cookie jar by default (`cookies: false` disables it; pass a `CookieJar` from `mushiki/testing` or `createCookieJar()` to share/inspect it, also exposed as `client.cookies`/`client.jar`). The exported `TestClient<Routes, Cookies>` type conditionally types those properties: default and custom-jar clients expose `cookies`/`jar` as `CookieJar`, while `cookies: false` types them as `undefined` and omits the properties at runtime. `CookieJar.set()` defaults the cookie path to the URL's directory (for example `/a` for `http://example.com/a/b`, `/` for root) unless `path` is given. Set `followRedirects: true | maxHops | { maxHops }` to follow in-memory redirects up to the hop cap: `301`/`302` turn `POST` into `GET`, `303` turns non-`HEAD` into `GET`, and `307`/`308` preserve method and body; `redirect: "manual"` keeps the raw redirect response.

---

# Not Found and 405

Unmatched paths return `404`.

A request whose path matches a registered route pattern but whose method has no handler returns `405 Method Not Allowed` with an `Allow` header listing the effective methods for that path (deduplicated and deterministic, in `GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS` order). The automatic `HEAD` and `OPTIONS` entries count as registered methods, so `Allow` includes `HEAD` when a `GET` route exists and includes `OPTIONS` for every registered path; unknown request methods are never added. The query string does not affect matching, and an incoming `Allow` request header is ignored. The matched handler is not invoked, and a `405` is a normal response rather than an error (it does not call `onError` or the custom `notFound()` handler).

Customize the fallback for unmatched paths with `notFound()`. The handler receives `(req, ctx)` — the original `Request` and the request context after middleware has run — so it can read `ctx.state` (request id, trace, user, tenant, locale, ...), `ctx.params`, and the original URL/query:

```ts
app.notFound((req, ctx) =>
  Response.json(
    {
      error: "Nothing here",
      path: new URL(req.url).pathname,
      requestId: ctx.state.requestId,
      user: ctx.state.user,
    },
    { status: 404 },
  ),
)
```

Existing one-argument callbacks (`app.notFound((req) => ...)`) keep working. `ctx.route` is `undefined` on the fallback path, and throwing from the fallback routes to `onError` with the same context/state. Both `404` fallbacks and `405` responses run through global middleware and any path-scoped middleware matching the request path, so logging, CORS, and scoped auth still apply — unauthorized unmatched requests are rejected before `notFound` runs, and middleware post-processing can modify the fallback response. Route-level middleware attached to a route handler does not run for `404`/`405`; it runs for matched methods and for automatic `OPTIONS` (see below).

If the custom handler itself throws, rejects, or returns a non-`Response`, Mushiki falls back to the default `500` instead of leaking Bun's HTML error page. Error responses still pass through `app.finalize()`/`app.responseHeaders()` (and helmet's finalizer hook), so cross-cutting headers can cover error paths; if a finalizer itself throws, Mushiki logs it and returns a bare `500` without re-entering `onError`.

Under `Bun.serve()`, Bun's HTTP parser may reject non-standard method tokens (for example `BREW`) with `501` before reaching Mushiki's fetch fallback; `app.request()` still returns `405` for those methods on a matched path.

---

# Web Platform Primitives

Mushiki deliberately uses standard Web APIs.

### Request

```ts
app.get("/hello", ({ req }) => {
  const url = new URL(req.url)

  return Response.json({
    path: url.pathname,
    query: url.searchParams.get("q"),
  })
})
```

### JSON

```ts
return Response.json({
  ok: true,
})
```

### Streaming

```ts
return new Response(stream)
```

### Redirects

```ts
return redirect("/next", 303)
// or Web standard:
return Response.redirect("/", 302)
```

### Headers

```ts
return new Response("Hello", {
  headers: {
    "content-type": "text/plain",
  },
})
```

There is no Mushiki-specific `Request` or `Response`.

---

# JSX / SSR

Mushiki ships a small server-side JSX/HTML runtime at `mushiki/jsx`. It uses Bun's native JSX transform and `Bun.escapeHTML()`, with no hydration, DOM globals, React compatibility layer, or runtime dependencies.

Enable the automatic runtime in `tsconfig.json`:

```json
{
  "compilerOptions": {
    "jsx": "react-jsx",
    "jsxImportSource": "mushiki/jsx"
  }
}
```

Then return JSX directly:

```tsx
import { createApp } from "mushiki"
import { htmlResponse, renderToReadableStream, renderToString } from "mushiki/jsx"

function Page({ name }: { name: string }) {
  return (
    <main>
      <h1>Hello {name}</h1>
    </main>
  )
}

const app = createApp()
  .get("/", () => htmlResponse(<Page name="<world>" />))
  .get("/stream", () => new Response(renderToReadableStream(<Page name="stream" />), {
    headers: { "content-type": "text/html; charset=utf-8" },
  }))

const body = renderToString(<Page name="sync" />)
```

API:

* `jsx` / `jsxs` / `Fragment` / `Suspense` — automatic JSX runtime entry points (`mushiki/jsx/jsx-runtime`; `mushiki/jsx/jsx-dev-runtime` also exports `jsxDEV`).
* `Suspense` — streaming boundary component with `fallback` and `children` props. In `renderToReadableStream()`, `fallback` renders immediately when `children` contain an unresolved Promise/async component, and resolved content streams out-of-order through a hidden `<template>` and a small inline `<script>` that swaps the boundary placeholder. Nested and parallel boundaries are supported; boundary IDs are generated internally, content keeps normal HTML escaping, and boundary render errors/aborts error the stream. `renderToString()` renders synchronous `children` inline (ignoring `fallback`) and throws on async children like other sync rendering.
* `renderToString(node)` — synchronous SSR. Throws on async components/Promise children.
* `renderToReadableStream(node, { signal? })` — streaming SSR with a Web `ReadableStream<Uint8Array>`. Async components/Promise children are awaited, prefix output is flushed before async boundaries, and cancelling the stream or aborting `signal` stops rendering without creating timers. `<Suspense>` streaming injects a small inline `<script>` per resolved boundary: a CSP that blocks inline scripts (without `'unsafe-inline'`) will prevent the swap, leaving the fallback visible and the resolved HTML inert inside the `<template>`.
* `html` — tagged template helper with automatic escaping. It returns a `RawHtml` value that nests safely in JSX/other templates.
* `raw(value)` — explicit opt-in for trusted raw HTML. Never pass untrusted input to `raw()`.
* `htmlResponse(node, init?)` — returns a `Response` with `text/html; charset=utf-8`. `204`/`205`/`304` (and `101`) drop the body; pass `method: "HEAD"` to omit the body while setting `content-length`.
* `markdown(input, options?)` — renders markdown through `Bun.markdown.html()` as raw HTML. **Bun's markdown output is not sanitized**; raw HTML in the input passes through unless disabled with parser options (`noHtmlBlocks`, `noHtmlSpans`, `tagFilter`). Only render trusted markdown or sanitize the result yourself.

Escaping and contexts:

* Text children and attribute values are escaped with `Bun.escapeHTML()`. Attribute names are validated; invalid names are skipped.
* `dangerouslySetInnerHTML={{ __html: "..." }}` and `raw()` are the only raw HTML opt-ins. Setting both `children` and `dangerouslySetInnerHTML` throws at runtime, and is rejected at compile time for known and custom JSX intrinsic elements. `mushiki/jsx` exports `HTMLAttributes` — an exclusive union of either `children` or `dangerouslySetInnerHTML`, never both — and `VoidHTMLAttributes`; known non-void elements and unknown/custom tags use `HTMLAttributes`, void elements use `VoidHTMLAttributes`, and dynamic JSX calls still keep runtime validation.
* `class`/`className` and `htmlFor`/`for` are normalized. Boolean attributes such as `disabled` render `disabled=""` when true and are omitted when false; other boolean values render `"true"`/`"false"` (e.g. `aria-hidden`). Function-valued `on*` handlers and `ref` are omitted; other function-valued props throw.
* `style` accepts a string or object (camelCase to kebab-case, numeric px with common unitless properties, unsafe declarations skipped).
* Void elements (`area`, `base`, `br`, `col`, `embed`, `hr`, `img`, `input`, `keygen`, `link`, `meta`, `param`, `source`, `track`, `wbr`) render self-closing and reject children/raw inner HTML at runtime; known void JSX intrinsic elements also reject them at compile time, while custom elements and dynamic tags keep runtime validation.
* Text children inside `<script>`/`<style>` are emitted in raw-text context with closing-tag/comment-open sequences neutralized (`</script` → `\u003c/script`, `</style` → `\3c /style`). Intrinsic elements are rejected inside those tags (components/fragments may return text or `raw()`); use `raw()`/`dangerouslySetInnerHTML` for intentional script/style bodies, and never interpolate untrusted code into a script.
* Server SSR only: there is no hydration or client runtime. For streaming responses, set `content-type: text/html; charset=utf-8` yourself (or use `renderToString` with `htmlResponse`).

---

# Bun-Native

Mushiki is designed specifically around Bun.

Bun already provides capabilities such as:

* native HTTP routing
* dynamic route parameters
* wildcard routes
* WebSockets
* TLS
* request IP inspection
* connection timeouts
* server lifecycle management
* static file responses

Mushiki does not try to recreate these capabilities behind another abstraction.

Bun-specific APIs can remain Bun-specific.

For example:

```ts
Bun.serve({
  fetch(req, server) {
    const ip = server.requestIP(req)
    return new Response(ip?.address)
  },
})
```

WebSocket endpoints can be declared per path. `app.wsRoute(path, handlers)`,
`app.ws(path, handlers)`, and `app.websocket(path, handlers)` turn the path into
a GET upgrade route that converts Bun's `server.upgrade(req, { data })` into a
route-scoped `Bun.WebSocketHandler`:

```ts
type State = { user?: string }

const app = createApp<State>()
  .use((ctx, next) => {
    ctx.state.user = "alice"
    return next(ctx)
  })
  .wsRoute("/rooms/:room", {
    // Runs at upgrade time; the return value becomes ws.data.data.
    data: (ctx) => ({ room: ctx.params.room ?? "", user: ctx.state.user ?? "" }),
    open(ws) {
      ws.send(`joined ${ws.data.data.room} as ${ws.data.data.user}`)
    },
    message(ws, message) {
      ws.send(`echo:${ws.data.data.room}:${message}`)
    },
    close(ws, code, reason) {
      console.log(ws.data.data.room, code, reason)
    },
    error(error, ws) {
      console.error("ws handler failed", error)
    },
  })

await app.start({ port: 3000 })
```

* `ws.data` is typed from the app state and the route's `data` option. It
  carries the upgrade context (`req`, decoded `params`, middleware `state`,
  matched `route`, `signal`, `clientIp`, and `server`) plus `data`. Path-scoped
  routes also record a `ws` entry in the app's phantom route map (with
  `pathParams`, composed `state`, `handler`, and `data` metadata) while keeping
  the HTTP client method surface unchanged.
* `data` may be a factory `(ctx) => value` or a plain value. `open`, `message`,
  `close`, `drain`, `ping`, `pong`, and `error` receive a Bun
  `ServerWebSocket` whose `data` is that typed context. Callback throws and
  async rejections are isolated and routed to `error` (or logged if omitted).
* Global, path-scoped, and route-level middleware run before the upgrade and
  may short-circuit with a normal `Response` (for example `401`). An upgrade
  failure returns `400`; a non-upgrade HTTP request to the path returns `426`
  with `Upgrade: websocket` and `Connection: Upgrade` headers.
* Successful upgrades return `undefined` internally (the existing
  `server.upgrade(req)` contract); app finalizers are skipped for that
  upgrade response and still run for HTTP rejections/responses. Built-in
  post-processing middleware (`logger`, `cors`, `helmet`, `compress`,
  `rateLimit`, `session`) pass an undefined upgrade result through instead of
  throwing, and `logger` does not log a successful upgrade.
* `app.websocket(handler)` / `app.ws(handler)` still registers the global Bun
  handler. When both global and path-scoped endpoints exist, connections
  upgraded by a route use that route's handlers and other upgrades (for example
  manual `server.upgrade(req)` in a normal route) fall back to the global
  handler. Non-callback Bun WebSocket options such as `maxPayloadLength` are
  copied from the global handler onto the composite handler.

For full manual control, upgrade through the context's server reference and
pass `websocket` to `start()`:

```ts
const app = createApp().get("/ws", ({ req, server }) => {
  if (server?.upgrade(req)) return undefined as unknown as Response
  return new Response("upgrade failed", { status: 400 })
})

await app.start({
  port: 3000,
  websocket: { message: (ws, msg) => ws.send(msg) },
})
```

Mushiki's purpose is not to make Bun look like another runtime.

It is to make Bun pleasant to build applications with.

### ECMAScript conformance (test262)

`bun run test:test262` fetches a pinned sparse checkout of the TC39 `test262` suite into `.cache/test262` and runs a small Node-hosted smoke subset through the official `test262-harness`. Use `bun run test:test262:full` for the complete suite, or pass `--pattern <glob>` / `--dir <path>` to `bun scripts/test262.ts` for targeted runs. The nightly workflow runs the smoke subset as well.

### Bun 1.5 AOT compile

Bun 1.5 can compile a Mushiki app ahead of time into a standalone machine-code executable (no JIT at runtime):

```bash
bun compile --no-script --trim --minify --outfile=dist/mushiki-server examples/dev.ts
./dist/mushiki-server
```

For production, embed assets and enforce the no-runtime-codegen contract:

```bash
bun compile --no-script --trim --minify \
  --disallow-code-generation-from-strings=strict \
  --asset ./examples/assets \
  --outfile=dist/mushiki-production examples/aot-production.ts
```

`bun run aot:smoke` compiles `examples/smoke.ts`, runs the binary, and prints its HTTP responses; `bun run aot:build` builds the dev, smoke, and production binaries into `dist/`. `bun run aot:contract` runs the full production contract: `bun check --aot --explain=json`, a strict AOT/trim/minified compile with embedded assets, asserted HTTP smoke checks, runtime environment/error-envelope checks, graceful `SIGTERM` shutdown, and the `.env` autoload caveat.

`bun run aot:explain` runs `bun check --aot --explain` on `examples/dev.ts` and reports AOT slow paths (property lookups, unknown types, etc.) worst first; `bun run aot:explain:json` (or `--explain=json`) is available for machine-readable output. These reports are informational notes, not correctness errors.

Bun 1.5 AOT is experimental and has deployment caveats that differ from `bun run`:

* With `--aot`/`bun compile` and `--trim`, `.env` and `bunfig.toml` autoloading are disabled by default; `tsconfig.json` and `package.json` runtime autoloading are disabled by default too. Inject runtime configuration (`PORT`, `NODE_ENV=production`, secrets, store endpoints) from the environment, or opt in with the explicit `--compile-autoload-*` flags.
* Static imports are bundled into the executable. Assets should use `with { type: "file" }` or `--asset`; inside the binary `import.meta.dir` is a virtual root (not the source tree or cwd), and embedded files are read with `Bun.file()`. Non-constant dynamic imports fail at runtime unless explicitly allowed with `--aot-allow-code-from-disk`, which production builds should avoid.
* Mushiki does not use runtime code generation. Compile production binaries with `--disallow-code-generation-from-strings=strict`; the contract check verifies the binary still serves requests. Pin Bun 1.5.x and re-run `bun run aot:contract` when upgrading.

See [`docs/aot-deployment.md`](docs/aot-deployment.md) for the full AOT deployment contract, assets/imports guidance, supported deployment assumptions, and CI/nightly coverage.

### Benchmarks and performance gates

Performance is a feature: bare route overhead stays close to raw `Bun.serve`, and inactive middleware must be zero-cost. Run benchmarks alone (not concurrently with tests or other benchmarks) so loopback and CPU noise do not create false regressions.

* `bun run bench` — in-process dispatch scenarios through the compiled `toBun()` route table compared against `bench/baseline.json` (40% regression threshold by default, overridable with `BENCH_THRESHOLD` or `--threshold`). The harness uses a precompiled route matcher and the shared `measureAsync()` median-of-batches timer; baselines record Bun version, platform/architecture, CPU count, git SHA/dirty flag, and per-scenario variance/samples/iterations, and stale environment metadata is reported as a baseline note. `bun run bench:update` refreshes the baseline only after confirming there is no real regression (a full run is required); refreshing the baseline after a large integration is recommended. `bun run bench -- --only <id>` focuses one scenario.
* `bun run bench:handler`, `bun run bench:throughput`, `bun run bench:static-dir` — focused raw-handler, loopback HTTP, and static-directory comparisons.
* `bun run bench:compare` — Mushiki vs raw `Bun.serve`, Hono, and Elysia in-process and over real loopback HTTP.
* `bun run bench:compare -- --gate` — legacy gate on the core `json-param` scenario: Mushiki's compiled route handler must stay within `--gate-ratio` (default 2.5x) of the fastest in-process result and HTTP throughput must stay at least `--gate-rps-ratio` (default 0.5x) of raw `Bun.serve`, with zero failed requests.
* `bun run bench:compare -- --gate-frameworks` (also `bench:compare:fair`) — framework regression gate:
  * **Correctness:** every measured implementation must complete all HTTP requests with the scenario's expected status (zero failures).
  * **Production path (primary):** in every real HTTP scenario Mushiki's throughput must be at least `--gate-http-ratio` (default 0.85) of the fastest of Hono and Elysia. The tolerance absorbs loopback measurement noise while still catching real throughput regressions.
  * **Direct handler overhead (secondary):** where both expose a direct route handler, Mushiki's in-process ns/op must be at most `--gate-direct-ratio` (default 2.5) times Elysia's.
  * **In-process routed overhead (secondary):** Mushiki's routed ns/op must be at most `--gate-routed-ratio` (default 2.5) times the fastest of Hono and Elysia.
  * `--gate-framework-ratio <n>` remains available as a legacy shorthand that applies an allowed-slower factor to HTTP and both in-process modes.

Fairness conditions for the comparison: real HTTP uses each framework's native Bun path — Mushiki and raw configure `Bun.serve` routes, Elysia uses its official Bun adapter (`app.listen()`, compiling routes into `Bun.serve` routes), and Hono uses its fetch fallback because it has no native Bun route adapter. In-process `direct` calls the route handler with routing bypassed (Mushiki's prebuilt closure vs Elysia's `createBunRouteHandler` codegen; Hono has no standalone compiled handler) and attaches precomputed `req.params` like Bun's route-handler contract, while `routed` goes through the framework's in-process router (Mushiki uses the `app.request()` test-client matcher, Hono `fetch()`, Elysia `fetch()`) with params left unset so each router parses them; the raw `Bun.serve` routed baseline uses a minimal URL-param parser instead of harness-precomputed params. Because Mushiki's production router is Bun's native router in `Bun.serve`, the routed in-process check is a test-client diagnostic; real HTTP is the production-path criterion. In-process checks also verify expected response-body text where a scenario defines it. Elysia returns plain objects for JSON (its native serializer), while Mushiki and Hono use `Response.json()` / `c.json()`. HTTP reports the mean measured per-request latency, not wall time divided by request count.

### Production readiness checks

Production-oriented verification ships with the repository:

* `bun run soak` — deterministic bounded load/soak checks for throughput sanity, memory growth, streamed backpressure/cancellation, graceful shutdown, and bounded logger/store queues. `bun run soak:nightly` runs a larger workload; both avoid tight timing thresholds.
* `test/security-matrix.test.ts` — consolidated security regression matrix across middleware combinations (scope bypass, cookie tossing, CSRF, CORS, rate-limit keys, body limits, static traversal, SSE cleanup).
* `test/http-conformance.test.ts` — HTTP semantics/conformance coverage for statuses, headers, HEAD/OPTIONS, redirects, streaming, and error envelopes, including `Bun.serve()` parity checks.
* CI runs lint, typecheck, type tests, `bun run wiring:check`, `bun run docs:check`, `bun scripts/mutation.ts --list`, the full coverage-gated suite, `soak`, `bun run size --gate`, the pinned Bun 1.5 AOT checks, and `bun run pack:check` (tarball contents, clean install, `nodenext` declaration fixture, Bun smoke); nightly runs larger fast-check/mutation, the test262 smoke subset, `soak:nightly`, the AOT contract, and the benchmark report artifact.

---

# Common Middleware

Mushiki's core stays small, but a set of policies ship with the package:

```ts
import { createApp } from "mushiki"
import { body } from "mushiki/body"
import { cors } from "mushiki/cors"
import { helmet } from "mushiki/helmet"
import { logger } from "mushiki/logger"

app.use(helmet())
app.use(cors())
app.use(logger())
app.use(body())
```

`cors()` supports `origin` (string, `RegExp`, array, `true` to reflect, or a function), `methods`, `allowedHeaders`, `exposedHeaders`, `credentials`, and `maxAge`. Preflight (`OPTIONS`) requests are short-circuited with a `204`. `credentials: true` requires an explicit origin policy (allowlist, `true`, or a function) — combining it with the default `origin: "*"` throws instead of silently reflecting every origin. Anchor `RegExp` origins yourself (e.g. `/^https:\/\/app\.example\.com$/`); they are matched with `test()` as written.

`helmet()` sets security headers like `Content-Security-Policy`, `Permissions-Policy` (camera/microphone/geolocation/payment/usb and similar disabled by default; `permissionsPolicy: { camera: ["self"] }` to allow, `false` to drop the header), `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and `Strict-Transport-Security`, with options to tweak or disable each one. `crossOriginEmbedderPolicy` accepts `true`/`"require-corp"` or `"credentialless"`. A header a handler sets explicitly wins over the helmet default. `helmet()` now also registers a response finalizer, so `app.use(helmet())` (and scoped/route-level use) covers `404`/`notFound` and error responses — including `500` from a thrown handler or `onError` fallback — not just responses returned through the middleware chain. This is a behavior change from earlier versions where errors bypassed helmet; explicit handler/error-handler headers still win.

`logger()` writes one JSON line per request (method, path, status, duration, request ID) and adds a `x-request-id` header to the response. An incoming request ID is forwarded when it is a plausible ID (non-empty, printable, at most 256 chars); otherwise a UUID is generated. When the chain throws, the error is rethrown for the error handler, so that `500` response carries no `x-request-id` header (the log entry does). `sample` (default `1`, validated at construction as a finite number in `[0, 1]`) selects the fraction of requests to log; the decision is drawn once per request. Unsampled successful requests skip the request log and response `x-request-id` header, while `sampleErrors` (default `true`, must be a boolean) still logs failed, `4xx`, and `5xx` requests when unsampled; the unsampled fast path (`sample` < 1 with `sampleErrors: false`) still resolves `state.requestId` without logging or adding the response header. `sink(entry)` receives structured `LogEntry` objects (sync throws and async rejections are isolated), `batch: { size?, flushMs? }` buffers JSON lines through `write` (default `console.log`) with an unref'd timer armed lazily on the first buffered line and cleared when a flush empties the buffer; the middleware exposes `.flush()` for shutdown/tests, and `header` configures the request-id header (default `x-request-id`; credential/framing/security/`access-control-*` header names are rejected). `logger({ child: true })` also attaches a request-scoped child logger to `ctx.log` (and `ctx.state.log`) before calling downstream, with `info(msg, fields?)`, `warn`, `error`, and `debug` methods typed on `ctx.log` when the option is in the chain (`ctx.log` remains optional on the base `Context` type); the option defaults to `false`, so no context property or per-request child allocation is added unless enabled. Child calls emit through the same `sink`/`batch`/`write` pipeline as request logs, include `requestId`, `method`, safe `path`, and elapsed `ms` with `status: 0`, accept optional structured `fields`, bypass request sampling, and are isolated from handler failures when a sink throws or rejects. Replacement contexts, `forkContext()`, and scoped/route-level logger registration keep the request-scoped logger. `requestId(options?)` (`mushiki/request-id`) is the standalone request-id middleware sharing the same helper: it stores `state.requestId`, adopts plausible incoming IDs, and echoes the header (configurable `header` and `responseHeader: false`).

`body()` parses JSON (including `+json` media types), URL-encoded, text, and `multipart/form-data` bodies into `state.body`, enforcing a size limit while streaming (`413` past it, `400` on malformed input or invalid UTF-8; declared `Content-Length` over the limit is rejected before reading, and a lying/chunked stream is cut off at the limit). Server-dispatched requests with a valid `Content-Length` use Bun's native `req.bytes()` reader (the HTTP parser enforces wire length), while synthetic/chunked requests — including `app.request()`, mounted handlers, and MCP dispatch — are read through a bounded stream reader, so a small or lying `Content-Length` cannot buffer past the limit or bypass early cancellation. UTF-8 decoding is fatal on every path (invalid sequences reject as `400`). Duplicate URL-encoded keys become arrays; an empty body leaves `state.body` undefined. Multipart bodies parse to `{ fields, files }`: fields are strings (repeated names become arrays), and files are `File` objects with `filename`/`originalname`, `contentType`/`mimetype`, `size`, and sync `data`/`buffer` bytes in addition to the standard `File` methods; each name is also readable directly on `state.body` (non-enumerable) for convenience. Multipart headers, boundaries, and field text are validated strictly, boundary/header scanning is linear-time, and parse failures expose no partial fields or files. Requests with `Content-Encoding: gzip`, `deflate` (zlib or raw), or `br` are decompressed while streaming under the same limit (decompressed bytes are capped, so zip bombs stop early); unsupported encodings return `415` and malformed compressed data returns `400`. `body({ raw: true })` retains the exact received wire bytes on `ctx.state.rawBody: Uint8Array` (compressed bytes are kept as received; `rawBody` is absent otherwise). An optional `verify(rawBody, ctx)` hook runs on those exact bytes before decompression/parsing; returning `false` or throwing rejects with a controlled `400` before the handler or parser runs, and `raw: true` is not required for `verify`. Repeated `body()` middleware invocations on the same request reuse a request-scoped cache of the exact received wire bytes (including BOMs) and parsed value instead of re-reading the single-use stream, while re-enforcing each invocation's `limit`, `verify`, and `raw` options; the cache lives on the `Request` object for its lifetime (it is not eagerly cleared at response settle, so repeated `body()` calls and post-chain reuse of the same `Request` see the cached bytes/parse). `body({ parsers })` maps content-type essences (lowercased, parameters stripped; `"*"`/`"*/*"` fallback) to custom `(rawBody, ctx, info) => value | Promise<value>` parsers that run after limit enforcement, decompression, and `verify` on the decoded bytes; `info` is `{ essence, charset?, boundary? }`, a parser for a built-in essence (for example `application/json`) overrides the default parser for that request, and an empty body leaves `state.body` undefined without invoking a parser. Sync and async results are cached, throws/rejections return the standard `400` body error, and invalid parser maps (empty or parameterized keys, non-function values) throw `TypeError` at construction. `getCookie(header, name)` extracts a single decoded cookie (undefined when absent or duplicated), and `clearCookie(response, name, options?)` expires a cookie while preserving path/domain/security attributes. `authenticate` reads a case-insensitive `Bearer` scheme and answers `401` with a `WWW-Authenticate: Bearer` challenge; `verify` signals an invalid token by returning `null`/`undefined` (throwing is a server error). `setCookie()` validates the cookie name and attributes (`SameSite=None` requires `secure: true`, `__Host-`/`__Secure-` prefixes are enforced) and returns the response. `compress()` streams gzip past its threshold, honors `Accept-Encoding` q-values and `Cache-Control: no-transform`, and skips `text/event-stream` and range responses.

Every route path also gets automatic `HEAD` and `OPTIONS` handlers:

* `HEAD` mirrors the `GET` route — same handler (body stripped by Bun) and same middleware chain, including route-level middleware — when no explicit `HEAD` is registered. It is included in a `405` response's `Allow` header.
* `OPTIONS` runs the path's middleware chain (global, path-scoped, and route-level), otherwise returning `404` — so preflight requests pass through middleware like `cors()` even when it is registered at route level. An explicit `OPTIONS` handler wins over the automatic one. Automatic `OPTIONS` is included in `Allow` for every registered path.

More policies ship alongside:

| Middleware     | What it does                                                             |
| -------------- | ------------------------------------------------------------------------ |
| `health()`     | plugin: `/health` readiness endpoint, `503` while shutting down / not ready |
| `validate()`   | Standard Schema (V1) validation of `body`/`query`/`params`/`headers`/`cookie` into typed state |
| `validateRequest()` | multi-source schema-first validation composing body parsing with `validate()` state and metadata |
| `validateResponse()` | runtime Standard Schema response validation per status with transformed output |
| `derive()`     | typed state derivation merged into `ctx.state` (sync or async)          |
| `authenticate` | `verify(token, req)` → user, `401` when missing/invalid                  |
| `authorize`    | role checks against the authenticated user, `401`/`403`                  |
| `basicAuth()`  | HTTP Basic auth, constant-time static credentials or verify callback     |
| `apiKey()`     | API key auth via header, query, or custom extractor                      |
| `jwt()`        | JWT verification (HS256/RS256/ES256, JWKS cache) setting `state.user`    |
| `cookie()`     | lazily parses the `Cookie` header into `state.cookies` on first access  |
| `setCookie()` / `clearCookie()` | helpers to append or expire a `Set-Cookie` header on a `Response` |
| `compress()`   | gzip-compresses compressible responses past a threshold (`Vary` handled) |
| `etag()`       | strong/weak ETags + conditional GET (`If-None-Match` → `304`)            |
| `cache()`      | response cache for GET/HEAD with TTL, Vary, single-flight, pluggable store |
| `rateLimit()`  | in-memory (or pluggable-store) fixed-window limiter, `429` on excess     |
| `timeout()`    | aborts slow chains with `408` and exposes an `AbortSignal` on state      |
| `csrf()`       | Origin / Fetch-Metadata check with optional Bun.CSRF token mode          |
| `session()`    | signed-cookie sessions with a pluggable server-side store                |
| `observe()`    | request id + W3C `traceparent` state, validation, and response headers    |
| `requestId()`  | standalone request-id middleware (`state.requestId` + response header)   |
| `createMetrics()` | dependency-free Prometheus metrics sink labeled by route pattern       |
| `serverTiming()` | `Server-Timing` header with total duration and custom phase metrics    |
| `cachePolicy()` | cache headers for successes; `no-store` on errors                        |
| `idleTimeout()` | per-request `server.timeout(req, seconds)` override                      |
| `clientIp()`   | resolves `ctx.clientIp` from the socket IP and trusted forwarded headers |
| `ipRestriction()` | CIDR allow/deny lists over `ctx.clientIp`; deny wins, `403` by default |
| `sse()`        | route handler for Server-Sent Events: framing, heartbeat, disconnect cleanup |
| `serveStatic()` | static files over `Bun.file()` with ETag, Range, and root containment |
| `staticDir()` | Bun-native directory route value (`{ dir, statCache? }`) for zero-JS static serving |
| `file()` | zero-copy single-file handler with Range, ETag, `Content-Disposition`, and root containment |
| `createOverloadGuard()` | concurrency limit + bounded FIFO queue + `503` shedding + `stats()` |
| `proxy()` / `proxyMiddleware()` | streaming reverse proxy with hop-by-hop stripping, allowlist, timeout/abort, and forwarded headers |

`validate(schema, options?)` validates with any Standard Schema V1 schema (no runtime dependency required) and writes the transformed output to state. Standard Schema V1 detection requires `~standard.version === 1` and a `validate` function; OpenAPI/MCP metadata classification reuses the same `isStandardSchema()` guard. Sources: `body` reads `ctx.state.body` (run `body()` first), `query` reads URL search params (repeated keys arrive as `string[]`, single keys as `string`), `params` reads a shallow copy of `ctx.params`, `headers` reads request headers as a lowercase `Record<string, string>` (duplicate values combined per `Headers` iteration), and `cookie` reads parsed cookies (percent-decoded values, first occurrence wins). Default state keys are `body` for `body`/`query` (legacy-compatible), `params` for `params`, `headers` for `headers`, and `cookies` for `cookie`; pass `stateKey` to write elsewhere and validate multiple sources on one route without overwriting. The return type is `Middleware<{ [key]?: OutputOf<S> }>`, where `OutputOf<S>` comes from `~standard.types.output` (falling back to the schema's `validate` output), so handlers see the validated output type at the chosen state key; union or optional `source`/`stateKey` options widen the state type to include every possible key. Default validation failures return `400` with code `validation_failed` and at most the first 50 issues, each projected to `{ message, path? }` (extra schema-specific fields are dropped); custom `onError` handlers receive the original issues array. For documentation generation, `validate()` also accepts optional `jsonSchema` (a JSON Schema describing the validated source value; Standard Schema V1 has no JSON Schema projection, so generators fall back to a generic schema when omitted) and `responseSchema` (a Standard Schema V1 schema or JSON Schema describing the handler response). These options are metadata only and do not change validation runtime behavior. Options, schema shape, `source`, `stateKey`, `onError`, and metadata options are validated eagerly at construction; Standard Schema `validate()` results and `onError` responses may be native promises or custom thenables.

`withJsonSchema(schema, jsonSchema)` (from `mushiki/validate`) attaches documentation-only JSON Schema metadata to any Standard Schema V1 schema without mutating it. The returned schema preserves its `~standard` descriptor (`validate`/`version`/`vendor`/`types`), prototype, getters, and property descriptors (including non-enumerable fields) and keeps `InputOf`/`OutputOf` inference, so it can be passed anywhere a schema is accepted. `validate()`, `validateResponse()`, `validateRequest()`, `generateOpenApi()`, `generateMcpTools()`, and client response inference read the attached metadata; explicit `jsonSchema` options on `validate()`/`validateResponse()` override it. JSON Schema stays metadata only and is never executed at runtime.

`validateResponse(schemaOrMap, options?)` (imported from `mushiki/validate-response`) validates handler responses at runtime with Standard Schema V1. A single schema validates `200` responses; pass a status map to validate other statuses (`{ 200: userSchema, 201: createdSchema, "4xx": errorSchema, default: fallbackSchema }`, preferring exact status, then status class, then `default`). Status map keys accept numeric or string exact `1xx`-`5xx` status codes, status classes, or `default`, and status-class and `default` keys are case-insensitive (`"2xx"`/`"2XX"`/`"2xX"` and any casing of `default` normalize to the same selector); explicit `undefined` map values are ignored (a map that becomes empty throws); the middleware return type is plain `Middleware` and does not add state keys. TypeScript restricts exact selector keys to `100`-`599` numeric literals (or their string forms) plus the status-class/`default` union. In `parse: "auto"` mode (default), `application/json`/`application/*+json` bodies are parsed as JSON and `text/*` or missing `Content-Type` bodies as text; binary media types pass through untouched. Pass `parse: "json"` or `parse: "text"` to force decoding. Successful validation rebuilds the response with the schema's transformed output, preserves status/statusText and headers, updates `Content-Length` when present, and drops stale body validators (`ETag` and digest headers) only when the bytes change. Bodies are buffered directly (never `Response.clone()`/`body.tee()`), up to `maxSize` (default 1 MiB); larger responses fail validation instead of being silently skipped. Validation failures return `500` with code `response_validation_failed` and projected `issues` (the same `message`/`path` projection and 50-issue bound as `validate()`), or the custom `onError(issues, ctx, response, status)` response. Schema results, downstream responses, and custom `onError` responses may be promises or custom thenables. Streaming responses (including SSE), `HEAD`, bodyless (`204`/`205`/`304`), range (`206`/`Content-Range`), and non-identity `Content-Encoding` responses pass through untouched; invalid JSON, invalid UTF-8, and serialization failures are reported as validation failures. For documentation generation, `validateResponse()` accepts an optional `jsonSchema` option (a single JSON Schema applied to every runtime response status, or for backward compatibility a status selector map detected by key shape and normalized case-insensitively alongside runtime schemas) and a typed `jsonSchemaByStatus` option for explicit per-status JSON Schema maps (including boolean JSON Schemas) keyed by valid status selectors; the two options cannot be combined, and `jsonSchemaByStatus` always treats its value as a map rather than guessing from key shape. Status-map keys must normalize to statuses present in the runtime response schema map (unknown or duplicate normalized keys throw, and explicit `undefined` values are ignored); a legacy `jsonSchema` value stays a single schema unless all non-undefined keys look like status selectors and at least one is not `default`, so a single JSON Schema with a top-level `default` keyword stays a single schema applied to every runtime status. Both are metadata only: runtime validation remains Standard Schema V1, while OpenAPI/MCP use the JSON Schema instead of a generic `{}` fallback.

`validateResponse()` also attaches its normalized status schema map, optional `jsonSchema` map, `parse` mode, and `maxSize` as route-meta middleware metadata: `app.inspect()` reports it in `responseValidations` (with global/scoped/route `origin`) and on each matching middleware entry as `responseValidation`, and `generateOpenApi()`/`generateMcpTools()` derive response documentation from it automatically.

`validateRequest({ params?, query?, headers?, cookie?, body?, response?, ...options })` (imported from `mushiki/validate-request`) composes multi-source request validation in one middleware. When `body` is provided it parses the body through the existing `body()` middleware/cache (preserving limits, decompression, `raw`, and `verify` through top-level `limit`/`raw`/`verify` options). Validated outputs are written to the intuitive state keys `body`, `query`, `params`, `headers`, and `cookies`; the middleware state type includes only the provided sources as optional keys with `OutputOf` inference. Top-level `raw: true` (or a widened `raw?: boolean`) adds optional `rawBody: Uint8Array` state only when `body` is also provided; `raw: false` or omitting `body` does not add it. `limit`, `raw`, `verify`, and `onError` are validated eagerly at construction even without `body`. All sources share the optional `onError` handler. For documentation, `response` accepts a single Standard Schema V1, a boolean or object JSON Schema, or a status map of Standard Schema V1 schemas keyed by valid status selectors (JSON Schema stays metadata only; attach it to schemas with `withJsonSchema()` or pass a single JSON Schema). A single JSON Schema with a top-level `default` keyword stays a single schema and is stored under `"200"` using a non-executing placeholder Standard Schema in `responses`; response maps ignore explicit `undefined` values. Every source validation is collected into `app.inspect().validations`, and response metadata is attached through the same `responseValidations` path as `validateResponse()`, so `generateOpenApi()` and `generateMcpTools()` see all validations. Existing `validate()` and `validateResponse()` behavior is unchanged.

`derive(fn)` (imported from `mushiki/derive`) runs `fn(ctx)` synchronously or asynchronously, merges the returned object's own enumerable properties (including symbols) into `ctx.state`, and continues with `next(ctx)`. Its return type is `Middleware<Added>`, so `app.use(derive(...))` widens the app state type and route-level `derive(...)` middleware gives downstream handlers typed `ctx.state` keys. Existing state keys are preserved unless overwritten. The callback must return a non-null object (not an array or function), and `__proto__`/`constructor`/`prototype` keys are rejected before any state is mutated. TypeScript also rejects array and function return types (including promises of them) in `DeriveCallback`, so derived state stays object-shaped. Ordering is explicit: place `derive()` after `body()`/`validate()` when it reads validated state, or before them when it only needs request metadata.

`accepts(source, types)` (imported from `mushiki/accepts`) negotiates the best supported media type for an `Accept` header and returns the matching element of `types` or `false` when none is acceptable. `source` may be a `Context`, `Request`, `Headers`, raw header string, or `null`/`undefined`; `types` is an ordered list of media types (for example `["application/json", "text/html"]`), including the `"*"` shorthand. TypeScript callers get literal return types and exact character-level compile-time validation against the exported `MediaType` shape (`type/subtype`, `type/*`, `*/*`, `"*"`, and parameterized types such as `text/html;charset=utf-8`; malformed tokens, extra slashes, and invalid wildcard positions are rejected), so invalid literals like `"json"` are rejected; dynamic or erased strings can use `mediaType(value)` or `defineMediaTypes([...])`, which narrow to `MediaType` and validate with the same runtime rules. `mediaType()` trims whitespace around the media portion, lowercases type/subtype, and preserves parameter casing (for example `" Text/HTML ; charset=utf-8 "` normalizes to `"text/html; charset=utf-8"`), while `defineMediaTypes()` returns the same array identity. `accepts` itself still validates every candidate and source at runtime and throws `TypeError` for invalid JavaScript/dynamic input; parsed candidate types are cached per array identity (for arrays up to 64 entries) and revalidated when elements or length change. Quality values are honored, more specific media ranges take precedence for a given type (so `text/html;q=0, */*;q=0.5` rejects `text/html`), `*/*` and `type/*` wildcards are supported, parameters are parsed (including quoted values) without blocking a media-type match, and malformed ranges or quality values are ignored. A missing or empty `Accept` header accepts the first supported type; `*/*` also selects the first type, and server order breaks equal-quality ties. `parseAccept(header)` returns parsed `{ type, q, params }` entries for custom negotiation.

`combine(...fns)` (imported from `mushiki/combine`) composes middleware and/or a terminal handler into one function: `combine(mw1, mw2, handler)` returns a `Handler`, while `combine(mw1, mw2)` returns a `Middleware` that continues to the downstream `next`. The chain runs in order, preserves Mushiki's single-`next` guard (calling `next()` twice in the same middleware throws), restores missing lazy fields (`signal`, `clientIp`, `path`, `query`, `params`, `state`) when a middleware passes a replacement context such as `next({ ...ctx })`, propagates sync errors and async rejections unchanged, and carries middleware state types plus finalizer hooks (for example `helmet()`). Nested `combine()` calls work, and the combined function is marked single-next to keep the hot path fast. When `combine()` contains only middleware, calling it without `next()` fails with a clear error. The same module exports conditional helpers: `when(predicate, ...middlewares)` runs only when the synchronous predicate is truthy, `unless(predicate, ...middlewares)` is its inverse, and `except(...patterns, middleware)` / `except(middleware, ...patterns)` skips a middleware for matching request paths (route-like patterns such as `/health`, `/api/*`, `/users/:id`). Predicates are evaluated once per request and conditional middleware carries the underlying finalizer hooks only when the condition runs.

### Route metadata, OpenAPI, and MCP

Routes can carry documentation metadata with `app.describe(path, meta)` (alias `app.routeMeta(path, meta)`). Metadata may be attached before or after route registration, merges with earlier metadata for the same path, and supports `summary`, `description`, `tags`, `operationId`, `deprecated`, `hidden`, `responses`, `requestBody`, `security`, `externalDocs`, `extensions` (`x-*` operation fields), per-method `operations` overrides, and `mcp` tool overrides (`name`, `description`, `inputSchema`, `enabled`). Response and request-body entries accept either plain `RouteResponseMeta`/`RouteRequestBodyMeta` objects (recognized by the legacy key-shape heuristic) or objects explicitly branded with `defineResponseMeta()`/`defineRequestBodyMeta()` (from `mushiki/route-meta`); the brand is a non-enumerable symbol preserved through metadata copying/freezing/merging and wins over JSON Schema key-shape ambiguity while schema objects keep their identity. Response status-class and `default` keys are case-insensitive and canonicalized to OpenAPI form (`2XX`..`5XX`, lowercase `default`); later metadata entries win deterministically when keys differ only by case. `app.inspect()` (alias `app.routesMeta()`) returns registered routes in registration order as `{ path, methods, middlewares, validations, responseValidations, meta, diagnostics }`; `validations` includes metadata collected from global, path-scoped (when the scope can match the route pattern), and route-level `validate()`/`validateRequest()` middleware, while `responseValidations` collects `validateResponse()`/`validateRequest()` response status metadata with the same origin/scope rules. Each middleware entry exposes `validation` (the first validation for compatibility), `validations` when the middleware validates multiple sources, and/or `responseValidation` when present. `diagnostics` reports duplicate routes, ambiguous route shapes, and duplicate operation IDs as advisory warnings without changing runtime behavior. Stored route metadata is canonicalized and deeply frozen immediately on set or merge (including nested responses, operations, security, and extensions), while `getRouteMeta()` returns a fresh mutable deep copy; schema objects (JSON Schema and Standard Schema) are preserved by reference and are not frozen. `App.inspectRevision()` returns a cheap revision token without running `inspect()`, and inspection arrays carry the same token derived from route/middleware counts and metadata revisions. `generateOpenApi()` and `generateMcpTools()` recompute from `app.inspect()` on every call, while `openApiDocs()` and `mcpEndpoint()`/`createMcpHandler()` cache per revision and invalidate when routes, middleware/validation metadata, or route metadata change; routes added or `describe()`/`routeMeta()` calls made after plugin registration are picked up, but mutating an already-set metadata object or a copy returned by `getRouteMeta()` is not observed. Custom `inspect()` sources that do not stamp the revision token bypass caching (their handlers rebuild each time).

```ts
import { createApp } from "mushiki"
import { body } from "mushiki/body"
import { validate } from "mushiki/validate"
import { generateOpenApi } from "mushiki/openapi"
import { generateMcpTools } from "mushiki/mcp"
import { generateLlmsTxt } from "mushiki/llms"

const app = createApp()
  .use(body())
  .describe("/users/:id", {
    summary: "Get user",
    tags: ["users"],
    responses: { "200": { description: "User", schema: { type: "object" } } },
  })
  .get(
    "/users/:id",
    validate(paramSchema, {
      source: "params",
      jsonSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    }),
    getUser,
  )
  .describe("/users", { summary: "Create user", tags: ["users"] })
  .post(
    "/users",
    validate(userSchema, {
      source: "body",
      jsonSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      responseSchema: { type: "object" },
    }),
    createUser,
  )

const openapi = generateOpenApi(app, {
  info: { title: "Users API", version: "1.0.0" },
  servers: [{ url: "https://api.example.com" }],
})
const tools = generateMcpTools(app)
const llms = generateLlmsTxt(app, { title: "Users API" })
```

`generateOpenApi(app, options?)` (`mushiki/openapi`) emits an OpenAPI 3.1 document with path templates converted from `:param`/`*` segments (optional markers are stripped: `/users/:id?` becomes `/users/{id}` with path parameter `required: false`), path/query/header/cookie parameters, JSON request bodies, responses, and operation metadata. Response documentation precedence is: explicit `describe({ responses })` entries (per status, including schema/content/headers), then `validateResponse()` metadata (status map entries become `200`/`201`/`2XX`/`4XX`/`default` responses with `text/plain` for `parse: "text"` and `application/json` otherwise, using explicit `jsonSchema`/`jsonSchemaByStatus` metadata or JSON Schema attached with `withJsonSchema()` when provided), then `validate({ responseSchema })` as the success fallback; explicit entries without `content` are filled from the higher-priority derived schema, and a default `400` validation envelope is added when request `validate()` metadata is present. Explicit `jsonSchema` options override attached metadata. It accepts `info`, `servers`, `tags`, `externalDocs`, `pathPrefix`, and `includeHidden`. Per-route metadata work (path templates, validation-source buckets, parameter schemas, and response derivation) is hoisted out of per-method loops, and `schemaProperties()` is cached per schema identity; treat its cached `properties`/`required` result as read-only, and note that mutating a schema object after its first read is not observed by the cache. `generateMcpTools(app, options?)` (`mushiki/mcp`) emits MCP tool definitions (`name`, `description`, `inputSchema`, and optional `outputSchema`) by flattening path/query/header/cookie/body validation schemas into an object input schema (optional route params stay optional properties and `?` is not part of the property name) and deriving `outputSchema` from the same response precedence (explicit `responses`, then `validateResponse()`, then `validate({ responseSchema })`, respecting attached `withJsonSchema()` metadata); tool names prefer `meta.mcp.name`, then `meta.operationId`, then a method/path-derived name, with `namePrefix`, `filter`, `includeHidden`, and duplicate-name disambiguation. `generateLlmsTxt(app, options?)` (`mushiki/llms`, also re-exported from `mushiki/openapi`) renders an `llms.txt` summary from route metadata. When a Standard Schema validation has no `jsonSchema`, request/response schemas fall back to generic JSON Schema values rather than failing generation.

`openApiDocs(options?)` (`mushiki/openapi-docs`) is a plugin that registers `GET /openapi.json` (configurable with `jsonPath`) serving the generated OpenAPI document with `Content-Type: application/json`, plus `GET /docs` (configurable with `path`) serving a documentation page. It accepts the OpenAPI generation options (`info`, `servers`, `tags`, `externalDocs`, `includeHidden`, `pathPrefix`) alongside `title`, `ui`, `render`, `headers`, and `cacheControl`. Both routes are marked `hidden` in route metadata, so they are omitted from generated OpenAPI, MCP, and `llms.txt` output unless `includeHidden: true` is requested. The plugin rejects non-string/missing-leading-slash paths, dynamic or wildcard docs paths, identical `path`/`jsonPath` values (including trailing-slash variants), invalid `ui`/headers/`cacheControl` values, and collisions with existing routes. Collision checks resolve the effective docs paths under the app's active base path/group prefix and compare against existing routes' expanded optional paths and trailing-slash variants (including `trailingSlash: "ignore"`/`"redirect"` aliases), while routes outside the active prefix do not collide; a collision discovered after registration rolls back atomically so no docs routes remain. Because the docs routes are normal routes, app middleware (global or scoped to the docs paths) can protect them, and paths are resolved under the app's active base path/group prefix. Options are validated once when the plugin is created, registration reuses inspection snapshots, and the generated document, JSON text, and built-in HTML are cached per app revision using the cheap `app.inspectRevision()` check (invalidated when routes, middleware, or route metadata change; custom inspect providers rebuild each time).

```ts
import { createApp } from "mushiki"
import { openApiDocs } from "mushiki/openapi-docs"

const app = createApp()
  .use("/docs", requireDocsAuth)
  .use("/openapi.json", requireDocsAuth)
  .get("/users", listUsers)
  .plugin(
    openApiDocs({
      info: { title: "Users API", version: "1.0.0" },
      title: "Users API docs",
      ui: "minimal",
      headers: { "x-content-type-options": "nosniff" },
      cacheControl: "no-store",
    }),
  )
```

The default `ui: "minimal"` page is self-contained with no external scripts, lists paths and operations, and links to the JSON document; it uses only inline CSS (so strict CSP deployments should allow `style-src 'unsafe-inline'` or use a custom renderer). `ui: "scalar"` and `ui: "swagger"` render CDN-backed shells that load external scripts/styles from jsDelivr by default (`scalarUrl`, `swaggerUrl`, and `swaggerCssUrl` override the URLs for self-hosting); their CSP must allow those script/style (and, for Scalar, connect) origins, or use `render(context)` to return your own self-hosted HTML string or complete `Response`. The custom `render` callback receives `{ document, title, path, jsonPath, ui }` and may be async; string results are wrapped with the configured HTML headers/cache policy, while `Response` results keep their status/body and receive the configured headers. The pure `renderOpenApiDocs(document, options?)` (HTML string) and `openApiDocsResponse(document, options?)` (HTML `Response`) helpers are exported from `mushiki/openapi-docs`.


`mcpEndpoint(options?)` (`mushiki/mcp-endpoint`) registers a zero-dependency MCP Streamable HTTP JSON-RPC endpoint on an app via `app.plugin(mcpEndpoint({ path: "/mcp" }))`, while `createMcpHandler(app, options?)` returns the same handler for manual mounting (`app.post("/mcp", handler)` or a raw fetch entry point; it accepts either a `Request` or a Mushiki `Context`). Each handler compiles and caches its tool index (including per-tool path/query/header/cookie/body argument key sets, body metadata, and known keys) per app revision, invalidating when routes, middleware, or route metadata change, and compiles the `forwardHeaders` policy once. The endpoint implements the JSON-response subset: `POST` JSON-RPC 2.0 requests for `initialize`, `notifications/initialized` (and other notifications return `202` with an empty body), `ping`, `tools/list`, and `tools/call`; malformed JSON, invalid requests/batches, unknown methods, unknown tools, and invalid params return JSON-RPC errors. GET SSE streams and DELETE sessions are intentionally not implemented (stateless, no session id); non-`POST` requests return `405` with `Allow: POST` (including `OPTIONS`, `HEAD`, `GET`, `PUT`, `PATCH`, and `DELETE`). `tools/list` is generated from `generateMcpTools(app, options)` using `includeHidden`, `namePrefix`, and `filter`, with optional route parameters exposed as optional properties under the plain param name (not `id?`); the endpoint route(s) are always excluded (and marked hidden/`mcp.enabled: false`) to prevent recursion, and `includeHidden: true` still omits the endpoint itself. `tools/call` maps the tool name back to its route/method and dispatches in-process through `app.request()`, so route/global middleware, validation, the unified error envelope, and finalizers run as usual. Flat MCP arguments are split into path params, query, headers, cookies, and body from validation/`jsonSchema` metadata (with `body`/`query`/`headers`/`cookie`/`params` nested fallbacks and method-based fallback when metadata is absent); path params are URL-encoded after rejecting empty, `.`, and `..` values, wildcard values split on `/` and reject empty/dot/`..` segments, optional path params may be omitted, query values are serialized as `URLSearchParams`, headers/cookies are set on the target request (cookie names are validated and values encoded), and the body is JSON (or the resolved `requestBody.contentType`, including form/text). Header and cookie arguments go through a forbidden-header denylist: forbidden headers (`host`, `connection`, framing, hop-by-hop, MCP protocol headers, `forwarded`, and any `x-forwarded-*`) are rejected rather than set, and `forwarded`/`x-forwarded-*` headers are never forwarded from the outer request under any `forwardHeaders` policy. The MCP call's own JSON-RPC body and headers are never forwarded; by default only a safe header subset (`authorization`, `cookie`, `origin`, `x-request-id`, `x-correlation-id`, `traceparent`, `tracestate`) is forwarded, configurable with `forwardHeaders` (header-name array, `true`, `false`, or `(name, value) => boolean`; hop-by-hop, `content-type`/`content-length`, `forwarded`/`x-forwarded-*`, and MCP session/protocol headers are never forwarded). Auth therefore works through normal app middleware on the endpoint and/or target routes using the forwarded `Authorization`/`Cookie` headers (or a custom header added to `forwardHeaders`). Successful JSON object responses return `content: [{ type: "text", text }]` with JSON text plus `structuredContent`; non-JSON responses return text content; validation/`HttpError`/error responses (non-2xx) and oversized response bodies map to `isError: true` content results. `maxBodyBytes` (default 1 MiB) limits the incoming JSON-RPC body and generated target request body, and `maxResponseBytes` (defaults to `maxBodyBytes`) limits target response bodies read into tool results. The plugin pre-validates endpoint path collisions against existing routes' expanded optional paths, trailing-slash aliases (in `ignore`/`redirect` modes), overlapping parameter patterns, and the effective basePath/group-prefixed paths before registering any route (atomic failure), and supports registration under group prefixes with prefixed endpoints excluded. Other options are `path` (default `"/mcp"`), `jsonPath` (optional additional JSON-only POST path), `name`/`version`/`serverInfo` (`serverInfo` supports `name`, `version`, `title`, `websiteUrl`, `icons`), `instructions`, and `protocolVersion` (default `"2025-06-18"`; supported client versions `2025-06-18`, `2025-03-26`, and `2024-11-05` are echoed). When global `body()` middleware runs before the endpoint, the handler reuses the already parsed JSON-RPC body.


Every context carries `ctx.clientIp`: the socket address from `server.requestIP(req)`, never a header. Behind proxies, register `clientIp({ trustProxy })` first to interpret `X-Forwarded-For` in exactly one place — `trustProxy: 1` trusts one hop (entries a client prepends are ignored), `true` trusts the whole chain and takes the leftmost entry, the default `false` ignores the header. With numeric `trustProxy`, entries a client prepends are ignored and a malformed entry in the trusted suffix discards the header; if the chain is shorter than the trusted hop count, the socket IP wins. Downstream middleware should read `ctx.clientIp`, not the header. `proxyTrust` is an alias for `clientIp`.

The same trust decision resolves `X-Forwarded-Proto` and `X-Forwarded-Host` for `isSecure(ctx)` and `absoluteUrl(ctx, path)`. Untrusted values are ignored; malformed hosts (userinfo, path, CRLF/control, oversized, bad port) and comma-joined disagreeing values fail closed to `req.url`. `absoluteUrl` accepts relative paths starting with a single `/` only — `//evil.example`, external URLs, backslashes, and control characters throw `TypeError`.

`observe(options?)` stores a single `state.requestId` and `state.trace` (validated W3C `traceparent`, invalid values replaced rather than reflected), echoes them on the response (`header`/`traceHeader` rename the headers, default `x-request-id`/`traceparent`; `responseHeaders: false` stores state without adding response headers), and `traceHeaders(ctx)` returns `{ traceparent }` for downstream calls. `header`/`traceHeader` reject invalid names and credential/framing/security/`access-control-*` header names, and `state.requestId` (including pre-set/`initialState` values) is sanitized and trimmed on resolution — invalid, oversized, or non-printable IDs are replaced with a UUID rather than reflected. `logger()` shares the same request-id helper so both agree on one id. `createMetrics()` records `mushiki_http_requests_total{method,route,status}` and duration summaries; labels use the matched route pattern (`ctx.route`) or `"unmatched"`/custom `unmatchedLabel` — never the raw path — and final status is recorded at the finalize exit so handler throws and custom `onError` statuses are accurate. Known HTTP methods are normalized to uppercase, unknown methods become `"OTHER"`, non-finite statuses become `0`, and `maxEntries` (default 1000) caps distinct series with an overflow bucket (`method="OTHER",route="overflow",status="0"`); `reset()` clears entries and overflow. It can be used directly as middleware (`app.use(metrics)`, `metrics.middleware()`) and served with `metrics.handler`/`metrics.endpoint`.

`serverTiming(options?)` adds a `Server-Timing` response header whose total duration (`total` by default; configure with `totalName`/`description`) is measured with `performance.now()` until the downstream chain returns the `Response` (streaming bodies are timed up to response creation, not stream completion). `total: false` omits the aggregate entry, `enabled` accepts a boolean or per-request predicate (disabled requests pass through without allocations), and `crossOrigin`/`timingAllowOrigin` sets `Timing-Allow-Origin` (`true` → `*`, or an origin string/list). Record phases with `startTime(ctx, name)`, `endTime(ctx, name)`, `setMetric(ctx, name, valueMs, description?)`, and `wrapTime(ctx, name, fn)`; they store data under the reserved `state.timing` key. Metric names and descriptions are sanitized for the Server-Timing grammar (quotes/backslashes escaped, control characters stripped), non-finite/negative durations are ignored, existing `Server-Timing` headers are merged, immutable response headers are rebuilt safely, and thrown errors still get the header via the app error handler when the middleware wraps the chain.

`etag()` (imported from `mushiki/etag`) adds strong ETags to eligible GET/HEAD 2xx responses and answers matching `If-None-Match` requests with `304 Not Modified` and no body. It skips responses with an existing `ETag` (preserving it and still honoring conditional requests, cancelling the response body before returning `304`), `Content-Range`, non-identity `Content-Encoding`, `text/event-stream`, `Transfer-Encoding`, and bodies over `maxSize` (default 1 MiB, passed through without buffering; a known `Content-Length` is not trusted — bodies are read through a bounded collector so a lying small length cannot buffer an oversized body); existing `Set-Cookie`/`Vary` headers are preserved. `weak: true` emits weak tags, `generateDigest(body, ctx, response)` overrides the default SHA-256 hex digest (`Bun.CryptoHasher`, sync or async), and `retainedHeaders` customizes the `304` header list (defaults to `Cache-Control`, `Content-Location`, `Date`, `ETag`, `Expires`, `Vary`, and `Set-Cookie`; `ETag`, `Vary`, and `Set-Cookie` are always retained). Comparison follows RFC 9110 weak comparison rules, including `*`, comma-separated lists, and malformed-header rejection.

`cache()` (imported from `mushiki/cache`) caches eligible GET responses in memory (`memoryCacheStore({ maxEntries?, maxBytes? })`, single-instance only) or a pluggable `CacheStore` (`get`/`set`/`delete`, optional `deleteByTag`/`clear`, sync or async). Options: `ttlMs` (default 60s), `maxEntries`/`maxBytes` (default store bounds), `maxBodyBytes` (default 1 MiB), `vary` request headers, `keyGenerator(ctx)`, `bypass(ctx)`, `store`, `onHit`/`onMiss`, `tags` (static array or `(ctx, res) => string[]`), `cacheAuthenticated` (default false), and `cacheCookies` (default false). Only GET/HEAD 2xx responses are stored, skipping `204`/`205`/`206`, `Content-Range`, `Set-Cookie`, `Cache-Control: no-store`/`private`, `Vary: *`, SSE, streaming, and oversized bodies; requests with `Authorization` bypass unless `cacheAuthenticated`, requests with `Cookie` bypass lookup and storage by default unless `cacheCookies` (the default key does not include cookies), and requests with `Range`, `If-Range`, `If-None-Match`, `If-Modified-Since`, `If-Match`, or `If-Unmodified-Since` (or `Cache-Control: no-store`/`no-cache`) bypass lookup and storage so downstream validators and range handlers still run. Eligible small bodies are buffered once (never `Response.clone()`/`body.tee()`) and each hit constructs a fresh `Response` from stored bytes; response `Vary` headers are honored as separate variants. GET populates the cache; a HEAD hit returns stored headers with `Content-Length` and no body, while a HEAD miss runs the handler without storing. Concurrent identical misses invoke the handler once (single-flight) for cacheable responses. Returned middleware methods `invalidate(key)`, `invalidateTag(tag)`, and `clear()` remove entries: `invalidate(key)` also removes derived configured-vary and response-`Vary` variants for that key, `invalidateTag(tag)` uses the store's `deleteByTag` when available (otherwise tracked keys), and derived-key/tag bookkeeping is bounded and pruned on expiry, memory-store LRU eviction, and misses. Cross-process key/tag invalidation needs a shared store (and `deleteByTag` for tag invalidation across processes). Register `cache()` after authentication/authorization when protected routes must not be served from a hit before auth runs: a hit short-circuits downstream middleware, cookie-bearing requests bypass by default, and opting in with `cacheCookies` requires user-aware `keyGenerator`/`vary` partitioning for protected responses; cookie/session auth is not visible to the default cache key.

Error responses carry `Cache-Control: no-store` by default (unless the handler already set one). `cachePolicy()` leaves successful responses untouched unless `cacheControl` is configured (string or `(ctx, res) => string | undefined`), and respects explicit handler-set cache headers; `noStore(response)` is exported as a standalone helper.

`ipRestriction({ allowList?, denyList?, allowMissingIp?, onDenied? })` filters requests by `ctx.clientIp`. Rules are IPv4/IPv6 single addresses, CIDR ranges, or `"*"` and are validated at construction (malformed rules throw `TypeError`). Deny always wins over allow; an omitted or empty `allowList` allows valid IPs not denied, while a non-empty `allowList` requires a match. IPv4-mapped IPv6 addresses match their IPv4 form, and no DNS lookups are performed. The middleware reads only `ctx.clientIp`, never `X-Forwarded-For` directly, so spoofed headers cannot bypass it unless `clientIp({ trustProxy })` is registered first. Requests with a missing, empty, or unparseable client IP are denied by default (`allowMissingIp: true` lets them through). Rejections use the unified `403` error envelope with no IP or path echo unless `onDenied(ctx, ip)` supplies a custom response.

`rateLimit()` keys by `ctx.clientIp` by default, so spoofed `X-Forwarded-For` cannot rotate buckets. (Earlier versions trusted the first XFF entry by default; `trustForwardedFor: true` restores that legacy behavior.) Responses carry `x-ratelimit-limit`/`-remaining`/`-reset` (seconds until reset); `429` also carries `Retry-After`. Use `prefix` to share one store between limiters and `skip` to bypass (e.g. health checks). Invalid options throw at construction instead of silently disabling the limit.

`basicAuth({ username, password }, { realm?, unauthorized? })` parses a case-insensitive `Basic` header strictly (malformed base64, invalid UTF-8, missing `:`, duplicate/oversized headers are rejected), compares both username and password in constant time, and sets `state.user = { username }`. Pass `basicAuth(verify, options)` with `verify(username, password, req)` for dynamic credentials; returning `null`/`undefined` rejects. Failures get `401` with `WWW-Authenticate: Basic realm="..."` (default realm `Restricted`) and `Cache-Control: no-store`, with no credential material in the body. `apiKey({ key | key[] | verify, header?, query?, extract?, maxLength?, unauthorized? })` reads `x-api-key` by default, optionally falls back to one query parameter (duplicate query values are ambiguous and rejected), or uses `extract(req)`. Static keys are all compared in constant time; success sets `state.user = { apiKey: true }` (or the `verify` callback result). Missing/invalid/duplicate/oversized keys get `401` `Cache-Control: no-store` with no key echo.

`jwt(options)` (imported from `mushiki/jwt`) is Bearer-token middleware built on `authenticate()` (custom `getToken`/`unauthorized` supported); `createJwtVerifier(options)` returns a reusable `(token) => Promise<claims | null>` and `verifyJwt(token, options)` is the one-shot convenience (prefer `createJwtVerifier()` or `jwt()` so keys/JWKS stay cached). Supported algorithms are pinned to `HS256` (shared `secret`), `RS256`, and `ES256` (`publicKey` as `CryptoKey`, SPKI PEM/DER, or public JWK; or `jwks`); `alg: none`, unknown algorithms, `crit` headers, and algorithm/key-type confusion are rejected before verification. Defaults infer `HS256` from `secret` and `RS256`/`ES256` from asymmetric keys; `algorithms` may narrow (mixing `secret` with asymmetric algorithms throws at construction). Claims enforce `exp` (`exp <= now` is rejected), `nbf`, and future `iat` with optional `clockTolerance` seconds, plus `issuer`, `audience` (string or array; at least one match), `requiredClaims`, standard claim types, and `maxTokenLength` (default 8192). Token failures return `null` from the verifier and `401` with `WWW-Authenticate: Bearer` from the middleware without leaking details; `verify(claims, req)` can map claims to a typed `state.user` (default is the claims object). For JWKS, fetched keysets are cached by `kid` for `cacheTtlMs` (default 5 minutes): a known `kid` never refetches; an unknown `kid` triggers at most one refresh per `minRefreshIntervalMs` (default 1000ms), with concurrent requests sharing a single in-flight fetch; failed fetches are throttled over the same interval and keep a still-fresh cache usable, while expired cache entries are not used if refresh fails. JWKS responses are bounded (`maxBytes` default 256 KiB, `maxKeys` default 100) and fetch timeouts default to 5000ms; keyless tokens are accepted only when exactly one compatible key exists. `now` (ms clock) can be injected for deterministic tests.

`session({ secret })` is the cookie-authentication base: the cookie carries only a signed opaque id (`id.HMAC-SHA256`, WebCrypto), data lives in a pluggable store (`memorySessionStore()` by default, single-instance only). `secret` is required, at least 32 bytes, loaded from the environment; pass an array to rotate (sign with the first, verify against any, old cookies are re-issued). Defaults: `sid` cookie, `HttpOnly`, `SameSite=Lax`, `Secure`, `Path=/`, 7-day absolute expiry (`rolling: true` extends on each request), and no cookie/store entry until the handler writes data (`saveUninitialized: true` to change that). Options also include `name`, `maxAge` (seconds), `store`, and `cookie` overrides (`secure`, `httpOnly`, `sameSite`, `path`, `domain`); cookie name/attribute combinations are validated at construction (`SameSite=None` requires `Secure`; `__Host-`/`__Secure-` rules apply). A tampered, expired, or unknown id silently starts a fresh anonymous session — a client-chosen id is never adopted. Call `state.session.regenerate()` after login and `state.session.destroy()` at logout. Data must stay structured-cloneable; dirty-check comparison handles `Date`, `RegExp`, `Map`, `Set`, `ArrayBuffer`/`SharedArrayBuffer`, typed arrays/`DataView`, and distinguishes prototypes so in-place builtin mutations are detected and persisted; concurrent requests on one session are last-write-wins; if the chain throws, nothing is saved. The verified-cookie cache is bounded (oldest entry evicted at 1024 entries rather than clearing wholesale); `regenerate()`/`destroy()` tombstones prune expired entries amortized O(1), refresh an id's tombstone to the back, cap at 10,000 entries, and prevent concurrent in-flight requests from resurrecting invalidated ids. Stores may be sync or async; with a sync store and a synchronous downstream handler the middleware returns the `Response` directly instead of allocating a Promise. `memorySessionStore()` clones records on public `get`/`set`, while `session()` uses an internal read and write handoff so default-store requests clone only the handler copy on read and the stored copy on write; custom stores should still clone on read/write, and `session()` keeps defensive clones for them.

`csrf()` guards cookie-authenticated state-changing routes: safe methods pass (exact uppercase `GET`, `HEAD`, and `OPTIONS` only), unsafe ones are judged by `Origin` (must equal the request origin or an `allowedOrigins` entry — a sibling subdomain is a different origin and is rejected unless allowlisted), then `Sec-Fetch-Site`, then `Referer`, failing closed with `403` when no signal is present (`allowMissingOrigin: true` for non-browser clients). Behind a TLS-terminating proxy the request URL's origin is the internal one, so allowlist the public origin. Pair it with `session()`; `SameSite=Lax` alone does not cover same-site attackers or `SameSite=None` deployments.

The default `mode: "origin"` is the tokenless behavior above. Set `mode: "token"` to verify a native `Bun.CSRF` token on unsafe methods instead, or `mode: "both"` to require the origin check and a valid token together. Pass an explicit `secret` (string or rotation array: generation uses the first, verification tries each); omitting it is allowed only outside production with a one-time warning, where Bun's per-process random default secret breaks across restarts and instances, and throws at construction when `NODE_ENV=production`. Bind tokens to the current principal with `sessionId(ctx)` (for example `(ctx) => ctx.state.session?.id`); a token issued for one session fails for another. When `sessionId` is configured but resolves to `undefined`, `null`, or `""`, verification fails closed (`403`) and `csrfToken()` throws; `allowMissingSessionId: true` explicitly restores the legacy unbound-token fallback (no `sessionId` configured still uses unbound tokens). `maxAge` and `expiresIn` are milliseconds (Bun defaults to 24 hours), and `encoding`/`algorithm` select Bun's token format. Tokens are read from the `x-csrf-token` header or the `_csrf` form field by default (`tokenSource: "header" | "body" | "form" | "both"`, where `body`/`form` select the form field only; an object to rename/disable either source; or a custom extractor function; top-level `header`/`headerName`/`formField`/`bodyField` aliases are also accepted); form fields are taken from `ctx.state.body` when `body()` runs before `csrf()`, or read directly from the request stream under a bounded `tokenBodyLimit` (default 16 KiB, non-negative integer) without `req.clone()`/`body.tee()` buffering. Oversize or unparseable form/multipart bodies fail verification without buffering the whole body (a valid header token still bypasses body reads), and an in-limit form token extraction reconstructs `ctx.req` from the read bytes so downstream `body()` and handlers still see the original body. Extraction is prototype-safe, missing/invalid/expired tokens get `403` (or `onForbidden`), and tokens are never echoed in responses or logs. Render forms with `csrfToken(ctx, options?)`: it reuses the upstream `csrf()` token-mode secret, `sessionId` binding, expiry, and encoding/algorithm when called without options, or accepts explicit `secret`/`sessionId`/`expiresIn`/`allowMissingSessionId` overrides, and returns the token to place in a hidden input or JavaScript payload yourself.

`timeout(ms)` bounds the time until the downstream chain returns a `Response`; it does not stop a streaming body, and a handler that ignores `ctx.signal`/`state.signal` keeps running after the `408`. The signal composes with `ctx.signal` (client disconnect + shutdown), any earlier middleware's signal, and `req.signal`.

`sse(producer, options?)` returns a route handler that streams `text/event-stream` frames. The producer receives a stream with `write({ data, event, id, retry, comment })`, `writeAsync(event)`, `comment(text)`, `commentAsync(text)`, `close()`, `closed`, and `onClose(callback)`. `sse(source, options?)` also accepts an async iterable of events/strings directly, and a producer may return an async iterable (synchronously or from an async function); iterable events are written with `writeAsync` backpressure, and cancellation/abort calls the iterator's `return()`. For a reusable route, return a fresh iterable from a producer function per request. `write()` and `comment()` enqueue immediately and return a boolean; `writeAsync()` and `commentAsync()` return `Promise<boolean>` and wait for the consumer to drain when the stream is backpressured, resolving `false` if the stream closes or aborts while waiting (and formatting failures resolve `false` without closing the stream). Use the async variants in long-running async producers so a slow client cannot grow the queue without bound; sync writes keep their existing non-blocking behavior. Multi-line data (LF, CRLF, or CR) is split into separate `data:` lines; line breaks and NUL bytes in `event`/`id` are sanitized so payloads cannot inject fields or extra events. `heartbeatMs` sends an idle `: heartbeat` comment frame (default off; writes reset the idle timer; heartbeats are skipped and rescheduled while the consumer is behind), and cleanup runs exactly once on disconnect, abort, write failure, or `close()`. Returning from the producer closes the stream; a synchronous throw or an async producer/source failure before its first event/output (including write-then-throw in the same continuation, and regardless of an initial `retry` frame) goes to `onError` instead of opening an event stream, while an abort before the response is committed returns `499`; after output has committed the response, a later producer failure closes the stream cleanly without `onError`. SSE responses are sent immediately and `compress()` leaves them untouched. Register auth middleware before the route as usual so unauthorized requests are rejected before the producer runs.

`serveStatic({ root, prefix?, ... })` (also callable as `serveStatic(root, options?)`) is a middleware/handler for `GET`/`HEAD` over `Bun.file()`. It serves exact bytes with `Content-Type`/`Content-Length`/`Content-Range`, `ETag` + `If-None-Match` (`304`), single `Range` requests (`206`/`416`), `Accept-Ranges`, `Last-Modified`, and `Cache-Control` (`cacheControl`, `maxAge`, `immutable`; default `public, max-age=0, must-revalidate`). Paths are decoded segment by segment with strict root containment: traversal, encoded slashes/backslashes, absolute paths, null bytes, and symlinks resolving outside `root` are rejected with `400`/`404` without leaking filesystem paths; directories never list (optional `index` defaults to `index.html`). Missing files fall through to `next()` by default (`fallthrough: false` for a direct `404`), and `dotfiles` defaults to `"ignore"`. A read failure after metadata resolution goes to `onError`, not a partial `200`. Resolved metadata and response headers are cached per file; warm hits validate fresh size/mtime plus stat identity (device/inode/ctime) and ancestor directory identities without spawning `realpath` per request, while cold/miss/mismatch resolves OS realpath and re-checks containment, so edits, deletions, directory swaps, and symlink retargets are observed; static `cacheControl`/`headers` options are prebuilt, while function resolvers run per request.

`proxy(target, init?)` and `proxy(ctx, target, options?)` forward a request to an upstream URL with Bun/Web `fetch` and return a `Response` that streams the upstream body (request bodies are streamed too, never buffered). `proxyMiddleware({ target, prefix?, methods?, fallthrough?, ... })` is the path-prefix variant: `/api/users?x=1` with `prefix: "/api"` maps to `<target>/users?x=1`, non-matching paths call `next(ctx)` (or return `404` with `fallthrough: false`), and `target` may be a URL or a per-request resolver. Method, body, status/statusText, and end-to-end headers are forwarded; `Host` is never copied from the inbound request (fetch sets it from the target), and hop-by-hop headers (`Connection`, `Keep-Alive`, `Proxy-*`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`) plus any headers nominated by `Connection` are stripped on both request and response (RFC 9110). Multiple `Set-Cookie` headers are preserved. Upstream compression is avoided by default (`acceptEncoding: "identity"`) because Bun's fetch decodes compressed bodies while leaving `Content-Encoding` behind; any compressed upstream response still has stale `Content-Encoding`/`Content-Length`/digest headers removed so clients receive a consistent body. Inbound `Forwarded` and `X-Forwarded-For/Host/Proto` headers are stripped and never trusted by default; set `forwarded: { for, host, proto }` explicitly, or `forwarded: true` to derive them from `ctx.clientIp` (register `clientIp({ trustProxy })` first) and the request URL. With the low-level `proxy(target, init?)` helper, only headers you pass (or `init.request`) are sent — auth cookies and `Authorization` must be forwarded explicitly; `proxy(ctx, ...)` and `proxyMiddleware()` forward `ctx.req` headers including cookies/auth by default, so strip them with `headers: { cookie: null, authorization: null }` when they must not reach the upstream. Timeout (`timeoutMs`, headers phase) maps to `504` and upstream/network failures map to `502` (both configurable via `timeoutStatus`/`errorStatus` or `onTimeout`/`onError`); aborts compose with `ctx.signal`/`req.signal`/`init.signal` and cancel the upstream fetch (`499` by default, `abortStatus` configurable). Redirects default to `redirect: "manual"` so `3xx` responses pass through; `redirect: "follow"` opts into following, and with `allowlist` every redirect hop's resolved URL is validated (a disallowed redirect returns `403`). Cross-origin redirect hops strip `Authorization`, `Proxy-Authorization`, and `Cookie` before following, and inbound `Forwarded`/`X-Forwarded-*` headers are never trusted unless explicitly configured. Use `allowlist` (exact http(s) origins, `RegExp` over `url.href`, or predicates) and/or `buildUrl` to prevent open-proxy/SSRF misuse; a disallowed target returns `403` without contacting it.

`staticDir(dir, options?)` (imported from `mushiki/static-dir`) returns Bun's native directory route value `{ dir, statCache? }` for `app.get("/assets/*", staticDir("./public"))`. The route path must end in `/*`. With no middleware the value is passed to `Bun.serve()` untouched, so Bun's router serves it with no per-request JavaScript: kernel-level containment (`openat2(RESOLVE_IN_ROOT)` on Linux), weak `ETag`/`Last-Modified` with conditional `304`, single `Range`/`206`/`416`, `index.html`, trailing-slash `301` redirects, and `404` for missing or non-canonical paths. `statCache: false` disables Bun's per-path `Last-Modified` cache (~20 KB per route). Native directory routes have no custom headers, `Cache-Control`, dotfile filtering, fallthrough, or custom 404 hook — they serve dotfiles and return Bun's own `404` directly; use `serveStatic()` when you need any of those, or when serving from a route that is not a `/*` wildcard. Attaching middleware to a `staticDir()` route still works by wrapping the route in a JS implementation with the same canonical-path/ETag/Range/index/redirect behavior (it rejects escaping symlinks instead of clamping them); `app.request()` uses that same in-process fallback (wire-only headers such as `Date` are absent there). The fallback caches validated file/directory metadata and response headers per route; warm requests re-check size/mtime, stat identity, and ancestor directory identities without a per-request `realpath` spawn, falling back to OS realpath on cold/miss/mismatch so edits, deletions, directory conversions, and symlink retargets are observed. The JS fallback (and its filesystem helpers) is tree-shaken out of bundles that never import `staticDir()`/`mushiki/static-dir`; in such a bundle, a raw `{ dir }` route object still passes through to Bun's native router with zero middleware, but middleware/finalizers/`app.request()` throw a clear error because no JS fallback was bundled.

`createOverloadGuard({ maxConcurrent, maxQueue?, queueTimeoutMs?, retryAfterSeconds?, skip?, countStreaming? })` returns `{ middleware, stats() }`. At most `maxConcurrent` guarded requests run; excess requests wait FIFO up to `maxQueue` (default `0`), then get `503` with `Retry-After` and `Cache-Control: no-store`. Waiters time out after `queueTimeoutMs` (`503`) and are removed immediately when the request aborts (`499`), freeing queue slots. `stats()` returns `{ active, queued, shed }` snapshots. By default a slot is released when the handler returns its `Response`; set `countStreaming: true` to hold it until the response body ends or is cancelled. For health checks, either scope the guard to your API paths (`app.use("/api", guard.middleware)`) or pass `skip` (e.g. matching `/health`) so readiness/liveness stay reachable under load; keep health readiness independent of overload shedding to avoid load-balancer cascades. Recommended order: health bypass → `clientIp()` → `rateLimit()` → overload guard → auth/body.

Authentication, authorization, sessions, and similar policies remain independent middleware.

The framework provides composition.

The ecosystem provides policies.

### Adding a middleware subpath

Scaffold a new public middleware subpath with:

```sh
bun run new:middleware <name> --dry-run
bun run new:middleware <name>
```

`<name>` is lowercase kebab-case. The generator creates
`middleware/<name>.ts` and `middleware/<name>.test.ts` and updates
`scripts/manifest.ts`, `package.json#exports`, and the `scripts/size.ts` budget
without overwriting existing files (the root `index.ts` stays core-only; the
new middleware is exposed through its subpath). Then finish
the checklist printed by the command: document the subpath in this README,
add type tests under `test-d/` (and `test-d/tsconfig.json`) when public types
change, add a bench scenario for hot-path middleware, and run
`bun run verify:coverage`. `scripts/pack-check.ts` and `scripts/size.ts`
derive their subpath lists from `scripts/manifest.ts`; see
[`docs/publishing.md`](docs/publishing.md#adding-a-middleware-subpath) for
the full workflow.

---

# What Mushiki Is Not

Mushiki is not:

* an HTTP server
* a replacement for `Bun.serve()`
* an Express compatibility layer
* a Node.js compatibility framework
* a custom `Request` abstraction
* a custom `Response` abstraction
* an ORM
* a dependency injection container
* an all-in-one application platform

Mushiki is deliberately small.

---

# Design Principles

### Bun is the server

`Bun.serve()` owns the actual HTTP server.

### Bun is the router

Use Bun's native `routes` whenever possible.

### Web APIs are the primitives

`Request`, `Response`, `Headers`, `URL`, and streams remain standard APIs.

### Middleware is composition

Middleware should be ordinary functions.

### Plugins modify the definition

Plugins operate on the application rather than becoming another request-time abstraction.

### Transform once

`toBun()` transforms the application definition before serving.

### Don't reinvent Bun

Mushiki should add application ergonomics, not duplicate runtime capabilities.

### Keep the hot path boring

The ideal runtime path is approximately:

```text
Request
   │
   ▼
Bun native route matching
   │
   ▼
compiled middleware
   │
   ▼
handler
   │
   ▼
Response
```

---

# Complete Example

```ts
import { createApp, type Middleware } from "mushiki"

const app = createApp()

const logger: Middleware = async (ctx, next) => {
  const start = performance.now()

  const response = await next(ctx)

  console.log(
    ctx.req.method,
    ctx.req.url,
    response.status,
    `${performance.now() - start}ms`,
  )

  return response
}

const auth: Middleware = async (ctx, next) => {
  if (!ctx.req.headers.has("authorization")) {
    return new Response("Unauthorized", {
      status: 401,
    })
  }

  return next(ctx)
}

app.use(logger)

app.get("/", () =>
  Response.json({
    hello: "world",
  }),
)

app.use("/api", auth)

app.get("/api/users/:id", ({ params }) =>
  Response.json({
    id: params.id,
  }),
)

app.get("/assets/*", ({ req }) => {
  return new Response("static asset")
})

Bun.serve({
  port: 3000,
  ...app.toBun(),
})
```

---

# The Entire Idea

```text
        Express/Hono-like API
                 │
                 ▼
            Mushiki App
                 │
              toBun()
                 │
                 ▼
          Bun native routes
                 │
                 ▼
             Bun.serve()
```

**Mushiki defines.**

**Mushiki transforms.**

**Bun serves.**
