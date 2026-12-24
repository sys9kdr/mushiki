import { createApp, type App, type Middleware } from "../index.ts"

const logger: Middleware = async (ctx, next) => {
  const start = performance.now()
  const res = await next(ctx)
  console.log(ctx.req.method, ctx.req.url, res.status, `${(performance.now() - start).toFixed(2)}ms`)
  return res
}

const auth: Middleware = (ctx, next) => {
  if (!ctx.req.headers.has("authorization")) {
    return new Response("Unauthorized", { status: 401 })
  }
  return next(ctx)
}

const healthPlugin = (): ((app: App<any>) => void) => (app) => {
  app.get("/health", () => Response.json({ status: "ok" }))
}

const app = createApp()
  .use(logger)
  .use("/api", auth)
  .plugin(healthPlugin())
  .get("/", () => new Response("hello"))
  .get("/api/users/:id", ({ params }) => Response.json({ id: params.id }))

const server = Bun.serve({ port: 0, ...app.toBun() })
const base = `http://localhost:${server.port}`

const r1 = await fetch(base + "/")
const r2 = await fetch(base + "/health")
const r3 = await fetch(base + "/api/users/42")
const r4 = await fetch(base + "/api/users/42", { headers: { authorization: "Bearer x" } })
const r5 = await fetch(base + "/nope")

console.log("GET / ->", r1.status, await r1.text())
console.log("GET /health ->", r2.status, await r2.text())
console.log("GET /api/users/42 (no auth) ->", r3.status, await r3.text())
console.log("GET /api/users/42 (auth) ->", r4.status, await r4.text())
console.log("GET /nope ->", r5.status)

server.stop()
