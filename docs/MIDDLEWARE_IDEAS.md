> Historical design brainstorm (originally drafted under the working names "deeHono"/"Funa"/"Guard"). This file records early ideas and comparisons, not current Mushiki API documentation; see `README.md` and `docs/middleware-status.md` for implemented behavior and intentional exclusions. Some ideas here (for example Fastify-style plugin encapsulation or runtime JSON Schema validation) are deliberately not adopted.

In realistic development, the things that are "absolutely necessary" are the foundation that every framework needs to build an application capable of surviving production.  
Here, we list representative middleware/plugins from **Hono**, **Express**, and **Fastify**, grouped by required feature.

---

## Plugins and middleware essential for realistic development

### 1. Logging
- **Hono** : `hono/logger` (built-in)
- **Express** : `morgan`
- **Fastify** : `pino` (built in by default) / override with `@fastify/logger` if preferred

### 2. CORS
- **Hono** : `hono/cors`
- **Express** : `cors`
- **Fastify** : `@fastify/cors`

### 3. Security headers (Helmet family)
- **Hono** : `hono/secure-headers`
- **Express** : `helmet`
- **Fastify** : `@fastify/helmet`

### 4. Request body parsing
- **Hono** : `hono/body-parser` or built-in `c.req.json()`, etc.
- **Express** : `express.json()`, `express.urlencoded({ extended: true })` (built-in)
- **Fastify** : built-in (extensible via `fastify.addContentTypeParser`), files via `@fastify/multipart`

### 5. Rate limiting
- **Hono** : `hono/rate-limiter` (also on Cloudflare Workers, etc.)
- **Express** : `express-rate-limit`
- **Fastify** : `@fastify/rate-limit`

### 6. Compression
- **Hono** : `hono/compress`
- **Express** : `compression`
- **Fastify** : `@fastify/compress`

### 7. Authentication (JWT / sessions / cookies)
- **Hono** : `hono/jwt` / cookie handling via `hono/cookie`
- **Express** : `jsonwebtoken` + `cookie-parser`, sessions via `express-session`
- **Fastify** : `@fastify/jwt`, `@fastify/cookie`, sessions via `@fastify/secure-session` or `@fastify/session`

### 8. Input validation
- **Hono** : `hono/validator` (built-in, integrable with Zod, etc.)
- **Express** : `express-validator`, or `zod` + custom middleware
- **Fastify** : route schemas (JSON Schema) are standard. Additionally `@fastify/type-provider-zod`, etc.

### 9. Error handling
- **Hono** : `app.onError` (built-in)
- **Express** : write your own error-handling middleware (`express-async-errors` is practically mandatory for catching async errors)
- **Fastify** : `setErrorHandler` (built-in)

### 10. Static file serving (development and small-scale production)
- **Hono** : `hono/serve-static`
- **Express** : `express.static` (built-in)
- **Fastify** : `@fastify/static`

These are the "you'll be in trouble in production without them" level of things.

---

## Not required, but impressive and inspiring

### Surprising things about Hono
- **`hono/jsx` / `hono/jsx-renderer`**  
  A lightweight template engine that can SSR JSX without React. Very high performance and runs at the edge.
- **`hono/client` (RPC client)**  
  Share server type definitions with the client and make API calls in a type-safe way. A tRPC-like developer experience achieved with unbelievable lightness.
- **`hono/timeout`**  
  Timeout control is concise to write in edge environments. A surprisingly good match for handling short-lived requests.
- **`hono/cache`**  
  A very simple cache control middleware. Easy to integrate with CDNs; the approach is edge-native.
- **Amazing bundle size and multi-runtime support**  
  Not middleware, but the design that runs anywhere — Deno, Bun, Cloudflare Workers, AWS Lambda, etc. — in under 30KB is impressive.

### Surprising things about Express
- **`express-async-errors`**  
  Automatically catches errors from async routes and enables unified handling. One line of code changes the world. It's close to mandatory, but since it still works without it (though tedious) by writing try-catch, it goes here.
- **`express-status-monitor`**  
  Visualizes real-time server status (CPU, memory, response time, request count, etc.) at `/status`. Raises the developer experience a notch.
- **`connect-flash`**  
  Makes it elegant to show temporary messages after redirects. Old, but still shines for simple post-form-submission UX.
- **`morgan`'s custom format flexibility**  
  Small, but being able to output logs this finely during development and debugging is appreciated. You feel the `express` spirit of "assemble what you need yourself."

### Surprising things about Fastify
- **Schema-based automatic serialization/validation**  
  Just write JSON Schema on a route, and request validation and fast response serialization are automated. I'm impressed by the worldview where productivity and performance coexist.
- **`@fastify/swagger` + `@fastify/swagger-ui`**  
  OpenAPI documentation is auto-generated from schema definitions, and Swagger UI is immediately available at `/documentation`. When integration is this deep, the habit of writing docs comes naturally.
- **`@fastify/reply-from`**  
  Proxy functionality. Build backends-for-frontends (BFF) and API gateways at reliable speeds.
- **Plugin encapsulation and scoping**  
  Not a feature itself, but the design philosophy of injecting an independent context per plugin and combining features without affecting each other. The resistance to breakdown in large-scale development is impressive.
- **`fastify-now` (community)**  
  Enables file-based routing. You get a Next.js-like developer experience on Fastify, and code becomes dramatically easier to read.

---

Every framework has evolved a design that "doesn't get into trouble in real combat," so you can develop happily as long as you cover the minimum configuration. In particular, Hono's edge-focused design, Fastify's schema-driven approach, and Express's enormous ecosystem each have their own unique appeal.

---

Must-haves (things you should almost always include in realistic/production-oriented development)

Express
helmet**  
  Sets security-related headers all at once. Publishing without this is almost unthinkable.
cors**  
  Mandatory when the frontend is on a different domain. Configure it properly.
express.json() / express.urlencoded()** (built-in)  
  Body parsing. Always set a limit.
express-rate-limit**  
  Nearly mandatory for public APIs. DoS and brute-force protection.
morgan* or *pino + pino-http**  
  Request logging. Structured logging is recommended in production.
compression**  
  Response compression. Saves bandwidth and improves perceived speed.
custom error-handling middleware** (place last)  
  Unified error responses and logging.

Fastify
@fastify/cors**
@fastify/helmet**
@fastify/rate-limit**
built-in logger (Pino)**  
  High performance by default. Configuring it for production is enough.
@fastify/sensible**  
  Comes with sane HTTP errors and utilities. Almost mandatory class.
JSON Schema validation** (Fastify core feature)  
  There's a strong culture of writing request/response schemas. Leveraging this is realistic.

Hono
cors** (built-in)
logger** (built-in)
jwt / bearerAuth / basicAuth** (built-in)  
  These cover the basics of authentication in many cases.
compress** (built-in)
requestId** (built-in)  
  The foundation of tracing.
@hono/zod-validator** (or Valibot, etc.)  
  Type-safe validation. Almost mandatory in realistic development.
hono-rate-limiter** (or equivalent)  
  Rate limiting.

In common, "security (headers, CORS, rate limiting)," "logging," "body/validation," and "error handling" are the minimum bar.

Not required, but things I was impressed and inspired by using

Express
passport** (especially the flexibility of strategies)  
  I'm impressed by how cleanly OAuth and complex auth flows can be separated.
multer**  
  File upload handling is straightforward, and it feels reliable even after years of use.
express-zod-api** and similar type-safe wrappers  
  The attempt to force types and OpenAPI onto Express is interesting (though it gets heavy).

Fastify
@fastify/swagger + @fastify/swagger-ui** (or Scalar)  
  The experience of auto-generating OpenAPI from route schemas feels really good. You feel the benefits of schema-driven development to the fullest.
@fastify/autoload**  
  The mechanism to auto-load plugins and routes from the directory structure is refined. It stays clean even at large scale.
Plugin encapsulation (scope)**  
  The core design philosophy. I'm very impressed that middleware doesn't leak globally.

Hono
hono/client (type-safe RPC)**  
  The experience where client types emerge almost automatically from server route definitions is shocking. Types connect without writing OpenAPI.
@hono/zod-validator + Zod combination**  
  The flow where validation results enter the Context with types is extremely natural and beautiful.
Lightweight built-in middleware and Web Standards compliance**  
  Impressive that everything needed to run at the edge is included, with few dependencies.
JSX support (server-side)**  
  The ability to write full-stack-style code lightly.

Overall impression
Express wins on "richness of ecosystem," but you have to assemble the required middleware yourself.
Fastify excels at "schema and plugin design," and the OpenAPI area is especially impressive.
Hono stands out in "types and lightness," and zod-validator and the RPC client especially resonate.

In realistic development, I recommend first solidifying the must-have list above, then adding the impressive extras.

--- 

Assuming TypeScript and Node.js server-side development, I believe the following per-layer middleware/plugin selection is indispensable in realistic development for a configuration that can withstand robust production operation.

## 1. "Absolutely indispensable" required layers for production development

| Feature (purpose) | Hono | Fastify | Express |
| --- | --- | --- | --- |
| **Validation / type inference** | `@hono/zod-validator` | `fastify-type-provider-zod` | `zod-express-middleware` |
| **Security / CORS** | `hono/cors`<br>

<br>`hono/secure-headers` | `@fastify/cors`<br>

<br>`@fastify/helmet` | `cors`<br>

<br>`helmet` |
| **Structured logging** | `hono-pino` | (use built-in Pino) | `pino-http` |
| **Rate limiting** | `hono-rate-limiter` | `@fastify/rate-limit` | `express-rate-limit` |
| **Automatic API spec generation** | `@hono/zod-openapi` | `@fastify/swagger` | `swagger-ui-express` |

* **Validation / type inference:** Never trust external input; rejecting it with schema definitions (Zod, etc.) is mandatory. At the same time, choosing an ecosystem where that is directly inferred as TypeScript types dramatically improves development efficiency and safety.
* **Structured logging:** In production troubleshooting, JSON-formatted structured logs (Pino, etc.) are mandatory. That Fastify ships an extremely fast Pino in the framework itself is a major advantage in backend development.
* **Automatic API spec generation:** There are cases where it isn't required, but to prevent misalignment in interface understanding with the frontend (or external collaborating teams), a mechanism to auto-generate OpenAPI specs from code implementation (validation schemas) should be incorporated as a standard in modern development.

---

## 2. Not required, but impressive and inspiring plugins / approaches

These are things that "work even without them," but that I felt dramatically elevate architectural beauty and developer experience (DX).

* **Hono: RPC feature (`hono/client` or `hc`)**
A feature that brings routing and response type information defined on the backend straight to the frontend. The experience of achieving end-to-end type-safe communication in a few lines without introducing huge toolsets like GraphQL or tRPC is truly excellent.
* **Hono: `hono/jsx**`
A built-in feature that renders JSX directly on the server without depending on huge frontend libraries like React. Combined with HTMX and the like, it can provide a rich UI without building a complex SPA (Single Page Application). I was impressed by how it achieves a simple, robust architecture that feels like "lateral thinking with seasoned technology" while having modern DX.
* **Fastify: `@fastify/autoload**`
An official plugin that maps the directory structure directly to route and plugin registration. In server-side development that tends to grow large, I'm impressed by the smart philosophy of preventing route file bloat and cleanly splitting and auto-loading modules.
* **Fastify: `fastify-type-provider-zod**`
More than just validation middleware, this mechanism injects Zod schemas directly into Fastify's core type system (Type Provider). Everything from request Body and Query to response types is fully inferred, greatly reducing cognitive load during development.

---

That's a good separation. It'll be a list where the three distinct design philosophies show through, so organize it by feature and include implementation differences per framework.

## Absolutely required things (production accidents happen without these)

- **CORS** — cors (Express) / @fastify/cors / hono/cors (built into Hono's core). A breeding ground for misconfiguration, but at minimum never set origin to a wildcard.
- **Security headers** — helmet / @fastify/helmet / hono/secure-headers. CSP, HSTS, etc. Always poked at in security audits.
- **Structured logging** — morgan/pino-http (Express) / hono/logger+pino. Fastify ships a pino-based logger by default, which sets it apart from the two add-ons. Logs that aren't JSON-structured are practically useless in production incident response.
- **Validation** — Express: manual zod or express-validator. Hono: @hono/zod-validator. Fastify alone is not middleware but a core feature, designed so you declare JSON Schema per route — this is where the philosophical difference between "add-on" and "core feature" shows most.
- **Error handling** — In the current default Express 5, exceptions thrown in async middleware or routes are automatically passed to error-handling middleware. Fastify: setErrorHandler. Hono: app.onError(). The once-mandatory express-async-errors is no longer needed unless you're touching legacy v4 assets.
- **Rate limiting** — express-rate-limit / @fastify/rate-limit / third-party or custom implementation. For multi-instance operation, a Redis store is mandatory (in-memory stores aren't shared across instances and are meaningless).
- **Compression** — compression / @fastify/compress / hono/compress. However, if the CDN/reverse-proxy layer already covers it, the app layer is often unnecessary; don't add it reflexively.
- **Auth/JWT** — passport (Express) / @fastify/jwt / hono/jwt (also built into Hono).
- **Multipart/upload** — multer / @fastify/multipart. For Hono, `c.req.parseBody()` is in the core and handles even multipart/form-data, so no separate package is needed in the first place.
- **Health check & graceful shutdown** — Mandatory for K8s/ECS operation. terminus, etc. Trying to add it later means redoing the entire lifecycle design.
- **Request ID/correlation ID** — AsyncLocalStorage-based. It's the starting point of distributed tracing, so it's the kind of thing to bake in from the start.

## Not required, but impressive designs

- **Fastify's encapsulated context** — With avvio-based plugin registration, decorators and hooks propagate only parent→child by default and never leak child→parent. Scopes are isolated unless you explicitly opt in with fastify-plugin. The philosophy of "isolated by default, sharing is explicit" is close to DI container scope management, preventing middleware side-effect contamination structurally.
- **Fastify's schema-driven serialization** — Reuse the same JSON Schema not only for validation but also for response speedup via fast-json-stringify. A single declaration serves three roles — validation, serialization, and OpenAPI documentation — and is compile-time optimized; that design is sound.
- **Hono's RPC client (hc)** — Generates a fully type-safe client from router definitions using only TypeScript types. No code generation or OpenAPI spec needed. It works precisely because it rides completely on Web-standard Request/Response.
- **Hono's runtime-independent design** — Runs unmodified on any runtime that speaks the Fetch API: Node.js, Bun, Deno, Cloudflare Workers, AWS Lambda, Vercel, Netlify, Fastly Compute, and more. The structure that achieves both middleware composability and runtime abstraction at once is frankly impressive.
- **Standard Schema** — A TypeScript spec of only about 60 lines jointly designed by the authors of Zod/Valibot/ArkType, which tRPC, TanStack Form, TanStack Router, and others are starting to support. It turned validation libraries into framework-agnostic, swappable parts — as a design, not of individual middleware but of an "abstraction contract for the whole ecosystem," it's the most sound.

Honestly, of these two, only the latter affects design decisions. The former is filling in known checkboxes and doesn't directly connect to Funa's decisions.

Let me raise one point I'm curious about. If Guard-phase input conforms to Standard Schema, you avoid forcing a dependency on Zod. Furthermore, if Guard's output types can be reused on the serialization side just like Fastify, the soundness of "compiling validation and response shaping from the same declaration" can be imported into Funa as well. Has this already been considered? Or is the current Guard still just imagined as "merely typed middleware"?

---

Putting it in fairly practical terms, **just "having middleware" is nowhere near enough**. If deeHono is to stand as a usable framework, it should first provide the minimum extension points for assembling an application.

## 1. Absolutely necessary for realistic development

### Middleware

| Feature                      |   Necessity | Reason                                 |
| ---------------------------- | ----: | ---------------------------------- |
| **CORS**                     | ★★★★★ | Almost mandatory if the API is called from a browser                 |
| **Logger / Request logging** | ★★★★★ | Hard to operate in production without being able to trace requests                |
| **Request ID**               | ★★★★★ | Foundation for logs, tracing, and incident investigation                    |
| **Error handling**           | ★★★★★ | Unified exceptions → HTTP response                |
| **Authentication**           | ★★★★★ | Bearer/JWT/API Key, etc.                |
| **Authorization**            | ★★★★★ | role/permission, etc.                   |
| **Body parsing**             | ★★★★★ | JSON / form / text, etc.                |
| **Cookie**                   | ★★★★☆ | Sessions, auth, CSRF, etc.                     |
| **Compression**              | ★★★★☆ | gzip/br, etc.                           |
| **Security headers**         | ★★★★☆ | CSP, HSTS, X-Content-Type-Options, etc. |
| **Rate limiting**            | ★★★★☆ | Almost mandatory for public APIs                        |
| **Timeout**                  | ★★★★☆ | Protect the server from hung handlers              |
| **Request size limit**       | ★★★★☆ | Important as a DoS countermeasure                         |
| **Method override**          | ★★☆☆☆ | Useful for REST/HTML forms, but not mandatory        |

What's important here is that **you don't need to make all of these into a "huge middleware framework."**

With deeHono's design,

```ts
app.use(cors())
app.use(logger())
app.use(requestId())
app.use(auth())
app.use(rateLimit())
```

If composition like that is possible, it's enough.

---

# 2. Things absolutely wanted as plugins

Slightly different from middleware: **a mechanism to extend application functionality**.

### Most important

#### ① Global error handler

```ts
app.onError((error, c) => {
  ...
})
```

This is almost mandatory.

Especially important is being able to consistently control:

```text
throw Error
      ↓
framework
      ↓
HTTP response
```

---

#### ② 404 handler

```ts
app.notFound((c) => ...)
```

This is also subtle but necessary.

---

#### ③ Lifecycle hooks

At minimum, we want:

```text
startup
shutdown
```

Needed when handling DB connections, Redis, queues, telemetry, etc.

Ideally:

```ts
app.onStart(...)
app.onStop(...)
```

That level is fine.

---

#### ④ Context extension

This is quite important in deeHono.

For example,

```ts
app.use(auth())

app.get("/me", (c) => {
  const user = c.get("user")
})
```

like that,

```text
Request
  ↓
Context
  ├── user
  ├── requestId
  ├── logger
  ├── db
  └── ...
```

That kind of extension.

However, it's better **not to make it a huge DI container**.

---

#### ⑤ Middleware scope

This is also quite important.

The three levels:

```ts
app.use(...)
router.use(...)
route.use(...)
```

In particular, being able to naturally do:

```ts
app.use(auth())

api.use(rateLimit())

admin.use(adminAuth())
```

---

#### ⑥ Plugin composition

For example, not only:

```ts
app.use(auth())
app.use(cors())
app.use(observability())
```

but also:

```ts
app.use(apiPlugin())
```

where a plugin can register multiple middleware/routes/hooks internally.

With this, you can package things wholesale such as:

```text
authentication
observability
database
OpenAPI
```

---

# 3. From the perspective of Express / Fastify / Hono, "this is genuinely wanted in practice"

This is a slightly higher layer.

### Validation

**Nearly mandatory.**

```ts
app.post("/users", {
  body: UserSchema
}, handler)
```

Or

```ts
app.post("/users", validate(UserSchema), handler)
```

.

However, deeHono itself doesn't need to strongly depend on Zod, etc.

Providing only an interface like:

```ts
type Validator<T> = ...
```

is clean.

---

### Content negotiation

Handling:

```text
Accept
Content-Type
```

If it's a JSON API only, importance drops, but as an HTTP framework it's a fairly solid feature.

---

### Static files

Not absolute for an API framework.

Still,

```ts
app.static("/assets", "./public")
```

is convenient enough.

---

### WebSocket

Quite important for a modern Bun-based setup.

Especially strong if it connects naturally to Bun.serve's WebSocket.

---

### SSE

This is **quite important in the LLM era**.

Being able to cleanly handle:

```ts
app.get("/stream", sse(...))
```

is quite practical.

---

### Streaming

Not just SSE, but treating:

```text
ReadableStream
AsyncIterable
Response
```

as first-class.

This fits very well with deeHono's philosophy.

---

# 4. Not required, but "impressive / inspiring"

This part is quite interesting.

## Fastify

### Plugin encapsulation

This is quite clever.

```text
app
 ├── plugin A
 │    ├── routes
 │    └── decorators
 │
 └── plugin B
      ├── routes
      └── decorators
```

That's **a scope per plugin**.

Far stronger than plain middleware.

If deeHono builds a plugin architecture, this is a research topic.

---

### Decorators

Fastify's:

```ts
fastify.decorate(...)
fastify.decorateRequest(...)
fastify.decorateReply(...)
```

are quite good.

However, in deeHono, leaning toward:

```ts
context
```

seems to fit TypeScript better.

---

### Lifecycle hooks

Fastify's:

```text
onRequest
preParsing
preValidation
preHandler
preSerialization
onSend
onResponse
onError
```

are amazing.

**However, deeHono doesn't need to imitate all of them.**

This is a classic "impressive but complexity explodes if implemented" feature.

For deeHono, it's better to keep the simple model:

```text
request
 ↓
middleware
 ↓
handler
 ↓
response
```

---

# 5. Things impressive about Hono

## Middleware ecosystem

Hono is strong here.

```ts
cors()
logger()
prettyJSON()
secureHeaders()
compress()
basicAuth()
bearerAuth()
jwt()
rateLimit()
```

That is the philosophy of:

> "Compose HTTP middleware as small parts"

deeHono should adopt quite a lot of this.

However, **there's no need to copy Hono's middleware API itself.**

---

## Context

Hono's Context is quite clever.

```ts
c.req
c.res
c.env
c.var
c.set()
c.get()
```

In particular, the flow of:

```ts
c.set("user", user)
```

→ in a downstream handler:

```ts
c.get("user")
```

is practical.

---

## RPC

Hono RPC is quite interesting.

```text
server route definition
        ↓
TypeScript type
        ↓
client
        ↓
fully typed API
```

That idea.

Not mandatory, but **as a TypeScript framework in the generative-AI era, it's quite attractive**.

---

# 6. Things impressive about Express

Express is old, but conversely:

> **An extremely simple extension model has survived for nearly 20 years**

That's amazing.

With only:

```ts
app.use(...)
router.use(...)
```

it built a huge ecosystem.

This is an important lesson for deeHono.

**It's better not to make the middleware API too clever.**

---

# 7. For deeHono, ultimately this level is enough

If it were me, I'd narrow the first finished form quite a bit.

```text
Application
│
├── Router
│
├── Middleware
│   ├── global
│   ├── router
│   └── route
│
├── Error Handler
├── 404 Handler
│
├── Lifecycle
│   ├── startup
│   └── shutdown
│
├── Context
│   ├── get
│   └── set
│
└── Plugin
```

And the standard middleware:

```text
cors
logger
request-id
secure-headers
compression
body-parser
cookie
auth
rate-limit
timeout
```

about that much.

Furthermore, as HTTP features, cover:

```text
WebSocket
SSE
Streaming
Static
```

---

# 8. Conversely, things you should "absolutely never include"

This is quite important.

They could kill deeHono's strengths.

### ❌ DI Container

Something like:

```ts
container.resolve(Database)
```

Not needed.

---

### ❌ Huge lifecycle system

Bringing in all of Fastify's hooks.

Also not needed.

---

### ❌ Middleware priority system

Something like:

```ts
use(foo, priority: 100)
```

Composition breaks.

---

### ❌ Magic middleware auto-registration

Something like scanning and registering:

```text
plugins/
  auth.ts
  logger.ts
```

automatically, or the like.

Hard to follow for both AI and humans.

---

### ❌ Framework-level ORM / DI / validation coupling

If you carry:

```text
deeHono
 ├── ORM
 ├── Validator
 ├── DI
 ├── Auth
 └── Config
```

all the way up, differentiation from Hono/Fastify disappears.

---

## Conclusion

What deeHono should aim for is, I think:

> **Express's simplicity + Hono's middleware composition + Fastify's plugin encapsulation, implemented close to Bun.serve primitives**

Especially important are these five:

**① Middleware scope**
**② Plugin composition**
**③ Context extension**
**④ Error/404/Lifecycle**
**⑤ Streaming/WebSocket/SSE**

And without bringing in Fastify's hook hell, **"make things middleware if middleware can express them well enough."**

With this design, even with Bun.serve's `routes` at the center, the application side can maintain a developer experience on the Express/Hono level.
