import { createApp, cors, helmet, type App, type Middleware } from "../index.ts"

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

const health = () => (app: App<any>) => {
  app.get("/health", () => Response.json({ status: "ok" }))
}

const app = createApp()
  .use(helmet())
  .use(cors())
  .use(logger)
  .use("/api", auth)
  .plugin(health())
  .onError((error) =>
    Response.json({ error: (error as Error).message, caught: true }, { status: 500 }),
  )
  .get("/", () => new Response("hello"))
  .get("/api/users/:id", ({ params }) => Response.json({ id: params.id }))
  .get("/boom", () => {
    throw new Error("server exploded")
  })
  .all("/any", () => new Response("matches any method"))

const server = Bun.serve({
  port: 3000,
  ...app.toBun(),
})

console.log(`Seiro listening on http://localhost:${server.port}`)
