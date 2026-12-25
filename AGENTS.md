# AGENTS.md

Bun-native only. `bun run lint` (`scripts/lint.ts`) enforces it: published
sources use relative imports only, no `require()` / `Buffer` / Node internals,
and `package.json` has no runtime dependencies. `process` is available.

Respect the gates (lint, typecheck, tests, coverage, smoke, pack, bench). Fix
violations at the source; don't suppress or bypass them. If a gate is wrong,
fix the gate explicitly.

## Commands

- `bun run verify` — lint + typecheck + type tests + tests + smoke + pack check (run before commit)
- `bun run verify:coverage` — verify + coverage gate
- `bun test`, `bun run lint`, `bun run typecheck`, `bun run test:types`
- `bun run build:types`, `bun run pack:check`, `bun run pack`
- `bun run bench` (baseline), `bench:compare --gate`, `bench:handler`, `bench:throughput`, `bench/profile.ts [mode]`
- `bun run smoke`, `bun run soak`, `bun run coverage:gate`, `bun run mutation`
- `bun run test:test262`, `bun run aot:contract`, `bun run hooks:install`
- Refresh `bench/baseline.json` with `bench:update` only after confirming no real regression.
- Shared bench utilities: `bench/harness.ts`; test helpers: `test/helpers.ts`.
- Project skills live in `.agents/skills/`; temp paths use `TMPDIR`/`TMP`/`TEMP`
  (never an agent-specific directory).

## Conventions

- `index.ts` is the public API entry: definitions + `toBun()` transform, no
  request-time runtime.
- Middleware is function composition over `Context`; new middleware is
  `middleware/<name>.ts` with a co-located `<name>.test.ts`.
- Published package is `mushiki` (never `seiro`). Exports are explicit (no
  wildcards); add/remove subpaths in `package.json#exports` and
  `scripts/pack-check.ts`. Never ship tests.
- Performance is a feature; bad perf is a bug. Keep sync fast paths, pass
  `Response`/`BunFile` through untouched, make inactive middleware zero-cost,
  and add a bench scenario when touching hot paths.
- Spec contracts (do not silently change): bodies over `limit` are cut off
  early with `413`; responses over `compress.maxSize` pass through for the CDN;
  `memoryStore` is single-instance (Redis via `store`).
- New runtime dependencies or weakening a gate requires explicit discussion.
