---
name: mushiki-middleware
description: Add or modify a Mushiki middleware/policy. Use when implementing middleware, route helpers, or exported policies under middleware/ and wiring package exports, tests, type tests, docs, and benchmarks.
---

# Adding a Mushiki middleware

## Constraints

- Bun-only runtime: relative imports only, no `node:*`, no `require()`, no
  `Buffer`, no runtime dependencies (`bun run lint` enforces this). Use Web
  standards and Bun-native APIs (`Bun.CSRF`, `Bun.cron`, `Bun.CryptoHasher`,
  `Bun.escapeHTML`, `Bun.serve` routes, etc.).
- Middleware is function composition over `Context`. Keep the public API
  explicit; no DI container, no magic auto-registration.
- Do not clone/tee response bodies for memoization; preserve multiple
  `Set-Cookie`; handle immutable headers by rebuilding only when needed.
- English-only docs/tests; never write test counts into docs.

## Checklist

1. `middleware/<name>.ts` with co-located `middleware/<name>.test.ts`.
2. Export runtime values and types from `index.ts`.
3. Add explicit `./<name>` entry in `package.json#exports` (no wildcards).
4. Add the subpath to `scripts/pack-check.ts` `SUBPATHS`.
5. Add type tests in `test-d/index.test-d.ts` (or a dedicated `test-d/*.tsx`).
6. Document behavior and options in README (no test counts).
7. Add a `scripts/bench.ts` scenario if the middleware can affect a hot path;
   keep inactive/disabled paths zero-cost.
8. Tests should use `test/helpers.ts` (`send`, `sendJson`, `testContext`,
   `runMiddleware`, `serveEphemeral`, `withServer`, `createClock`, `tempPath`).
9. Run:
   ```sh
   bun run verify
   bun scripts/coverage-gate.ts
   bun run aot:explain
   bun scripts/mutation.ts --list
   bun run soak
   bun run bench -- --no-fail
   bun run bench:compare -- --gate --rounds 1
   ```
   Update `scripts/mutation.ts` anchors only if the source edit intentionally
   moved the anchor; never weaken or skip a gate.
