/**
 * Generate the published declaration files.
 *
 * Runs `tsc -p tsconfig.build.json` (declaration-only emit into `dist/`), then
 * rewrites relative `.ts` import/export specifiers in the generated `.d.ts`
 * files to `.js`. Source modules import each other with `.ts` extensions so
 * Bun can execute them directly; TypeScript's `nodenext` resolution in a
 * consumer expects `.js` specifiers, which it maps to the sibling `.d.ts`
 * files shipped alongside them.
 *
 *   bun scripts/build-types.ts
 */
const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")

const tsc = Bun.spawn(["bun", `${ROOT}/node_modules/typescript/bin/tsc`, "-p", `${ROOT}/tsconfig.build.json`], {
  cwd: ROOT,
  stdout: "inherit",
  stderr: "inherit",
})
const code = await tsc.exited
if (code !== 0) process.exit(code)

let rewritten = 0
for await (const relative of new Bun.Glob("**/*.d.ts").scan({ cwd: `${ROOT}/dist` })) {
  const path = `${ROOT}/dist/${relative}`
  const source = await Bun.file(path).text()
  const next = source.replace(/(["'])(\.{1,2}\/[^"']*)\.ts\1/g, "$1$2.js$1")
  if (next !== source) {
    await Bun.write(path, next)
    rewritten++
  }
}

console.log(`types: generated declarations in dist/ (rewrote ${rewritten} file(s) to .js specifiers)`)
