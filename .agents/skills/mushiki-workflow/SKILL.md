---
name: mushiki-workflow
description: Mushiki worktree/fan-out and verification workflow. Use when splitting work across agents/worktrees, running gates, or preparing commits on this Bun-native framework.
---

# Mushiki workflow

## Temp paths

Use the OS temp directory, never an agent/harness-specific path:

```sh
TMP="${TMPDIR:-/tmp}"
git worktree add -b feat/<name> "$TMP/mushiki-work-<name>" main
```

- Repository code and tests must use `tempPath()` from `test/helpers.ts`
  (or `bench/harness.ts` for benchmarks), which honors
  `TMPDIR`/`TMP`/`TEMP` and falls back to `/tmp`.
- Never hardcode an editor/agent-specific directory in the repository, docs,
  or tests.
- Design/scratch documents belong under `"$TMP/mushiki-design"` (or another
  generic `TMPDIR` path), not in the repository unless promoted to `docs/`.

## Fan-out workflow

1. Start each worker from a clean `main` in its own worktree/branch.
   Symlink `node_modules` from the main checkout only when needed for
   verification; never edit the main workspace from a worker.
2. Give each worker the issue number, constraints (Bun-native, zero runtime
   deps, English only), exact files/subpaths, and the verification commands.
3. Keep overlapping changes mergeable: new middleware adds its own module and
   test, explicit `package.json#exports` entry, `scripts/pack-check.ts`
   subpath, `test-d/` type test, README section, and a `scripts/bench.ts`
   scenario when it touches a hot path.
4. Integrate completed branches in an integration worktree, resolve conflicts
   by keeping both sides' intent, then run the full gates before fast-forwarding
   `main`.
5. Clean up merged worktrees/branches and close the implemented issues.

## Gates (run before finishing)

```sh
bun run verify           # lint + typecheck + type tests + tests + smoke + pack:check
bun scripts/coverage-gate.ts
bun run aot:explain      # must stay free of warnings/type errors
bun scripts/mutation.ts --list
bun run soak
bun run bench -- --no-fail
bun run bench:compare -- --gate --rounds 1
```

- Run benchmarks alone (not concurrently with tests/other benchmarks); shared
  hosts are noisy and concurrent load creates false regressions.
- Do not refresh `bench/baseline.json` until you have confirmed there is no
  real regression. `bun run bench:update` is only for intentional, verified
  baseline changes.
- Keep the repository English-only (tests and docs) and do not write test
  counts into docs.
