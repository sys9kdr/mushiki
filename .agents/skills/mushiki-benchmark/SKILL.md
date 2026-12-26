---
name: mushiki-benchmark
description: Run or extend Mushiki's benchmark and performance gates. Use when touching hot paths, adding middleware, or investigating a perf regression. A bad perf is a bug.
---

# Mushiki benchmarks

Performance is a feature in Mushiki: **a bad perf is a bug**. Bare route
overhead must stay within a few percent of raw `Bun.serve`, and new middleware
must be zero-cost when inactive.

## Commands

```sh
bun run bench                 # in-process dispatch scenarios vs bench/baseline.json
bun run bench -- --only id    # focus one scenario while iterating
bun run bench:update          # refresh baseline ONLY after confirming no real regression
bun run bench:handler         # raw Response.json vs compiled Mushiki route handler
bun run bench:throughput      # loopback HTTP raw Bun.serve vs Mushiki
bun run bench:compare         # in-process + HTTP vs raw/Hono/Elysia
bun run bench:compare -- --gate --rounds 1
bun run bench:compare -- --gate-frameworks --rounds 1
bun run bench:static-dir      # Bun native { dir } vs serveStatic vs raw Bun.file
bun run bench/profile.ts [mode]
```

Hono/Elysia are devDependencies used only by `bench/compare.ts`; the published
package has zero runtime dependencies.

## Rules

- **Run benchmarks alone.** Concurrent tests, typechecks, or other agents on
  the host create 2x+ noise and false regressions. Re-run before believing a
  regression.
- Use `bench/harness.ts` (`measureSync`, `measureAsync`, `runHttpLoad`,
  `median`, `tempPath`) instead of ad-hoc timers. Keep warmup/calibration and
  median-of-samples reporting.
- Never hardcode an agent/editor-specific temp path; use `tempPath()` from
  `bench/harness.ts`.
- When adding middleware that can be inactive/disabled, keep a sync fast path
  with no allocations/header cloning on the common path, and add a scenario to
  `scripts/bench.ts` when it touches a hot path.
- Never memoize responses with `response.clone()` or `body.tee()`: they tee the
  single-use body stream and buffer the slower/unconsumed branch. Buffer small
  eligible bodies and build a fresh `Response` per request (see
  `middleware/cache.ts`).
- `Response`/`BunFile` static route values pass through untouched when no
  middleware or finalizer applies.
- Check both `bun run bench` (baseline regressions) and
  `bun run bench:compare -- --gate` (relative budgets vs raw/Hono/Elysia).
  `--gate-frameworks` adds a real-HTTP primary gate against the fastest of
  Hono/Elysia plus separately bounded in-process direct/routed diagnostics;
  see `bench/compare.ts` and the README benchmark section for the contract.
- If a benchmark finds a real regression, fix the source (e.g. avoid double
  header application, cache immutable default envelopes, add a single-handler
  fast path) and add a regression test; do not hide it by refreshing the
  baseline.
