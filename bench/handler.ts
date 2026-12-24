import { createApp } from "../index.ts"

const N = 2_000_000

const rawHandler = () => Response.json({ id: "42" })
const seiroHandler = createApp()
  .get("/users/:id", () => Response.json({ id: "42" }))
  .toBun().routes["/users/:id"]!.GET! as (req: Request, server: Bun.Server<any>) => Response | Promise<Response>

const rawReq = { params: { id: "42" } } as unknown as Request
const seiroReq = { params: { id: "42" } } as unknown as Request
const dummyServer = { requestIP: () => undefined } as unknown as Bun.Server<any>

function time(name: string, fn: (req: Request) => Response | Promise<Response>) {
  for (let i = 0; i < 100_000; i++) fn(seiroReq)
  const start = performance.now()
  for (let i = 0; i < N; i++) fn(seiroReq)
  const ms = performance.now() - start
  const ns = (ms / N) * 1e6
  console.log(`${name.padEnd(18)} ${ns.toFixed(1)} ns/op  (${Math.round(N / (ms / 1000)).toLocaleString()} op/s)`)
}

time("raw handler", rawHandler)
time("seiro handler", (req) => (seiroHandler as (req: Request, server: Bun.Server<any>) => Response | Promise<Response>)(req, dummyServer))
