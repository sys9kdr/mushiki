import { describe, expect, test, afterEach } from "bun:test"
import { createApp, type App, type Method, type Middleware, type Next, type StaticRouteValue } from "./index.ts"

const servers: ReturnType<typeof Bun.serve>[] = []

afterEach(() => {
  for (const server of servers) {
    server.stop()
  }
  servers.length = 0
})

async function start<State>(app: App<State>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  servers.push(server)
  return `http://localhost:${server.port}`
}

describe("routes", () => {
  test("GET returns response", async () => {
    const app = createApp().get("/", () => new Response("hello"))
    const base = await start(app)
    const res = await fetch(base + "/")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("hello")
  })

  test("dynamic params", async () => {
    const app = createApp().get("/users/:id", ({ params }) => Response.json({ id: params.id }))
    const base = await start(app)
    const res = await fetch(base + "/users/42")
    expect(await res.json()).toEqual({ id: "42" })
  })

  test("context exposes the request", async () => {
    const app = createApp().get("/echo", ({ req }) => new Response(req.method))
    const base = await start(app)
    const res = await fetch(base + "/echo")
    expect(await res.text()).toBe("GET")
  })

  test("all HTTP verbs", async () => {
    const app = createApp()
      .post("/x", () => new Response("post"))
      .put("/x", () => new Response("put"))
      .patch("/x", () => new Response("patch"))
      .delete("/x", () => new Response("delete"))
      .head("/x", () => new Response(null, { status: 200 }))
      .options("/x", () => new Response("options"))
    const base = await start(app)

    expect((await fetch(base + "/x", { method: "POST" })).status).toBe(200)
    expect((await fetch(base + "/x", { method: "PUT" })).status).toBe(200)
    expect((await fetch(base + "/x", { method: "PATCH" })).status).toBe(200)
    expect((await fetch(base + "/x", { method: "DELETE" })).status).toBe(200)
    expect((await fetch(base + "/x", { method: "HEAD" })).status).toBe(200)
    expect((await fetch(base + "/x", { method: "OPTIONS" })).status).toBe(200)
  })

  test("all() matches any method", async () => {
    const app = createApp().all("/m", () => new Response("any"))
    const base = await start(app)
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      expect((await fetch(base + "/m", { method })).status).toBe(200)
    }
  })

  test("unmatched route returns 404", async () => {
    const app = createApp().get("/", () => new Response("hello"))
    const base = await start(app)
    expect((await fetch(base + "/nope")).status).toBe(404)
  })

  test("HEAD is auto-registered for GET routes with no body", async () => {
    const app = createApp().get("/info", () =>
      new Response("payload", { headers: { "x-custom": "yes" } }),
    )
    const base = await start(app)
    const res = await fetch(base + "/info", { method: "HEAD" })
    expect(res.status).toBe(200)
    expect(res.headers.get("x-custom")).toBe("yes")
    expect(await res.text()).toBe("")
  })

  test("explicit HEAD handler is not overridden", async () => {
    const app = createApp()
      .get("/info", () => new Response("get"))
      .head("/info", () => new Response("head", { headers: { "x-from": "head" } }))
    const base = await start(app)
    const res = await fetch(base + "/info", { method: "HEAD" })
    expect(res.headers.get("x-from")).toBe("head")
  })

  test("OPTIONS is auto-registered with default 404", async () => {
    const app = createApp().get("/data", () => new Response("data"))
    const base = await start(app)
    const res = await fetch(base + "/data", { method: "OPTIONS" })
    expect(res.status).toBe(404)
  })
})

describe("middleware", () => {
  test("global middleware runs for every route", async () => {
    const seen: string[] = []
    const mark = (tag: string): Middleware => (ctx, next) => {
      seen.push(tag)
      return next(ctx)
    }
    const app = createApp().use(mark("a")).use(mark("b"))
    app.get("/x", () => new Response("x"))
    app.get("/y", () => new Response("y"))

    const base = await start(app)
    await fetch(base + "/x")
    await fetch(base + "/y")

    expect(seen).toEqual(["a", "b", "a", "b"])
  })

  test("path-scoped middleware only applies to matching routes", async () => {
    const hits: string[] = []
    const auth: Middleware = (ctx, next) => {
      hits.push("auth")
      return next(ctx)
    }
    const app = createApp().use("/api", auth)
    app.get("/", () => new Response("home"))
    app.get("/api/users", () => new Response("users"))
    app.get("/api/orders", () => new Response("orders"))

    const base = await start(app)
    await fetch(base + "/")
    await fetch(base + "/api/users")
    await fetch(base + "/api/orders")

    expect(hits).toEqual(["auth", "auth"])
  })

  test("scope matches nested paths and exact path", async () => {
    const hits: string[] = []
    const mw: Middleware = (ctx, next) => {
      hits.push("hit")
      return next(ctx)
    }
    const app = createApp().use("/api", mw)
    app.get("/api", () => new Response("exact"))
    app.get("/api/a/b/c", () => new Response("nested"))

    const base = await start(app)
    await fetch(base + "/api")
    await fetch(base + "/api/a/b/c")
    await fetch(base + "/apix")

    expect(hits).toEqual(["hit", "hit"])
  })

  test("composition order: first registered middleware is outermost", async () => {
    const order: string[] = []
    const log = (name: string): Middleware => (ctx, next) => {
      order.push(`${name}:before`)
      const res = next(ctx)
      return Promise.resolve(res).then((r) => {
        order.push(`${name}:after`)
        return r
      })
    }
    const app = createApp().use(log("outer")).use(log("inner"))
    app.get("/", () => new Response("done"))

    const base = await start(app)
    await fetch(base + "/")

    expect(order).toEqual([
      "outer:before",
      "inner:before",
      "inner:after",
      "outer:after",
    ])
  })

  test("middleware can short-circuit", async () => {
    const auth: Middleware = (ctx, next) => {
      if (!ctx.req.headers.has("authorization")) {
        return new Response("Unauthorized", { status: 401 })
      }
      return next(ctx)
    }
    const app = createApp().use(auth).get("/secret", () => new Response("top secret"))
    const base = await start(app)

    expect((await fetch(base + "/secret")).status).toBe(401)
    const ok = await fetch(base + "/secret", { headers: { authorization: "Bearer x" } })
    expect(await ok.text()).toBe("top secret")
  })

  test("handlers receive a real Request inside middleware chain", async () => {
    const spy = (req: Request) => req.headers.get("x-test")
    const app = createApp()
      .use((ctx, next) => next(ctx))
      .get("/", ({ req }) => new Response(spy(req)))
    const base = await start(app)
    const res = await fetch(base + "/", { headers: { "x-test": "yes" } })
    expect(await res.text()).toBe("yes")
  })

  test("next() without args forwards the same context", async () => {
    const app = createApp()
      .use((ctx, next) => next())
      .get("/", ({ params }) => new Response(params.id ?? "none"))
    const base = await start(app)
    const res = await fetch(base + "/")
    expect(await res.text()).toBe("none")
  })

  test("middleware can set state visible to the handler", async () => {
    const app = createApp<{ user?: { id: number } }>()
      .use((ctx, next) => {
        ctx.state.user = { id: 7 }
        return next(ctx)
      })
      .get("/me", ({ state }) => Response.json(state.user))
    const base = await start(app)
    const res = await fetch(base + "/me")
    expect(await res.json()).toEqual({ id: 7 })
  })

  test("middleware can read state set by an earlier middleware", async () => {
    const reads: number[] = []
    const app = createApp<{ user?: { id: number } }>()
      .use((ctx, next) => {
        ctx.state.user = { id: 42 }
        return next(ctx)
      })
      .use((ctx, next) => {
        reads.push(ctx.state.user!.id)
        return next(ctx)
      })
      .get("/", () => new Response("ok"))
    const base = await start(app)
    await fetch(base + "/")
    expect(reads).toEqual([42])
  })

  test("route-level middleware applies only to that route", async () => {
    const hits: string[] = []
    const routeMw: Middleware = (ctx, next) => {
      hits.push("route")
      return next(ctx)
    }
    const app = createApp()
      .get("/with", routeMw, () => new Response("with"))
      .get("/without", () => new Response("without"))
    const base = await start(app)
    await fetch(base + "/with")
    await fetch(base + "/without")
    expect(hits).toEqual(["route"])
  })

  test("route-level middleware runs inside global middleware", async () => {
    const order: string[] = []
    const globalMw: Middleware = (ctx, next) => {
      order.push("global:before")
      const res = next(ctx)
      return Promise.resolve(res).then((r) => {
        order.push("global:after")
        return r
      })
    }
    const routeMw: Middleware = (ctx, next) => {
      order.push("route:before")
      const res = next(ctx)
      return Promise.resolve(res).then((r) => {
        order.push("route:after")
        return r
      })
    }
    const app = createApp().use(globalMw).get("/x", routeMw, () => new Response("ok"))
    const base = await start(app)
    await fetch(base + "/x")
    expect(order).toEqual([
      "global:before",
      "route:before",
      "route:after",
      "global:after",
    ])
  })
})

describe("plugins", () => {
  test("plugin can add routes", async () => {
    const health = () => (app: App<any>) => {
      app.get("/health", () => Response.json({ status: "ok" }))
    }
    const app = createApp().plugin(health())
    const base = await start(app)
    const res = await fetch(base + "/health")
    expect(await res.json()).toEqual({ status: "ok" })
  })
})

describe("error handling", () => {
  test("handler throwing returns 500", async () => {
    const app = createApp().get("/boom", () => {
      throw new Error("kaboom")
    })
    const base = await start(app)
    const res = await fetch(base + "/boom")
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: { code: string; message: string; stack?: string } }
    expect(body.error.code).toBe("internal_error")
    expect(body.error.message).toContain("kaboom")
  })

  test("async rejection returns 500", async () => {
    const app = createApp().get("/boom", async () => {
      throw new Error("async boom")
    })
    const base = await start(app)
    expect((await fetch(base + "/boom")).status).toBe(500)
  })

  test("custom onError handler", async () => {
    const app = createApp()
      .onError((error) => Response.json({ message: (error as Error).message }, { status: 503 }))
      .get("/boom", () => {
        throw new Error("custom")
      })
    const base = await start(app)
    const res = await fetch(base + "/boom")
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ message: "custom" })
  })

  test("errors in middleware are caught", async () => {
    const failing: Middleware = (_req, _next) => {
      throw new Error("middleware boom")
    }
    const app = createApp().use(failing).get("/", () => new Response("never"))
    const base = await start(app)
    expect((await fetch(base + "/")).status).toBe(500)
  })
})

describe("notFound", () => {
  test("custom fallback for unmatched routes", async () => {
    const app = createApp()
      .get("/", () => new Response("hello"))
      .notFound((_req) => Response.json({ error: "nope" }, { status: 404 }))
    const base = await start(app)
    const res = await fetch(base + "/missing")
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: "nope" })
  })

  test("fallback runs through global middleware", async () => {
    const hits: string[] = []
    const mw: Middleware = (ctx, next) => {
      hits.push("mw")
      return next(ctx)
    }
    const app = createApp()
      .use(mw)
      .get("/", () => new Response("hello"))
      .notFound(() => new Response("Not Found", { status: 404 }))
    const base = await start(app)
    await fetch(base + "/missing")
    expect(hits).toEqual(["mw"])
  })

  test("fallback does not run for matched routes", async () => {
    let hit = 0
    const app = createApp()
      .get("/ok", () => new Response("ok"))
      .notFound(() => {
        hit++
        return new Response("Not Found", { status: 404 })
      })
    const base = await start(app)
    await fetch(base + "/ok")
    expect(hit).toBe(0)
  })
})

describe("toBun", () => {
  test("produces a routes table keyed by path and method", () => {
    const app = createApp().get("/users/:id", ({ params }) => Response.json(params))
    const { routes, error } = app.toBun()
    expect(Object.keys(routes)).toEqual(["/users/:id"])
    expect(typeof routes["/users/:id"]?.GET).toBe("function")
    expect(typeof error).toBe("function")
  })

  test("multiple methods share a path", () => {
    const app = createApp()
      .get("/users", () => new Response("list"))
      .post("/users", () => new Response("create"))
    const { routes } = app.toBun()
    expect(typeof routes["/users"]?.GET).toBe("function")
    expect(typeof routes["/users"]?.POST).toBe("function")
  })
})

describe("types", () => {
  test("Next is exportable and matches Middleware signature", () => {
    const fn: (ctx: Parameters<Middleware<{}>>[0], next: Next) => Response | Promise<Response> = (ctx, next) => next(ctx)
    expect(fn).toBeTypeOf("function")
  })

  test("Method stays identical to Bun.Serve.HTTPMethod (drift guard)", () => {
    type Equal<A, B> =
      (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
    const parity: Equal<Method, Bun.Serve.HTTPMethod> = true
    expect(parity).toBe(true)
  })

  test("StaticRouteValue stays within Bun.Serve.BaseRouteValue (drift guard)", () => {
    const v = null as unknown as StaticRouteValue
    const fits: Bun.Serve.BaseRouteValue = v
    expect(fits).toBeNull()
  })

  test("ServeConfig stays accepted by Bun.Serve.Options (drift guard)", () => {
    const cfg = createApp().get("/", () => new Response("x")).toBun()
    const opts: Bun.Serve.Options<any> = { port: 0, ...cfg }
    expect(opts.port).toBe(0)
  })
})

describe("server exposure", () => {
  test("handler receives the Bun server in ctx", async () => {
    const app = createApp().get("/", ({ server }) => Response.json({ hasServer: !!server, port: server?.port }))
    const base = await start(app)
    const body = (await (await fetch(base + "/")).json()) as { hasServer: boolean; port: number }
    expect(body.hasServer).toBe(true)
    expect(body.port).toBeGreaterThan(0)
  })

  test("middleware can use server.requestIP", async () => {
    const app = createApp()
      .use((ctx, next) => {
        const ip = ctx.server?.requestIP(ctx.req)
        return next(ctx)
      })
      .get("/", () => new Response("ok"))
    const base = await start(app)
    expect((await fetch(base + "/")).status).toBe(200)
  })

  test("fallback receives the server through ctx", async () => {
    let gotServer = false
    const app = createApp().notFound((_req, ctx) => {
      gotServer = !!ctx.server
      return new Response("nf", { status: 404 })
    })
    const base = await start(app)
    await fetch(base + "/missing")
    expect(gotServer).toBe(true)
  })
})

describe("websocket", () => {
  test("toBun includes the handler and upgrade works", async () => {
    const app = createApp()
      .websocket({ message(ws, msg) { ws.send(`echo:${msg}`) } })
      .get("/chat", ({ server, req }) =>
        server?.upgrade(req) ? new Response(null, { status: 101 }) : new Response("fail", { status: 400 }),
      )
    const cfg = app.toBun()
    expect(cfg.websocket).toBeDefined()
    const server = Bun.serve({ port: 0, idleTimeout: 30, ...cfg })
    servers.push(server)
    const ws = new WebSocket(`ws://localhost:${server.port}/chat`)
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve()
      ws.onerror = () => reject(new Error("ws open failed"))
      setTimeout(() => reject(new Error("ws timeout")), 3000)
    })
    ws.send("hi")
    const msg = await new Promise<unknown>((resolve) => { ws.onmessage = (e) => resolve(e.data) })
    expect(String(msg)).toBe("echo:hi")
    ws.close()
  })

  test("ws() is an alias for websocket()", () => {
    const handler = { message() {} } as unknown as Bun.WebSocketHandler<any>
    const app = createApp().ws(handler)
    expect(app.toBun().websocket).toBe(handler)
  })
})

describe("static routes", () => {
  test("Response static passes through with no middleware", async () => {
    const app = createApp().get("/s", new Response("static-hi"))
    expect(app.toBun().routes["/s"]?.GET).toBeInstanceOf(Response)
    const base = await start(app)
    expect(await (await fetch(base + "/s")).text()).toBe("static-hi")
  })

  test("static with middleware still runs the chain", async () => {
    const app = createApp()
      .use(async (ctx, next) => {
        const res = await next(ctx)
        res.headers.set("x-mw", "yes")
        return res
      })
      .get("/s", new Response("with-mw"))
    const base = await start(app)
    const res = await fetch(base + "/s")
    expect(await res.text()).toBe("with-mw")
    expect(res.headers.get("x-mw")).toBe("yes")
  })

  test("BunFile serves with and without middleware", async () => {
    const plain = createApp().get("/f", Bun.file("package.json"))
    expect((await start(plain)).length).toBeGreaterThan(0)
    const app = createApp()
      .use(async (ctx, next) => {
        const res = await next(ctx)
        res.headers.set("x-mw", "yes")
        return res
      })
      .get("/f", Bun.file("package.json"))
    const base = await start(app)
    const res = await fetch(base + "/f")
    expect(res.status).toBe(200)
    expect(res.headers.get("x-mw")).toBe("yes")
  })

  test("HTMLBundle with middleware throws", () => {
    const bundle = { index: "index.html" } as unknown as Bun.HTMLBundle
    const app = createApp().use((ctx, next) => next(ctx)).get("/h", bundle)
    expect(() => app.toBun()).toThrow("HTMLBundle")
  })

  test("streaming static Response with middleware is rejected instead of tee-buffering", () => {
    const streaming = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("chunk"))
          controller.close()
        },
      }),
    )
    const app = createApp().use((ctx, next) => next(ctx)).get("/s", streaming)
    expect(() => app.toBun()).toThrow("streaming bodies")
  })
})

describe("error context", () => {
  test("onError receives ctx with req/state/server (sync throw)", async () => {
    let seen: { hasCtx: boolean; tag?: unknown; hasServer?: boolean; url?: string } = { hasCtx: false }
    const app = createApp<{ tag?: string }>()
      .use((ctx, next) => {
        ctx.state.tag = "t"
        return next(ctx)
      })
      .onError((_err, ctx) => {
        seen = { hasCtx: !!ctx, tag: ctx?.state.tag, hasServer: !!ctx?.server, url: ctx?.req.url }
        return new Response("e", { status: 503 })
      })
      .get("/boom", () => { throw new Error("kaboom") })
    const base = await start(app)
    expect((await fetch(base + "/boom")).status).toBe(503)
    expect(seen.hasCtx).toBe(true)
    expect(seen.tag).toBe("t")
    expect(seen.hasServer).toBe(true)
    expect(seen.url).toContain("/boom")
  })

  test("onError receives ctx for async rejection", async () => {
    let hasCtx = false
    const app = createApp()
      .onError((_e, ctx) => {
        hasCtx = !!ctx
        return new Response("e", { status: 503 })
      })
      .get("/boom", async () => { throw new Error("async") })
    const base = await start(app)
    expect((await fetch(base + "/boom")).status).toBe(503)
    expect(hasCtx).toBe(true)
  })
})

describe("HEAD inherits route middleware", () => {
  test("guarded GET also guards auto-HEAD", async () => {
    const app = createApp().get(
      "/g",
      (ctx, next) => (ctx.req.headers.has("authorization") ? next(ctx) : new Response("u", { status: 401 })),
      () => new Response("ok"),
    )
    const base = await start(app)
    expect((await fetch(base + "/g", { method: "HEAD" })).status).toBe(401)
    expect((await fetch(base + "/g", { method: "HEAD", headers: { authorization: "x" } })).status).toBe(200)
  })
})

describe("start lifecycle", () => {
  test("onStart runs and server serves", async () => {
    let started = false
    const app = createApp()
      .onStart(() => { started = true })
      .get("/", () => new Response("hi"))
    const server = await app.start({ port: 0, handleSignals: false })
    servers.push(server)
    expect(started).toBe(true)
    expect(await (await fetch(`http://localhost:${server.port}/`)).text()).toBe("hi")
  })
})
