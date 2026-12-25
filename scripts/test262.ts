/**
 * Run the TC39 test262 ECMAScript conformance suite with Node as the host.
 *
 * Default: a pinned, sparse test262 checkout is fetched into .cache/test262
 * and a small curated subset is run. Use --full for the complete suite or
 * --pattern <glob> (repeatable) for custom tests. The official harness is
 * invoked via `bunx test262-harness@10.0.0`; no Node dependency is added to
 * the package.
 *
 *   bun run test:test262
 *   bun run test:test262 -- --full
 *   bun run test:test262 -- --pattern 'test/built-ins/JSON/parse'
 *   bun run test:test262 -- --dir /path/to/test262 --pattern 'test/language/expressions/addition'
 */
const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")
const CACHE = `${ROOT}/.cache/test262`
const TEST262_COMMIT = "3bdf15a6e251c469fea90cc613486b84272785a7"
const REPO = "https://github.com/tc39/test262.git"

const DEFAULT_DIRS = [
  "test/language/expressions/addition",
  "test/language/expressions/equals",
  "test/built-ins/JSON/parse",
  "test/built-ins/Array/prototype/map",
]

type Args = {
  dir: string
  full: boolean
  patterns: string[]
  hostType: string
  hostPath: string
  help: boolean
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    dir: process.env.TEST262_DIR ?? CACHE,
    full: false,
    patterns: [],
    hostType: process.env.TEST262_HOST_TYPE ?? "node",
    hostPath: process.env.TEST262_HOST_PATH ?? "node",
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const next = () => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      return value
    }
    if (arg === "--full") args.full = true
    else if (arg === "--dir") args.dir = next()
    else if (arg === "--pattern") args.patterns.push(next())
    else if (arg === "--host-type") args.hostType = next()
    else if (arg === "--host-path") args.hostPath = next()
    else if (arg === "--help" || arg === "-h") args.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return args
}

function dirForPattern(pattern: string): string {
  const prefix = pattern.split(/[*?[{]/)[0]!
  if (prefix.endsWith("/")) return prefix.replace(/\/+$/, "")
  if (prefix.endsWith(".js")) return prefix.slice(0, prefix.lastIndexOf("/"))
  return prefix.replace(/\/[^/]*$/, "")
}

function run(command: string[], cwd: string, capture = false): { code: number; out: string } {
  const proc = Bun.spawnSync(command, {
    cwd,
    stdout: capture ? "pipe" : "inherit",
    stderr: capture ? "pipe" : "inherit",
  })
  const out = capture ? new TextDecoder().decode(proc.stdout) + new TextDecoder().decode(proc.stderr) : ""
  return { code: proc.exitCode, out }
}

function ensureCheckout(dir: string, dirs: string[], allowClone: boolean): void {
  const ready = Bun.file(`${dir}/harness/assert.js`).size > 0 || run(["test", "-f", `${dir}/harness/assert.js`], ROOT).code === 0
  if (!ready) {
    if (!allowClone) {
      throw new Error(`test262 checkout not found at ${dir}; pass --dir or omit it to auto-fetch`)
    }
    if (run(["test", "-d", dir], ROOT).code === 0) {
      run(["rm", "-rf", dir], ROOT)
    }
    run(["mkdir", "-p", dir], ROOT)
    const steps: string[][] = [
      ["git", "init", "-q"],
      ["git", "remote", "add", "origin", REPO],
      ["git", "fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", TEST262_COMMIT],
      ["git", "checkout", "-q", "FETCH_HEAD"],
      ["git", "sparse-checkout", "init", "--cone"],
      ["git", "sparse-checkout", "set", "harness", ...dirs],
    ]
    for (const step of steps) {
      const result = run(step, dir)
      if (result.code !== 0) throw new Error(`test262 setup failed: ${step.join(" ")}`)
    }
    return
  }
  // Extend the sparse checkout when a custom pattern points outside the
  // current cone; ignore failures for user-supplied non-git checkouts.
  run(["git", "sparse-checkout", "add", ...dirs], dir)
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(
      "usage: bun scripts/test262.ts [--full] [--dir path] [--pattern glob]... " +
        "[--host-type node] [--host-path node]",
    )
    return
  }

  const patterns = args.full
    ? ["test/**/*.js"]
    : args.patterns.length > 0
      ? args.patterns
      : DEFAULT_DIRS.map((dir) => `${dir}/*.js`)
  const dirs = args.full ? ["test"] : [...new Set(patterns.map(dirForPattern))]

  const allowClone = !process.env.TEST262_DIR && args.dir === CACHE
  ensureCheckout(args.dir, dirs, allowClone)

  const hostPath = args.hostPath.includes("/")
    ? args.hostPath
    : (Bun.which(args.hostPath) ?? args.hostPath)
  let failed = 0
  for (const pattern of patterns) {
    console.log(`\n=== test262 (${args.hostType}) ${pattern} ===`)
    const result = run(
      [
        "bunx",
        "test262-harness@10.0.0",
        "--host-type",
        args.hostType,
        "--host-path",
        hostPath,
        "--test262-dir",
        args.dir,
        "--error-for-failures=true",
        pattern,
      ],
      args.dir,
    )
    if (result.code !== 0) failed++
  }
  if (failed > 0) {
    console.error(`test262: ${failed} pattern(s) failed`)
    process.exit(1)
  }
  console.log("\ntest262: PASS")
}

await main()
