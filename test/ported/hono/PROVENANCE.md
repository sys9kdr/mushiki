# Hono ported compatibility tests — provenance

- **Upstream repository:** https://github.com/honojs/hono
- **Upstream tag:** `v5.0.5`
- **Upstream commit:** `10314ab3bf8d90105a520dda1090aebeafc322e8`
- **Upstream license:** MIT (`Copyright (c) 2021 - present, Yusuke Wada and Hono contributors`)
- **License copy:** [`test/ported/licenses/HONO.LICENSE`](../licenses/HONO.LICENSE) (verbatim copy of upstream `LICENSE`)

The suite in [`hono.test.ts`](./hono.test.ts) adapts behavior from Hono's
upstream test suite to Mushiki's public API (`createApp`, `app.request()`,
`Context { req, params, state }`, standard Web `Request`/`Response`, and
Mushiki's bundled middleware). Tests were adapted, not copied verbatim: Hono's
`Context` response/request helpers, `c.res` mutation, and framework-only
classes were rewritten in terms of Mushiki's Web-platform primitives.

## Upstream test files adapted

| Upstream file | Ported scenarios in `hono.test.ts` |
| --- | --- |
| `src/hono.test.ts` | GET status/statusText/body and relative paths; route precedence; encoded path params; trailing-slash strictness and method mismatch; params/query/headers; response status/headers/HTML/JSON; custom `notFound` with middleware; error handling in handler/middleware; error thrown by `notFound`; HEAD and OPTIONS behavior |
| `src/compose.test.ts` | Onion execution order; short-circuit without invoking downstream; request/response header mutation around `next()`; replacing downstream response after `next()`; path-scoped middleware |
| `src/context.test.ts` | Response status/header/JSON/HTML shortcuts; Blob/File bodies; redirect status and `Location` |
| `src/request.test.ts` | Query values/decoding, params, headers, pathname, missing params |
| `src/helper/cookie/index.test.ts` | Request cookie parsing via `cookie()` middleware; `setCookie()` attributes and multiple `Set-Cookie` headers |
| `src/helper/streaming/stream.test.ts` | Streaming `ReadableStream` response delivers chunks in order |
| `src/middleware/cors/index.test.ts` | Default CORS response and preflight `204`; configured origin/methods/headers/expose-headers/max-age/credentials; allowlist and unmatched origin |
| `src/middleware/compress/index.test.ts` | Gzip large responses, skip small/identity/q=0, `Vary` handling, JSON compression; skip image, `no-transform`, already-encoded, `206` partial responses |
| `src/middleware/csrf/index.test.ts` | Safe methods pass; same-origin POST passes; cross-origin and missing-origin unsafe requests return `403` |
| `src/middleware/body-limit/index.test.ts` | Body over limit returns `413`; under-limit body passes |
| `src/middleware/secure-headers/index.test.ts` | Shared default security headers and custom HSTS/frame/CSP/referrer options via Mushiki's `helmet()` |
| `src/middleware/timeout/index.test.ts` | Custom timeout response on slow handler; fast handler passes |

## Adaptations and documented differences

- Hono `c.text`/`c.json`/`c.html`/`c.header`/`c.status`/`c.redirect` are
  represented with Web `Response` constructors and `Response.redirect`.
- Hono `c.req.query()`/`queries()`/`param()`/`header()`/`path` are represented
  with `URLSearchParams`, `ctx.params`, `req.headers`, and `URL.pathname`.
- Hono `c.req.json()`/`parseBody()` and `bodyLimit()` are represented with
  Mushiki's `body()` middleware and `state.body`.
- Hono middleware options are mapped to Mushiki names: `allowHeaders` →
  `allowedHeaders`, `allowMethods` → `methods`, `exposeHeaders` →
  `exposedHeaders`, `secureHeaders()` → `helmet()`.
- Hono wildcard scope `'*'` is expressed as unscoped `app.use(mw)` because
  Mushiki scopes must start with `/`.
- `setCookie()` calls pass `path` explicitly; Hono defaults `Path=/`, while
  Mushiki only emits attributes supplied by the caller.
- **Omitted Hono-only/divergent behavior** (not silently asserted):
  - Hono `Context` helpers, `c.res`/`finalized`, `HTTPException`,
    `app.route()` sub-apps, Hono Request body caching, signed cookies and
    cookie prefixes, async CORS origin/method callbacks, method override,
    request-id, powered-by, and other Hono-only middleware/helpers.
  - Hono's `/%73tatic` matching `/static` literal path decoding: Mushiki matches
    exact route segments against the raw percent-encoded pathname (verified
    `/static/:path` with `/%73tatic/%a` returns `404`).
  - Hono preserves raw invalid UTF-8 path params such as `%A4%A2`; Mushiki's
    decoder replaces invalid UTF-8 with U+FFFD.
  - Hono wraps non-`Error` throws in an `Error` with `cause`; Mushiki passes the
    thrown value as `unknown` to `onError`.
  - Hono default timeout returns `504 Gateway Timeout`; Mushiki's default
    timeout returns `408 Request Timeout` (the ported test uses the custom
    `onTimeout` path shared by both).
  - Hono `bodyLimit` 413 text is `Payload Too Large`; Mushiki's `body()` returns
    `Request body too large` (status `413` is asserted).
  - Hono default 404 text is `404 Not Found`; Mushiki's default is `Not Found`
    (the ported test asserts a custom `notFound` wrapped by middleware).
  - Hono CORS preflight includes `Access-Control-Expose-Headers`; Mushiki sets
    expose headers on the actual response (asserted there).
  - Hono CORS default method list/order and Origin-less preflight behavior
    differ from Mushiki's defaults (the ported test uses Mushiki's documented
    defaults and supplies an `Origin` header).
  - Hono `secureHeaders()` defaults omit CSP and Permissions-Policy; Mushiki's
    `helmet()` sets conservative defaults for both (only shared headers are
    asserted).
  - Hono CSRF allows cross-origin `application/json`; Mushiki's `csrf()` applies
    the same Origin check to all unsafe methods.
  - Hono's default 404/undefined-handler behavior (`undefined` handler →
    `404`) differs from Mushiki's handler contract, which requires a `Response`.
