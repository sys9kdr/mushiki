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

async function bench(name: string, baseUrl: string) {
  const samples: number[] = []
  await runHttpLoad({ baseUrl, path: "/users/42", requests: 200, concurrency: 32 })
  for (let round = 0; round < ROUNDS; round++) {
    const result = await runHttpLoad({
      baseUrl,
      path: "/users/42",
      requests: REQUESTS,
      concurrency: CONCURRENCY,
    })
    samples.push(result.rps)
  }
  const rps = median(samples)
  console.log(`${name.padEnd(20)} ${formatRps(rps)} (median of ${ROUNDS})`)
}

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

try {
  await bench("raw Bun.serve", `http://localhost:${raw.port}`)
  await bench("mushiki", `http://localhost:${mushiki.port}`)
} finally {
  raw.stop(true)
  mushiki.stop(true)
}
