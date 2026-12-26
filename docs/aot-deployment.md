# Bun 1.5 AOT Production Deployment Contract

Mushiki is designed to compile cleanly with Bun 1.5 ahead-of-time (AOT)
compilation. This document states the supported deployment assumptions,
the verified behavior, and the caveats that differ from running source
with `bun run`.

## Status and build command

Bun 1.5 AOT compilation is **experimental**. Pin the Bun version used in
CI and production (this repository's AOT jobs pin Bun 1.5.0), and re-run
the AOT contract checks before upgrading Bun.

`bun compile` is shorthand for `bun build --compile --aot`. A production
build should compile to native machine code, trim unused runtime APIs,
minify, embed assets, and enforce no string code generation:

```bash
bun compile \
  --no-script \
  --trim \
  --minify \
  --disallow-code-generation-from-strings=strict \
  --asset ./examples/assets \
  --outfile=dist/mushiki-production \
  examples/aot-production.ts
```

The resulting file is a standalone executable containing the bundled
application and the Bun runtime. It does not need Bun or Node installed
on the target host. Cross-compilation uses Bun's `--target` flag (for
example `--target=bun-linux-x64` or `--target=bun-linux-arm64-musl`).

Repository commands:

| Command | Purpose |
| --- | --- |
| `bun run aot:explain` | `bun check --aot --explain` on `examples/dev.ts` |
| `bun run aot:explain:json` | Machine-readable slow-path report |
| `bun run aot:smoke` | Compile and run `examples/smoke.ts` |
| `bun run aot:contract` | Explain + compile + production smoke + config caveat checks |
| `bun run aot:build` | Build dev, smoke, and production binaries into `dist/` |

## Configuration and environment caveats

Bun 1.5's automatic config loading differs between a plain
`bun build --compile` and an AOT/trimmed build:

- In a plain `--compile` build, `.env` and `bunfig.toml` autoloading is
  **enabled** by default.
- With `--aot` (including `bun compile`) or `--trim`, `.env` and
  `bunfig.toml` autoloading is **disabled** by default.
- `tsconfig.json` and `package.json` runtime autoloading are disabled by
  default in standalone executables.
- Use `--compile-autoload-dotenv`, `--compile-autoload-bunfig`,
  `--compile-autoload-tsconfig`, and `--compile-autoload-package-json`
  to opt back in explicitly.

Production deployments should treat runtime environment variables as the
source of truth and inject them from the orchestrator (systemd, ECS,
Kubernetes, etc.). In particular:

- Set `NODE_ENV=production` at **runtime**. Mushiki's default error handler
  reads `process.env.NODE_ENV` per request; production mode returns only
  `{"error":{"code":"internal_error","message":"Internal server error"}}`
  and does not include messages or stacks.
- Set `PORT`, `HOST`, secrets, and store endpoints at runtime. Do not bake
  secrets into the executable.
- Use `--env PREFIX_*` only for explicitly public build-time values that
  are safe to inline into the binary.

`bun run aot:contract` verifies both sides of this caveat: a default
AOT/trimmed binary ignores a `.env` file in its working directory, while
a binary compiled with `--compile-autoload-dotenv` loads it.

## Assets and imports

- **Static imports** are bundled into the executable. Keep application
  imports static so bundling, trimming, and AOT analysis can see them.
- **Embedded assets:** use a static `import path from "./asset.txt" with
  { type: "file" }`, or embed a file/directory with `--asset ./path`.
  `--asset` preserves the relative path and skips symlinks and empty
  directories. Imported `type: "file"` assets receive a content-hashed
  name unless `--asset-naming` is configured.
- **Reading embedded files:** inside a compiled executable,
  `import.meta.dir` points at the virtual embedded root (for example
  `/$bunfs/root` on Linux), not the source tree or process working
  directory. Read embedded files with `Bun.file(importedPath)` or
  `Bun.file(`${import.meta.dir}/...`)`. `Bun.embeddedFiles` lists embedded
  asset blobs, not bundled source files.
- **External files** are not embedded automatically. If the application
  needs files outside the executable, mount them at a stable absolute
  path and configure that path through the environment; never assume the
  current working directory or source layout.
- **Dynamic imports:** a non-constant `import(somePath)` or `require()`
  cannot be resolved at compile time and fails at runtime unless the file
  is included as an entry point or the build uses
  `--aot-allow-code-from-disk`. Do not enable that flag in production;
  keep imports static. Code splitting (`--splitting`) is not part of the
  supported Mushiki AOT deployment contract.

## No runtime code generation

Mushiki core and its bundled middleware do not use `eval()`, `new
Function()`, `vm`, or dynamic module loading. Production builds must keep
that property:

- Compile with `--disallow-code-generation-from-strings=strict` so any
  accidental string code generation throws `EvalError` instead of silently
  relying on runtime compilation.
- Avoid dependencies or user middleware that compile configuration or
  templates with `eval`/`new Function` at request time.
- `--trim` may conservatively report Bun runtime hooks (for example
  dynamic-import/plugin runtime support) as kept APIs when plugin
  composition is used. That is Bun's runtime surface, not Mushiki codegen.
  Review unexpected trim warnings; the production contract build keeps
  `--disallow-code-generation-from-strings=strict` enabled and runs the
  binary to prove the request path does not need runtime codegen.

## `bun check --aot --explain`

`bun run aot:explain` runs `bun check --aot --explain` and reports code
that AOT compiles to slower paths (untyped property reads, unknown call
results, etc.), worst first. `--explain=json` is available for tooling.
These findings are informational notes about performance, not compile
errors, and the report can contain notes even when the build is correct.
`bun run aot:contract` parses the JSON report, fails on error-level
findings, and then verifies the compiled binary's runtime behavior.

## Supported deployment assumptions

- **Runtime:** a standalone executable built for the deployment's OS,
  architecture, and libc. The executable bundles Bun; no separate runtime
  or `node_modules` tree is required.
- **Mushiki lifecycle:** use `app.start()` (or install equivalent signal
  handling) so `SIGINT`/`SIGTERM` trigger shutdown hooks. `app.start()`
  waits for `onShutdown` hooks before stopping the server; keep hooks
  bounded and let the orchestrator's termination grace period exceed
  them. `health()` reports `503` once shutdown starts if registered.
- **Stateful middleware:** `memoryStore()` (rate limiting) and
  `memorySessionStore()` (sessions) are single-process stores. Use a
  shared external store implementation for multi-instance deployments.
  Configure session cookie `Secure`/`SameSite` settings and
  `clientIp({ trustProxy })` for the TLS/proxy topology.
- **Health and errors:** production error responses never include stack
  traces or internal messages; `NODE_ENV=production` must be set at
  runtime as described above. `/health` is `no-store` and returns `503`
  while not ready or shutting down.
- **No runtime source tree:** do not rely on `bunfig.toml`, `.env`,
  `tsconfig.json`, or source files beside the executable unless
  explicitly opted in or mounted.

## Bun-only runtime and build notes

- **AOT and bytecode:** Bun 1.5.0 rejects `--bytecode` together with
  `bun compile`; keep the existing `bun compile --no-script --trim
  --minify` contract. Plain `bun build --compile --bytecode` adds a large
  sidecar for little startup gain and is not used here.
- **bunfig.toml:** the repository uses `bunfig.toml` only for safe
  project defaults (`telemetry = false`, stable test coverage behavior).
  Standalone AOT/trim executables do not autoload it; do not rely on it
  for production runtime configuration.
- **Runtime flags:** avoid `--smol` and JSC tuning flags in production.
  Measurements on Bun 1.5.0 showed they slow down request handling and
  tests; `--smol` is only a memory-constrained fallback.
- **Server options:** production apps may pass `development: false`,
  `maxRequestBodySize`, and `idleTimeout` through `app.start()` /
  `Bun.serve()` options. Long-lived SSE/streaming routes should pair with
  `idleTimeout(0)` where the proxy also allows it.
- **Static zero-copy:** static `Response`, `Bun.file()`, `HTMLBundle`, and
  `{ dir }` route values are passed through untouched only when no
  middleware or finalizer applies; adding middleware or finalizers wraps
  them and gives up the native fast path.

## CI and nightly checks

- **CI (`ci.yml`):** runs typecheck, type tests, the coverage gate (full
  test suite), the source smoke test, and `bun run soak`. The pinned Bun
  1.5.0 AOT job runs `aot:explain`, `aot:smoke`, and `aot:contract`.
- **Nightly (`nightly.yml`):** runs the nightly fast-check and mutation
  jobs, a larger `soak:nightly` run, the pinned Bun 1.5.0 AOT contract
  checks, and the benchmark report artifact.

`bun run soak` exercises bounded load with middleware, memory-growth
sanity, streamed backpressure/cancellation, graceful shutdown, and
bounded logger/store queues. It uses fixed workloads and generous bounds
rather than benchmark timing thresholds, so it is suitable for CI.
