// Coverage for fast-path and defensive branches added by the performance pass.
import { describe, expect, test } from "bun:test"
import {
  body,
  compress,
  createApp,
  csrf,
  helmet,
  logger,
  memorySessionStore,
  memoryStore,
  rateLimit,
  session,
  timeout,
} from "../index.ts"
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

      // A second destroy after expiry sweeps the stale tombstone entry.
      clock.advance(2000)
      const destroyCtx2 = ctxFor()
      const res2 = await tomb(destroyCtx2, async () => {
        await destroyCtx2.state.session.destroy()
        return new Response("ok")
      })
      expect(res2.status).toBe(200)

      // Expired tombstone lookup falls back to a fresh session.
      clock.advance(2000)
      const after = await tomb(
        ctxFor(new Request("http://x/", { headers: { cookie } })),
        ok,
      )
      expect(after.status).toBe(200)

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
