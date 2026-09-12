# Seiro

A tiny meta-framework for Bun.

Seiro provides an Express/Hono-like API for defining routes and middleware, then transforms the application into native `Bun.serve()` configuration.

> **Seiro doesn't replace Bun. It generates the application layer that Bun runs.**

```ts
import { createApp } from "seiro"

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

## Philosophy

Bun already provides a fast HTTP server and a native router.

Seiro does not try to replace them.

Instead, Seiro provides a small application-definition layer and transforms it into something `Bun.serve()` already understands.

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

Seiro is intentionally a **meta-framework**, rather than another HTTP runtime.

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
Seiro Application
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

`all()` registers a handler for every HTTP method (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`).

Handlers receive a small context:

```ts
type Context<State = {}> = {
  req: Request
  params: Record<string, string>
  state: State
  server: Bun.Server<any>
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

Seiro uses the standard Web `Request` and `Response` objects.

---

# Bun's Router First

Seiro intentionally relies on Bun's native [`Bun.serve()`](https://bun.com/reference/bun/serve) `routes` capability.

Seiro should not implement another router when Bun already has one.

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

Seiro's job is to prepare the handlers and configuration.

> **If Bun can do it, Seiro should use Bun.**

Route handlers can also be Bun-native static values (`Response`, `Bun.file()`, HTML bundles). With no middleware they pass through untouched (zero-copy / HMR); with middleware, `Response`/`BunFile` are wrapped so the chain still runs:

```ts
app.get("/logo.png", Bun.file("./logo.png"))
app.get("/about", new Response("static"))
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

Middleware share a single per-request context. Call `next(ctx)` to continue (or `next()` — the same context is forwarded). Middleware can read and write `ctx.state`:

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

Seiro resolves the middleware relationships when `toBun()` is called.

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

The important property is that Seiro does not need to interpret a generic middleware array on every request.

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
app.use(logger)
app.use(cors)
```

Path-scoped middleware:

```ts
app.use("/api", auth)
```

A typical application:

```ts
app.use(logger)
app.use(cors)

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

Global and path-scoped middleware run first (outermost); route-level middleware run inside them, just before the handler.

Seiro's middleware API is deliberately small.

---

# Plugins

Seiro keeps plugins separate from middleware.

Middleware operates on requests:

```text
Request → Response
```

A plugin operates on the application definition:

```text
App → App
```

A minimal plugin can therefore look like:

```ts
type Plugin = (app: App) => void
```

For example:

```ts
const health = (): Plugin => app => {
  app.get("/health", () =>
    Response.json({
      status: "ok",
    }),
  )
}

app.plugin(health())
```

Plugins are intended for application-level extensions that need to inspect or modify the application definition.

Most request-time concerns should simply be middleware.

---

# `toBun()`

`toBun()` is the boundary between Seiro and Bun.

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
              Seiro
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

The transformation happens during application setup.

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

* `onStart(hook)` — `(server: Bun.Server) => void | Promise<void>`, called after the server is up.
* `onShutdown(hook)` — `() => void | Promise<void>`, called in order on `SIGINT`/`SIGTERM` before the server stops.
* `start(options)` — returns the running `Bun.Server`; `SIGINT`/`SIGTERM` run shutdown hooks and stop the server (no forced `process.exit`). Pass `handleSignals: false` to manage signals yourself.
* `websocket(handler)` / `ws(handler)` — registers `Bun.serve`'s `websocket` handler; `idleTimeout` and other server options pass through `start()`.

The `health()` middleware turns the readiness signal into an endpoint:

```ts
app.use(health()) // GET /healthz → 200 while up, 503 while shutting down
```

---

# Errors

A thrown error inside a handler or middleware is caught and routed to Seiro's error handler with the request context. The default returns a JSON `500` (`Internal server error` in production, message+stack otherwise):

```ts
app.onError((error, ctx) =>
  Response.json(
    { message: (error as Error).message, path: ctx?.req.url },
    { status: 503 },
  ),
)
```

---

# Not Found

Unmatched routes return Bun's default `404`.

Customize the fallback with `notFound()`:

```ts
app.notFound(() =>
  Response.json({ error: "Nothing here" }, { status: 404 }),
)
```

The fallback runs through global (unscoped) middleware, so logging and CORS still apply to 404s.

---

# Web Platform Primitives

Seiro deliberately uses standard Web APIs.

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
return Response.redirect("/")
```

### Headers

```ts
return new Response("Hello", {
  headers: {
    "content-type": "text/plain",
  },
})
```

There is no Seiro-specific `Request` or `Response`.

---

# Bun-Native

Seiro is designed specifically around Bun.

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

Seiro does not try to recreate these capabilities behind another abstraction.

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

Seiro's purpose is not to make Bun look like another runtime.

It is to make Bun pleasant to build applications with.

---

# Common Middleware

Seiro's core stays small, but a set of policies ship with the package:

```ts
import { createApp, cors, helmet, logger, body } from "seiro"

app.use(helmet())
app.use(cors())
app.use(logger())
app.use(body())
```

`cors()` supports `origin` (string, `RegExp`, array, `true` to reflect, or a function), `methods`, `allowedHeaders`, `exposedHeaders`, `credentials`, and `maxAge`. Preflight (`OPTIONS`) requests are short-circuited with a `204`.

`helmet()` sets security headers like `Content-Security-Policy`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and `Strict-Transport-Security`, with options to tweak or disable each one.

`logger()` writes one JSON line per request (method, path, status, duration, request ID) and adds a `x-request-id` header to the response.

`body()` parses JSON, URL-encoded, and text bodies into `state.body`, enforcing a size limit (`413` past it, `400` on invalid JSON).

Every route path also gets automatic `HEAD` and `OPTIONS` handlers:

* `HEAD` mirrors the `GET` handler (body stripped by Bun) when no explicit `HEAD` is registered.
* `OPTIONS` runs the same middleware chain, otherwise returning `404` — so preflight requests pass through middleware like `cors()`.

More policies ship alongside:

| Middleware     | What it does                                                             |
| -------------- | ------------------------------------------------------------------------ |
| `health()`     | `/healthz` readiness endpoint, `503` while the app is shutting down      |
| `validate()`   | Standard Schema (V1) validation of `body`/`query` into `state.body`      |
| `authenticate` | `verify(token, req)` → user, `401` when missing/invalid                  |
| `authorize`    | role checks against the authenticated user, `401`/`403`                  |
| `cookie()`     | parses the `Cookie` header into `state.cookies`                          |
| `setCookie()`  | helper to append a `Set-Cookie` header to a `Response`                   |
| `compress()`   | gzip-compresses compressible responses past a threshold (`Vary` handled) |
| `rateLimit()`  | in-memory (or pluggable-store) fixed-window limiter, `429` on excess     |
| `timeout()`    | aborts slow chains with `408` and exposes an `AbortSignal` on state      |

Authentication, authorization, sessions, and similar policies remain independent middleware.

The framework provides composition.

The ecosystem provides policies.

---

# What Seiro Is Not

Seiro is not:

* an HTTP server
* a replacement for `Bun.serve()`
* an Express compatibility layer
* a Node.js compatibility framework
* a custom `Request` abstraction
* a custom `Response` abstraction
* an ORM
* a dependency injection container
* an all-in-one application platform

Seiro is deliberately small.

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

Seiro should add application ergonomics, not duplicate runtime capabilities.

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
import { createApp, type Middleware } from "seiro"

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
            Seiro App
                 │
              toBun()
                 │
                 ▼
          Bun native routes
                 │
                 ▼
             Bun.serve()
```

**Seiro defines.**

**Seiro transforms.**

**Bun serves.**
