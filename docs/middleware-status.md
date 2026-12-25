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
- [ ] **Streaming** (treat ReadableStream/AsyncIterable as first-class. Explicitly noted as "fits very well with deeHono's philosophy")
- [ ] **Importing Fastify-style plugin encapsulation philosophy** (isolated by default, sharing is explicit)
- [x] **Guard input Standard Schema compliance** (design that doesn't force a Zod dependency. `validate()` conforms to Standard Schema V1)

## WANT (nice to have; explicitly noted as clearly lower priority)

- [ ] Method override (explicitly noted as not mandatory)
- [ ] Content negotiation (lower importance for a JSON-API-centric setup)
- [ ] Static file serving (not mandatory for an API framework)
- [ ] WebSocket (conditionally important for a Bun-based setup)
- [ ] SSE (conditionally more important in the LLM era)
- [ ] Automatic OpenAPI generation (explicitly noted as "there are cases where it isn't required")
- [ ] Hono RPC-like type-safe client generation (explicitly noted as "not required, but attractive")

## (+α) Things that must explicitly NOT be included.

These don't fit into MUST/SHOULD/WANT, but are important negative claims in the design, so keep them without removing:

- DI containers
- Full port of all Fastify lifecycle hooks (onRequest–onResponse)
- Middleware priority system
- Magic middleware registration via automatic directory scanning
- Coupling ORM/DI/Validation into the framework core
