import { describe, expect, test } from "bun:test"
import { createApp, type App, type Method, type RouteHandler, type ServeConfig } from "./tiny.ts"
import { createApp as createRootApp } from "./index.ts"
import { cors } from "./middleware/cors.ts"
import { helmet } from "./middleware/helmet.ts"

function route(
  config: ServeConfig,
  method: Method,
  path: string,
  init?: RequestInit,
  params?: Record<string, string>,
): Response | Promise<Response> {
  const entry = config.routes[path] as Partial<Record<Method, RouteHandler>> | undefined
  const handler = entry?.[method]
  if (!handler) throw new Error(`missing route ${method} ${path}`)
  const req = new Request(`http://localhost${path}`, init)
  if (params) (req as Request & { params?: Record<string, string> }).params = params
  return handler(req)
}

describe("mushiki/tiny", () => {
  test("minimal app exposes routes, auto HEAD, and fetch fallback", async () => {
    const app = createApp()
      .get("/", () => new Response("hello"))
      .post("/submit", () => new Response("posted"))
    const config = app.toBun()
    expect(typeof config.fetch).toBe("function")
    expect(typeof config.error).toBe("function")
    expect(config.websocket).toBeUndefined()

    const get = await route(config, "GET", "/")
    expect(await get.text()).toBe("hello")
    const head = await route(config, "HEAD", "/")
    expect(head.status).toBe(200)
    const missing = await config.fetch(new Request("http://localhost/missing"))
    expect(missing.status).toBe(404)
  })

  test("middleware from subpaths composes and runs in order", async () => {
    const order: string[] = []
    const app = createApp()
      .use(async (ctx, next) => {
        order.push("first")
        return next(ctx)
      })
      .use(cors())
      .get("/hello", () => {
        order.push("handler")
        return new Response("hi")
      })
    const config = app.toBun()
    const res = await route(config, "GET", "/hello", {
      headers: { origin: "https://example.com" },
    })
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(await res.text()).toBe("hi")
    expect(order).toEqual(["first", "handler"])
  })

  test("scoped middleware only wraps matching paths", async () => {
    const seen: string[] = []
    const app = createApp()
      .use("/api", async (ctx, next) => {
        seen.push("api")
        return next(ctx)
      })
      .use(async (ctx, next) => {
        seen.push("global")
        return next(ctx)
      })
      .get("/api/x", () => new Response("api"))
      .get("/other", () => new Response("other"))
    const config = app.toBun()
    await route(config, "GET", "/api/x")
    expect(seen).toEqual(["api", "global"])
    seen.length = 0
    await route(config, "GET", "/other")
    expect(seen).toEqual(["global"])
  })

  test("notFound receives state and fallback runs global middleware", async () => {
    const app = createApp<{ count: number }>({ count: 3 })
      .use(async (ctx, next) => {
        ctx.state.count += 1
        return next(ctx)
      })
      .notFound((_req, ctx) => new Response(`miss:${ctx.state.count}`, { status: 404 }))
    const config = app.toBun()
    const res = await config.fetch(new Request("http://localhost/nope"))
    expect(res.status).toBe(404)
    expect(await res.text()).toBe("miss:4")
  })

  test("handler errors route through onError and default to 500", async () => {
    const seen: string[] = []
    const app = createApp()
      .onError((error, ctx) => {
        seen.push(String(error))
        return new Response(`caught:${ctx?.route}`, { status: 418 })
      })
      .get("/boom", () => {
        throw new Error("boom")
      })
      .get("/bad", () => "not a response" as unknown as Response)
    const config = app.toBun()
    const boom = await route(config, "GET", "/boom")
    expect(boom.status).toBe(418)
    expect(await boom.text()).toBe("caught:/boom")
    expect(seen).toEqual(["Error: boom"])

    const defaultApp = createApp().get("/bad", () => "not a response" as unknown as Response)
    const originalError = console.error
    console.error = () => {}
    try {
      const bad = await route(defaultApp.toBun(), "GET", "/bad")
      expect(bad.status).toBe(500)
      expect(bad.headers.get("cache-control")).toBe("no-store")
    } finally {
      console.error = originalError
    }
  })

  test("async handlers and middleware rejections are converted to responses", async () => {
    const app = createApp()
      .use(async (_ctx, next) => {
        await Promise.resolve()
        return next()
      })
      .get("/async", async () => Response.json({ ok: true }))
      .get("/reject", async () => {
        throw new Error("nope")
      })
    const config = app.toBun()
    const ok = await route(config, "GET", "/async")
    expect(await ok.json()).toEqual({ ok: true })
    const originalError = console.error
    console.error = () => {}
    try {
      const rejected = await route(config, "GET", "/reject")
      expect(rejected.status).toBe(500)
      expect(rejected.headers.get("cache-control")).toBe("no-store")
    } finally {
      console.error = originalError
    }
  })

  test("middleware finalize hooks also cover fallback responses", async () => {
    const app = createApp().use(helmet()).get("/ok", () => new Response("ok"))
    const config = app.toBun()
    const ok = await route(config, "GET", "/ok")
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff")
    const missing = await config.fetch(new Request("http://localhost/missing"))
    expect(missing.headers.get("x-content-type-options")).toBe("nosniff")
  })

  test("static Response routes are replayed per request and pass through untouched", async () => {
    const snapshot = new Response("static", { status: 201, headers: { "x-a": "1" } })
    const passthrough = createApp().get("/plain", snapshot)
    const plainConfig = passthrough.toBun()
    expect(plainConfig.routes["/plain"]?.GET).toBe(snapshot)

    const wrapped = createApp()
      .use(async (_ctx, next) => next())
      .get("/wrapped", snapshot)
    const wrappedConfig = wrapped.toBun()
    const first = await route(wrappedConfig, "GET", "/wrapped")
    const second = await route(wrappedConfig, "GET", "/wrapped")
    expect(first.status).toBe(201)
    expect(first.headers.get("x-a")).toBe("1")
    expect(await first.text()).toBe("static")
    expect(await second.text()).toBe("static")
  })

  test("route params are cloned for handlers", async () => {
    const app = createApp().get("/users/:id", (ctx) => {
      const before = ctx.params.id
      ctx.params.id = "mutated"
      return new Response(before)
    })
    const config = app.toBun()
    const res = await route(config, "GET", "/users/:id", undefined, { id: "42" })
    expect(await res.text()).toBe("42")
  })

  test("validation and plugin behavior match the core API", () => {
    expect(() => createApp().get("no-slash", () => new Response())).toThrow(TypeError)
    expect(() =>
      (createApp() as unknown as { get: (...args: unknown[]) => unknown }).get("/missing"),
    ).toThrow(TypeError)
    expect(() =>
      (createApp() as { use: (...args: unknown[]) => unknown }).use("/api"),
    ).toThrow(TypeError)
    expect(() =>
      createApp().get("/dir/*", { dir: "." } as Bun.Serve.DirectoryRouteOptions),
    ).not.toThrow()
    expect(() => createApp().get("/dir", { dir: "." } as Bun.Serve.DirectoryRouteOptions)).toThrow(
      /must end with "\/\*"/,
    )
    let called = false
    createApp().plugin((app) => {
      called = true
      app.get("/from-plugin", () => new Response("ok"))
    })
    expect(called).toBe(true)
    expect(() =>
      createApp().plugin((async () => {}) as unknown as (app: App) => void),
    ).toThrow(/plugins must be synchronous/)
  })

  test("root and tiny restore replacement contexts identically", async () => {
    type Replacement = (ctx: any) => any
    const cases: Array<{ replace: Replacement; expected: Record<string, unknown> }> = [
      {
        replace: (ctx) => ({ ...ctx, state: { ...ctx.state, seen: "replaced" } }),
        expected: {
          params: { id: "42" },
          path: "/users/42",
          query: "1",
          signalIsOriginal: true,
          signalAborted: false,
          state: { seen: "replaced" },
        },
      },
      {
        replace: (ctx) => ({ req: ctx.req, state: { seen: "bare" } }),
        expected: {
          params: { id: "42" },
          path: "/users/42",
          query: "1",
          signalIsOriginal: true,
          signalAborted: false,
          state: { seen: "bare" },
        },
      },
      {
        replace: (ctx) => {
          const controller = new AbortController()
          controller.abort()
          return {
            ...ctx,
            state: { seen: "explicit" },
            params: { id: "explicit" },
            path: "/explicit",
            query: new URLSearchParams("q=explicit"),
            signal: controller.signal,
          }
        },
        expected: {
          params: { id: "explicit" },
          path: "/explicit",
          query: "explicit",
          signalIsOriginal: false,
          signalAborted: true,
          state: { seen: "explicit" },
        },
      },
    ]

    for (const { replace, expected } of cases) {
      let tinyOriginalSignal: AbortSignal | undefined
      const tinyConfig = createApp<{ seen: string }>({ seen: "initial" })
        .use(async (ctx, next) => {
          tinyOriginalSignal = ctx.signal
          return next(replace(ctx))
        })
        .get("/users/:id", (ctx) =>
          Response.json({
            params: ctx.params,
            path: ctx.path,
            query: ctx.query.get("q"),
            signalIsOriginal: ctx.signal === tinyOriginalSignal,
            signalAborted: ctx.signal.aborted,
            state: ctx.state,
          }),
        )
        .toBun()
      const tinyReq = new Request("http://localhost/users/42?q=1")
      ;(tinyReq as Request & { params?: Record<string, string> }).params = { id: "42" }
      const tinyHandler = tinyConfig.routes["/users/:id"]!.GET as RouteHandler
      const tinyResult = await (await tinyHandler(tinyReq)).json()

      let rootOriginalSignal: AbortSignal | undefined
      const rootResult = await (
        await createRootApp<{ seen: string }>({ seen: "initial" })
          .use(async (ctx, next) => {
            rootOriginalSignal = ctx.signal
            return next(replace(ctx))
          })
          .get("/users/:id", (ctx) =>
            Response.json({
              params: ctx.params,
              path: ctx.path,
              query: ctx.query.get("q"),
              signalIsOriginal: ctx.signal === rootOriginalSignal,
              signalAborted: ctx.signal.aborted,
              state: ctx.state,
            }),
          )
          .request("/users/42?q=1")
      ).json()

      expect(tinyResult).toEqual(rootResult)
      expect(tinyResult).toMatchObject(expected)
    }
  })

  test("root and tiny restore replacement contexts in the fallback chain", async () => {
    let tinyOriginalSignal: AbortSignal | undefined
    const tinyConfig = createApp<{ tag: string }>({ tag: "initial" })
      .use(async (ctx, next) => {
        tinyOriginalSignal = ctx.signal
        return next({ req: ctx.req, state: { tag: "replaced" } } as any)
      })
      .notFound((_req, ctx) =>
        Response.json({
          path: ctx.path,
          query: ctx.query.get("q"),
          signalIsOriginal: ctx.signal === tinyOriginalSignal,
          state: ctx.state,
        }),
      )
      .toBun()
    const tinyResult = await (
      await tinyConfig.fetch(new Request("http://localhost/missing?q=fallback"))
    ).json()

    let rootOriginalSignal: AbortSignal | undefined
    const rootResult = await (
      await createRootApp<{ tag: string }>({ tag: "initial" })
        .use(async (ctx, next) => {
          rootOriginalSignal = ctx.signal
          return next({ req: ctx.req, state: { tag: "replaced" } } as any)
        })
        .notFound((_req, ctx) =>
          Response.json({
            path: ctx.path,
            query: ctx.query.get("q"),
            signalIsOriginal: ctx.signal === rootOriginalSignal,
            state: ctx.state,
          }),
        )
        .request("/missing?q=fallback")
    ).json()

    expect(tinyResult).toEqual(rootResult)
    expect(tinyResult).toEqual({
      path: "/missing",
      query: "fallback",
      signalIsOriginal: true,
      state: { tag: "replaced" },
    })
  })
})
