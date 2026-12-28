# Publishing contract

Mushiki is published to npm as **`mushiki`**. Do not publish under `seiro`,
which belongs to an unrelated project.

## Runtime and distribution model

- **Bun is the runtime.** Mushiki ships TypeScript source (`index.ts`,
  `middleware/*.ts`, and `jsx/*.ts`) and relies on Bun executing
  TypeScript directly. There is no JavaScript build and Node.js/non-Bun
  runtimes are not supported.
- **Declarations are generated, not committed.** `prepack` runs
  `bun run build:types`, which runs `tsc -p tsconfig.build.json`
  (declaration-only emit into `dist/`) and rewrites relative `.ts` specifiers in
  the generated `.d.ts` files to `.js` so `moduleResolution: "nodenext"`
  consumers resolve the sibling `.d.ts` files. `dist/` is gitignored.
- **Exports are explicit.** The root `.` entry exports the core application API
  only (`App`, `createApp`, `createAppWithOptions`, `defineRoutes`,
  `forkContext`, and lifecycle helpers); middleware, response helpers, and
  other policies are imported from explicit subpaths (public types remain available
  from the root as type-only exports). `package.json#exports`
  enumerates the root `.`,
  `./package.json`, each public middleware subpath (`./cors`, `./helmet`,
  `./rate-limit`, `./jwt`, ...), and the JSX/SSR runtime (`./jsx`,
  `./jsx/jsx-runtime`, `./jsx/jsx-dev-runtime`).
  Each middleware subpath maps `types` to `dist/middleware/<name>.d.ts` and
  `bun`/`default` to `middleware/<name>.ts`; the JSX subpaths map to
  `dist/jsx/*.d.ts` and `jsx/*.ts`. There are no wildcard exports; internal
  helper modules (for example `core.ts`, `internal.ts`, `lifecycle.ts`,
  `multipart.ts`, `openapi-shared.ts`, `file-shared.ts`, `scope-match.ts`,
  `symbols.ts`, `thenable.ts`, and `finalize.ts`) are shipped for runtime
  imports but are not importable as package subpaths. `package.json#sideEffects`
  is `false` so consumers can tree-shake unused exports.
- **Tarball contents.** `package.json#files` ships `index.ts`, non-test
  `middleware/*.ts`, non-test `jsx/*.ts`, generated `dist/**/*.d.ts`,
  `docs/*.md`, `README.md`, and `LICENSE`. Tests (`**/*.test.ts`,
  `**/*.test.tsx`, `test/`, `test-d/`) are excluded.
- **Peer dependencies.** `@types/bun` is an optional peer; `typescript` is a
  devDependency used only for declaration generation and is not installed by
  consumers.

Subpath names become semver commitments once published: adding a subpath is a
minor change, removing or renaming one is a major change.

## Verification

`bun run pack:check` (`scripts/pack-check.ts`) is the publishing contract gate.
It packs the package with `npm pack` (running `prepack`), then in a clean
temporary project it:

1. checks the tarball file list contains no tests, includes declarations/docs,
   and contains every `exports` target;
2. installs the tarball with `npm install` and fails on peer-dependency warnings
   or if `typescript` is installed;
3. typechecks a fixture under TypeScript `nodenext` importing the root, every
   middleware subpath (including `mushiki/jwt`), the JSX runtime subpaths, and
   `mushiki/package.json`;
4. runs hello-world and JSX transform smoke tests under Bun;
5. confirms an unlisted subpath (e.g. `mushiki/internal`) fails to
   resolve in both TypeScript and Bun.

`bun run verify` includes `wiring:check`, `docs:check`, `mutation --list`,
`size --gate`, and `pack:check`, and CI runs those checks in the `verify` job.
`bun run docs:check` validates local links/images and file references, balanced
code fences, English-only docs, the absence of test-count statements,
`mushiki/<subpath>` references against `package.json#exports`, and package
name/version/tarball references in the docs. Public subpath
metadata lives in `scripts/manifest.ts` (middleware subpaths, JSX subpaths, and
the internal middleware helper allowlist); `scripts/pack-check.ts` and
`scripts/size.ts` derive their subpath lists from it. `bun run wiring:check`
validates that `package.json#exports`, middleware source files, size budgets,
and tsconfig includes stay in sync with the manifest.

## Adding a middleware subpath

Scaffold a new public middleware subpath from the repository root:

```sh
bun run new:middleware <name> --dry-run
bun run new:middleware <name>
```

`<name>` must be lowercase kebab-case and must not collide with an existing
subpath, internal helper, or JavaScript reserved word. The generator refuses
to overwrite existing files or wiring entries. It creates
`middleware/<name>.ts` (a pass-through `Middleware` stub) and
`middleware/<name>.test.ts`, and updates `scripts/manifest.ts`,
`package.json#exports`, and the `scripts/size.ts` budget so
`bun run wiring:check` stays green (the root `index.ts` stays core-only;
the middleware is exposed through its subpath). `--dry-run` prints the planned
files and edits without writing; `--root <path>` targets another checkout
(useful for tests), and `--symbol <name>` overrides the camelCase export symbol
derived from `<name>`.

After scaffolding, finish the wiring checklist:

- Implement the middleware and its tests; keep imports relative and
  Bun-native, and export any public option/state types from the subpath (add
  type-only re-exports to root `index.ts` when consumers should import the
  types from the root).
- Add a short section/row to `README.md` and update
  `docs/middleware-status.md` if the policy corresponds to a tracked idea.
- Add type-level coverage under `test-d/` and include the new file in
  `test-d/tsconfig.json` when the middleware exports types or widens state.
- Adjust the scaffold's `scripts/size.ts` budget after measuring with
  `bun run size` (the budget is a ceiling, not a target).
- If the middleware touches the hot path or is inactive by default, add a
  scenario under `bench/` and refresh baselines with `bun run bench:update`
  only after confirming there is no real regression.
- `scripts/pack-check.ts` and `scripts/size.ts` derive their subpath lists
  from `scripts/manifest.ts`, so no duplicate subpath lists need editing.
- Run `bun run verify:coverage` (and `bun run aot:contract` when relevant).

## npm name restriction and fallback distribution

Publishing `mushiki` to npm currently fails with `403 Forbidden` because npm's
similarity check compares it to the unrelated package `shiki`:

```text
403 Forbidden - PUT https://registry.npmjs.org/mushiki
Package name too similar to existing package shiki;
try renaming your package to '@sys9kdr/mushiki' and publishing with
'npm publish --access=public' instead
```

Do **not** rename the package/brand to work around this. Keep
`package.json#name` as `mushiki` and try these options in order:

1. **Ask npm support for a manual review/exception.** Send the ready-to-send
   request in [`.github/npm-name-support-request.md`](../.github/npm-name-support-request.md)
   to `support@npmjs.com`. `shiki` is an unrelated syntax highlighter, the
   project is a Bun middleware framework, and the request asks for a manual
   name exception rather than a rename. Do not rename `package.json` while
   this is pending.
2. **Distribute the tarball through GitHub Releases.** If npm support refuses
   or takes too long, run the guarded release workflow with
   `github_release: true` (and `publish: false`) to pack the tarball and attach
   it to a `v<version>` GitHub Release. Users can install it without an npm
   name change:

   ```sh
   bun add https://github.com/sys9kdr/mushiki/releases/download/v0.2.0/mushiki-0.2.0.tgz
   # or from the repository directly:
   bun add github:sys9kdr/mushiki
   ```

   `package.json#name` stays `mushiki`, so imports remain
   `import { createApp } from "mushiki"`. Locally,
   `bun run pack` produces the same tarball (`mushiki-<version>.tgz`) for
   manual upload.
3. **Last-resort scoped fallback (only with maintainer approval).** Publish
   `@sys9kdr/mushiki` (or an org scope) with `--access public`. Keep the
   GitHub repository and brand as Mushiki; document an npm alias if desired so
   imports can stay `mushiki`. This is distribution-only and must not silently
   change the package identity.

Do not use `mushiki-bun`/`mushiki-server` as a silent rename. Keep
`pack:check` validating the tarball install/import contract in every case.

## Release checklist

1. Start from a clean `main` checkout with dependencies installed.
2. Run `bun run verify:coverage` and `bun run aot:contract` (or the full CI
   matrix).
3. Bump `version` in `package.json` (keep `bun.lock` workspace metadata in sync
   with `bun install --lockfile-only`). Never reuse a published version.
4. Run `bun run pack:check` and inspect the reported tarball size/file count.
5. Commit the version bump, tag it (`v<version>`), and push the commit/tag.
6. Publish through the guarded `.github/workflows/release.yml` workflow
   (`workflow_dispatch` with `publish: true`, protected `npm` environment) or,
   for an authorized maintainer release from CI, `npm publish --access public
   --provenance`. If the npm name is still blocked, use `github_release: true`
   instead to attach the tarball to the GitHub Release. The workflow inputs are
   `ref` (string, default `main`), `publish` (boolean, default `false`), and
   `github_release` (boolean, default `false`). It checks out `ref`, runs
   `bun run verify`, `bun run coverage:gate`, and `bun run soak` before packing,
   defaults to a dry run (`npm pack --dry-run`) when neither option is set, and
   rejects `publish` and `github_release` both being true. It does not run
   `aot:contract`, so run that locally or rely on CI before tagging. The `npm`
   environment should require reviewers; configure npm trusted publishing
   (OIDC) or the `NPM_TOKEN` secret before a real publish.
7. Confirm with `npm view mushiki version` and a fresh `pack:check`
   against the published version when practical (or verify the GitHub Release
   asset and `bun add` the tarball URL).

Local packing: `bun run pack` creates `mushiki-<version>.tgz` (gitignored).
Do not commit tarballs or `dist/`.

## Rollback

Prefer `npm deprecate mushiki@<version> "<reason>"` and publish a fixed
version. Unpublishing is only possible within npm's 72-hour window and breaks
consumers; never republish the same version number.
