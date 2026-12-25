# Elysia Ported Compatibility Tests — Provenance

- **Upstream repository:** https://github.com/elysiajs/elysia
- **Upstream tag:** `1.4.34`
- **Upstream commit:** `80f63b9ec0d32f5ba85b2ec15c840347073e2dcd`
- **Upstream license:** MIT, copyright (c) 2022 saltyAom
- **License copy:** `test/ported/licenses/ELYSIA.LICENSE` (copied verbatim, unchanged)
- **Local test file:** `test/ported/elysia/elysia.test.ts`

The upstream repository was cloned with `git clone --depth 1 --branch 1.4.34`
into `$TMPDIR/upstream-elysia` (or `/tmp/upstream-elysia` when `TMPDIR` is unset); the license file was copied byte-for-byte
from that checkout and verified with `cmp`.

## Upstream test files adapted

The tests below port behavior from these upstream files. Elysia's `Elysia`
builder, `app.handle()`, schema (`t.*`), plugin scoping, macro, cookie jar, and
`status()` helpers are not available in Mushiki; each scenario was rewritten
against Mushiki's public API (`createApp`, `app.request`, standard Web
`Request`/`Response`, `Context`, `Middleware`, and the `body`/`cookie`/
`setCookie` helpers) while preserving the asserted HTTP behavior.

| Upstream test file | Upstream test names / scenarios adapted | Mushiki test in `elysia.test.ts` |
| --- | --- | --- |
| `test/path/path.test.ts` | `handle root`, `handle multiple level`, `handle route which start with same letter` | `routes static paths, same-prefix paths, and duplicate registrations` |
| `test/core/elysia.test.ts` | `preserve correct index order of routes if duplicated` | `routes static paths, same-prefix paths, and duplicate registrations` |
| `test/path/path.test.ts` | `return response`, `return json` | `returns Response status, body, headers, and JSON content type` |
| `test/path/path.test.ts` | `parse single param`, `parse multiple params` | `parses single/multiple named params and percent-decodes them` |
| `test/core/elysia.test.ts` | `decode URI of path parameter` | `parses single/multiple named params and percent-decodes them` |
| `test/path/path.test.ts` | `accept wildcard`, `handle *` | `matches wildcard and all-method wildcard routes` |
| `test/core/elysia.test.ts` | `handle dynamic all method` | `matches wildcard and all-method wildcard routes` |
| `test/path/path.test.ts` | `parse a querystring`, `parse multiple querystrings`, `parse a querystring with a space`, `decode uri` | `parses query strings, repeated keys, and encoded values` |
| `test/path/path.test.ts` | `parse headers` | `reads request headers` |
| `test/core/handle-error.test.ts` | `parse headers` | `reads request headers` |
| `test/path/path.test.ts` | `handle body`, `parse JSON body` | `parses JSON and plain-text bodies via body() middleware` |
| `test/lifecycle/error.test.ts` | `handle parse error` | `rejects invalid JSON bodies with 400` |
| `test/lifecycle/request.test.ts` | `request in order` | `runs middleware in registration order and composes around the handler` |
| `test/lifecycle/transform.test.ts` | `transform in order` | `runs middleware in registration order and composes around the handler` |
| `test/lifecycle/derive.test.ts` | `derive in order` | `runs middleware in registration order and composes around the handler` |
| `test/lifecycle/request.test.ts` | `early return` | `short-circuits in middleware before the handler runs` |
| `test/lifecycle/request.test.ts` | `handle async` | `async middleware can transform response headers` |
| `test/response/headers.test.ts` | `add headers from hook`, `add headers to Response` | `async middleware can transform response headers` |
| `test/lifecycle/derive.test.ts` | `work`, `derive in order`, `derive with static analysis` | `derives per-request state for handlers` |
| `test/path/guard.test.ts` | `validate headers` | `route-level middleware guards requests and enriches state` |
| `test/lifecycle/before-handle.test.ts` | authorization before handler | `route-level middleware guards requests and enriches state` |
| `test/lifecycle/transform.test.ts` | `group transform`, `global false` | `path-scoped middleware only applies under its prefix` |
| `test/lifecycle/derive.test.ts` | `as local` | `path-scoped middleware only applies under its prefix` |
| `test/path/path.test.ts` | `handle plugin` | `plugin registers routes and middleware` |
| `test/core/status.test.ts` | `work`, `ignore response body of 204` | `returns custom status codes` |
| `test/core/redirect.test.ts` | `handles redirect without explicit status`, `handles redirect with explicit status` | `redirects with default/explicit status and decorates headers/cookies` |
| `test/response/redirect.test.ts` | `handle redirect`, `handle redirect status`, `add set.headers to redirect`, `set multiple cookie on redirect` | `redirects with default/explicit status and decorates headers/cookies` |
| `test/core/elysia.test.ts` | `has no side-effect` | `response headers set on one route do not leak to another` |
| `test/core/handle-error.test.ts` | `use custom error`, `transform any to error`, `handle generic error when thrown in handler`, `inject headers to error` | `onError handles thrown errors from handlers and middleware`, `default error handler returns 500 JSON`, `custom notFound handles unmatched paths/methods and runs global middleware` |
| `test/lifecycle/error.test.ts` | `custom 500`, `handle error in Transform` | `onError handles thrown errors from handlers and middleware` |
| `test/path/path.test.ts` | `custom error` | `custom notFound handles unmatched paths/methods and runs global middleware` |
| `test/response/stream.test.ts` | `handle stream` | `streams response chunks in order` |
| `test/cookie/response.test.ts` | `set cookie`, `set multiple cookie`, `remove cookie` | `sets one and multiple cookies with attributes` |
| `test/cookie/implicit.test.ts` | `create cookie set function`, `add cookie attribute` | `sets one and multiple cookies with attributes` |
| `test/cookie/response.test.ts` | cookie parsing behavior | `parses incoming cookies into state` |
| `test/core/elysia.test.ts` | `automatically handle HEAD request for GET static path`, `automatically handle HEAD request for GET dynamic path` | `handles HEAD for GET routes and explicit/automatic OPTIONS` |
| `test/path/path.test.ts` | `handle * on multiple methods` | `handles HEAD for GET routes and explicit/automatic OPTIONS` |

## Deliberate adaptations

- Elysia handlers may return plain strings, numbers, objects, `Error`, or
  `Bun.file`; Mushiki handlers return a Web `Response`. Ported tests return
  `new Response(...)`, `Response.json(...)`, or `setCookie(...)` accordingly.
- Elysia's `status()` helper creates responses and strips bodies for statuses
  such as 101/204/205/304/307/308. Mushiki exposes no custom `Response`; tests use
  standard Web `Response` with explicit statuses/bodies.
- Elysia's `query`, `headers`, and `body` context fields and schema validation
  (`t.*`) are Elysia-specific. Mushiki reads `req.headers` and
  `new URL(req.url).searchParams`; body parsing uses `body()` and `state.body`.
- Elysia lifecycle hooks (`onRequest`, `onTransform`, `derive`, `resolve`,
  `beforeHandle`) are ported to Mushiki middleware composition over `ctx.state`,
  `next()`, and post-`next()` response transforms.
- Elysia's mutable cookie jar and signing helpers are not part of Mushiki's
  public API. Tests port cookie header parsing (`cookie()` into
  `state.cookies`) and response cookie emission (`setCookie()` with
  attributes/removal).
- Elysia's `notFound`/`NOT_FOUND` error handling is ported to Mushiki's
  `app.notFound()` fallback; error tests use Mushiki's `app.onError()`.
- Elysia's `.group()` path prefixing is ported to Mushiki's path-scoped
  `app.use(prefix, middleware)` plus explicit route paths.

## Upstream scenarios intentionally not ported

- Elysia-only schema/type-system/validator/sucrose/macro/AOT/plugin-scoping,
  WebSocket, mount, static-file/range, signed-cookie, and decorator/state-store
  APIs (no equivalent public Mushiki API).
- Optional path syntax (`/id/:id?`) and literal-space route patterns from
  `test/path/path.test.ts` / `test/core/path.test.ts`: Mushiki delegates routing
  to Bun's native router, which requires non-empty `:param` segments and
  matches encoded request pathnames against route patterns.
- Encoded-slash preservation from `test/core/path.test.ts` (`%2F` kept literal
  inside a named param): Bun's router percent-decodes the param, so
  `/file/a%20b%2Fc/end` yields `a b/c` rather than Elysia's `a b%2Fc`.
  This is a router-behavior divergence, not a skipped assertion in this suite.
- Elysia's `ParseError`/`ValidationError` error classes and `onError` `code`
  dispatch: Mushiki's `body()` directly returns `400`/`413` for parse/limit
  failures and has no validation error class.

## Observed Mushiki routing nuance

While adapting the wildcard `OPTIONS` scenario, Mushiki's automatic `OPTIONS`
entry for a dynamic `GET` route (`/:id`) outranks an explicit wildcard
`OPTIONS` route (`/*`) for otherwise-unmatched paths, returning the auto
`404` instead of the wildcard handler. The ported test registers the HEAD and
OPTIONS scenarios on separate apps to match the upstream single-purpose
fixtures; this precedence nuance is recorded here rather than hidden in a
skipped assertion.
