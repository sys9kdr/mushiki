/**
 * Loopback HTTP throughput: raw Bun.serve vs Mushiki on `/users/:id`.
 *
 *   bun run bench:throughput
 */
import { createApp } from "../index.ts"
import { formatRps, median, runHttpLoad } from "./harness.ts"

const REQUESTS = Number(process.env.BENCH_REQUESTS ?? 20_000)
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? 64)
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 3)

const raw = Bun.serve({
  port: 0,
  routes: {
    "/users/:id": (req) => Response.json({ id: req.params.id }),
  },
})

const mushiki = Bun.serve({
  port: 0,
  ...createApp()
    .get("/users/:id", ({ params }) => Response.json({ id: params.id }))
    .toBun(),
})

const impls = [
  { name: "raw Bun.serve", baseUrl: `http://localhost:${raw.port}` },
  { name: "mushiki", baseUrl: `http://localhost:${mushiki.port}` },
]

try {
  // Warm every server before measuring, then rotate order each round so CPU
  // drift does not consistently favor one implementation.
  for (const impl of impls) {
    await runHttpLoad({ baseUrl: impl.baseUrl, path: "/users/42", requests: 200, concurrency: 32 })
  }
  const samples = new Map<string, number[]>(impls.map((impl) => [impl.name, []]))
  for (let round = 0; round < ROUNDS; round++) {
    for (let offset = 0; offset < impls.length; offset++) {
      const impl = impls[(round + offset) % impls.length]!
      const result = await runHttpLoad({
        baseUrl: impl.baseUrl,
        path: "/users/42",
        requests: REQUESTS,
        concurrency: CONCURRENCY,
      })
      if (result.failed > 0) throw new Error(`${impl.name} failed ${result.failed} requests`)
      samples.get(impl.name)!.push(result.rps)
    }
  }
  for (const impl of impls) {
    const rps = median(samples.get(impl.name)!)
    console.log(`${impl.name.padEnd(20)} ${formatRps(rps)} (median of ${ROUNDS})`)
  }
} finally {
  raw.stop(true)
  mushiki.stop(true)
}
