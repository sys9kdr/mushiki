## MUST (production accidents happen without these)

- [x] **Security headers** (Helmet equivalent) — explicitly stated as "publishing without this is almost unthinkable"
- [x] **CORS**
- [x] **Structured logging** (JSON, including correlation ID/Request ID)
- [x] **Body parsing** (JSON / URL-encoded / text / multipart, including size limits, streaming cutoff, `raw` retention and `verify`, and gzip/deflate/br decompression limits)
- [x] **Error handling** (global handler) + **404 handler**
- [x] **Authentication** / **Authorization**
- [x] **Validation** (schema-driven, tied to type inference, "nearly mandatory")
- [x] **Context extension** (mechanism for flowing user/requestId/logger with types)
- [x] **Middleware scope** (3-level composition: global / router / route)
- [x] **CSRF protection** (`csrf()`: Origin / Sec-Fetch-Site / Referer checks, plus optional Bun.CSRF token/both modes with `csrfToken()` helper)
- [x] **Sessions** (`session()`: signed cookie + store interface, secret rotation / regenerate / destroy)
- [x] **Client IP + trust proxy** (`ctx.clientIp` is the socket IP; `clientIp({ trustProxy })` centralizes XFF interpretation; rate-limit default key does not trust XFF)
- [x] **Health check & graceful shutdown** (mandatory when operating on K8s/ECS; adding it later forces redoing the lifecycle design)

## SHOULD (strongly recommended, but conditional / can be added later)

- [x] **Cookie support** (`cookie()` for parsing, `setCookie()` for writing. Web-standard compliant)
- [x] **Compression** (`compress()`. Streaming compression via `CompressionStream`; passes through by default when over 1MB, and for SSE, HEAD, 204/304. *Unnecessary if already covered by the CDN/proxy layer)
- [x] **Rate limiting** (`rateLimit()`. Swappable via the `store` interface; default is an in-memory store. For multiple instances, plug in a Redis store implementation)
- [x] **Timeout / Request size limit** (`timeout()` exposes 408 + AbortSignal; body size limits, multipart, and decompression limits are built into `body()`)
- [x] **Lifecycle hooks** (startup/shutdown. `onStart`/`onShutdown`/`app.start()`. Needed for DB, Redis, queues, telemetry, etc.)
- [x] **Plugin composition** (mechanism to package features and register them wholesale. `app.plugin()`)
- [x] **Streaming** (Web Streams and SSE with backpressure, JSX `<Suspense>` streaming; async-iterable response helper is a backlog candidate)
- [ ] **Importing Fastify-style plugin encapsulation philosophy** (intentionally not planned: considered overkill for Mushiki's composition model)
- [x] **Guard input Standard Schema compliance** (design that doesn't force a Zod dependency. `validate()` conforms to Standard Schema V1)

## WANT (nice to have; explicitly noted as clearly lower priority)

- [ ] Method override (explicitly noted as not mandatory; still not included)
- [x] Content negotiation (`accepts()` / `parseAccept()` helpers)
- [x] Static file serving (`serveStatic()` and Bun-native `staticDir()`)
- [x] WebSocket (global `websocket()`/`ws()` plus typed `wsRoute()` endpoints)
- [x] SSE (`sse()` with async backpressure and cleanup)
- [x] Automatic OpenAPI generation (`generateOpenApi()` + route/validation metadata)
- [x] Hono RPC-like type-safe client generation (`mushiki/client` and `mushiki/testing`)

## (+α) Things that must explicitly NOT be included.

These don't fit into MUST/SHOULD/WANT, but are important negative claims in the design, so keep them without removing:

- DI containers
- Full port of all Fastify lifecycle hooks (onRequest–onResponse)
- Fastify-style plugin encapsulation / avvio scopes / decorators
- Middleware priority system
- Magic middleware registration via automatic directory scanning
- Coupling ORM/DI/Validation into the framework core
