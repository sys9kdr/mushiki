# AGENTS.md

## Runtime: Bun-native only

Seiro runs on Bun. Use Bun-native and Web-standard APIs. Do not introduce
Node.js dependencies.

- Allowed: `Bun.serve`, `Bun.Server`, `Bun.file`, `Bun.WebSocketHandler`,
  `Bun.BunFile`, `Bun.HTMLBundle`, `Bun.gc`, `Bun.nanoseconds`,
  `Bun.generateHeapSnapshot`, Web standards (`Request`, `Response`,
  `Headers`, `URL`, `TextDecoder`, `CompressionStream`, `crypto`,
  `performance`, timers), and the `process` global (`env`, `argv`,
  `memoryUsage`, `once` for signals).
- Forbidden: `node:*` imports, `require()`, `Buffer`, and any Node.js
  builtin module. No new runtime dependencies without discussion.

## Commands

- `bun run verify` — typecheck + type tests + full test suite + smoke (use before commit)
- `bun run verify:coverage` — `verify` + coverage ratchet gate
- `bun test` — full test suite (oracle, contract, corpus, property, fast-check, ported Hono/Elysia/Express)
- `bunx tsc --noEmit` — typecheck (TS 7, must be clean)
- `bun run test:types` — type-level tests (`test-d/`)
- `bun run coverage:gate` — coverage ratchet (floors in `coverage.json`)
- `bun run mutation` — mutation testing harness (`scripts/mutation.ts`)
- `bun run bench` — in-process dispatch/benchmark scenarios
- `bun run smoke` — end-to-end smoke check
- `bun run soak` — deterministic bounded load/soak verification (`soak:nightly` for larger runs)
- `bun run test:test262` — pinned TC39 test262 smoke subset via Node (`test:test262:full` for the full suite)
- `bun run aot:contract` — Bun 1.5 AOT production deployment contract (explain + compile + smoke)
- `bun run hooks:install` — enable `.githooks/` (pre-commit + pre-push)
- `bun run bench/profile.ts [mode]` — perf harness with heap tracking
  (`bare|middleware|helmet|logger|logger-batch|logger-sample`)

## Conventions

- `index.ts` is the public API (`module`/`types` entry). Keep it small:
  definition + `toBun()` transform, no request-time runtime of its own.
- Middleware is function composition over `Context`. New middleware goes
  in `middleware/<name>.ts` with a co-located `<name>.test.ts`.
- Performance budget: bare route overhead stays within a few percent of
  raw `Bun.serve` (see `bench/handler.ts`). Hot paths must have a sync
  fast path — no unconditional `async` wrappers. `Response`/`BunFile`
  statics pass through untouched when no middleware applies.
- Spec contracts (do not silently change): bodies over `limit` are cut
  off early with `413`; responses over `compress.maxSize` pass through
  for the CDN; `memoryStore` is single-instance (Redis via `store`).
