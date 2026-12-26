import { describe, expect, test, afterEach } from "bun:test"
import { createApp, type App, type Method, type Middleware, type Next, type StaticRouteValue } from "./index.ts"
import { markSingleNext } from "./middleware/internal.ts"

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
  type WsClient = {
    ws: WebSocket
    opened: Promise<void>
    nextMessage: () => Promise<string>
    closed: () => Promise<{ code: number; reason: string }>
  }

  function openWs(url: string): WsClient {
    const ws = new WebSocket(url)
    const messages: string[] = []
    const messageWaiters: Array<(message: string) => void> = []
    const closeWaiters: Array<(info: { code: number; reason: string }) => void> = []
    let closeInfo: { code: number; reason: string } | undefined
    ws.onmessage = (event) => {
      const message = String(event.data)
      const waiter = messageWaiters.shift()
      if (waiter) waiter(message)
      else messages.push(message)
    }
    ws.onclose = (event) => {
      closeInfo = { code: event.code, reason: event.reason }
      for (const waiter of closeWaiters.splice(0)) waiter(closeInfo)
    }
    const opened = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("ws open timeout")), 3000)
      ws.onopen = () => {
        clearTimeout(timer)
        resolve()
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error("ws open failed"))
      }
    })
    const nextMessage = () => {
      const queued = messages.shift()
      if (queued !== undefined) return Promise.resolve(queued)
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("ws message timeout")), 3000)
        messageWaiters.push((message) => {
          clearTimeout(timer)
          resolve(message)
        })
      })
    }
    const closed = () => {
      if (closeInfo) return Promise.resolve(closeInfo)
      return new Promise<{ code: number; reason: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("ws close timeout")), 3000)
        closeWaiters.push((info) => {
          clearTimeout(timer)
          resolve(info)
        })
      })
    }
    return { ws, opened, nextMessage, closed }
  }

  async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("condition timeout")
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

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

  test("wsRoute upgrades with params, middleware state, data, and close callback", async () => {
    const closed: Array<{
      room?: string
      user?: string
      code: number
      reason: string
    }> = []
    const app = createApp<{ user?: string }>()
      .use((ctx, next) => {
        ctx.state.user = "alice"
        return next(ctx)
      })
      .wsRoute("/rooms/:room", {
        data: (ctx) => ({
          room: ctx.params.room ?? "",
          user: ctx.state.user ?? "",
        }),
        open(ws) {
          ws.send(
            `open:${ws.data.route}:${ws.data.params.room}:${ws.data.data.room}:${ws.data.data.user}:${ws.data.state.user}`,
          )
        },
        message(ws, message) {
          ws.send(`echo:${ws.data.data.room}:${message}`)
        },
        close(ws, code, reason) {
          closed.push({
            room: ws.data.data.room,
            user: ws.data.data.user,
            code,
            reason,
          })
        },
      })
    const base = await start(app)
    const port = new URL(base).port
    const client = openWs(`ws://localhost:${port}/rooms/general`)
    await client.opened
    expect(await client.nextMessage()).toBe(
      "open:/rooms/:room:general:general:alice:alice",
    )
    client.ws.send("hi")
    expect(await client.nextMessage()).toBe("echo:general:hi")
    client.ws.close(1000, "bye")
    const info = await client.closed()
    expect(info.code).toBe(1000)
    await waitUntil(() => closed.length === 1)
    expect(closed[0]).toMatchObject({
      room: "general",
      user: "alice",
      code: 1000,
      reason: "bye",
    })
  })

  test("ws(path, handlers) and websocket(path, handlers) register endpoints", async () => {
    const app = createApp()
      .ws("/a", {
        message(ws, message) {
          ws.send(`a:${message}`)
        },
      })
      .websocket("/b", {
        data: { tag: "static" },
        message(ws, message) {
          ws.send(`${ws.data.data.tag}:${message}`)
        },
      })
    const base = await start(app)
    const port = new URL(base).port
    const a = openWs(`ws://localhost:${port}/a`)
    await a.opened
    a.ws.send("one")
    expect(await a.nextMessage()).toBe("a:one")
    a.ws.close()
    const b = openWs(`ws://localhost:${port}/b`)
    await b.opened
    b.ws.send("two")
    expect(await b.nextMessage()).toBe("static:two")
    b.ws.close()
  })

  test("non-upgrade requests get 426 and failed in-process upgrades get 400", async () => {
    const app = createApp()
      .wsRoute("/ws", {
        message(ws, message) {
          ws.send(message)
        },
      })
      .get("/ok", () => new Response("ok"))
    const base = await start(app)
    expect((await fetch(base + "/ok")).status).toBe(200)
    expect((await fetch(base + "/missing")).status).toBe(404)
    const res = await fetch(base + "/ws")
    expect(res.status).toBe(426)
    expect(res.headers.get("upgrade")).toBe("websocket")
    expect(res.headers.get("connection")?.toLowerCase()).toBe("upgrade")
    const inProcess = await app.request("/ws")
    expect(inProcess.status).toBe(426)
    const failedUpgrade = await app.request("/ws", {
      headers: { upgrade: "websocket" },
    })
    expect(failedUpgrade.status).toBe(400)
  })

  test("route middleware can reject an upgrade before the handshake", async () => {
    const app = createApp()
      .wsRoute(
        "/admin",
        (ctx, next) => {
          const token = new URL(ctx.req.url).searchParams.get("token")
          if (token !== "secret") {
            return new Response("unauthorized", { status: 401 })
          }
          return next(ctx)
        },
        {
          message(ws, message) {
            ws.send(`admin:${message}`)
          },
        },
      )
    const base = await start(app)
    const port = new URL(base).port
    const rejected = openWs(`ws://localhost:${port}/admin?token=no`)
    await expect(rejected.opened).rejects.toThrow("ws open failed")
    const accepted = openWs(`ws://localhost:${port}/admin?token=secret`)
    await accepted.opened
    accepted.ws.send("ok")
    expect(await accepted.nextMessage()).toBe("admin:ok")
    accepted.ws.close()
    const deniedHttp = await app.request("/admin", {
      headers: { upgrade: "websocket" },
    })
    expect(deniedHttp.status).toBe(401)
    expect(await deniedHttp.text()).toBe("unauthorized")
  })

  test("ws route error hook isolates sync and async callback failures", async () => {
    const errors: string[] = []
    const app = createApp().wsRoute("/errors", {
      message(ws, message) {
        if (message === "sync") throw new Error("sync-boom")
        if (message === "async") return Promise.reject(new Error("async-boom"))
        ws.send(`ok:${message}`)
      },
      error(error, ws) {
        const label = error instanceof Error ? error.message : String(error)
        errors.push(`${label}:${ws.data.route}`)
        ws.send(`error:${label}`)
      },
    })
    const base = await start(app)
    const port = new URL(base).port
    const client = openWs(`ws://localhost:${port}/errors`)
    await client.opened
    client.ws.send("sync")
    expect(await client.nextMessage()).toBe("error:sync-boom")
    client.ws.send("async")
    expect(await client.nextMessage()).toBe("error:async-boom")
    client.ws.send("fine")
    expect(await client.nextMessage()).toBe("ok:fine")
    expect(errors).toEqual(["sync-boom:/errors", "async-boom:/errors"])
    client.ws.close()
  })

  test("close callback failures are isolated and reported to the error hook", async () => {
    const errors: string[] = []
    const app = createApp().wsRoute("/close-errors", {
      message(ws, message) {
        ws.send(message)
      },
      close() {
        throw new Error("close-boom")
      },
      error(error, ws) {
        const label = error instanceof Error ? error.message : String(error)
        errors.push(`${label}:${ws.data.route}`)
      },
    })
    const base = await start(app)
    const port = new URL(base).port
    const first = openWs(`ws://localhost:${port}/close-errors`)
    await first.opened
    first.ws.close()
    await first.closed()
    await waitUntil(() => errors.length === 1)
    expect(errors).toEqual(["close-boom:/close-errors"])
    const second = openWs(`ws://localhost:${port}/close-errors`)
    await second.opened
    second.ws.send("still-alive")
    expect(await second.nextMessage()).toBe("still-alive")
    second.ws.close()
  })

  test("upgrade failures and composite drain/ping/pong dispatch work directly", async () => {
    const calls: string[] = []
    const app = createApp().wsRoute("/x", {
      drain(ws) {
        calls.push(`drain:${ws.data.route}`)
      },
      ping(ws) {
        calls.push(`ping:${ws.data.route}`)
      },
      pong(ws) {
        calls.push(`pong:${ws.data.route}`)
      },
    })
    const cfg = app.toBun()
    const routeHandler = cfg.routes["/x"].GET as (
      req: Request,
      server: any,
    ) => Response | undefined | Promise<Response | undefined>
    let capturedData: unknown
    const upgradeServer = {
      requestIP: () => undefined,
      upgrade(_req: Request, options: { data: unknown }) {
        capturedData = options.data
        return true
      },
    }
    expect(
      await routeHandler(
        new Request("http://x/x", { headers: { upgrade: "websocket" } }),
        upgradeServer,
      ),
    ).toBeUndefined()
    const failed = await routeHandler(
      new Request("http://x/x", { headers: { upgrade: "websocket" } }),
      { requestIP: () => undefined, upgrade: () => false },
    )
    expect(failed?.status).toBe(400)
    const wsHandler = cfg.websocket as Bun.WebSocketHandler<any>
    const fakeWs = { data: capturedData } as any
    wsHandler.drain?.(fakeWs)
    wsHandler.ping?.(fakeWs, new Uint8Array() as any)
    wsHandler.pong?.(fakeWs, new Uint8Array() as any)
    expect(calls).toEqual(["drain:/x", "ping:/x", "pong:/x"])
  })

  test("ws error hook failures are logged without crashing", async () => {
    const logs: unknown[][] = []
    const original = console.error
    console.error = (...args: unknown[]) => {
      logs.push(args)
    }
    try {
      const app = createApp()
        .wsRoute("/sync", {
          message() {
            throw new Error("boom")
          },
          error() {
            throw new Error("hook-sync")
          },
        })
        .wsRoute("/async", {
          message() {
            throw new Error("boom")
          },
          error() {
            return Promise.reject(new Error("hook-async"))
          },
        })
        .wsRoute("/none", {
          message() {
            throw new Error("boom")
          },
        })
      const cfg = app.toBun()
      const wsHandler = cfg.websocket as Bun.WebSocketHandler<any>
      const dataFor = async (path: string) => {
        let captured: unknown
        const server = {
          requestIP: () => undefined,
          upgrade(_req: Request, options: { data: unknown }) {
            captured = options.data
            return true
          },
        }
        await (cfg.routes[path].GET as any)(
          new Request(`http://x${path}`, {
            headers: { upgrade: "websocket" },
          }),
          server,
        )
        return captured
      }
      wsHandler.message({ data: await dataFor("/sync") } as any, "x")
      wsHandler.message({ data: await dataFor("/async") } as any, "x")
      wsHandler.message({ data: await dataFor("/none") } as any, "x")
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(logs).toHaveLength(3)
      expect(
        logs.some((entry) => String(entry[1]).includes("hook-sync")),
      ).toBe(true)
      expect(
        logs.some((entry) => String(entry[1]).includes("hook-async")),
      ).toBe(true)
      expect(
        logs.some((entry) =>
          String(entry[0]).includes("WebSocket message handler failed"),
        ),
      ).toBe(true)
    } finally {
      console.error = original
    }
  })

  test("global handler remains the fallback when ws routes coexist", async () => {
    const app = createApp()
      .websocket({
        maxPayloadLength: 1024,
        message(ws, message) {
          ws.send(`global:${message}`)
        },
      })
      .get("/manual", ({ req, server }) =>
        server?.upgrade(req)
          ? (undefined as unknown as Response)
          : new Response("fail", { status: 400 }),
      )
      .wsRoute("/route", {
        message(ws, message) {
          ws.send(`route:${message}`)
        },
      })
    const cfg = app.toBun()
    expect((cfg.websocket as Bun.WebSocketHandler<any>).maxPayloadLength).toBe(1024)
    const base = await start(app)
    const port = new URL(base).port
    const routeClient = openWs(`ws://localhost:${port}/route`)
    await routeClient.opened
    routeClient.ws.send("x")
    expect(await routeClient.nextMessage()).toBe("route:x")
    routeClient.ws.close()
    const globalClient = openWs(`ws://localhost:${port}/manual`)
    await globalClient.opened
    globalClient.ws.send("y")
    expect(await globalClient.nextMessage()).toBe("global:y")
    globalClient.ws.close()
  })

  test("finalizers are skipped for successful upgrades but run for HTTP responses", async () => {
    let finalized = 0
    const app = createApp()
      .finalize((_ctx, response) => {
        finalized++
        return response
      })
      .wsRoute("/ws", {
        message(ws, message) {
          ws.send(message)
        },
      })
    const base = await start(app)
    const port = new URL(base).port
    const client = openWs(`ws://localhost:${port}/ws`)
    await client.opened
    client.ws.send("hello")
    expect(await client.nextMessage()).toBe("hello")
    client.ws.close()
    expect(finalized).toBe(0)
    expect((await fetch(base + "/ws")).status).toBe(426)
    expect(finalized).toBe(1)
  })

  test("wsRoute validates its path, handlers, and callbacks", () => {
    expect(() => createApp().wsRoute("no-slash", { message() {} })).toThrow(
      'route path must start with "/"',
    )
    expect(() => createApp().wsRoute("/x", null as any)).toThrow("handlers object")
    expect(() =>
      createApp().wsRoute("/x", { message: "nope" } as any),
    ).toThrow("message handler must be a function")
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

describe("lazy context path/query and mount handlers", () => {
  test("mounts raw fetch handlers, strips prefix, and streams bodies without buffering", async () => {
    const seen: string[] = []
    const handler = async (req: Request) => {
      seen.push(`${req.method} ${new URL(req.url).pathname}${new URL(req.url).search}`)
      const text = req.method === "GET" ? "" : await req.text()
      return Response.json({
        path: new URL(req.url).pathname,
        search: new URL(req.url).search,
        method: req.method,
        text,
        header: req.headers.get("x-test"),
      })
    }
    const app = createApp()
      .basePath("/v1")
      .mount("/raw", handler)
      .mount("/obj", { fetch: (req) => new Response("obj:" + new URL(req.url).pathname) })
    const res = await app.request("/v1/raw/users?x=1", {
      method: "POST",
      headers: { "x-test": "yes", "content-type": "text/plain" },
      body: "hello",
    })
    expect(await res.json()).toEqual({
      path: "/users",
      search: "?x=1",
      method: "POST",
      text: "hello",
      header: "yes",
    })
    const exact = await app.request("/v1/raw?y=2")
    expect(await exact.json()).toEqual({
      path: "/",
      search: "?y=2",
      method: "GET",
      text: "",
      header: null,
    })
    const obj = await app.request("/v1/obj/a/b")
    expect(await obj.text()).toBe("obj:/a/b")
    expect(seen).toEqual(["POST /users?x=1", "GET /?y=2"])

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("streamed"))
        controller.close()
      },
    })
    const streamed = await app.request("/v1/raw/stream", {
      method: "POST",
      body: stream,
    })
    expect((await streamed.json() as any).text).toBe("streamed")

    expect(() => app.mount("/bad", 123 as any)).toThrow(TypeError)

    const rootMounted = createApp().mount("/", (req) => new Response(new URL(req.url).pathname))
    expect(await (await rootMounted.request("/anything")).text()).toBe("/anything")
  })

  test("root and prefixed mounts preserve URL query/hash, method, headers, and bodies", async () => {
    const handler = async (req: Request) => {
      const url = new URL(req.url)
      const body =
        req.method === "GET" || req.method === "HEAD" ? null : await req.text()
      return Response.json({
        path: url.pathname,
        search: url.search,
        hash: url.hash,
        method: req.method,
        header: req.headers.get("x-mount"),
        body,
      })
    }
    const app = createApp().mount("/", handler).mount("/api", handler)

    const root = await app.request("/root/path?x=1#frag", {
      method: "POST",
      headers: { "x-mount": "yes", "content-type": "text/plain" },
      body: "root-body",
    })
    expect(await root.json()).toEqual({
      path: "/root/path",
      search: "?x=1",
      hash: "#frag",
      method: "POST",
      header: "yes",
      body: "root-body",
    })

    const prefixed = await app.request("/api/users?q=2#hash", {
      method: "PUT",
      headers: { "x-mount": "prefix", "content-type": "text/plain" },
      body: "prefix-body",
    })
    expect(await prefixed.json()).toEqual({
      path: "/users",
      search: "?q=2",
      hash: "#hash",
      method: "PUT",
      header: "prefix",
      body: "prefix-body",
    })

    const exact = await app.request("/api?q=3#h", {
      headers: { "x-mount": "exact" },
    })
    expect(await exact.json()).toEqual({
      path: "/",
      search: "?q=3",
      hash: "#h",
      method: "GET",
      header: "exact",
      body: null,
    })
  })

  test("post-registration single-next marking is picked up at chain build", async () => {
    let downstream = 0
    const middleware: Middleware = (ctx, next) => {
      const first = next(ctx)
      const second = next(ctx)
      return Promise.resolve(first).then(() => second)
    }
    const app = createApp()
      .use(middleware)
      .get("/", () => {
        downstream++
        return new Response("ok")
      })
    markSingleNext(middleware)
    expect(await (await app.request("/")).text()).toBe("ok")
    expect(downstream).toBe(2)
  })

  test("app.on registers multiple methods and normalizes/validates input", async () => {
    const app = createApp<{ tag: string }>()
      .on(["GET", "post"], "/multi", (ctx) => new Response(`${ctx.req.method}:${ctx.state.tag ?? ""}`))
      .on("delete", "/one", () => new Response("deleted"))
      .on(["get", "GET"], "/dedupe", () => new Response("deduped"))
    expect(await (await app.request("/multi", { headers: { "x-a": "1" } })).text()).toBe("GET:")
    expect(await (await app.request("/multi", { method: "POST" })).text()).toBe("POST:")
    expect(await (await app.request("/one", { method: "DELETE" })).text()).toBe("deleted")
    expect((await app.request("/one", { method: "GET" })).status).toBe(405)
    expect(await (await app.request("/dedupe")).text()).toBe("deduped")
    expect(() => app.on([], "/bad", () => new Response("x"))).toThrow(TypeError)
    expect(() => app.on("TRACE" as any, "/bad", () => new Response("x"))).toThrow(TypeError)
  })
})
