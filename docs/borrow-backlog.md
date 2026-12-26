# Framework borrow backlog

ROI-ranked ideas to borrow from Express, Hono, and Fastify while keeping
Mushiki Bun-native, zero-runtime-dependency, Standard Schema V1, and free of
`response.clone()` / `body.tee()` buffering. Fastify-style plugin encapsulation
is intentionally excluded (overkill for Mushiki's composition model).

| Rank | Candidate | Inspired by | ROI | Effort | Notes |
|---:|---|---|---|---|---|
| 1 | `withJsonSchema(schema, jsonSchema)` | Fastify single-schema model | Very high | S | **Implemented.** Attach JSON Schema metadata to any Standard Schema so `validate`, `validateRequest`, `validateResponse`, OpenAPI, and MCP stop repeating `jsonSchema` options. |
| 2 | `validateRequest({ params, query, headers, cookie, body, response })` | Hono `defineHandler`, Fastify route schemas | Very high | M | **Implemented.** One middleware composing existing `body()` cache + `validate()` + response metadata. Biggest route-authoring ergonomics gap. |
| 3 | `stream()` / `textStream()` async iterable overloads | Hono `stream`/`streamSSE`, Elysia generators | Very high | S-M | **Implemented.** Convert `AsyncIterable<string \| Uint8Array>` to pull-based `ReadableStream`; cancel/return iterator on abort; keep existing `ReadableStream` identity path. |
| 4 | MCP runtime endpoint (`mcpEndpoint` / `createMcpHandler`) | MCP Streamable HTTP | High | M-L | **Implemented** (`mushiki/mcp-endpoint`). Turn existing `generateMcpTools()` metadata into `initialize` / `tools/list` / `tools/call` over in-process dispatch; new subpath to protect `mcp` size. |
| 5 | OpenAPI docs UI plugin (`openApiDocs`) | Fastify Swagger UI, Scalar | High | S-M | **Implemented** (`mushiki/openapi-docs`). Serve `generateOpenApi()` JSON plus a tiny self-contained HTML shell (optional CDN UI); hide docs routes from generated specs. |
| 6 | Mount arbitrary fetch handlers (`mount(prefix, handler)`) | Hono `mount`, Elysia `mount` | High | M | **Implemented.** Incremental migration path for Hono apps / raw Bun fetch handlers (`{ fetch }` objects too). Strips prefix without buffering request body; WebSocket-upgrade limits documented. |
| 7 | Lazy `ctx.query` / `ctx.path` helpers | Hono `c.req.query()/path` | High | S | **Implemented.** Symbol-backed lazy prototype accessors like `signal`/`clientIp`; return Web `URLSearchParams` / string; tiny budget kept under 5200B gzip. |
| 8 | `client.sse()` / `client.stream()` async iterators | Browser EventSource, AI SDK clients | Medium-high | S-M | **Implemented.** Standalone `mushiki/client` SSE parser + chunk iterator; cancellation/backpressure; keep client free of server imports. |
| 9 | Single-file download helper (`file()`) | Express `sendFile`/`download`, Fastify sendFile | Medium-high | M | **Implemented** (`mushiki/file`). Range/ETag/304/206/416, `Content-Disposition`, strict root containment, zero-copy `BunFile.slice()`. New subpath or shared internal with `serveStatic`. |
| 10 | Test client cookie jar + redirect following | Supertest agents | Medium-high | S-M | **Implemented.** Per-client `CookieJar` (default on, `cookies: false` to disable, shareable/inspectable), `followRedirects` with hop cap and 301/302/303 vs 307/308 method semantics. |
| 11 | Conditional middleware helpers (`except`/`when`/`unless`) | Hono `except`/`some`/`every` | Medium | S | **Implemented** in `mushiki/combine`. Thin composition helpers reusing path-pattern matching and `combine()` semantics/finalizers. |
| 12 | Custom body parser registry (`body({ parsers })`) | Fastify `addContentTypeParser` | Medium | S-M | **Implemented.** Map content-type essence (with `*` fallback) to sync/async parser after limit/decompression/verify; preserves body cache and 400 envelope. |

Small quick wins: **Implemented** `redirect()` response helper,
`clearCookie()` / `getCookie()` helpers, standalone `requestId()` middleware,
multi-method `app.on([...], path, ...)`, and an opt-in child logger attached
to `ctx` (`logger({ child: true })`). Remaining: trailing-slash redirect
mode.

## Do not borrow

- Fastify plugin encapsulation / avvio scopes / decorators / full lifecycle
  hook matrix (`onRequest` through `onResponse`).
- Elysia macros, TypeBox `t` schemas, `as("global")`, `mapResponse`, Eden
  object-path proxy clients.
- Hono's mutable full `Context` API (`c.json`/`c.header`/`c.status` chains) in
  place of Web `Request`/`Response` primitives; only add small lazy helpers.
- Express mutable response chains, `res.locals`, callback error arity
  sniffing, `app.param`, view engines, and Request/Response monkey-patching.
- Any `response.clone()` / `body.tee()` memoization, buffering middleware, or
  fire-and-forget streaming without backpressure.
- Runtime JSON Schema validation / codegen dependencies (`Ajv`,
  `fast-json-stringify`); JSON Schema stays metadata.
- Node compatibility layers / `AsyncLocalStorage`; Mushiki is Bun-native with
  explicit `ctx`/`state`.
- File-system auto-routing, middleware priority numbers, and parallel
  `inject`/`ready`/`printRoutes` APIs that duplicate existing primitives.
