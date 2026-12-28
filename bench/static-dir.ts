/**
 * Loopback HTTP throughput: Bun-native directory route (`staticDir`) vs JS
 * `serveStatic()` middleware vs raw Bun.serve.
 *
 *   bun run bench:static-dir
 *
 * Environment: BENCH_REQUESTS (default 10000), BENCH_CONCURRENCY (default 64),
 * BENCH_ROUNDS (default 5).
 */
import { createApp } from "../index.ts"
import { staticDir } from "../middleware/static-dir.ts"
import { serveStatic } from "../middleware/static.ts"
import { formatRps, median, runHttpLoad, tempPath } from "./harness.ts"

const REQUESTS = Number(process.env.BENCH_REQUESTS ?? 10_000)
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? 64)
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 5)
const PATH = "/static/asset.bin"

const base = tempPath("mushiki-bench-static-dir")
const root = `${base}/public`
Bun.spawnSync(["mkdir", "-p", root])
const payload = new Uint8Array(4096)
for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff
await Bun.write(`${root}/asset.bin`, payload)

const rawDir = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  routes: {
    "/static/*": { dir: root },
  },
})

const rawFile = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    return new Response(Bun.file(`${root}/asset.bin`))
  },
})

const nativeApp = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  ...createApp().get("/static/*", staticDir(root)).toBun(),
})

const middlewareApp = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  ...createApp()
    .use(serveStatic({ root, prefix: "/static" }))
    .toBun(),
})

type Impl = { name: string; baseUrl: string }

try {
  const impls: Impl[] = [
    { name: "raw Bun.serve { dir }", baseUrl: `http://127.0.0.1:${rawDir.port}` },
    { name: "raw Bun.file fetch", baseUrl: `http://127.0.0.1:${rawFile.port}` },
    { name: "mushiki staticDir", baseUrl: `http://127.0.0.1:${nativeApp.port}` },
    { name: "mushiki serveStatic", baseUrl: `http://127.0.0.1:${middlewareApp.port}` },
  ]

  for (const impl of impls) {
    const res = await fetch(`${impl.baseUrl}${PATH}`)
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (res.status !== 200 || bytes.byteLength !== payload.byteLength) {
      throw new Error(`${impl.name} verification failed: status ${res.status}, ${bytes.byteLength} bytes`)
    }
    await runHttpLoad({
      baseUrl: impl.baseUrl,
      path: PATH,
      requests: 300,
      concurrency: Math.min(32, CONCURRENCY),
    })
  }

  const samples = new Map<string, number[]>(impls.map((impl) => [impl.name, []]))
  for (let round = 0; round < ROUNDS; round++) {
    // Rotate order each round so CPU drift does not always favor one impl.
    for (let offset = 0; offset < impls.length; offset++) {
      const impl = impls[(round + offset) % impls.length]!
      const result = await runHttpLoad({
        baseUrl: impl.baseUrl,
        path: PATH,
        requests: REQUESTS,
        concurrency: CONCURRENCY,
      })
      if (result.failed > 0) throw new Error(`${impl.name} failed ${result.failed} requests`)
      samples.get(impl.name)!.push(result.rps)
    }
  }

  const results = impls.map((impl) => ({
    name: impl.name,
    rps: median(samples.get(impl.name)!),
  }))
  const baseline = results[0]!.rps
  console.log(
    `\n== static 4 KiB file over loopback (${REQUESTS} req/round, concurrency ${CONCURRENCY}, median of ${ROUNDS}) ==`,
  )
  console.log(`${"impl".padEnd(24)} ${"req/s".padStart(12)}  vs raw { dir }`)
  for (const { name, rps } of results) {
    const delta = ((rps - baseline) / baseline) * 100
    console.log(
      `${name.padEnd(24)} ${formatRps(rps).padStart(12)}  ${delta >= 0 ? "+" : ""}${delta.toFixed(1)}%`,
    )
  }
} finally {
  rawDir.stop(true)
  rawFile.stop(true)
  nativeApp.stop(true)
  middlewareApp.stop(true)
  Bun.spawnSync(["rm", "-rf", base])
}
