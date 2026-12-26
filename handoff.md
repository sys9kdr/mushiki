# Mushiki handoff

State as of latest `main` after the 2026-12-26 handoff workstreams (working tree clean).

## Recent additions (2026-12-26)

- Hardening: `/:__proto__` params, lazy context accessors (`forkContext`),
  nested `initialState` isolation, stream-safe HEAD, static Response snapshots,
  shutdown drain/static-route 503, proxy allowlist redirect checks.
- Performance: prototype/symbol-backed lazy context fields, bare/middleware
  route specialization, compiled request matcher, fast body/static/session/
  logger/observe/responseHeaders paths, SSE async backpressure. Latest pass
  (#41): fast relative-path Request construction and allocation-free in-process
  matcher in `app.request()` (precomputed per-method exact/dynamic tables,
  in-place segment matching), `Bun.peek` synchronous buffered-body fast paths
  in `body()`, direct middleware-chain/finalizer wrapper fast paths, helmet/
  auth/logger/cors/headers hot-path trims. Follow-up pass: skipped body-cache
  lookup on first parse, synchronous streamed-body reads via `Bun.peek`,
  single trailing `:param` matcher fast path, sync response completion paths,
  and cached request lookups in auth/logger/cors.
- Features: `mushiki/tiny` (~13.5KB min / ~5.1KB gzip), expanded `validate`
  (params/headers/cookie/stateKey), `validateResponse` (runtime + metadata),
  `derive`, route groups/mount/basePath/optional params/trailing-slash/
  diagnostics, typed WebSocket endpoints, route metadata/OpenAPI 3.1/MCP/
  llms.txt, RPC client (`mushiki/client`) + `mushiki/testing` test client,
  explicit-ID plugin dedupe/dependencies (`mushiki/plugin`), typed App route
  map + client inference, shared tiny/root core (`middleware/core.ts`).
  Also: typed response helpers (`json`/`text`/`html`/`stream`), `accepts`/
  `combine` helpers, JSX `<Suspense>` out-of-order streaming, tiny plugin
  dependency/definition parity, `definePlugin` route-map inference, basePath/
  WebSocket route-map typing + expanded route middleware overloads,
  case-insensitive response status keys and `validateResponse` JSON Schema
  metadata, `Bun.peek` HEAD stripping, lazy cookies, request-scoped lazy body
  cache. Route-map polish: `group`/`plugin`/`defineRoutes` callbacks can
  return arrays/tuples of chained route apps to widen the phantom map for
  block-style registration, and `defineRoutes(prefix, register)` acts as a
  typed group builder. Borrow wave 2: `withJsonSchema()` + multi-source
  `validateRequest()` (`mushiki/validate-request`), async-iterable
  `stream()`/`textStream()` and SSE iterables, MCP Streamable HTTP endpoint
  (`mushiki/mcp-endpoint`: `mcpEndpoint`/`createMcpHandler`), OpenAPI docs UI
  plugin (`mushiki/openapi-docs`: `openApiDocs`), `client.sse()`/
  `client.stream()`, and zero-copy single-file helper (`mushiki/file`) with
  shared static containment/range/ETag internals.
- Tooling: fair cross-framework benchmarks + updated baseline/gates,
  `scripts/size.ts` budget gate, parallel tests/coverage (`bunfig.toml`
  minimal defaults), coverage gate pass (~97.9% lines / ~97.9% funcs),
  50 subpaths, parity/oracle regression tests for fast paths and new helpers,
  soak pass, aot:explain 0 warnings / aot:contract pass. Borrowing research is
  recorded in `docs/borrow-backlog.md` (Express/Hono/Fastify ROI ranking;
  implemented rows marked there).
- Still open:
  - **route-map limits**: TypeScript cannot observe mutations from
    void-returning block-style `group` callbacks or void plugins, so they
    cannot widen the phantom route map; expression-returning callbacks,
    route-fragment arrays/tuples, `defineRoutes` (including
    `defineRoutes(prefix, register)`), and `definePlugin` returning the chained
    app/fragments do widen it.
  - **validateResponse runtime**: runtime validation remains Standard Schema
    V1 only; `jsonSchema` is metadata used by OpenAPI/MCP (no JSON Schema
    runtime validator dependency).
  - **tiny/shared-core size**: tiny gzip is ~5184B against the 5200B budget
    (~16B headroom); verify with `bun run size --gate` before adding anything
    to tiny/shared core. Several metadata/validate subpaths are also close to
    their budgets.
  - **benchmark**: in-process direct/routed gaps vs Elysia codegen are much
    smaller after the #41 passes (routed ~-27–38%, post-json direct ~-42%,
    middleware-3 ~-50% across the two passes), while real HTTP is ahead/tied;
    remaining post-json direct gap is mostly body parsing + `Response.json`
    vs Elysia's native serializer. Baseline is machine-specific, refresh only
    after standalone runs. Tracked by #41.
  - **regex params**: still intentionally rejected in favor of Bun's native
    router (documented tradeoff in README).

## Current status

- Bun-native framework: routes + middleware compile to `Bun.serve()` config.
- Published package identity in the repo is `mushiki`; version `0.2.0`.
- Zero runtime dependencies; Bun 1.5+; TypeScript source with generated `.d.ts`.
- Gates:
  - `bun run verify` (lint + typecheck + type tests + tests + smoke + `pack:check`)
  - `bun scripts/coverage-gate.ts`
  - `bun run aot:contract` (passes; `aot:explain` has 0 warnings / 0 type errors)
  - `bun scripts/mutation.ts --list` (102 anchors)
  - `bun run soak`
  - `bun run bench` (baseline current; run alone, machine-specific)
  - `bun run bench:compare -- --gate` (and `--gate-frameworks` alone)
  - `bun run size --gate` (50 entries within budget; tiny ~13.3KB min / ~5184B gzip)
- `pack-check` currently covers 50 subpaths + root.

## Non-negotiable rules

- **Bun-native only.** Published sources use relative imports only; no `node:*`,
  no `require()`, no `Buffer`, no Node internals, no runtime dependencies.
  `bun run lint` (`scripts/lint.ts`) enforces this.
- Tests and docs are **English only**; never write test counts into docs.
- New middleware/subpath checklist:
  - `middleware/<name>.ts` + co-located `middleware/<name>.test.ts`
  - export runtime + types from `index.ts`
  - explicit `./<name>` in `package.json#exports` (no wildcards)
  - add to `scripts/pack-check.ts` `SUBPATHS`
  - type tests in `test-d/`
  - README documentation
  - `scripts/bench.ts` scenario when touching a hot path
- Temp paths use `tempPath()` (`test/helpers.ts`, `bench/harness.ts`), honoring
  `TMPDIR`/`TMP`/`TEMP` and falling back to `/tmp`. Never hardcode an
  editor/agent-specific temp directory.
- Project skills live in `.agents/skills/`:
  - `mushiki-workflow` (worktrees, fan-out, integration, gates)
  - `mushiki-benchmark` (perf harness and rules)
  - `mushiki-middleware` (middleware wiring checklist)
- Performance is a feature: **a bad perf is a bug**.
  - Run benchmarks alone, not concurrently with tests or other agents.
  - Keep inactive middleware zero-cost; keep sync fast paths.
  - Refresh `bench/baseline.json` with `bench:update` only after confirming no
    real regression. Never weaken or bypass a gate.
  - Never memoize responses with `response.clone()` or `body.tee()`: they tee
    the single-use stream and buffer the slower/unconsumed branch. Buffer small
    eligible bodies and build a fresh `Response` per request (see
    `middleware/cache.ts`).

## Completed work (implemented and closed)

Core/runtime:
- Bun.serve transform, route methods, middleware scopes, error/404 handlers,
  plugin/lifecycle (`start`, `stop`, drain, `waitUntil`, `ctx.signal`)
- observability (`observe`, `logger`, `metrics`), client IP / trust proxy
- body parsing (JSON/form/text/multipart, limits, raw body, verify,
  decompression), compression, timeout, overload guard
- auth (`authenticate`, `authorize`, `basicAuth`, `apiKey`, JWT/JWKS)
- cookie/session/csrf (Origin mode + `Bun.CSRF` token/both mode), CORS, helmet,
  health, rate limit, cache policy, cache middleware, ETag, Server-Timing,
  IP restriction, proxy helper/middleware
- SSE, static `serveStatic`, Bun-native `staticDir` (`Bun.serve { dir }`)
- Bun-native cron (`app.cron` via `Bun.cron`), JSX/SSR (`mushiki/jsx`)
- `HttpError` + unified error envelope (`mushiki/http-error`)
- 405 + `Allow`, `notFound(req, ctx)`, `app.finalize()` / `responseHeaders()` /
  `withHeaders()` (`mushiki/headers`)

Harness/process:
- `bench/harness.ts`, `bench/compare.ts` (raw/Hono/Elysia), `bench/static-dir.ts`
- `test/helpers.ts` (`send`, `testContext`, `runMiddleware`, `serveEphemeral`,
  `withServer`, `createClock`, `mulberry32`, `tempPath`)
- `scripts/lint.ts`, project skills, generic temp paths

Closed issues: #3, #5, #6, #8, #9, #10, #11, #12, #13, #15, #16, #20,
#21–#28, #30, #31, #32, #33, #35, #37, #40, #42, #43.

## Remaining issues

Open on GitHub:
- #41 perf tracking (harness done; ongoing)

All other tracked issue work from the earlier handoff (#2, #4, #7, #17, #18,
#19, #29, #34, #36, #38, #39) is implemented and covered by the current tests,
docs, and route-map/validation/client APIs.

## Recommended next work

### 1. #41 in-process perf

- Profile the remaining in-process direct/routed gaps vs Elysia codegen; real
  HTTP is already ahead/tied.
- Run `bun run bench` and `bun run bench:compare -- --gate --rounds 1` alone
  (no concurrent tests/agents). Baseline is machine-specific; refresh only
  after confirming no real regression.

### 2. Remaining polish and borrow candidates

- Void-returning block-style `group` callbacks and plugins remain outside the
  phantom route map by TypeScript design (discarded method return types cannot
  be observed); return the chained app or a route-fragment array/tuple, use
  `defineRoutes`/`defineRoutes(prefix, register)`, or return the chained app
  from `definePlugin` to opt into typed routes.
- `validateResponse` runtime stays Standard Schema V1 only; `jsonSchema` is
  metadata for OpenAPI/MCP.
- Keep `mushiki/tiny` and shared metadata modules within their size budgets.
- See `docs/borrow-backlog.md` for ranked Express/Hono/Fastify borrow ideas;
  implemented: `withJsonSchema`, `validateRequest`, async-iterable streaming,
  MCP runtime endpoint, OpenAPI docs UI, `client.sse()`/`client.stream()`, and
  `file()`. Remaining candidates: mount arbitrary fetch handlers, lazy
  `ctx.query`/`ctx.path`, test client cookie jar + redirects, conditional
  middleware helpers, custom body parser registry, and small quick wins.
  Fastify-style plugin encapsulation is intentionally excluded.



## #29 / #36 design battle notes

Design documents (in `/tmp/mushiki-design/`, may be ephemeral):
- `rpc-route-map.md`
- `type-system.md`
- `adversarial.md`

Consensus:
- Client primary API: **explicit path-literal methods + `call()`**
  (`client.get("/users/:id", { params })`), optional Hono `$get` proxy later;
  Eden object-path rejected.
- Response typing: **typed helpers + optional response schemas** (both).
- Validation: **Standard Schema V1 only**; no Zod/Valibot/TypeBox dependency;
  sources `body`/`query`/`params`/`headers`.
- Scoped `use(prefix, mw)` state visible only for guaranteed literal prefixes.
- Client must be type-only against server app (`import type`), no server code in
  bundle; add bundle-size assertion.
- No `response.clone()` / `body.tee()` memoization.

Open decisions / disagreements:
1. Route map encoding:
   - path-keyed intersection inline in route method return types (recommended
     by RPC design; recursive `AddRoute` alias hits TS2589 at ~100 routes)
   - flat registry + `defineRoutes`/`defineApp` dual API (red-team suggestion)
   - tuple append is quadratic (249MB at 1000 routes) — avoid
2. State key conflicts:
   - last-wins for known `body()` `any` -> `validate()` output
   - compile error for incompatible required keys (dedicated conflict type,
     not `never`)
3. `validate()` query default stateKey: source-named (`state.query`) vs keep
   legacy `state.body` (support `stateKey` override).
4. Mutation style: require chaining or provide `defineRoutes` builder.
5. Plugin route capture: return-app overload (`health()` returns `app.get(...)`)
   vs phantom plugin signature.

Important red-team findings:
- Mutation style `const app = createApp(); app.get(...)` leaves `typeof app`
  without the route; chaining is required unless a builder is added.
- Existing `Equal<typeof widened, App<...>>` type tests break when route map
  is added; migrate to `StateOf<...>`-style assertions.
- Current scoped `use()` state leaks at type level; multiple route middleware
  contributions do not compose today.
- `OutputOf` currently ignores `~standard.types.output`.
- 1000-member intersection triggered TS 7.0.2 `TS2538` conditional index bug.
- Plugins (`health()`) route additions invisible to route map.
- Client pitfalls: base URL `/api` dropped by `new URL("/users", base)`,
  dot-segment params normalize away, proxy traps `then`/`$get`/`constructor`,
  uncached proxy ~2.3µs/op vs cached ~1.0µs, server import leaks 28KB bundle.
- `exactOptionalPropertyTypes` has 31 current errors; not adopted yet.

## Fan-out workflow

Use generic temp paths:

```sh
TMP="${TMPDIR:-/tmp}"
git worktree add -b feat/<name> "$TMP/mushiki-work-<name>" main
ln -s /home/sys9kdr/workspace/seiro/node_modules "$TMP/mushiki-work-<name>/node_modules"
```

- Workers must not modify the main workspace, push, or open PRs.
- Integrate in an integration worktree; resolve conflicts preserving both
  intents; run all gates; fast-forward `main`; remove worktrees/branches;
  close issues.

## npm publishing / name issue (IMPORTANT: do not rename)

`package.json` name is `mushiki`. Publishing `mushiki` to npm failed with:

```text
403 Forbidden - PUT https://registry.npmjs.org/mushiki
Package name too similar to existing package shiki;
try renaming your package to '@sys9kdr/mushiki' and publishing with
'npm publish --access=public' instead
```

The maintainer does **not** want to rename the package/brand. Keep the name
`mushiki` and try these in order before considering any rename:

1. **Ask npm support for the name manually.**
   - Contact `support@npmjs.com` (npm support; npm's own guidance for blocked
     names).
   - Precedent: npm support can create/assign a project name blocked by the
     similarity mechanism (`prelude-ts` case).
   - Explain: brand/package is `mushiki` (Bun middleware framework), existing
     `shiki` is an unrelated syntax highlighter, repository
     `https://github.com/sys9kdr/mushiki`, no intent to typosquat, request a
     manual review/exception so `mushiki` can be published.
   - Do not rename `package.json` while this is pending.
   - Note: npm login token/2FA works (web auth via `npm login --auth-type=web`
     then browser approval); `mushiki` is currently unpublished (404).
2. **If npm support refuses or takes too long: distribute without npm rename.**
   - Publish tarballs to GitHub Releases (`bun pm pack` → attach
     `mushiki-0.2.0.tgz`); users install with
     `bun add https://github.com/sys9kdr/mushiki/releases/download/.../mushiki-0.2.0.tgz`
     or `bun add github:sys9kdr/mushiki`.
   - `package.json#name` stays `mushiki`, so imports remain `import ... from "mushiki"`.
   - Keep `pack:check` fixture validating tarball install/import.
3. **Last-resort scoped fallback** (only if the maintainer approves):
   - `@sys9kdr/mushiki` or an org scope, published with `--access public`.
   - Brand/README can stay Mushiki; consider documenting an npm alias
     (`bun add mushiki@npm:@sys9kdr/mushiki` if supported) so imports stay
     `mushiki`.
   - Avoid changing GitHub repo/package brand; this is distribution-only.

Do not use `mushiki-bun`/`mushiki-server` as a silent rename unless the
maintainer explicitly approves it.

## Useful commands

```sh
bun run verify
bun run verify:coverage
bun run lint
bun run test:types
bun run pack:check
bun run bench
bun run bench:update          # only after confirming no real regression
bun run bench:compare -- --gate --rounds 1
bun run bench:handler
bun run bench:throughput
bun run bench:static-dir
bun run soak
bun run aot:explain
bun scripts/mutation.ts --list
```
