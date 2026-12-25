/**
 * Cross-framework benchmark: Mushiki vs raw Bun.serve vs Hono vs Elysia.
 *
 *   bun run bench:compare [options]
 *
 * Options:
 *   --inprocess-only       Skip real HTTP servers
 *   --http-only            Skip in-process dispatch
 *   --rounds <n>           Rounds per mode (default 3)
 *   --requests <n>         HTTP requests per round (default 10000)
 *   --concurrency <n>      HTTP concurrency (default 64)
 *   --gate                 Exit 1 on a catastrophic regression (see ratios)
 *   --gate-ratio <n>       Max Mushiki in-process ns/op vs fastest (default 2.5)
 *   --gate-rps-ratio <n>   Min Mushiki HTTP req/s vs raw Bun.serve (default 0.5)
 *   --json <path>          Write machine-readable results
 *
 * Hono and Elysia are devDependencies used only by this benchmark; they are
 * never imported by the published package.
 */
import { Elysia } from "elysia"
import { Hono } from "hono"
import { createApp } from "../index.ts"
import {
  formatNs,
  formatPercentDelta,
  formatRps,
  measureAsync,
  median,
  runHttpLoad,
} from "./harness.ts"

const BASE = "http://bench.local"

type Impl = {
  name: string
  inprocess?: (req: Request) => Response | Promise<Response>
  serve: (port: number) => Bun.Server<any>
  http?: boolean
}

type InProcessResult = {
  name: string
  nsPerOp: number
  opsPerSec: number
  rounds: number[]
}

type HttpResult = {
  name: string
  rps: number
  ms: number
  ok: number
  failed: number
  rounds: number[]
}

function buildImpls(): Impl[] {
  const mushiki = createApp().get("/users/:id", () => Response.json({ id: "42" }))
  const hono = new Hono().get("/users/:id", (c) => c.json({ id: "42" }))
  const elysia = new Elysia().get("/users/:id", () => ({ id: "42" }))
  const raw = (req: Request) => Response.json({ id: "42" })
  const mushikiConfig = mushiki.toBun()
  const mushikiRoute = mushikiConfig.routes["/users/:id"]!.GET! as (
    req: Request,
    server?: Bun.Server<any>,
  ) => Response | Promise<Response>
  const dummyServer = { requestIP: () => undefined } as unknown as Bun.Server<any>

  return [
    {
      name: "raw Bun.serve",
      inprocess: (req) => raw(req),
      serve: (port) => Bun.serve({ port, routes: { "/users/:id": raw } }),
    },
    {
      name: "mushiki",
      inprocess: (req) => mushikiRoute(req, dummyServer),
      serve: (port) => Bun.serve({ port, ...mushikiConfig }),
    },
    {
      name: "mushiki request",
      inprocess: (req) => mushiki.request(req),
      serve: (port) => Bun.serve({ port, ...mushikiConfig }),
      http: false,
    },
    {
      name: "hono",
      inprocess: (req) => hono.fetch(req),
      serve: (port) => Bun.serve({ port, fetch: (req) => hono.fetch(req) }),
    },
    {
      name: "elysia",
      inprocess: (req) => elysia.handle(req),
      serve: (port) => Bun.serve({ port, fetch: (req) => elysia.fetch(req) }),
    },
  ]
}

async function measureInProcess(
  impls: Impl[],
  rounds: number,
): Promise<InProcessResult[]> {
  const collected = new Map<string, number[]>()
  for (const impl of impls) collected.set(impl.name, [])

  for (let round = 0; round < rounds; round++) {
    // Rotate order each round so CPU drift does not always favor one impl.
    for (let offset = 0; offset < impls.length; offset++) {
      const impl = impls[(round + offset) % impls.length]!
      const run = impl.inprocess
      if (!run) continue
      const result = await measureAsync(
        async () => {
          const response = await run(new Request(`${BASE}/users/42`))
          await response.text()
        },
        { warmup: 300, samples: 3, targetMs: 30 },
      )
      collected.get(impl.name)!.push(result.nsPerOp)
    }
  }

  return impls.map((impl) => {
    const values = collected.get(impl.name)!
    const nsPerOp = median(values)
    return {
      name: impl.name,
      nsPerOp,
      opsPerSec: nsPerOp > 0 ? 1e9 / nsPerOp : Number.POSITIVE_INFINITY,
      rounds: values,
    }
  })
}

async function measureHttp(
  allImpls: Impl[],
  rounds: number,
  requests: number,
  concurrency: number,
): Promise<HttpResult[]> {
  const impls = allImpls.filter((impl) => impl.http !== false)
  const servers = impls.map((impl) => ({
    impl,
    server: impl.serve(0),
  }))
  try {
    const collected = new Map<string, number[]>()
    const meta = new Map<string, { ms: number; ok: number; failed: number }>()
    for (const impl of impls) collected.set(impl.name, [])

    // Warm every server before measuring.
    for (const { server } of servers) {
      await runHttpLoad({
        baseUrl: `http://localhost:${server.port}`,
        path: "/users/42",
        requests: 200,
        concurrency: Math.min(32, concurrency),
      })
    }

    for (let round = 0; round < rounds; round++) {
      for (let offset = 0; offset < servers.length; offset++) {
        const { impl, server } = servers[(round + offset) % servers.length]!
        const result = await runHttpLoad({
          baseUrl: `http://localhost:${server.port}`,
          path: "/users/42",
          requests,
          concurrency,
        })
        collected.get(impl.name)!.push(result.rps)
        meta.set(impl.name, { ms: result.ms, ok: result.ok, failed: result.failed })
      }
    }

    return impls.map((impl) => {
      const values = collected.get(impl.name)!
      const rps = median(values)
      const info = meta.get(impl.name)!
      return {
        name: impl.name,
        rps,
        ms: info.ms,
        ok: info.ok,
        failed: info.failed,
        rounds: values,
      }
    })
  } finally {
    for (const { server } of servers) server.stop(true)
  }
}

function printInProcess(results: InProcessResult[]): void {
  const raw = results.find((r) => r.name === "raw Bun.serve")
  const baseline = raw?.nsPerOp ?? results[0]!.nsPerOp
  console.log("\n== in-process dispatch (/users/:id, median across rounds) ==")
  console.log(
    `${"impl".padEnd(16)} ${"ns/op".padStart(10)} ${"ops/sec".padStart(12)}  vs raw`,
  )
  for (const result of results) {
    console.log(
      `${result.name.padEnd(16)} ${String(Math.round(result.nsPerOp)).padStart(10)} ` +
        `${Math.round(result.opsPerSec).toString().padStart(12)}  ${formatPercentDelta(result.nsPerOp, baseline)}`,
    )
  }
}

function printHttp(results: HttpResult[]): void {
  const raw = results.find((r) => r.name === "raw Bun.serve")
  const baseline = raw?.rps ?? results[0]!.rps
  console.log("\n== real HTTP (/users/:id, median across rounds) ==")
  console.log(
    `${"impl".padEnd(16)} ${"req/s".padStart(12)}  ${"avg ms".padStart(8)}  vs raw`,
  )
  for (const result of results) {
    console.log(
      `${result.name.padEnd(16)} ${formatRps(result.rps).padStart(12)}  ` +
        `${(1000 / result.rps).toFixed(3).padStart(8)}  ${formatPercentDelta(result.rps, baseline)}`,
    )
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  let inprocessOnly = false
  let httpOnly = false
  let rounds = 3
  let requests = 10_000
  let concurrency = 64
  let gate = false
  let gateRatio = 2.5
  let gateRpsRatio = 0.5
  let jsonPath: string | null = null

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const next = () => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      return value
    }
    if (arg === "--inprocess-only") inprocessOnly = true
    else if (arg === "--http-only") httpOnly = true
    else if (arg === "--rounds") rounds = Number(next())
    else if (arg === "--requests") requests = Number(next())
    else if (arg === "--concurrency") concurrency = Number(next())
    else if (arg === "--gate") gate = true
    else if (arg === "--gate-ratio") gateRatio = Number(next())
    else if (arg === "--gate-rps-ratio") gateRpsRatio = Number(next())
    else if (arg === "--json") jsonPath = next()
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: bun run bench:compare [--inprocess-only|--http-only] [--rounds n] " +
          "[--requests n] [--concurrency n] [--gate] [--gate-ratio n] " +
          "[--gate-rps-ratio n] [--json path]",
      )
      return
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }

  if (!Number.isInteger(rounds) || rounds <= 0) throw new Error("rounds must be a positive integer")
  if (!Number.isInteger(requests) || requests <= 0) throw new Error("requests must be a positive integer")
  if (!Number.isInteger(concurrency) || concurrency <= 0) {
    throw new Error("concurrency must be a positive integer")
  }
  if (!Number.isFinite(gateRatio) || gateRatio <= 0) throw new Error("gate ratio must be positive")
  if (!Number.isFinite(gateRpsRatio) || gateRpsRatio <= 0) {
    throw new Error("gate rps ratio must be positive")
  }

  const impls = buildImpls()
  const report: {
    generatedAt: string
    bun: string
    platform: string
    arch: string
    inprocess?: InProcessResult[]
    http?: HttpResult[]
  } = {
    generatedAt: new Date().toISOString(),
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
  }

  if (!httpOnly) {
    report.inprocess = await measureInProcess(impls, rounds)
    printInProcess(report.inprocess)
  }
  if (!inprocessOnly) {
    report.http = await measureHttp(impls, rounds, requests, concurrency)
    printHttp(report.http)
  }

  if (jsonPath) {
    await Bun.write(jsonPath, JSON.stringify(report, null, 2) + "\n")
    console.log(`\nwrote ${jsonPath}`)
  }

  if (gate) {
    const failures: string[] = []
    if (report.inprocess) {
      const mushiki = report.inprocess.find((r) => r.name === "mushiki")!
      const fastest = Math.min(...report.inprocess.map((r) => r.nsPerOp))
      if (mushiki.nsPerOp > fastest * gateRatio) {
        failures.push(
          `in-process: mushiki ${formatNs(mushiki.nsPerOp)} > ${gateRatio}x fastest ${formatNs(fastest)}`,
        )
      }
    }
    if (report.http) {
      const mushiki = report.http.find((r) => r.name === "mushiki")!
      const raw = report.http.find((r) => r.name === "raw Bun.serve")!
      if (mushiki.rps < raw.rps * gateRpsRatio) {
        failures.push(
          `http: mushiki ${formatRps(mushiki.rps)} < ${gateRpsRatio}x raw ${formatRps(raw.rps)}`,
        )
      }
      if (mushiki.failed > 0) failures.push(`http: ${mushiki.failed} requests failed`)
    }
    if (failures.length > 0) {
      console.error("\nperf gate failed:")
      for (const failure of failures) console.error(`  - ${failure}`)
      process.exit(1)
    }
    console.log("\nperf gate: pass")
  }
}

await main()
