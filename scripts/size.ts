/**
 * Bundle size report (no dependencies).
 *
 * Builds representative consumer entries with `Bun.build({ target: "bun",
 * minify: true })` and reports minified and gzip byte sizes. Covers the
 * minimal `mushiki/tiny` app, the root minimal app, all root exports, and each
 * public middleware subpath as a standalone entry.
 *
 * Usage:
 *   bun scripts/size.ts [--gate]
 *
 * With `--gate`, each measured entry is checked against the budgets below and
 * the process exits 1 when any budget is exceeded.
 */
const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")

type Entry = { name: string; code: string }
type Budget = { min: number; gzip: number }

const entry = (name: string, code: string): Entry => ({ name, code })
const importPath = (relative: string) => JSON.stringify(`${ROOT}/${relative}`)

const minimalApp = (entryPath: string) => `import { createApp } from ${importPath(entryPath)}
const app = createApp().get("/", () => new Response("ok"))
export const config = app.toBun()
`

const MIDDLEWARE = [
  "accepts",
  "combine",
  "cors",
  "helmet",
  "body",
  "validate",
  "logger",
  "compress",
  "cookie",
  "auth",
  "session",
  "cache",
  "rate-limit",
  "request-id",
  "response",
  "csrf",
  "proxy",
  "static",
  "sse",
  "timeout",
  "health",
  "etag",
  "file",
  "headers",
  "jwt",
  "observe",
  "metrics",
  "client-ip",
  "ip-restriction",
  "overload",
  "server-timing",
  "cache-policy",
  "idle-timeout",
  "cron",
  "http-error",
  "static-dir",
  "route-meta",
  "openapi",
  "openapi-docs",
  "mcp",
  "mcp-endpoint",
  "llms",
  "client",
  "testing",
  "validate-response",
  "validate-request",
  "derive",
  "plugin",
] as const

const ENTRIES: Entry[] = [
  entry("tiny", minimalApp("tiny.ts")),
  entry("root-minimal", minimalApp("index.ts")),
  entry("root-all", `export * from ${importPath("index.ts")}\n`),
  ...MIDDLEWARE.map((name) =>
    entry(name, `export * from ${importPath(`middleware/${name}.ts`)}\n`),
  ),
]

// Budgets are in bytes. The tiny entry targets <= 15 KiB minified / <= 5 KiB
// gzip, below Hono's minimal app (~19.8 KiB min / ~8.1 KiB gzip).
// `response` and `sse` include async-iterable streaming conversion, abort
// cleanup, and `textStream`; the `root-all` gzip budget follows that growth.
const BUDGETS: Record<string, Budget> = {
  tiny: { min: 15 * 1024, gzip: 5200 },
  "root-minimal": { min: 64 * 1024, gzip: 20 * 1024 },
  "root-all": { min: 260 * 1024, gzip: 82 * 1024 },
  accepts: { min: 3200, gzip: 1400 },
  combine: { min: 5000, gzip: 2000 },
  cors: { min: 3500, gzip: 1600 },
  helmet: { min: 7000, gzip: 2600 },
  body: { min: 15500, gzip: 5700 },
  validate: { min: 8400, gzip: 3200 },
  logger: { min: 6300, gzip: 2700 },
  compress: { min: 4500, gzip: 2000 },
  cookie: { min: 3400, gzip: 1500 },
  auth: { min: 11000, gzip: 4200 },
  session: { min: 11000, gzip: 4300 },
  cache: { min: 13000, gzip: 4600 },
  "rate-limit": { min: 8200, gzip: 3300 },
  "request-id": { min: 4800, gzip: 1950 },
  response: { min: 3800, gzip: 1500 },
  csrf: { min: 14500, gzip: 5100 },
  proxy: { min: 18000, gzip: 6500 },
  static: { min: 14000, gzip: 5200 },
  sse: { min: 4200, gzip: 1750 },
  timeout: { min: 5500, gzip: 2400 },
  health: { min: 1300, gzip: 700 },
  etag: { min: 7300, gzip: 2900 },
  file: { min: 9200, gzip: 3900 },
  headers: { min: 3100, gzip: 1300 },
  jwt: { min: 20500, gzip: 7100 },
  observe: { min: 2800, gzip: 1400 },
  metrics: { min: 5700, gzip: 2400 },
  "client-ip": { min: 6600, gzip: 2700 },
  "ip-restriction": { min: 9000, gzip: 3700 },
  overload: { min: 8000, gzip: 3300 },
  "server-timing": { min: 8200, gzip: 3100 },
  "cache-policy": { min: 1900, gzip: 900 },
  "idle-timeout": { min: 700, gzip: 500 },
  cron: { min: 3400, gzip: 1400 },
  "http-error": { min: 5000, gzip: 2200 },
  "static-dir": { min: 7400, gzip: 2900 },
  "route-meta": { min: 5200, gzip: 2000 },
  openapi: { min: 8500, gzip: 3200 },
  "openapi-docs": { min: 16000, gzip: 5500 },
  mcp: { min: 5000, gzip: 2100 },
  "mcp-endpoint": { min: 21 * 1024, gzip: 7400 },
  llms: { min: 1500, gzip: 800 },
  client: { min: 9000, gzip: 3400 },
  testing: { min: 15000, gzip: 5800 },
  "validate-response": { min: 12000, gzip: 4500 },
  "validate-request": { min: 30000, gzip: 10000 },
  derive: { min: 2500, gzip: 1100 },
  plugin: { min: 4500, gzip: 1800 },
}

type Measurement = {
  name: string
  min: number
  gzip: number
  budget?: Budget
}

async function measure(root: string, entryDef: Entry, tempDir: string): Promise<Measurement> {
  const safe = entryDef.name.replace(/[^A-Za-z0-9_-]/g, "_")
  const path = `${tempDir}/${safe}.entry.ts`
  await Bun.write(path, entryDef.code)
  const result = await Bun.build({
    entrypoints: [path],
    target: "bun",
    minify: true,
  })
  if (!result.success || result.outputs.length === 0) {
    const logs = result.logs.map((log) => log.message).join("\n")
    throw new Error(`size: build failed for ${entryDef.name}${logs ? `\n${logs}` : ""}`)
  }
  const output = await result.outputs[0]!.text()
  const gzip = Bun.gzipSync(new TextEncoder().encode(output)).length
  return { name: entryDef.name, min: output.length, gzip, budget: BUDGETS[entryDef.name] }
}

function formatBytes(bytes: number): string {
  return bytes.toString().padStart(7)
}

async function main() {
  const gate = process.argv.includes("--gate")
  const tmpResult = Bun.spawnSync(["mktemp", "-d"])
  if (tmpResult.exitCode !== 0) {
    console.error("size: mktemp -d failed")
    process.exit(1)
  }
  const tempDir = new TextDecoder().decode(tmpResult.stdout).trim()
  const measurements: Measurement[] = []
  try {
    for (const entryDef of ENTRIES) {
      measurements.push(await measure(ROOT, entryDef, tempDir))
    }
  } finally {
    Bun.spawnSync(["rm", "-rf", tempDir])
  }

  const nameWidth = Math.max(12, ...measurements.map((m) => m.name.length))
  console.log("size: bun build (target=bun, minify)")
  console.log(
    `${"entry".padEnd(nameWidth)}  ${"min B".padStart(7)}  ${"gzip B".padStart(7)}  ${"min KiB".padStart(7)}  ${"gzip KiB".padStart(8)}`,
  )
  for (const m of measurements) {
    console.log(
      `${m.name.padEnd(nameWidth)}  ${formatBytes(m.min)}  ${formatBytes(m.gzip)}  ` +
        `${(m.min / 1024).toFixed(2).padStart(7)}  ${(m.gzip / 1024).toFixed(2).padStart(8)}`,
    )
  }

  if (!gate) return

  const failures: string[] = []
  for (const m of measurements) {
    if (!m.budget) continue
    if (m.min > m.budget.min) {
      failures.push(`${m.name}: min ${m.min} > budget ${m.budget.min}`)
    }
    if (m.gzip > m.budget.gzip) {
      failures.push(`${m.name}: gzip ${m.gzip} > budget ${m.budget.gzip}`)
    }
  }
  if (failures.length > 0) {
    for (const failure of failures) console.error(`size: over budget: ${failure}`)
    process.exit(1)
  }
  console.log(`size: gate ok (${measurements.length} entries within budget)`)
}

await main()
