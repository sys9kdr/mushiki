/**
 * Scaffold a new public middleware subpath and its wiring (no dependencies).
 *
 *   bun run new:middleware <name> [--dry-run] [--symbol <symbol>] [--root <dir>]
 *
 * Creates `middleware/<name>.ts` and `middleware/<name>.test.ts`, then updates
 * `scripts/manifest.ts`, `package.json#exports`, the root `index.ts` export,
 * and the `scripts/size.ts` budget so `bun run wiring:check` stays in sync.
 * Existing files or wiring entries are never overwritten.
 */
import {
  INTERNAL_MIDDLEWARE_HELPERS,
  JSX_SUBPATHS,
  MIDDLEWARE_SUBPATHS,
} from "./manifest.ts"

const DEFAULT_ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const SYMBOL_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/

const JS_RESERVED_WORDS = new Set([
  "arguments",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "eval",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "with",
  "yield",
])

export const RESERVED_MIDDLEWARE_NAMES: ReadonlySet<string> = new Set([
  ...Object.keys(MIDDLEWARE_SUBPATHS),
  ...Object.keys(JSX_SUBPATHS),
  ...INTERNAL_MIDDLEWARE_HELPERS,
  "index",
  "jsx",
  "package.json",
])

/** Conservative starting budget; tighten it after implementing the middleware. */
export const DEFAULT_SIZE_BUDGET = { min: 4096, gzip: 2048 } as const

const MANIFEST_HEADER = "export const MIDDLEWARE_SUBPATHS: Record<string, string> = {"
const SIZE_HEADER = "export const BUDGETS: Record<string, Budget> = {"

const USAGE = `Usage: bun run new:middleware <name> [--dry-run] [--symbol <symbol>] [--root <dir>]

Creates middleware/<name>.ts and middleware/<name>.test.ts and updates
scripts/manifest.ts, package.json#exports, index.ts, and scripts/size.ts so
bun run wiring:check stays in sync. Existing files are never overwritten.`

export type CliOptions = {
  name: string
  symbol?: string
  root: string
  dryRun: boolean
  help: boolean
}

export type ScaffoldOptions = {
  root: string
  name: string
  symbol?: string
  dryRun?: boolean
}

export type ScaffoldResult = {
  name: string
  symbol: string
  dryRun: boolean
  files: string[]
  updated: string[]
  checklist: string[]
}

export type CliIo = {
  stdout: (text: string) => void
  stderr: (text: string) => void
}

type PackageJson = {
  exports?: Record<string, unknown>
  [key: string]: unknown
}

/** Derive the default camelCase export symbol from a kebab-case subpath name. */
export function middlewareSymbol(name: string): string {
  return name.replace(/-([a-z0-9])/g, (_match, char: string) => char.toUpperCase())
}

export function validateMiddlewareName(name: string): void {
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    throw new Error(
      `invalid middleware name ${JSON.stringify(name)}: use lowercase kebab-case (for example "rate-limit")`,
    )
  }
  if (RESERVED_MIDDLEWARE_NAMES.has(name)) {
    throw new Error(
      `middleware name ${JSON.stringify(name)} is reserved (existing subpath, internal helper, or reserved name)`,
    )
  }
  if (JS_RESERVED_WORDS.has(name)) {
    throw new Error(`middleware name ${JSON.stringify(name)} is a reserved JavaScript word`)
  }
}

export function validateSymbol(symbol: string): void {
  if (typeof symbol !== "string" || !SYMBOL_PATTERN.test(symbol) || JS_RESERVED_WORDS.has(symbol)) {
    throw new Error(
      `invalid export symbol ${JSON.stringify(symbol)}: use a valid non-reserved JavaScript identifier`,
    )
  }
}

export function renderMiddlewareSource(name: string, symbol: string): string {
  return `import type { Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"

/**
 * \`${name}\` middleware stub for \`mushiki/${name}\`.
 *
 * Replace this pass-through implementation with the middleware policy. Keep
 * \`markSingleNext\` only while the middleware calls \`next(ctx)\` at most once.
 */
export function ${symbol}(): Middleware {
  return markSingleNext((ctx, next) => next(ctx))
}
`
}

export function renderMiddlewareTest(name: string, symbol: string): string {
  return `import { describe, expect, test } from "bun:test"
import { ${symbol} } from "./${name}.ts"
import { runMiddleware } from "../test/helpers.ts"

describe("${name}", () => {
  test("passes through to the downstream handler", async () => {
    const { response } = await runMiddleware(${symbol}(), {
      terminal: () => new Response("ok"),
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("ok")
  })
})
`
}

export function wiringChecklist(name: string, symbol: string): string[] {
  return [
    `Implement \`${symbol}\` in middleware/${name}.ts and expand middleware/${name}.test.ts; keep imports relative and Bun-native.`,
    `Export any public option/state types from both middleware/${name}.ts and root index.ts.`,
    `Document \`mushiki/${name}\` in README.md (Common Middleware table/section) and update docs/middleware-status.md when applicable.`,
    `Add type-level coverage under test-d/ and include the new file in test-d/tsconfig.json when \`${symbol}\` exports public types or widens ctx.state.`,
    `Review the generated scripts/size.ts budget (${DEFAULT_SIZE_BUDGET.min} min / ${DEFAULT_SIZE_BUDGET.gzip} gzip) with \`bun run size\` and tighten it once implemented.`,
    `Add a bench scenario under bench/ and refresh baselines with \`bun run bench:update\` only after confirming no regression if \`${symbol}\` touches the hot path or must be zero-cost when inactive.`,
    `scripts/pack-check.ts and scripts/size.ts derive subpath lists from scripts/manifest.ts; no duplicate subpath list edits are needed.`,
    `Run \`bun run verify:coverage\` (and \`bun run aot:contract\` when relevant).`,
  ]
}

function objectKey(name: string): string {
  return SYMBOL_PATTERN.test(name) ? name : JSON.stringify(name)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function blockContainsKey(block: string, name: string): boolean {
  const escaped = escapeRegExp(name)
  const quoted = escapeRegExp(JSON.stringify(name))
  return new RegExp(`(?:^|\\n)\\s*(?:${quoted}|${escaped})\\s*:`, "m").test(block)
}

function extractBlock(source: string, header: string, file: string): {
  openIndex: number
  closeIndex: number
  block: string
} {
  const headerIndex = source.indexOf(header)
  if (headerIndex === -1) {
    throw new Error(`${file}: could not find "${header}"`)
  }
  const openIndex = headerIndex + header.length
  const closeIndex = source.indexOf("\n}", openIndex)
  if (closeIndex === -1) {
    throw new Error(`${file}: could not find the end of "${header}"`)
  }
  return { openIndex, closeIndex, block: source.slice(openIndex, closeIndex) }
}

function insertIntoBlock(source: string, header: string, entry: string, file: string): string {
  const { closeIndex, block } = extractBlock(source, header, file)
  const before = source.slice(0, closeIndex)
  const needsComma = block.trim().length > 0 && !/,\s*$/.test(before)
  return `${before}${needsComma ? "," : ""}\n  ${entry}${source.slice(closeIndex)}`
}

function appendIndexExport(source: string, name: string, symbol: string): string {
  const line = `export { ${symbol} } from "./middleware/${name}.ts"`
  const withNewline = source.endsWith("\n") ? source : `${source}\n`
  return `${withNewline}${line}\n`
}

function parsePackageJson(source: string): PackageJson {
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch (error) {
    throw new Error(`package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("package.json must contain a JSON object")
  }
  const pkg = parsed as PackageJson
  if (pkg.exports === null || typeof pkg.exports !== "object" || Array.isArray(pkg.exports)) {
    throw new Error("package.json#exports must be an object")
  }
  return pkg
}

function updatePackageSource(pkg: PackageJson, name: string): string {
  const exports = pkg.exports!
  exports[`./${name}`] = {
    types: `./dist/middleware/${name}.d.ts`,
    bun: `./middleware/${name}.ts`,
    default: `./middleware/${name}.ts`,
  }
  return `${JSON.stringify(pkg, null, 2)}\n`
}

async function readRequired(root: string, relative: string): Promise<string> {
  const file = Bun.file(`${root}/${relative}`)
  if (!(await file.exists())) {
    throw new Error(`missing ${relative} in ${root}; pass --root <mushiki-checkout>`)
  }
  return file.text()
}

export async function scaffoldMiddleware(options: ScaffoldOptions): Promise<ScaffoldResult> {
  const { root, name } = options
  const dryRun = options.dryRun ?? false
  validateMiddlewareName(name)
  const symbol = options.symbol ?? middlewareSymbol(name)
  validateSymbol(symbol)

  const relative = {
    source: `middleware/${name}.ts`,
    test: `middleware/${name}.test.ts`,
    manifest: "scripts/manifest.ts",
    packageJson: "package.json",
    index: "index.ts",
    size: "scripts/size.ts",
  }

  const conflicts: string[] = []
  if (await Bun.file(`${root}/${relative.source}`).exists()) {
    conflicts.push(`${relative.source} already exists`)
  }
  if (await Bun.file(`${root}/${relative.test}`).exists()) {
    conflicts.push(`${relative.test} already exists`)
  }

  const [manifestSource, packageSource, indexSource, sizeSource] = await Promise.all([
    readRequired(root, relative.manifest),
    readRequired(root, relative.packageJson),
    readRequired(root, relative.index),
    readRequired(root, relative.size),
  ])

  const manifestBlock = extractBlock(manifestSource, MANIFEST_HEADER, relative.manifest).block
  if (blockContainsKey(manifestBlock, name)) {
    conflicts.push(`${relative.manifest} already lists ${JSON.stringify(name)}`)
  }
  const sizeBlock = extractBlock(sizeSource, SIZE_HEADER, relative.size).block
  if (blockContainsKey(sizeBlock, name)) {
    conflicts.push(`${relative.size} BUDGETS already has ${JSON.stringify(name)}`)
  }

  const pkg = parsePackageJson(packageSource)
  if (Object.prototype.hasOwnProperty.call(pkg.exports, `./${name}`)) {
    conflicts.push(`${relative.packageJson}#exports already has "./${name}"`)
  }
  if (indexSource.includes(`./middleware/${name}.ts`)) {
    conflicts.push(`${relative.index} already references ./middleware/${name}.ts`)
  }

  if (conflicts.length > 0) {
    throw new Error(`refusing to overwrite existing scaffold/wiring:\n  - ${conflicts.join("\n  - ")}`)
  }

  const nextManifest = insertIntoBlock(
    manifestSource,
    MANIFEST_HEADER,
    `${objectKey(name)}: ${JSON.stringify(symbol)},`,
    relative.manifest,
  )
  const nextSize = insertIntoBlock(
    sizeSource,
    SIZE_HEADER,
    `${objectKey(name)}: { min: ${DEFAULT_SIZE_BUDGET.min}, gzip: ${DEFAULT_SIZE_BUDGET.gzip} },`,
    relative.size,
  )
  const nextPackage = updatePackageSource(pkg, name)
  const nextIndex = appendIndexExport(indexSource, name, symbol)

  if (!dryRun) {
    await Bun.write(`${root}/${relative.source}`, renderMiddlewareSource(name, symbol))
    await Bun.write(`${root}/${relative.test}`, renderMiddlewareTest(name, symbol))
    await Bun.write(`${root}/${relative.manifest}`, nextManifest)
    await Bun.write(`${root}/${relative.packageJson}`, nextPackage)
    await Bun.write(`${root}/${relative.index}`, nextIndex)
    await Bun.write(`${root}/${relative.size}`, nextSize)
  }

  return {
    name,
    symbol,
    dryRun,
    files: [relative.source, relative.test],
    updated: [relative.manifest, relative.packageJson, relative.index, relative.size],
    checklist: wiringChecklist(name, symbol),
  }
}

export function parseCliArgs(argv: readonly string[], defaultRoot = DEFAULT_ROOT): CliOptions {
  let name: string | undefined
  let symbol: string | undefined
  let root = defaultRoot
  let dryRun = false
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--") continue
    if (arg === "--dry-run") {
      dryRun = true
      continue
    }
    if (arg === "--help" || arg === "-h") {
      help = true
      continue
    }
    if (arg === "--symbol" || arg === "--root") {
      i += 1
      const value = argv[i]
      if (value === undefined || value === "" || value.startsWith("--")) {
        throw new Error(`${arg} requires a value\n${USAGE}`)
      }
      if (arg === "--symbol") symbol = value
      else root = value
      continue
    }
    if (arg.startsWith("-")) {
      throw new Error(`unknown option ${JSON.stringify(arg)}\n${USAGE}`)
    }
    if (name !== undefined) {
      throw new Error(`unexpected extra argument ${JSON.stringify(arg)}\n${USAGE}`)
    }
    name = arg
  }

  if (help) {
    return { name: name ?? "", symbol, root, dryRun, help: true }
  }
  if (name === undefined) {
    throw new Error(`missing middleware name\n${USAGE}`)
  }
  return { name, symbol, root, dryRun, help: false }
}

export function formatScaffoldResult(result: ScaffoldResult): string {
  const lines = [
    `new-middleware: ${result.dryRun ? "dry-run " : ""}${result.name} (${result.symbol})`,
  ]
  for (const file of result.files) {
    lines.push(`  ${result.dryRun ? "would create" : "created"}: ${file}`)
  }
  for (const file of result.updated) {
    lines.push(`  ${result.dryRun ? "would update" : "updated"}: ${file}`)
  }
  lines.push("wiring checklist:")
  for (const item of result.checklist) {
    lines.push(`  - ${item}`)
  }
  return `${lines.join("\n")}\n`
}

const defaultIo: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
}

export async function runNewMiddlewareCli(
  argv: readonly string[],
  io: CliIo = defaultIo,
  defaultRoot = DEFAULT_ROOT,
): Promise<number> {
  try {
    const options = parseCliArgs(argv, defaultRoot)
    if (options.help) {
      io.stdout(`${USAGE}\n`)
      return 0
    }
    const result = await scaffoldMiddleware({
      root: options.root,
      name: options.name,
      symbol: options.symbol,
      dryRun: options.dryRun,
    })
    io.stdout(formatScaffoldResult(result))
    return 0
  } catch (error) {
    io.stderr(`new-middleware: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

async function main(): Promise<void> {
  const exitCode = await runNewMiddlewareCli(process.argv.slice(2))
  if (exitCode !== 0) process.exit(exitCode)
}

if (import.meta.main) await main()
