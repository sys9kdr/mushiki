/**
 * Public wiring consistency check (no dependencies).
 *
 *   bun run wiring:check
 *
 * Validates that the single subpath manifest (`scripts/manifest.ts`) stays in
 * sync with the repository wiring:
 * - `package.json#exports` matches root + `./package.json` + manifest
 *   middleware/JSX subpaths exactly, and source targets exist;
 * - every public middleware source exists, and every non-test
 *   `middleware/*.ts` is either public or an explicit internal helper;
 * - `scripts/size.ts` has a budget for every manifest entry and no stale keys;
 * - `scripts/pack-check.ts` and `scripts/size.ts` import their subpath lists
 *   from the manifest instead of duplicating them;
 * - `tsconfig.build.json` and `test-d/tsconfig.json` do not reference removed
 *   files.
 */
import {
  INTERNAL_MIDDLEWARE_HELPERS,
  JSX_SUBPATHS,
  MIDDLEWARE_SUBPATHS,
} from "./manifest.ts"
import { BUDGETS } from "./size.ts"

const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")

const problems: string[] = []
const fail = (message: string) => problems.push(message)
const sorted = (values: Iterable<string>) => [...values].sort()

type ExportTarget = string | { types?: string; bun?: string; default?: string }
type PackageJson = { exports?: Record<string, ExportTarget> }

function expectedExports(): Record<string, ExportTarget> {
  const expected: Record<string, ExportTarget> = {
    ".": {
      types: "./dist/index.d.ts",
      bun: "./index.ts",
      default: "./index.ts",
    },
    "./package.json": "./package.json",
  }
  for (const name of Object.keys(MIDDLEWARE_SUBPATHS)) {
    expected[`./${name}`] = {
      types: `./dist/middleware/${name}.d.ts`,
      bun: `./middleware/${name}.ts`,
      default: `./middleware/${name}.ts`,
    }
  }
  for (const [name, spec] of Object.entries(JSX_SUBPATHS)) {
    const declaration = spec.file.replace(/\.ts$/, ".d.ts")
    expected[`./${name}`] = {
      types: `./dist/${declaration}`,
      bun: `./${spec.file}`,
      default: `./${spec.file}`,
    }
  }
  return expected
}

async function checkExports(): Promise<void> {
  const raw = await Bun.file(`${ROOT}/package.json`).text()
  let pkg: PackageJson
  try {
    pkg = JSON.parse(raw) as PackageJson
  } catch (error) {
    fail(`package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  if (!pkg.exports || typeof pkg.exports !== "object" || Array.isArray(pkg.exports)) {
    fail("package.json#exports must be an object")
    return
  }
  const actual = pkg.exports
  const expected = expectedExports()
  const actualKeys = new Set(Object.keys(actual))

  for (const key of sorted(new Set([...Object.keys(expected), ...actualKeys]))) {
    if (!(key in expected)) {
      fail(`package.json#exports has unlisted export "${key}"`)
      continue
    }
    if (!actualKeys.has(key)) {
      fail(`package.json#exports is missing "${key}"`)
      continue
    }
    const want = expected[key]!
    const got = actual[key]!
    if (typeof want === "string") {
      if (typeof got !== "string" || got !== want) {
        fail(`package.json#exports["${key}"] must be "${want}"`)
      }
      continue
    }
    if (typeof got !== "object" || got === null || Array.isArray(got)) {
      fail(`package.json#exports["${key}"] must be an object with types/bun/default`)
      continue
    }
    const fields = Object.keys(got).sort()
    if (fields.join(",") !== "bun,default,types") {
      fail(`package.json#exports["${key}"] must have exactly types, bun, default targets`)
    }
    for (const field of ["types", "bun", "default"] as const) {
      if (got[field] !== want[field]) {
        fail(
          `package.json#exports["${key}"].${field} must be ${JSON.stringify(want[field])} ` +
            `(got ${JSON.stringify(got[field])})`,
        )
      }
    }
  }

  // Every source target (anything not generated under dist/) must exist in the
  // repository. dist/ declarations are verified after build by pack:check.
  for (const [subpath, target] of Object.entries(actual)) {
    const targets = typeof target === "string" ? [target] : [target?.types, target?.bun, target?.default]
    for (const value of targets) {
      if (!value) continue
      if (!value.startsWith("./")) {
        fail(`package.json#exports["${subpath}"] target "${value}" must start with "./"`)
        continue
      }
      if (value.startsWith("./dist/")) continue
      if (!(await Bun.file(`${ROOT}/${value.slice(2)}`).exists())) {
        fail(`package.json#exports["${subpath}"] target "${value}" does not exist`)
      }
    }
  }
}

async function checkMiddlewareFiles(): Promise<void> {
  const publicNames = new Set(Object.keys(MIDDLEWARE_SUBPATHS))
  const helperNames = new Set<string>(INTERNAL_MIDDLEWARE_HELPERS)
  if (helperNames.size !== INTERNAL_MIDDLEWARE_HELPERS.length) {
    fail("scripts/manifest.ts INTERNAL_MIDDLEWARE_HELPERS contains duplicates")
  }

  const sourceFiles = new Set<string>()
  for await (const name of new Bun.Glob("*.ts").scan({ cwd: `${ROOT}/middleware` })) {
    if (name.endsWith(".test.ts") || name.endsWith(".test.tsx")) continue
    sourceFiles.add(name)
  }

  for (const name of sorted(publicNames)) {
    if (!sourceFiles.has(`${name}.ts`)) {
      fail(`public middleware subpath "${name}" has no source middleware/${name}.ts`)
    }
    if (helperNames.has(name)) {
      fail(`middleware "${name}" is listed as both public and an internal helper`)
    }
  }
  for (const helper of sorted(helperNames)) {
    if (publicNames.has(helper)) continue
    if (!sourceFiles.has(`${helper}.ts`)) {
      fail(`internal helper allowlist entry "${helper}" has no source middleware/${helper}.ts`)
    }
  }
  for (const file of sorted(sourceFiles)) {
    const base = file.replace(/\.ts$/, "")
    if (!publicNames.has(base) && !helperNames.has(base)) {
      fail(
        `middleware/${file} is not in scripts/manifest.ts ` +
          `(add a public subpath or INTERNAL_MIDDLEWARE_HELPERS entry)`,
      )
    }
  }

  const jsxFiles = new Set<string>()
  for (const spec of Object.values(JSX_SUBPATHS)) {
    if (!(await Bun.file(`${ROOT}/${spec.file}`).exists())) {
      fail(`JSX subpath source ${spec.file} does not exist`)
    }
    if (spec.symbols.length === 0) fail(`JSX subpath ${spec.file} has no fixture symbols`)
    jsxFiles.add(spec.file)
  }
  for await (const name of new Bun.Glob("*.ts").scan({ cwd: `${ROOT}/jsx` })) {
    if (name.endsWith(".test.ts") || name.endsWith(".test.tsx")) continue
    const relative = `jsx/${name}`
    if (!jsxFiles.has(relative)) {
      fail(`${relative} is not listed in scripts/manifest.ts JSX_SUBPATHS`)
    }
  }
}

async function checkSizeBudgets(): Promise<void> {
  const expected = new Set<string>([
    "root-minimal",
    "root-all",
    ...Object.keys(MIDDLEWARE_SUBPATHS),
  ])
  const actual = new Set(Object.keys(BUDGETS))
  for (const name of sorted(expected)) {
    if (!actual.has(name)) fail(`scripts/size.ts BUDGETS is missing "${name}"`)
  }
  for (const name of sorted(actual)) {
    if (!expected.has(name)) fail(`scripts/size.ts BUDGETS has stale key "${name}"`)
  }
  for (const [name, budget] of Object.entries(BUDGETS)) {
    if (!Number.isInteger(budget.min) || budget.min <= 0) {
      fail(`scripts/size.ts BUDGETS["${name}"].min must be a positive integer`)
    }
    if (!Number.isInteger(budget.gzip) || budget.gzip <= 0) {
      fail(`scripts/size.ts BUDGETS["${name}"].gzip must be a positive integer`)
    }
  }
}

async function checkScriptUsesManifest(
  script: string,
  symbols: string[],
  forbidden: RegExp,
  forbiddenLabel: string,
): Promise<void> {
  const source = await Bun.file(`${ROOT}/scripts/${script}`).text()
  const imported = new Set<string>()
  for (const match of source.matchAll(/import\s*\{([\s\S]*?)\}\s*from\s*["']\.\/manifest\.ts["']/g)) {
    for (const part of match[1]!.split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "")
      const name = cleaned.split(/\s+as\s+/)[0]!.trim()
      if (name) imported.add(name)
    }
  }
  for (const symbol of symbols) {
    if (!imported.has(symbol)) {
      fail(`scripts/${script} must import ${symbol} from ./manifest.ts`)
    }
  }
  if (forbidden.test(source)) {
    fail(`scripts/${script} declares ${forbiddenLabel} locally; derive it from scripts/manifest.ts`)
  }
}

async function checkTsconfigIncludes(file: string, baseDir: string): Promise<void> {
  const raw = await Bun.file(`${ROOT}/${file}`).text()
  let parsed: { include?: unknown }
  try {
    parsed = JSON.parse(raw) as { include?: unknown }
  } catch (error) {
    fail(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  if (!Array.isArray(parsed.include)) {
    fail(`${file} must have an include array`)
    return
  }
  for (const entry of parsed.include) {
    if (typeof entry !== "string") {
      fail(`${file} include entries must be strings`)
      continue
    }
    if (entry.includes("*") || entry.includes("?") || entry.includes("[")) continue
    const target = (baseDir ? `${baseDir}/${entry}` : entry).replace(/^\.\//, "")
    if (!(await Bun.file(`${ROOT}/${target}`).exists())) {
      fail(`${file} include references missing file "${entry}"`)
    }
  }
}

async function main(): Promise<void> {
  await checkExports()
  await checkMiddlewareFiles()
  await checkSizeBudgets()
  await checkScriptUsesManifest(
    "pack-check.ts",
    ["MIDDLEWARE_SUBPATHS", "JSX_SUBPATHS"],
    /\b(?:const|let|var)\s+(?:SUBPATHS|JSX_SUBPATHS|MIDDLEWARE)\b/,
    "a duplicate SUBPATHS/JSX_SUBPATHS/MIDDLEWARE list",
  )
  await checkScriptUsesManifest(
    "size.ts",
    ["MIDDLEWARE_SUBPATHS"],
    /\b(?:const|let|var)\s+MIDDLEWARE\b/,
    "a duplicate MIDDLEWARE list",
  )
  await checkTsconfigIncludes("tsconfig.build.json", "")
  await checkTsconfigIncludes("test-d/tsconfig.json", "test-d")

  if (problems.length > 0) {
    for (const problem of sorted(problems)) console.error(`wiring: ${problem}`)
    console.error(`wiring: ${problems.length} problem(s)`)
    process.exit(1)
  }
  console.log(
    `wiring: ok (${Object.keys(MIDDLEWARE_SUBPATHS).length} middleware subpaths, ` +
      `${Object.keys(JSX_SUBPATHS).length} JSX subpaths, ` +
      `${INTERNAL_MIDDLEWARE_HELPERS.length} internal helpers)`,
  )
}

if (import.meta.main) await main()
