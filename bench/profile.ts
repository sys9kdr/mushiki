import { createApp } from "../index.ts"
import { body } from "../middleware/body.ts"
import { cors } from "../middleware/cors.ts"
import { helmet } from "../middleware/helmet.ts"
import { logger } from "../middleware/logger.ts"

/**
 * Perf harness with CPU/heap tracking.
 *
 *   bun run bench/profile.ts [mode]
 *
 * Modes: bare | middleware | helmet | logger | logger-batch | logger-sample
 * Env: REQS (default 20000), CONCURRENCY (default 64)
 *
 * For sampled profiles, run bun itself with profiling flags instead:
 *   bun --cpu-prof-md --cpu-prof-dir=. bench/profile.ts middleware
 *   bun --heap-prof-md --heap-prof-dir=. bench/profile.ts middleware
 * (`*-md` output is grep-friendly and designed for LLM analysis.)
 */

const mode = process.argv[2] ?? "bare"
const TOTAL = Number(process.env.REQS ?? 20_000)
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 64)

function build(mode: string) {
  const app = createApp()
  switch (mode) {
    case "middleware":
      app.use(helmet()).use(cors()).use(logger({ sink: () => {} })).use(body())
      break
    case "helmet":
      app.use(helmet())
      break
    case "logger":
      app.use(logger({ sink: () => {} }))
      break
    case "logger-batch":
      app.use(logger({ batch: { size: 500 }, write: () => {} }))
      break
    case "logger-sample":
      app.use(logger({ sample: 0.01, sink: () => {} }))
      break
    case "bare":
      break
    default:
      throw new Error(`unknown mode: ${mode} (bare|middleware|helmet|logger|logger-batch|logger-sample)`)
  }
  app.get("/users/:id", ({ params }) => Response.json({ id: params.id }))
  return app
}

async function heapNodes(): Promise<number> {
  const snap = (await Bun.generateHeapSnapshot()) as unknown as { nodes?: unknown[] }
  return snap.nodes?.length ?? -1
}

function mem() {
  const m = process.memoryUsage()
  return { rss: m.rss, heapUsed: m.heapUsed, external: m.external }
}

function fmtBytes(n: number): string {
  return n < 0 ? `-${fmtBytes(-n)}` : `${(n / 1024).toFixed(1)}KiB`
}

const app = build(mode)
const server = Bun.serve({ port: 0, ...app.toBun() })
const base = `http://localhost:${server.port}`

async function drive(n: number) {
  let i = n
  const start = Bun.nanoseconds()
  async function worker() {
    while (i-- > 0) {
      const res = await fetch(`${base}/users/42`)
      await res.arrayBuffer()
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  return Bun.nanoseconds() - start
}

await drive(Math.max(1000, Math.floor(TOTAL / 10))) // warmup

Bun.gc()
const nodesBefore = await heapNodes()
const memBefore = mem()

const elapsedNs = await drive(TOTAL)

Bun.gc()
const nodesAfter = await heapNodes()
const memAfter = mem()

const secs = elapsedNs / 1e9
console.log(`mode=${mode} reqs=${TOTAL} conc=${CONCURRENCY}`)
console.log(
  `  throughput ${(TOTAL / secs).toFixed(0)} req/s  wall ${(elapsedNs / TOTAL / 1000).toFixed(1)}us/req ` +
    `(concurrency ${CONCURRENCY})`,
)
console.log(`  heap nodes ${nodesBefore} -> ${nodesAfter} (Δ ${nodesAfter - nodesBefore})`)
console.log(`  rss Δ ${fmtBytes(memAfter.rss - memBefore.rss)}  heapUsed Δ ${fmtBytes(memAfter.heapUsed - memBefore.heapUsed)}`)

server.stop(true)
