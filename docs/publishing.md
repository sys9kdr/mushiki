# Publishing contract

Mushiki is published to npm as **`mushiki`**. Do not publish under `seiro`,
which belongs to an unrelated project.

## Runtime and distribution model

- **Bun is the runtime.** Mushiki ships TypeScript source (`index.ts`,
  `tiny.ts`, `middleware/*.ts`, and `jsx/*.ts`) and relies on Bun executing
  TypeScript directly. There is no JavaScript build and Node.js/non-Bun
  runtimes are not supported.
- **Declarations are generated, not committed.** `prepack` runs
  `bun run build:types`, which runs `tsc -p tsconfig.build.json`
  (declaration-only emit into `dist/`) and rewrites relative `.ts` specifiers in
  the generated `.d.ts` files to `.js` so `moduleResolution: "nodenext"`
  consumers resolve the sibling `.d.ts` files. `dist/` is gitignored.
- **Exports are explicit.** `package.json#exports` enumerates the root `.`,
  `./tiny` (minimal core), `./package.json`, each public middleware subpath
  (`./cors`, `./helmet`, `./rate-limit`, ...), and the JSX/SSR runtime (`./jsx`,
  `./jsx/jsx-runtime`, `./jsx/jsx-dev-runtime`). `./tiny` maps `types` to
  `dist/tiny.d.ts` and `bun`/`default` to `tiny.ts`; each middleware subpath
  maps `types` to `dist/middleware/<name>.d.ts` and `bun`/`default` to
  `middleware/<name>.ts`; the JSX subpaths map to `dist/jsx/*.d.ts` and
  `jsx/*.ts`. There are no wildcard exports; internal helpers (`internal.ts`,
  `lifecycle.ts`, `multipart.ts`) are shipped for runtime imports but are not
  importable as package subpaths. `package.json#sideEffects` is `false` so
  consumers can tree-shake unused exports.
- **Tarball contents.** `package.json#files` ships `index.ts`, `tiny.ts`,
  non-test `middleware/*.ts`, non-test `jsx/*.ts`, generated `dist/**/*.d.ts`,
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
3. typechecks a fixture under TypeScript `nodenext` importing the root, the
   tiny entry, every middleware subpath, the JSX runtime subpaths, and
   `mushiki/package.json`;
4. runs hello-world and JSX transform smoke tests under Bun;
5. confirms an unlisted subpath (e.g. `mushiki/internal`) fails to
   resolve in both TypeScript and Bun.

`bun run verify` includes `pack:check`, and CI runs it in the `verify` job.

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
   --provenance`. The workflow runs verification first and defaults to a dry
   run when `publish` is false.
7. Confirm with `npm view mushiki version` and a fresh `pack:check`
   against the published version when practical.

Local packing: `bun run pack` creates `sys9kdr-mushiki-<version>.tgz` (gitignored).
Do not commit tarballs or `dist/`.

## Rollback

Prefer `npm deprecate mushiki@<version> "<reason>"` and publish a fixed
version. Unpublishing is only possible within npm's 72-hour window and breaks
consumers; never republish the same version number.
