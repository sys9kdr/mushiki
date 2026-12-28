import { describe, expect, test } from "bun:test"
import { createApp, type TimingState } from "../index.ts"
import { endTime, serverTiming, setMetric, startTime, wrapTime } from "./server-timing.ts"
import { runMiddleware, testContext, withServer } from "../test/helpers.ts"

const TOTAL_RE = /^total;dur=(?:\d+(?:\.\d+)?)$/

describe("serverTiming", () => {
  test("adds a valid total duration header with default options", async () => {
    const app = createApp()
      .use(serverTiming())
      .get("/", () => new Response("ok"))
    const res = await app.request("/")
    expect(res.status).toBe(200)
    expect(res.headers.get("server-timing")).toMatch(TOTAL_RE)
    expect(await res.text()).toBe("ok")
  })

  test("supports custom total name and description", async () => {
    const { response } = await runMiddleware(
      serverTiming({ totalName: "app", description: 'total "time"' }),
      { terminal: () => new Response("ok") },
    )
    expect(response.headers.get("server-timing")).toMatch(
      /^app;dur=\d+(?:\.\d+)?;desc="total \\"time\\""$/,
    )
  })

  test("Timing-Allow-Origin from crossOrigin and timingAllowOrigin", async () => {
    const star = await runMiddleware(serverTiming({ crossOrigin: true }), {
      terminal: () => new Response("ok"),
    })
    expect(star.response.headers.get("timing-allow-origin")).toBe("*")

    const single = await runMiddleware(serverTiming({ crossOrigin: "https://a.test" }), {
      terminal: () => new Response("ok"),
    })
    expect(single.response.headers.get("timing-allow-origin")).toBe("https://a.test")

    const list = await runMiddleware(
      serverTiming({ crossOrigin: ["https://a.test", "https://b.test"] }),
      { terminal: () => new Response("ok") },
    )
    expect(list.response.headers.get("timing-allow-origin")).toBe(
      "https://a.test, https://b.test",
    )

    const csv = await runMiddleware(serverTiming({ crossOrigin: "https://a.test, https://b.test" }), {
      terminal: () => new Response("ok"),
    })
    expect(csv.response.headers.get("timing-allow-origin")).toBe(
      "https://a.test, https://b.test",
    )

    const alias = await runMiddleware(
      serverTiming({ timingAllowOrigin: "https://alias.test" }),
      { terminal: () => new Response("ok") },
    )
    expect(alias.response.headers.get("timing-allow-origin")).toBe("https://alias.test")

    const off = await runMiddleware(serverTiming({ crossOrigin: false }), {
      terminal: () => new Response("ok"),
    })
    expect(off.response.headers.get("timing-allow-origin")).toBeNull()
  })

  test("enabled: false is a zero-allocation passthrough", () => {
    const middleware = serverTiming({ enabled: false })
    const ctx = testContext()
    const expected = new Response("ok")
    const out = middleware(ctx, () => expected)
    expect(out).toBeInstanceOf(Response)
    expect(out).toBe(expected)
    expect((out as Response).headers.get("server-timing")).toBeNull()
  })

  test("enabled predicate is evaluated per request", async () => {
    let calls = 0
    const middleware = serverTiming({
      enabled: (ctx) => {
        calls++
        return ctx.req.headers.get("x-timing") === "1"
      },
    })
    const off = await runMiddleware(middleware, {
      req: new Request("http://test.local/"),
    })
    expect(off.response.headers.get("server-timing")).toBeNull()

    const on = await runMiddleware(middleware, {
      req: new Request("http://test.local/", { headers: { "x-timing": "1" } }),
    })
    expect(on.response.headers.get("server-timing")).toMatch(TOTAL_RE)
    expect(calls).toBe(2)
  })

  test("sync downstream response is handled synchronously", () => {
    const middleware = serverTiming()
    const ctx = testContext()
    const out = middleware(ctx, () => new Response("ok"))
    expect(out).toBeInstanceOf(Response)
    expect((out as Response).headers.get("server-timing")).toMatch(TOTAL_RE)
  })

  test("total: false omits total and emits nothing without metrics", async () => {
    const empty = await runMiddleware(
      serverTiming({ total: false, crossOrigin: true }),
      { terminal: () => new Response("ok") },
    )
    expect(empty.response.headers.get("server-timing")).toBeNull()
    expect(empty.response.headers.get("timing-allow-origin")).toBeNull()

    const withMetric = await runMiddleware(serverTiming({ total: false }), {
      terminal: (ctx) => {
        setMetric(ctx!, "phase", 2.5)
        return new Response("ok")
      },
    })
    expect(withMetric.response.headers.get("server-timing")).toBe("phase;dur=2.5")
  })

  test("startTime/endTime/setMetric/wrapTime record metrics", async () => {
    const { response } = await runMiddleware(serverTiming({ total: false }), {
      terminal: (ctx) => {
        const start = startTime(ctx!, "db")
        expect(typeof start).toBe("number")
        const elapsed = endTime(ctx!, "db")
        expect(typeof elapsed).toBe("number")
        expect(elapsed!).toBeGreaterThanOrEqual(0)
        expect(endTime(ctx!, "db")).toBeUndefined()

        setMetric(ctx!, "cache", 1.25, "hit")
        expect(wrapTime(ctx!, "sync", () => 42)).toBe(42)
        return new Response("ok")
      },
    })
    const header = response.headers.get("server-timing")!
    expect(header).toContain("db;dur=")
    expect(header).toContain('cache;dur=1.25;desc="hit"')
    expect(header).toContain("sync;dur=")
    expect(header).not.toContain("total")
  })

  test("wrapTime handles async results and rejections", async () => {
    const { response } = await runMiddleware(serverTiming({ total: false }), {
      terminal: async (ctx) => {
        const value = await wrapTime(ctx!, "async", async () => {
          await Bun.sleep(1)
          return "done"
        })
        expect(value).toBe("done")
        return new Response("ok")
      },
    })
    expect(response.headers.get("server-timing")).toContain("async;dur=")

    const syncCtx = testContext()
    expect(() =>
      wrapTime(syncCtx, "boom", () => {
        throw new Error("boom")
      }),
    ).toThrow("boom")
    expect((syncCtx.state as TimingState).timing?.metrics?.[0]?.name).toBe("boom")

    const asyncCtx = testContext()
    await expect(
      wrapTime(asyncCtx, "reject", async () => {
        throw new Error("no")
      }),
    ).rejects.toThrow("no")
    expect((asyncCtx.state as TimingState).timing?.metrics?.[0]?.name).toBe("reject")

    expect(() => wrapTime(testContext(), "bad", 1 as any)).toThrow(TypeError)
  })

  test("setMetric ignores invalid values and replaces same-name metrics", () => {
    const ctx = testContext()
    setMetric(ctx, "nan", Number.NaN)
    setMetric(ctx, "inf", Infinity)
    setMetric(ctx, "neg", -1)
    setMetric(ctx, "", 1)
    setMetric(ctx, "\r\n", 1)
    setMetric(ctx, "ok", 2)
    setMetric(ctx, "ok", 3)
    setMetric(ctx, "ok", 4, "desc")
    expect((ctx.state as TimingState).timing?.metrics).toEqual([
      { name: "ok", duration: 4, description: "desc" },
    ])
  })

  test("sanitizes metric names and descriptions against header injection", async () => {
    const { response } = await runMiddleware(serverTiming({ total: false }), {
      terminal: (ctx) => {
        setMetric(ctx!, "db\r\nX-Injected: 1", 2)
        setMetric(ctx!, "desc", 1, 'a"b\\c\r\nX-Evil: 1\t\u0000é')
        return new Response("ok")
      },
    })
    const header = response.headers.get("server-timing")!
    expect(header).not.toMatch(/[\r\n\u0000]/)
    expect(response.headers.get("x-injected")).toBeNull()
    expect(response.headers.get("x-evil")).toBeNull()
    expect(header).toContain("dbX-Injected1;dur=2")
    expect(header).toContain('desc;dur=1;desc="a\\"b\\\\c  X-Evil: 1')
    // Every emitted entry stays within the Server-Timing grammar.
    for (const entry of header.split(", ")) {
      expect(entry).toMatch(
        /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+;dur=\d+(?:\.\d+)?(?:;desc="(?:[^"\\]|\\["\\])*")?$/,
      )
    }
  })

  test("malicious totalName and direct state injection are sanitized/filtered", async () => {
    const { response } = await runMiddleware(
      serverTiming({ totalName: "total\r\nX-Injected: 1" }),
      {
        terminal: (ctx) => {
          ;(ctx!.state as TimingState).timing = {
            metrics: [
              { name: "bad\r\nX: 1", duration: -5 },
              { name: "good", duration: Infinity },
              { name: "ok", duration: 2, description: "x\ny" },
            ],
          }
          return new Response("ok")
        },
      },
    )
    const header = response.headers.get("server-timing")!
    expect(header).not.toMatch(/[\r\n]/)
    expect(response.headers.get("x-injected")).toBeNull()
    expect(header).not.toContain("bad")
    expect(header).not.toContain("good")
    expect(header).toContain('ok;dur=2;desc="x y"')
    expect(header).toMatch(/totalX-Injected1;dur=/)
  })

  test("formats zero, tiny, and huge finite durations without exponents", async () => {
    const { response } = await runMiddleware(serverTiming({ total: false }), {
      terminal: (ctx) => {
        setMetric(ctx!, "tiny", 0.0001)
        setMetric(ctx!, "zero", 0)
        setMetric(ctx!, "big", 1e21)
        return new Response("ok")
      },
    })
    const header = response.headers.get("server-timing")!
    expect(header).toContain("tiny;dur=0")
    expect(header).toContain("zero;dur=0")
    expect(header).toMatch(/big;dur=\d+/)
    expect(header).not.toContain("e+")
  })

  test("merges with an existing Server-Timing header", async () => {
    const app = createApp()
      .use(serverTiming({ total: false }))
      .get("/", (ctx) => {
        setMetric(ctx, "app", 5)
        return new Response("ok", { headers: { "server-timing": "db;dur=2" } })
      })
    const res = await app.request("/")
    expect(res.headers.get("server-timing")).toBe("db;dur=2, app;dur=5")

    const emptyExisting = await runMiddleware(serverTiming({ total: false }), {
      terminal: () => new Response("ok", { headers: { "server-timing": "" } }),
    })
    expect(emptyExisting.response.headers.get("server-timing")).toBe("")

    const untouched = await runMiddleware(serverTiming({ total: false }), {
      terminal: () => new Response("ok", { headers: { "server-timing": "db;dur=2" } }),
    })
    expect(untouched.response.headers.get("server-timing")).toBe("db;dur=2")
  })

  test("handles immutable headers by rebuilding the response", async () => {
    const app = createApp()
      .use(serverTiming())
      .get("/redirect", () => Response.redirect("https://example.test/next", 302))
    const res = await app.request("/redirect")
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe("https://example.test/next")
    expect(res.headers.get("server-timing")).toMatch(TOTAL_RE)
  })

  test("status-0 Response.error is left untouched without throwing", async () => {
    const { response } = await runMiddleware(serverTiming(), {
      terminal: () => Response.error(),
    })
    expect(response.status).toBe(0)
  })

  test("works with async handlers and streaming responses", async () => {
    const enc = new TextEncoder()
    const app = createApp()
      .use(serverTiming())
      .get("/async", async (ctx) => {
        await Bun.sleep(1)
        setMetric(ctx, "work", 3)
        return new Response("ok")
      })
      .get(
        "/stream",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(enc.encode("a"))
                controller.enqueue(enc.encode("b"))
                controller.close()
              },
            }),
          ),
      )
    const asyncRes = await app.request("/async")
    expect(asyncRes.headers.get("server-timing")).toContain("work;dur=3")
    expect(asyncRes.headers.get("server-timing")).toMatch(/total;dur=/)
    expect(await asyncRes.text()).toBe("ok")

    const streamRes = await app.request("/stream")
    expect(streamRes.headers.get("server-timing")).toMatch(/total;dur=/)
    expect(await streamRes.text()).toBe("ab")
  })

  test("applies to 404 fallback and thrown errors via finalize", async () => {
    const app = createApp()
      .use(serverTiming())
      .get("/boom", () => {
        throw new Error("boom")
      })
      .get("/async-boom", async () => {
        throw new Error("async boom")
      })
      .get("/metric-boom", (ctx) => {
        setMetric(ctx, "phase", 2)
        throw new Error("metric boom")
      })
      .get("/metric-async-boom", async (ctx) => {
        setMetric(ctx, "phase", 3)
        throw new Error("metric async boom")
      })
    const original = console.error
    console.error = () => {}
    try {
      const boom = await app.request("/boom")
      expect(boom.status).toBe(500)
      expect(boom.headers.get("server-timing")).toMatch(TOTAL_RE)

      const asyncBoom = await app.request("/async-boom")
      expect(asyncBoom.status).toBe(500)
      expect(asyncBoom.headers.get("server-timing")).toMatch(TOTAL_RE)

      const missing = await app.request("/missing")
      expect(missing.status).toBe(404)
      expect(missing.headers.get("server-timing")).toMatch(TOTAL_RE)

      const metricBoom = await app.request("/metric-boom")
      expect(metricBoom.headers.get("server-timing")).toContain("phase;dur=2")
      const metricAsyncBoom = await app.request("/metric-async-boom")
      expect(metricAsyncBoom.headers.get("server-timing")).toContain("phase;dur=3")
    } finally {
      console.error = original
    }
  })

  test("total: false still emits recorded metrics on error paths", async () => {
    const app = createApp()
      .use(serverTiming({ total: false }))
      .get("/metric-boom", (ctx) => {
        setMetric(ctx, "phase", 2)
        throw new Error("metric boom")
      })
      .get("/metric-async-boom", async (ctx) => {
        setMetric(ctx, "phase", 3)
        throw new Error("metric async boom")
      })
    const original = console.error
    console.error = () => {}
    try {
      const sync = await app.request("/metric-boom")
      expect(sync.headers.get("server-timing")).toBe("phase;dur=2")
      const asyncRes = await app.request("/metric-async-boom")
      expect(asyncRes.headers.get("server-timing")).toBe("phase;dur=3")
    } finally {
      console.error = original
    }
  })

  test("works over a real Bun.serve wire response", async () => {
    const app = createApp()
      .use(serverTiming({ crossOrigin: true }))
      .get("/", (ctx) => {
        wrapTime(ctx, "handler", () => {
          setMetric(ctx, "db", 1.5, "query")
        })
        return new Response("ok")
      })
    await withServer(app, async (server) => {
      const res = await server.fetch("/")
      expect(res.status).toBe(200)
      expect(res.headers.get("server-timing")).toContain('db;dur=1.5;desc="query"')
      expect(res.headers.get("server-timing")).toMatch(/total;dur=/)
      expect(res.headers.get("timing-allow-origin")).toBe("*")
      expect(await res.text()).toBe("ok")
    })
  })

  test("helpers tolerate invalid names, missing marks, and non-object timing state", () => {
    const emptyCtx = testContext()
    expect(endTime(emptyCtx, "missing")).toBeUndefined()
    expect(endTime(emptyCtx, "\r\n")).toBeUndefined()
    expect(typeof startTime(emptyCtx, "\r\n")).toBe("number")
    expect((emptyCtx.state as TimingState).timing).toBeUndefined()
    expect(wrapTime(emptyCtx, "\r\n", () => "value")).toBe("value")
    expect((emptyCtx.state as TimingState).timing).toBeUndefined()

    const weirdCtx = testContext({ state: { timing: "oops" } as any })
    startTime(weirdCtx, "phase")
    expect(typeof endTime(weirdCtx, "phase")).toBe("number")
  })

  test("validates options at construction", () => {
    expect(() => serverTiming(null as any)).toThrow(TypeError)
    expect(() => serverTiming({ enabled: "yes" as any })).toThrow(TypeError)
    expect(() => serverTiming({ total: 1 as any })).toThrow(TypeError)
    expect(() => serverTiming({ totalName: 1 as any })).toThrow(TypeError)
    expect(() => serverTiming({ totalName: "\r\n" })).toThrow(TypeError)
    expect(() => serverTiming({ description: 1 as any })).toThrow(TypeError)
    expect(() => serverTiming({ crossOrigin: 1 as any })).toThrow(TypeError)
    expect(() => serverTiming({ crossOrigin: " " })).toThrow(TypeError)
    expect(() => serverTiming({ crossOrigin: "https://a\r\nX: 1" })).toThrow(TypeError)
    expect(() => serverTiming({ crossOrigin: [1 as any] })).toThrow(TypeError)
    expect(() => serverTiming({ crossOrigin: [] })).toThrow(TypeError)
  })
})
