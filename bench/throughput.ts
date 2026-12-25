import { createApp } from "../index.ts"

const TOTAL = 50_000
const CONCURRENCY = 256

async function bench(name: string, base: string) {
  const start = performance.now()
  let done = 0
  let ok = 0
  let i = TOTAL

  async function worker() {
    while (i-- > 0) {
      const res = await fetch(`${base}/users/${i % 1000}`)
      if (res.ok) ok++
      done++
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  const ms = performance.now() - start
  console.log(
    `${name.padEnd(20)} ${done} req in ${ms.toFixed(0)}ms  ${(done / (ms / 1000) / 1000).toFixed(2)}k req/s  (${ok}/${done} ok)`,
  )
}

const raw = Bun.serve({
  port: 0,
  routes: {
    "/users/:id": (req) => Response.json({ id: req.params.id }),
  },
})

const mushiki = Bun.serve({
  port: 0,
  ...createApp().get("/users/:id", ({ params }) => Response.json({ id: params.id })).toBun(),
})

await bench("raw Bun.serve", `http://localhost:${raw.port}`)
await bench("mushiki", `http://localhost:${mushiki.port}`)

raw.stop()
mushiki.stop()
