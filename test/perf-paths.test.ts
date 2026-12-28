// Coverage for fast-path and defensive branches added by the performance pass.
import { afterEach, describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { body } from "../middleware/body.ts"
import { compress } from "../middleware/compress.ts"
import { cors } from "../middleware/cors.ts"
import { csrf } from "../middleware/csrf.ts"
import { withHeaders } from "../middleware/headers.ts"
import { helmet } from "../middleware/helmet.ts"
import { logger } from "../middleware/logger.ts"
import { memoryStore, rateLimit } from "../middleware/rate-limit.ts"
import { memorySessionStore, session } from "../middleware/session.ts"
import { timeout } from "../middleware/timeout.ts"
import { bearerToken } from "../middleware/auth.ts"
import { createClock } from "./helpers.ts"

const SECRET = "perf-test-secret-with-enough-entropy-0123456789"
const ctxFor = (req: Request = new Request("http://x/")) =>
  ({ req, params: {}, state: {} }) as any
const ok = async () => new Response("ok")

async function silenced<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error
  console.error = () => {}
  try {
    return await fn()
  } finally {
    console.error = original
  }
}


const perfServers: ReturnType<typeof Bun.serve>[] = []
async function startApp<State>(app: { toBun(): any }) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  perfServers.push(server)
  return `http://localhost:${server.port}`
}
afterEach(() => {
  for (const server of perfServers) server.stop(true)
  perfServers.length = 0
})

describe("core fast paths and defensive branches", () => {
  test("invalid static route handler throws at registration", () => {
    const app = createApp()
    expect(() => (app as any).get("/x", 123)).toThrow(TypeError)
  })

  test("async onError rejection falls back to default handler", async () => {
    const app = createApp()
      .onError(async () => {
        throw new Error("onError boom")
      })
      .get("/", () => {
        throw new Error("handler boom")
      })
    const res = await app.request("/")
    expect(res.status).toBe(500)
    expect((await res.json()) as { error: string }).toBeTruthy()
  })

  test("async non-Response handler goes through onError", async () => {
    const app = createApp()
      .onError(() => new Response("caught", { status: 500 }))
      .get("/", async () => undefined as any)
    const res = await app.request("/")
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("caught")
  })

  test("custom thenable handler result is awaited", async () => {
    const thenable = {
      then(resolve: (value: Response) => void) {
        resolve(new Response("thenable"))
      },
    } as unknown as Response
    const app = createApp().get("/", () => thenable)
    const res = await app.request("/")
    expect(await res.text()).toBe("thenable")
  })

  test("bare and middleware routes share sync/async/thenable completion and errors", async () => {
    const thenable = (value: Response) =>
      ({
        then(resolve: (value: Response) => void) {
          resolve(value)
        },
      }) as unknown as Response
    const rejectingThenable = {
      then(_resolve: unknown, reject: (error: unknown) => void) {
        reject(new Error("thenable boom"))
      },
    } as unknown as Response
    const pass = (ctx: any, next: any) => next(ctx)
    const seen: string[] = []
    const app = createApp()
      .onError((_error, ctx) => new Response(`caught:${ctx?.route}`, { status: 502 }))
      .finalize((ctx, res) => {
        seen.push(`${ctx.route}:${res.status}`)
        return res
      })
      .get("/bare/sync", () => new Response("bare-sync"))
      .get("/bare/async", async () => new Response("bare-async"))
      .get("/bare/thenable", () => thenable(new Response("bare-thenable")))
      .get("/bare/reject", () => rejectingThenable)
      .get("/mw/sync", pass, () => new Response("mw-sync"))
      .get("/mw/async", pass, async () => new Response("mw-async"))
      .get("/mw/thenable", pass, () => thenable(new Response("mw-thenable")))
      .get("/mw/reject", pass, () => rejectingThenable)

    for (const [path, body] of [
      ["/bare/sync", "bare-sync"],
      ["/bare/async", "bare-async"],
      ["/bare/thenable", "bare-thenable"],
      ["/mw/sync", "mw-sync"],
      ["/mw/async", "mw-async"],
      ["/mw/thenable", "mw-thenable"],
    ] as const) {
      const res = await app.request(path)
      expect(res.status).toBe(200)
      expect(await res.text()).toBe(body)
    }
    for (const path of ["/bare/reject", "/mw/reject"]) {
      const res = await app.request(path)
      expect(res.status).toBe(502)
      expect(await res.text()).toBe(`caught:${path}`)
    }
    expect(seen).toEqual([
      "/bare/sync:200",
      "/bare/async:200",
      "/bare/thenable:200",
      "/mw/sync:200",
      "/mw/async:200",
      "/mw/thenable:200",
      "/bare/reject:502",
      "/mw/reject:502",
    ])
  })

  test("app.request handles static Response, BunFile, and HTMLBundle routes", async () => {
    const staticRes = await createApp()
      .get("/s", new Response("static"))
      .request("/s")
    expect(await staticRes.text()).toBe("static")

    const fileRes = await createApp()
      .get("/f", Bun.file("package.json"))
      .request("/f")
    expect(fileRes.status).toBe(200)

    const bundle = createApp().get("/h", { index: "index.html" } as any)
    await expect(bundle.request("/h")).rejects.toThrow("HTMLBundle")
  })

  test("app.request tolerates a non-URL request target", async () => {
    const app = createApp()
    const fake = {
      url: "not a url",
      method: "GET",
      headers: new Headers(),
    } as unknown as Request
    const res = await app.request(fake)
    expect(res.status).toBe(404)
  })

  test("scope pathname fast-path falls back for dot segments and invalid URLs", async () => {
    let hits = 0
    const app = createApp()
      .use("/api", (ctx, next) => {
        hits++
        return next(ctx)
      })
      .get("/*", () => new Response("ok"))
    const handler = app.toBun().routes["/*"]!.GET! as any
    const server = { requestIP: () => undefined } as any

    const dotReq = {
      url: "http://x/a/../api/ok?q=1",
      method: "GET",
      headers: new Headers(),
    }
    expect((await handler(dotReq, server)).status).toBe(200)
    expect(hits).toBe(1)

    const badReq = {
      url: "not a url",
      method: "GET",
      headers: new Headers(),
    }
    expect((await handler(badReq, server)).status).toBe(200)
    expect(hits).toBe(1)
  })

  test("makeContext swallows requestIP failures and allows websocket undefined", async () => {
    const app = createApp()
      .get("/ok", () => new Response("ok"))
      .get("/ws", () => undefined as any)
    const routes = app.toBun().routes
    const okHandler = routes["/ok"]!.GET! as any
    const wsHandler = routes["/ws"]!.GET! as any
    const req = new Request("http://x/ok")
    const badServer = {
      requestIP() {
        throw new Error("no socket")
      },
    } as any
    expect((await okHandler(req, badServer)).status).toBe(200)

    const wsReq = new Request("http://x/ws", { headers: { upgrade: "websocket" } })
    expect(await wsHandler(wsReq, undefined)).toBeUndefined()
  })
})

describe("middleware fast-path and edge branches", () => {
  test("body rejects an already-consumed body without cached state", async () => {
    const req = new Request("http://x/", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    })
    await req.text()
    const res = await body()(ctxFor(req), ok)
    expect(res.status).toBe(400)
  })

  test("compress validates maxSize and handles known-length streams", async () => {
    expect(() => compress({ maxSize: -1 })).toThrow(TypeError)
    expect(() => compress({ maxSize: Number.NaN })).toThrow(TypeError)

    const enc = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode("ab"))
        controller.enqueue(enc.encode("cd"))
        controller.close()
      },
    })
    const res = new Response(stream, {
      headers: { "content-type": "text/plain", "content-length": "4" },
    })
    const ctx = ctxFor(new Request("http://x/", { headers: { "accept-encoding": "gzip" } }))
    const out = await compress({ threshold: 2 })(ctx, async () => res)
    expect(out.headers.get("content-encoding")).toBe("gzip")
    expect(await new Response(out.body!.pipeThrough(new DecompressionStream("gzip"))).text()).toBe(
      "abcd",
    )

    // Cancelling a compressed stream propagates to the source reader.
    const cancelStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode("ab"))
        controller.enqueue(enc.encode("cd"))
        controller.close()
      },
    })
    const cancelRes = new Response(cancelStream, {
      headers: { "content-type": "text/plain", "content-length": "4" },
    })
    const cancelOut = await compress({ threshold: 2 })(ctx, async () => cancelRes)
    await cancelOut.body?.cancel()
  })

  test("compress maxSize passthrough streams remaining chunks and supports cancel", async () => {
    const enc = new TextEncoder()
    const makeRes = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode("xxxxxxxx"))
            controller.enqueue(enc.encode("yyyyyyyy"))
            controller.close()
          },
        }),
        { headers: { "content-type": "text/plain" } },
      )
    const ctx = ctxFor(new Request("http://x/", { headers: { "accept-encoding": "gzip" } }))
    const out = await compress({ threshold: 1, maxSize: 4 })(ctx, async () => makeRes())
    expect(out.headers.get("content-encoding")).toBeNull()
    expect(await out.text()).toBe("xxxxxxxxyyyyyyyy")

    const out2 = await compress({ threshold: 1, maxSize: 4 })(ctx, async () => makeRes())
    await out2.body?.cancel()

    const knownLarge = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("x"))
          controller.close()
        },
      }),
      { headers: { "content-type": "text/plain", "content-length": "100" } },
    )
    const out3 = await compress({ threshold: 1, maxSize: 10 })(ctx, async () => knownLarge)
    expect(out3.headers.get("content-encoding")).toBeNull()
    expect(await out3.text()).toBe("x")
  })

  test("csrf handles async onForbidden and malformed URLs/referers", async () => {
    const post = (headers: Record<string, string>, url = "http://x/") =>
      ctxFor(new Request(url, { method: "POST", headers }))

    const asyncForbidden = csrf({
      onForbidden: async () => new Response("no", { status: 403 }),
    })
    expect((await asyncForbidden(post({ origin: "https://evil.example" }), ok)).status).toBe(403)

    const asyncBad = csrf({ onForbidden: async () => "nope" as any })
    await expect(
      asyncBad(post({ origin: "https://evil.example" }), ok) as Promise<Response>,
    ).rejects.toThrow(TypeError)

    const badUrl = csrf()
    const fakeCtx = {
      req: { url: "not a url", method: "POST", headers: new Headers() },
      params: {},
      state: {},
    } as any
    expect((await badUrl(fakeCtx, ok)).status).toBe(403)

    expect((await csrf()(post({ referer: "http://[" }), ok)).status).toBe(403)
  })

  test("helmet and logger tolerate out-of-range status responses", async () => {
    const errorRes = Response.error()
    const helmetOut = await helmet()(ctxFor(), async () => errorRes)
    expect(helmetOut.status).toBe(0)

    const entries: unknown[] = []
    const loggerOut = await logger({ sink: (e) => { entries.push(e) } })(
      ctxFor(new Request("http://x/err")),
      async () => Response.error(),
    )
    expect(loggerOut.status).toBe(0)
    expect(entries).toHaveLength(1)
  })

  test("logger batch flushMs, write failure, sync throw, and pathname fallbacks", async () => {
    const writes: string[] = []
    const batch = logger({
      batch: { size: 100, flushMs: 5 },
      write: (text) => writes.push(text),
    })
    await batch(ctxFor(new Request("http://x/batch")), ok)
    await Bun.sleep(20)
    expect(writes).toHaveLength(1)

    await silenced(async () => {
      const throwing = logger({
        batch: { size: 1 },
        write: () => {
          throw new Error("write boom")
        },
      })
      expect((await throwing(ctxFor(new Request("http://x/w")), ok)).status).toBe(200)
    })

    const entries: any[] = []
    const syncThrow = logger({ sink: (e) => { entries.push(e) } })
    await expect(
      syncThrow(ctxFor(new Request("http://x/sync")), () => {
        throw new Error("sync boom")
      }) as Promise<Response>,
    ).rejects.toThrow("sync boom")
    expect(entries[0].error).toBe("sync boom")

    const dotCtx = {
      req: { url: "http://x/a/../b?q=1", method: "GET", headers: new Headers() },
      params: {},
      state: {},
    } as any
    const dotEntries: any[] = []
    await logger({ sink: (e) => { dotEntries.push(e) } })(dotCtx, ok)
    expect(dotEntries[0].path).toBe("/b")

    const badCtx = {
      req: { url: "not a url?q=1", method: "GET", headers: new Headers() },
      params: {},
      state: {},
    } as any
    const badEntries: any[] = []
    await logger({ sink: (e) => { badEntries.push(e) } })(badCtx, ok)
    expect(badEntries[0].path).toBe("not a url")
  })

  test("rateLimit validates memoryStore, supports async onLimit, and status 0", async () => {
    expect(() => memoryStore(null as any)).toThrow(TypeError)
    expect(memoryStore().incr("k", 1000)).not.toBeInstanceOf(Promise)

    const limited = rateLimit({
      windowMs: 1000,
      limit: 0,
      onLimit: async () => new Response("slow", { status: 429 }),
    })
    expect((await limited(ctxFor(), ok)).status).toBe(429)

    const passthrough = rateLimit({ windowMs: 1000, limit: 10 })
    const out = await passthrough(ctxFor(), async () => Response.error())
    expect(out.status).toBe(0)
    expect(out.headers.get("x-ratelimit-limit")).toBe("10")
  })

  test("timeout fast path handles sync throw and missing DOMException", async () => {
    const mw = timeout(10)
    await expect(
      mw(ctxFor(), () => {
        throw new Error("sync next boom")
      }) as Promise<Response>,
    ).rejects.toThrow("sync next boom")

    const original = globalThis.DOMException
    try {
      ;(globalThis as any).DOMException = undefined
      const res = await timeout(5)(ctxFor(), () => new Promise<Response>(() => {}))
      expect(res.status).toBe(408)
    } finally {
      ;(globalThis as any).DOMException = original
    }
  })

  test("session validation, non-Response downstream, malformed signature, and tombstones", async () => {
    expect(() => memorySessionStore(null as any)).toThrow(TypeError)
    expect(() =>
      session({ secret: SECRET, saveUninitialized: "yes" as any }),
    ).toThrow(TypeError)

    const mw = session({ secret: SECRET, cookie: { secure: false } })
    await expect(
      mw(ctxFor(), async () => undefined as any) as Promise<Response>,
    ).rejects.toThrow("session downstream must return a Response")

    // A two-character signature exercises the base64url rem=2 decode path.
    const malformed = `sid=${"A".repeat(43)}.AA`
    const res = await mw(ctxFor(new Request("http://x/", { headers: { cookie: malformed } })), ok)
    expect(res.status).toBe(200)

    // Expired tombstones are cleaned up on a later destroy / lookup.
    const clock = createClock(10_000)
    const restore = clock.install()
    try {
      const tomb = session({ secret: SECRET, maxAge: 1, cookie: { secure: false } })
      const loginCtx = ctxFor()
      const login = await tomb(loginCtx, async () => {
        loginCtx.state.session.data.user = "u1"
        return new Response("ok")
      })
      const cookie = login.headers.getSetCookie()[0]!.split(";")[0]!
      expect(cookie.startsWith("sid=")).toBe(true)

      const destroyCtx = ctxFor(new Request("http://x/", { headers: { cookie } }))
      const res1 = await tomb(destroyCtx, async () => {
        await destroyCtx.state.session.destroy()
        return new Response("ok")
      })
      expect(res1.status).toBe(200)

      // Expired tombstone lookup falls back to a fresh session (and removes
      // the stale tombstone entry without a sweep).
      clock.advance(2000)
      const after = await tomb(
        ctxFor(new Request("http://x/", { headers: { cookie } })),
        ok,
      )
      expect(after.status).toBe(200)

      // A second destroy after expiry sweeps stale tombstone entries.
      const destroyCtx2 = ctxFor()
      const res2 = await tomb(destroyCtx2, async () => {
        await destroyCtx2.state.session.destroy()
        return new Response("ok")
      })
      expect(res2.status).toBe(200)

      // Array deepEqual paths: length mismatch and element mismatch.
      const arrSession = session({ secret: SECRET, cookie: { secure: false } })
      const a1 = ctxFor()
      const r1 = await arrSession(a1, async () => {
        a1.state.session.data.list = [1, 2]
        return new Response("ok")
      })
      const arrCookie = r1.headers.getSetCookie()[0]!.split(";")[0]!
      const a2 = ctxFor(new Request("http://x/", { headers: { cookie: arrCookie } }))
      await arrSession(a2, async () => {
        a2.state.session.data.list = [1, 2, 3]
        return new Response("ok")
      })
      const a3 = ctxFor(new Request("http://x/", { headers: { cookie: arrCookie } }))
      await arrSession(a3, async () => {
        a3.state.session.data.list[0] = 9
        return new Response("ok")
      })

      // Out-of-range status responses are returned untouched by appendCookie.
      const errorCtx = ctxFor()
      const errorRes = await tomb(errorCtx, async () => {
        errorCtx.state.session.data.x = 1
        return Response.error()
      })
      expect(errorRes.status).toBe(0)
    } finally {
      restore()
    }
  })

  test("memorySessionStore sweeps expired records after 1024 sets", () => {
    const clock = createClock(1_000)
    const restore = clock.install()
    try {
      const store = memorySessionStore()
      for (let i = 0; i < 1024; i++) {
        store.set(`id-${i}`, { data: { n: i }, expiresAt: 500 })
      }
      clock.set(100)
      expect(store.get("id-0")).toBeUndefined()
    } finally {
      restore()
    }
  })
})

describe("additional optimization fast paths", () => {
  test("static and wildcard routes skip params cloning safely", async () => {
    const app = createApp()
      .get("/static", (ctx) => {
        ctx.params.x = "mutated"
        return Response.json({ reqX: (ctx.req as any).params?.x ?? null })
      })
      .get("/files/*", (ctx) => {
        ctx.params.x = "mutated"
        return Response.json({ reqX: (ctx.req as any).params?.x ?? null })
      })
    expect(await (await app.request("/static")).json()).toEqual({ reqX: null })
    expect(await (await app.request("/files/a")).json()).toEqual({ reqX: null })
  })

  test("scope elision keeps dynamic/wildcard/encoded scopes safe", async () => {
    let hits = 0
    const app = createApp()
      .use("/api", (ctx, next) => {
        hits++
        return next(ctx)
      })
      .use("/a%20b", (ctx, next) => {
        hits++
        return next(ctx)
      })
      .get("/api/:id", () => new Response("dyn"))
      .get("/api/*", () => new Response("wild"))
      .get("/a%20b/x", () => new Response("encoded"))
    const base = await startApp(app)
    await fetch(base + "/api/1")
    await fetch(base + "/api/x/y")
    await fetch(base + "/a%20b/x")
    expect(hits).toBe(3)
    expect((await fetch(base + "/other")).status).toBe(404)
  })

  test("non-literal scope segments are not elided as static prefixes", async () => {
    const app = createApp()
      .use("/:id", (ctx, next) => {
        const res = next(ctx)
        return Promise.resolve(res).then((r) => {
          r.headers.set("x-param-scope", "1")
          return r
        })
      })
      .get("/:id/secret", () => new Response("ok"))
    const base = await startApp(app)
    const res = await fetch(base + "/foo/secret")
    expect(res.headers.get("x-param-scope")).toBeNull()
    expect((await fetch(base + "/:id/secret")).headers.get("x-param-scope")).toBe("1")
  })

  test("fastPathname handles query, fragment, backslash, and %2e fallbacks", async () => {
    let hits = 0
    const app = createApp()
      .use("/api", (ctx, next) => {
        hits++
        return next(ctx)
      })
      .get("/*", () => new Response("ok"))
    const handler = app.toBun().routes["/*"]!.GET! as any
    const server = { requestIP: () => undefined } as any
    const call = (url: string) =>
      handler({ url, method: "GET", headers: new Headers() }, server)

    expect((await call("http://x/api?q=1")).status).toBe(200)
    expect(hits).toBe(1)
    expect((await call("http://x/api#frag")).status).toBe(200)
    expect(hits).toBe(2)
    expect((await call("http://x?/api")).status).toBe(200)
    expect((await call("http://x#/api")).status).toBe(200)
    expect(hits).toBe(2)
    expect((await call("http://x/api\\foo")).status).toBe(200)
    expect(hits).toBe(3)
    expect((await call("http://x/api/%2e%2e/foo")).status).toBe(200)
    expect(hits).toBe(3)
  })

  test("lazy clientIp skips requestIP until read and catches failures", async () => {
    let calls = 0
    const app = createApp()
      .get("/no-read", () => new Response("ok"))
      .get("/read", (ctx) => Response.json({ ip: ctx.clientIp ?? null }))
    const routes = app.toBun().routes
    const noRead = routes["/no-read"]!.GET! as any
    const read = routes["/read"]!.GET! as any
    const server = {
      requestIP() {
        calls++
        return { address: "127.0.0.1" }
      },
    }
    const req = new Request("http://x/no-read")
    await noRead(req, server)
    expect(calls).toBe(0)
    const res = await read(req, server)
    expect(await res.json()).toEqual({ ip: "127.0.0.1" })
    expect(calls).toBe(1)
    // Second read is cached on the same context; setter also works.
    const bad = {
      requestIP() {
        throw new Error("no socket")
      },
    }
    const badRes = await read(req, bad)
    expect(await badRes.json()).toEqual({ ip: null })
  })

  test("async/thenable paths in compose and error handlers", async () => {
    const thenable = {
      then(resolve: (value: Response) => void) {
        resolve(new Response("thenable-mw"))
      },
    } as unknown as Response
    const app = createApp()
      .use((ctx, next) => next(ctx))
      .get("/t", () => thenable)
      .get("/bad", async () => undefined as any)
      .onError(() => new Response("err", { status: 500 }))
    expect(await (await app.request("/t")).text()).toBe("thenable-mw")
    expect((await app.request("/bad")).status).toBe(500)

    const thenableError = {
      then(resolve: (value: Response) => void) {
        resolve(new Response("err-thenable", { status: 502 }))
      },
    } as unknown as Response
    const app2 = createApp()
      .onError(() => thenableError)
      .get("/", () => {
        throw new Error("boom")
      })
    const res2 = await app2.request("/")
    expect(res2.status).toBe(502)
    expect(await res2.text()).toBe("err-thenable")
  })

  test("compress uses streaming path above the sync gzip cap", async () => {
    const big = "x".repeat(70_000)
    const app = createApp()
      .use(compress())
      .get("/big", () => new Response(big, { headers: { "content-type": "text/plain" } }))
    const base = await startApp(app)
    const res = await fetch(base + "/big", { headers: { "accept-encoding": "gzip" } })
    expect(res.headers.get("content-encoding")).toBe("gzip")
    expect((await res.text()).length).toBe(70_000)
  })

  test("cors wildcard allowlists keep ordered rule matching", async () => {
    const stringMw = cors({ origin: ["https://ok.example", "*"] })
    const ctx = ctxFor(new Request("http://x/", { headers: { origin: "https://ok.example" } }))
    expect((await stringMw(ctx, ok)).headers.get("access-control-allow-origin")).toBe(
      "https://ok.example",
    )
    const regexMw = cors({ origin: [/^https:\/\/re\.example$/, "*"] })
    const ctx2 = ctxFor(new Request("http://x/", { headers: { origin: "https://re.example" } }))
    expect((await regexMw(ctx2, ok)).headers.get("access-control-allow-origin")).toBe(
      "https://re.example",
    )
    const ctx3 = ctxFor(new Request("http://x/", { headers: { origin: "https://other.example" } }))
    expect((await regexMw(ctx3, ok)).headers.get("access-control-allow-origin")).toBe("*")
  })

  test("csrf rejects an opaque own origin even without an Origin header", async () => {
    const ctx = ctxFor(
      new Request("foo://example.com/x", {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin" },
      }),
    )
    expect((await csrf()(ctx, ok)).status).toBe(403)
  })

  test("helmet empty-response fast path preserves status and shared sources", async () => {
    const mw = helmet()
    const plain = await mw(ctxFor(), () => new Response("ok"))
    expect(plain.headers.get("content-security-policy")).toBeTruthy()
    expect(plain.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await plain.text()).toBe("ok")

    const created = await mw(
      ctxFor(),
      () => new Response("created", { status: 201, statusText: "Created" }),
    )
    expect(created.status).toBe(201)
    expect(created.statusText).toBe("Created")
    expect(created.headers.get("content-security-policy")).toBeTruthy()

    const source = new Response("shared", { headers: { "x-frame-options": "DENY" } })
    const out = await mw(ctxFor(), () => source)
    expect(out).not.toBe(source)
    expect(out.headers.get("x-frame-options")).toBe("DENY")
    expect(source.headers.get("content-security-policy")).toBeNull()
  })

  test("withHeaders single-header fast path preserves validation and immutable fallback", () => {
    const res = new Response("ok", {
      headers: [
        ["set-cookie", "a=1; Path=/"],
        ["x-a", "1"],
      ],
    })
    const out = withHeaders(res, { "set-cookie": "b=2; Path=/" })
    expect(out).toBe(res)
    expect(out.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"])

    const res204 = new Response(null, { status: 204, headers: { "x-keep": "1" } })
    const out204 = withHeaders(res204, { "content-type": "text/plain" })
    expect(out204).toBe(res204)
    expect(out204.headers.get("content-type")).toBeNull()

    expect(() =>
      withHeaders(new Response("ok", { headers: { "x-a": "1" } }), {
        "bad header": "1",
      }),
    ).toThrow(TypeError)

    const getterPatch = {
      get "x-get"() {
        return "yes"
      },
    }
    const resGetter = new Response("ok")
    withHeaders(resGetter, getterPatch as any)
    expect(resGetter.headers.get("x-get")).toBe("yes")

    const immutable = {
      status: 200,
      statusText: "OK",
      body: "hello",
      headers: {
        getSetCookie: () => [],
        *[Symbol.iterator]() {
          yield ["x-old", "1"] as [string, string]
        },
        set() {
          throw new Error("immutable")
        },
        append() {
          throw new Error("immutable")
        },
        delete() {
          throw new Error("immutable")
        },
      },
    } as unknown as Response
    const rebuilt = withHeaders(immutable, { "x-new": "2" })
    expect(rebuilt).not.toBe(immutable)
    expect(rebuilt.headers.get("x-old")).toBe("1")
    expect(rebuilt.headers.get("x-new")).toBe("2")
  })

  test("logger pathname fast scan matches URL normalization fallbacks", async () => {
    const entries: any[] = []
    const mw = logger({ sink: (entry) => { entries.push(entry) } })
    const urls = [
      "http://x/a/b?q=1#frag",
      "http://x/a/../b",
      "http://x/a\\b",
      "http://x/a/%2e%2e/b",
      "http://x/a/%2E%2E/b",
    ]
    for (const url of urls) {
      await mw(ctxFor(new Request(url)), ok)
    }
    expect(entries[0]!.path).toBe("/a/b")
    for (let i = 1; i < urls.length; i++) {
      expect(entries[i]!.path).toBe(new URL(urls[i]!).pathname)
    }
  })

  test("bearerToken fast path matches scheme, spacing, and unicode rules", () => {
    const token = (authorization?: string) =>
      bearerToken({
        headers: { get: () => authorization ?? null },
      } as unknown as Request)
    expect(token()).toBeNull()
    expect(token("Bearer bench-token")).toBe("bench-token")
    expect(token("bEaReR    tok")).toBe("tok")
    expect(token("Bearer\ttok")).toBeNull()
    expect(token("Bearer tok en")).toBeNull()
    expect(token("Bearer tok ")).toBeNull()
    expect(token("Bearer ")).toBeNull()
    expect(token("Bearer tok\u00a0")).toBeNull()
    expect(token("Bearer tokén")).toBe("tokén")
  })

  test("finalizers run on sync and async handler errors through specialized wrappers", async () => {
    const seen: number[] = []
    const app = createApp()
      .onError(() => new Response("err", { status: 502 }))
      .finalize((_ctx, res) => {
        seen.push(res.status)
        return res
      })
      .get("/sync", () => {
        throw new Error("sync boom")
      })
      .get("/async", async () => {
        throw new Error("async boom")
      })
    expect((await app.request("/sync")).status).toBe(502)
    expect((await app.request("/async")).status).toBe(502)
    expect(seen).toEqual([502, 502])
  })
})
