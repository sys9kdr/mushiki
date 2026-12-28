// Behavioral compatibility tests modeled after Hono's and Elysia's test suites:
// routing precedence, onion middleware, error/notFound handling, request/response
// primitives, and app composition. Everything runs through Bun.serve via toBun().
import { describe, expect, test, afterEach } from "bun:test"
import { createApp, type App, type Middleware } from "./index.ts"
import { setCookie } from "./middleware/cookie.ts"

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

describe("Hono-style routing", () => {
  test("multiple params are decoded independently", async () => {
    const app = createApp().get("/users/:id/posts/:postId", ({ params }) =>
      Response.json(params),
    )
    const base = await start(app)
    const res = await fetch(base + "/users/a%20b/posts/42")
    expect(await res.json()).toEqual({ id: "a b", postId: "42" })
  })

  test("static segments take precedence over dynamic params", async () => {
    const app = createApp()
      .get("/users/:id", () => new Response("param"))
      .get("/users/new", () => new Response("static"))
    const base = await start(app)
    expect(await (await fetch(base + "/users/new")).text()).toBe("static")
    expect(await (await fetch(base + "/users/7")).text()).toBe("param")
  })

  test("wildcard routes match nested paths and scoped middleware", async () => {
    const hits: string[] = []
    const app = createApp()
      .use("/assets", (ctx, next) => {
        hits.push("assets")
        return next(ctx)
      })
      .get("/assets/*", ({ req }) => new Response(new URL(req.url).pathname))
    const base = await start(app)
    const res = await fetch(base + "/assets/img/logo.svg")
    expect(await res.text()).toBe("/assets/img/logo.svg")
    expect(hits).toEqual(["assets"])
  })

  test("trailing slash is not silently matched (Hono strict mode)", async () => {
    const app = createApp().get("/x", () => new Response("x"))
    const base = await start(app)
    expect((await fetch(base + "/x")).status).toBe(200)
    expect((await fetch(base + "/x/")).status).toBe(404)
  })

  test("wrong method on an existing path returns 405 with Allow", async () => {
    const app = createApp().get("/only-get", () => new Response("get"))
    const base = await start(app)
    const res = await fetch(base + "/only-get", { method: "POST" })
    expect(res.status).toBe(405)
    expect(res.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
    expect(await res.text()).toBe("Method Not Allowed")
  })

  test("middleware sees route params before the handler runs", async () => {
    let seen = ""
    const app = createApp()
      .use("/items", (ctx, next) => {
        seen = ctx.params.id ?? ""
        return next(ctx)
      })
      .get("/items/:id", ({ params }) => new Response(params.id))
    const base = await start(app)
    const res = await fetch(base + "/items/99")
    expect(await res.text()).toBe("99")
    expect(seen).toBe("99")
  })

  test("query params and headers are plain Web Request data", async () => {
    const app = createApp().get("/q", ({ req }) => {
      const url = new URL(req.url)
      return Response.json({
        a: url.searchParams.get("a"),
        b: url.searchParams.getAll("b"),
        header: req.headers.get("x-token"),
      })
    })
    const base = await start(app)
    const res = await fetch(base + "/q?a=1&b=two&b=three", {
      headers: { "x-token": "secret" },
    })
    expect(await res.json()).toEqual({ a: "1", b: ["two", "three"], header: "secret" })
  })
})

describe("Hono-style middleware composition", () => {
  test("async/await middleware forms an onion and can mutate responses", async () => {
    const order: string[] = []
    const outer: Middleware = async (ctx, next) => {
      order.push("outer:before")
      const res = await next(ctx)
      order.push("outer:after")
      res.headers.set("x-outer", "1")
      return res
    }
    const inner: Middleware = async (ctx, next) => {
      order.push("inner:before")
      const res = await next(ctx)
      order.push("inner:after")
      res.headers.set("x-inner", "1")
      return res
    }
    const app = createApp()
      .use(outer)
      .use(inner)
      .get("/", () => {
        order.push("handler")
        return new Response("ok")
      })
    const base = await start(app)
    const res = await fetch(base + "/")
    expect(await res.text()).toBe("ok")
    expect(res.headers.get("x-outer")).toBe("1")
    expect(res.headers.get("x-inner")).toBe("1")
    expect(order).toEqual([
      "outer:before",
      "inner:before",
      "handler",
      "inner:after",
      "outer:after",
    ])
  })

  test("use() accepts multiple middlewares in one call", async () => {
    const order: string[] = []
    const mark = (tag: string): Middleware => (ctx, next) => {
      order.push(tag)
      return next(ctx)
    }
    const app = createApp()
      .use(mark("g1"), mark("g2"))
      .use("/api", mark("s1"), mark("s2"))
      .get("/api/x", mark("r1"), mark("r2"), () => new Response("ok"))
    const base = await start(app)
    await fetch(base + "/api/x")
    expect(order).toEqual(["g1", "g2", "s1", "s2", "r1", "r2"])
  })

  test("scoped middleware normalizes a trailing slash", async () => {
    const hits: string[] = []
    const app = createApp()
      .use("/api/", (ctx, next) => {
        hits.push("scoped")
        return next(ctx)
      })
      .get("/api", () => new Response("exact"))
      .get("/api/users", () => new Response("users"))
      .get("/apiary", () => new Response("sibling"))
    const base = await start(app)
    await fetch(base + "/api")
    await fetch(base + "/api/users")
    await fetch(base + "/apiary")
    expect(hits).toEqual(["scoped", "scoped"])
  })

  test("short-circuit skips downstream middleware and handler", async () => {
    const order: string[] = []
    const app = createApp()
      .use((ctx, next) => {
        order.push("guard")
        if (!ctx.req.headers.has("authorization")) {
          return new Response("Unauthorized", { status: 401 })
        }
        return next(ctx)
      })
      .use((ctx, next) => {
        order.push("never")
        return next(ctx)
      })
      .get("/secret", () => {
        order.push("handler")
        return new Response("ok")
      })
    const base = await start(app)
    expect((await fetch(base + "/secret")).status).toBe(401)
    expect(order).toEqual(["guard"])
  })

  test("route-level middleware can short-circuit and receives params", async () => {
    const app = createApp().get(
      "/guarded/:id",
      (ctx, next) => {
        if (ctx.params.id === "0") return new Response("blocked", { status: 403 })
        return next(ctx)
      },
      ({ params }) => new Response(`id:${params.id}`),
    )
    const base = await start(app)
    expect((await fetch(base + "/guarded/0")).status).toBe(403)
    expect(await (await fetch(base + "/guarded/5")).text()).toBe("id:5")
  })

  test("per-request state is isolated across concurrent requests", async () => {
    const app = createApp<{ id?: string }>()
      .use(async (ctx, next) => {
        const id = new URL(ctx.req.url).searchParams.get("id") ?? ""
        ctx.state.id = id
        await new Promise((resolve) => setTimeout(resolve, id === "slow" ? 20 : 1))
        return next(ctx)
      })
      .get("/", ({ state }) => Response.json(state))
    const base = await start(app)
    const [a, b] = await Promise.all([
      fetch(base + "/?id=slow").then((r) => r.json()),
      fetch(base + "/?id=fast").then((r) => r.json()),
    ])
    expect(a).toEqual({ id: "slow" })
    expect(b).toEqual({ id: "fast" })
  })
})

describe("Hono-style error and notFound handling", () => {
  test("error thrown after await next() reaches onError with state", async () => {
    let seenState: unknown
    const app = createApp<{ tag?: string }>()
      .use(async (ctx, next) => {
        ctx.state.tag = "mw"
        const res = await next(ctx)
        throw new Error("after:" + res.status)
      })
      .onError((error, ctx) => {
        seenState = ctx?.state.tag
        return new Response("caught:" + (error as Error).message, { status: 503 })
      })
      .get("/", () => new Response("ok"))
    const base = await start(app)
    const res = await fetch(base + "/")
    expect(res.status).toBe(503)
    expect(await res.text()).toBe("caught:after:200")
    expect(seenState).toBe("mw")
  })

  test("onError may be async and return a Promise<Response>", async () => {
    const app = createApp()
      .onError(async (error) => {
        await Promise.resolve()
        return Response.json({ message: (error as Error).message }, { status: 502 })
      })
      .get("/boom", async () => {
        throw new Error("async boom")
      })
    const base = await start(app)
    const res = await fetch(base + "/boom")
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ message: "async boom" })
  })

  test("errors thrown by the notFound fallback go to onError", async () => {
    let seenPath = ""
    const app = createApp()
      .onError((_error, ctx) => {
        seenPath = new URL(ctx!.req.url).pathname
        return new Response("fallback failed", { status: 500 })
      })
      .notFound(() => {
        throw new Error("nf boom")
      })
    const base = await start(app)
    const res = await fetch(base + "/missing")
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("fallback failed")
    expect(seenPath).toBe("/missing")
  })

  test("custom notFound sees method and URL", async () => {
    const app = createApp()
      .notFound((req) => Response.json({ method: req.method, path: new URL(req.url).pathname }, { status: 404 }))
    const base = await start(app)
    const res = await fetch(base + "/nope?x=1", { method: "POST" })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ method: "POST", path: "/nope" })
  })
})

describe("Elysia-style request/response primitives", () => {
  test("handlers can read JSON bodies directly from Request", async () => {
    const app = createApp().post("/echo", async ({ req }) => Response.json(await req.json()))
    const base = await start(app)
    const res = await fetch(base + "/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", nested: { n: 1 } }),
    })
    expect(await res.json()).toEqual({ name: "alice", nested: { n: 1 } })
  })

  test("handlers can read multipart form data directly", async () => {
    const app = createApp().post("/form", async ({ req }) => {
      const form = await req.formData()
      return Response.json({ name: form.get("name"), age: form.get("age") })
    })
    const base = await start(app)
    const form = new FormData()
    form.set("name", "alice")
    form.set("age", "30")
    const res = await fetch(base + "/form", { method: "POST", body: form })
    expect(await res.json()).toEqual({ name: "alice", age: "30" })
  })

  test("streaming responses preserve chunk order", async () => {
    const encoder = new TextEncoder()
    const app = createApp().get("/stream", () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("one-"))
          controller.enqueue(encoder.encode("two-"))
          controller.enqueue(encoder.encode("three"))
          controller.close()
        },
      })
      return new Response(stream, { headers: { "content-type": "text/plain" } })
    })
    const base = await start(app)
    const res = await fetch(base + "/stream")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("one-two-three")
  })

  test("binary responses keep their bytes intact", async () => {
    const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255])
    const app = createApp().get("/bin", () =>
      new Response(bytes, { headers: { "content-type": "application/octet-stream" } }),
    )
    const base = await start(app)
    const res = await fetch(base + "/bin")
    expect(res.headers.get("content-type")).toBe("application/octet-stream")
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
  })

  test("redirects and empty status responses pass through", async () => {
    const app = createApp()
      .get("/go", ({ req }) => Response.redirect(new URL("/to", req.url).toString(), 302))
      .delete("/item", () => new Response(null, { status: 204 }))
    const base = await start(app)
    const redirect = await fetch(base + "/go", { redirect: "manual" })
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get("location")).toBe(base + "/to")
    const noContent = await fetch(base + "/item", { method: "DELETE" })
    expect(noContent.status).toBe(204)
    expect(await noContent.text()).toBe("")
  })

  test("middleware can append multiple Set-Cookie headers", async () => {
    const app = createApp().get("/login", () => {
      const res = new Response("ok")
      setCookie(res, "session", "abc", { httpOnly: true, sameSite: "lax", path: "/" })
      setCookie(res, "theme", "dark", { path: "/" })
      return res
    })
    const base = await start(app)
    const res = await fetch(base + "/login")
    const cookies = res.headers.getSetCookie()
    expect(cookies.some((c) => c.startsWith("session=abc"))).toBe(true)
    expect(cookies.some((c) => c.startsWith("theme=dark"))).toBe(true)
  })

  test("static Response routes can be served repeatedly with and without middleware", async () => {
    const plain = createApp().get("/s", new Response("plain"))
    const wrapped = createApp()
      .use((ctx, next) => next(ctx))
      .get("/s", new Response("wrapped"))
    for (const app of [plain, wrapped]) {
      const base = await start(app)
      const expected = app === plain ? "plain" : "wrapped"
      expect(await (await fetch(base + "/s")).text()).toBe(expected)
      expect(await (await fetch(base + "/s")).text()).toBe(expected)
    }
  })

  test("auto HEAD on a static Response route strips the body and keeps headers", async () => {
    const app = createApp().get("/info", new Response("payload", { headers: { "x-custom": "yes" } }))
    const base = await start(app)
    const res = await fetch(base + "/info", { method: "HEAD" })
    expect(res.status).toBe(200)
    expect(res.headers.get("x-custom")).toBe("yes")
    expect(await res.text()).toBe("")
  })
})

describe("Hono/Elysia-style app composition", () => {
  test("plugins can register middleware and routes in registration order", async () => {
    const order: string[] = []
    const plugin = (app: App<any>) => {
      app.use((ctx, next) => {
        order.push("plugin")
        return next(ctx)
      })
      app.get("/from-plugin", () => new Response("plugin-route"))
    }
    const app = createApp()
      .use((ctx, next) => {
        order.push("global")
        return next(ctx)
      })
      .plugin(plugin)
      .get("/", () => new Response("home"))
    const base = await start(app)
    expect(await (await fetch(base + "/from-plugin")).text()).toBe("plugin-route")
    expect(order).toEqual(["global", "plugin"])
  })

  test("toBun() snapshots the definition at call time", async () => {
    const app = createApp().get("/a", () => new Response("a"))
    const first = app.toBun()
    app.get("/b", () => new Response("b"))
    const second = app.toBun()
    expect(first.routes["/b"]).toBeUndefined()
    expect(typeof second.routes["/b"]?.GET).toBe("function")
  })

  test("apps do not share middleware or route state", async () => {
    const hits: string[] = []
    const a = createApp()
      .use((ctx, next) => {
        hits.push("a")
        return next(ctx)
      })
      .get("/", () => new Response("a"))
    const b = createApp().get("/", () => new Response("b"))
    const [baseA, baseB] = await Promise.all([start(a), start(b)])
    expect(await (await fetch(baseA + "/")).text()).toBe("a")
    expect(await (await fetch(baseB + "/")).text()).toBe("b")
    expect(hits).toEqual(["a"])
  })
})
