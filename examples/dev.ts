import { createApp, type Middleware } from "../index.ts"
import { cors } from "../middleware/cors.ts"
import { health } from "../middleware/health.ts"
import { helmet } from "../middleware/helmet.ts"

const logger: Middleware = async (ctx, next) => {
  const start = performance.now()
  let status = 500
  try {
    const res = await next(ctx)
    status = res.status
    return res
  } finally {
    console.log(ctx.req.method, ctx.req.url, status, `${(performance.now() - start).toFixed(2)}ms`)
  }
}

const auth: Middleware = (ctx, next) => {
  if (!ctx.req.headers.has("authorization")) {
    return new Response("Unauthorized", { status: 401 })
  }
  return next(ctx)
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

console.log(`Mushiki listening on http://localhost:${server.port}`)
