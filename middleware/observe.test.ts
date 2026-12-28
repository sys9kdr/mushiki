import { describe, expect, test } from "bun:test"
import { createApp, type LogEntry } from "../index.ts"
import { logger } from "./logger.ts"
import { createMetrics } from "./metrics.ts"
import { ensureRequestId, ensureTrace, formatTraceparent, observe, parseTraceparent, traceHeaders } from "./observe.ts"

const TRACE_RE = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

describe("observe", () => {
  test("generates requestId and trace once, echoes them, and exposes traceHeaders", async () => {
    const app = createApp()
      .use(observe())
      .get("/", (ctx) =>
        Response.json({
          id: ctx.state.requestId,
          trace: ctx.state.trace,
          headers: traceHeaders(ctx),
        }),
      )
    const res = await app.request("/")
    const body = (await res.json()) as {
      id: string
      trace: string
      headers: Record<string, string>
    }
    expect(body.id).toMatch(UUID_RE)
    expect(body.trace).toMatch(TRACE_RE)
    expect(body.headers).toEqual({ traceparent: body.trace })
    expect(res.headers.get("x-request-id")).toBe(body.id)
    expect(res.headers.get("traceparent")).toBe(body.trace)
  })

  test("valid traceparent round-trips; invalid values are replaced", async () => {
    const valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    const app = createApp()
      .use(observe())
      .get("/", (ctx) => Response.json({ trace: ctx.state.trace, headers: traceHeaders(ctx) }))
    const ok = await app.request("/", { headers: { traceparent: valid } })
    const okBody = (await ok.json()) as { trace: string; headers: Record<string, string> }
    expect(okBody.trace).toBe(valid)
    expect(okBody.headers.traceparent).toBe(valid)
    expect(ok.headers.get("traceparent")).toBe(valid)

    const invalidValues = [
      "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
      "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-zz",
      valid + "extra",
      "",
    ]
    for (const value of invalidValues) {
      const res = await app.request("/", { headers: { traceparent: value } })
      const body = (await res.json()) as { trace: string }
      expect(body.trace).toMatch(TRACE_RE)
      if (value !== "") expect(body.trace).not.toBe(value)
    }
  })

  test("logger and observe agree on a single requestId", async () => {
    const entries: LogEntry[] = []
    let stateId = ""
    const app = createApp()
      .use(observe())
      .use(logger({ sink: (entry) => { entries.push(entry) } }))
      .get("/", (ctx) => {
        stateId = ctx.state.requestId
        return new Response(ctx.state.requestId)
      })
    const res = await app.request("/", { headers: { "x-request-id": "corr-1" } })
    expect(await res.text()).toBe("corr-1")
    expect(stateId).toBe("corr-1")
    expect(entries[0]!.requestId).toBe("corr-1")
    expect(res.headers.get("x-request-id")).toBe("corr-1")
  })

  test("ctx.route exposes the matched pattern and is undefined for fallback", async () => {
    const app = createApp()
      .get("/users/:id", (ctx) => Response.json({ route: ctx.route ?? null }))
      .notFound((_req) => Response.json({ route: "fallback" }, { status: 404 }))
    expect(await (await app.request("/users/42")).json()).toEqual({ route: "/users/:id" })
    const missing = await app.request("/nope")
    expect(await missing.json()).toEqual({ route: "fallback" })
  })

  test("rejects invalid observe options", () => {
    expect(() => observe(null as any)).toThrow(TypeError)
    expect(() => observe({ header: "bad header" })).toThrow(TypeError)
    expect(() => observe({ traceHeader: "bad:header" })).toThrow(TypeError)
  })

  test("rejects forbidden request-id and trace headers case-insensitively", () => {
    const forbidden = [
      "Authorization",
      "COOKIE",
      "Set-Cookie",
      "Content-Length",
      "Transfer-Encoding",
      "Connection",
      "Host",
      "Location",
      "Content-Security-Policy",
      "Access-Control-Allow-Origin",
      "access-control-foo",
    ]
    for (const name of forbidden) {
      expect(() => observe({ header: name })).toThrow(TypeError)
      expect(() => observe({ traceHeader: name })).toThrow(TypeError)
    }
    expect(() => observe({ header: "x-correlation-id", traceHeader: "x-trace" })).not.toThrow()
  })

  test("sanitizes pre-set state.requestId and trims valid ids consistently", () => {
    const makeCtx = (requestId: string, incoming?: string) =>
      ({
        req: new Request("http://x/", {
          headers: incoming === undefined ? undefined : { "x-request-id": incoming },
        }),
        params: {},
        state: { requestId },
      }) as any

    const trimmed = makeCtx("  trim-me  ")
    expect(ensureRequestId(trimmed)).toBe("trim-me")
    expect(trimmed.state.requestId).toBe("trim-me")

    const reused = makeCtx("existing")
    expect(ensureRequestId(reused)).toBe("existing")

    for (const raw of ["bad\nid", "bad\tid", "with space", "a".repeat(257)]) {
      const ctx = makeCtx(raw)
      const id = ensureRequestId(ctx)
      expect(id).toMatch(UUID_RE)
      expect(id).not.toBe(raw)
      expect(ctx.state.requestId).toBe(id)
    }

    const empty = makeCtx("", "incoming-ok")
    expect(ensureRequestId(empty)).toBe("incoming-ok")
    expect(empty.state.requestId).toBe("incoming-ok")

    const app = createApp({ initialState: { requestId: "bad\nid" } })
      .use(observe())
      .get("/", ({ state }) => new Response(state.requestId))
    return app.request("/").then(async (res) => {
      const id = await res.text()
      expect(id).toMatch(UUID_RE)
      expect(res.headers.get("x-request-id")).toBe(id)
    })
  })

  test("observe handles async downstream, disabled headers, and out-of-range responses", async () => {
    const app = createApp()
      .use(observe({ responseHeaders: false }))
      .get("/async", async () => {
        await Bun.sleep(1)
        return new Response("ok")
      })
    const res = await app.request("/async")
    expect(await res.text()).toBe("ok")
    expect(res.headers.get("x-request-id")).toBeNull()
    expect(res.headers.get("traceparent")).toBeNull()

    const errorApp = createApp()
      .use(observe())
      .get("/error", () => Response.error())
    const err = await errorApp.request("/error")
    expect(err.status).toBe(0)
  })

  test("responseHeaders false still populates state and leaves responses untouched", async () => {
    const valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    let stateId = ""
    let stateTrace = ""
    const app = createApp()
      .use(observe({ responseHeaders: false }))
      .get("/", (ctx) => {
        stateId = ctx.state.requestId
        stateTrace = ctx.state.trace
        return new Response("ok")
      })
    const res = await app.request("/", {
      headers: { "x-request-id": "corr-disabled", traceparent: valid },
    })
    expect(await res.text()).toBe("ok")
    expect(stateId).toBe("corr-disabled")
    expect(stateTrace).toBe(valid)
    expect(res.headers.get("x-request-id")).toBeNull()
    expect(res.headers.get("traceparent")).toBeNull()
  })

  test("replaces immutable response headers when adding trace headers", async () => {
    const app = createApp()
      .use(observe())
      .get("/immutable", () => {
        const response = new Response("ok", { status: 201 })
        const real = response.headers
        Object.defineProperty(response, "headers", {
          value: {
            set() {
              throw new TypeError("immutable headers")
            },
            get: (name: string) => real.get(name),
            has: (name: string) => real.has(name),
            [Symbol.iterator]: () => real[Symbol.iterator](),
          },
        })
        return response
      })
    const res = await app.request("/immutable")
    expect(res.status).toBe(201)
    expect(await res.text()).toBe("ok")
    expect(res.headers.get("x-request-id")).toMatch(UUID_RE)
    expect(res.headers.get("traceparent")).toMatch(TRACE_RE)
  })

  test("generated traceparent hex is lowercase and replaces all-zero ids", () => {
    const original = crypto.getRandomValues
    try {
      const sequential = new Uint8Array(24)
      for (let i = 0; i < sequential.length; i++) sequential[i] = i
      ;(crypto as any).getRandomValues = (array: Uint8Array) => {
        array.set(sequential)
        return array
      }
      const ctx = { req: new Request("http://x/"), params: {}, state: {} } as any
      expect(ensureTrace(ctx)).toBe(
        "00-000102030405060708090a0b0c0d0e0f-1011121314151617-01",
      )

      ;(crypto as any).getRandomValues = (array: Uint8Array) => {
        array.fill(0)
        return array
      }
      const zeroCtx = { req: new Request("http://x/"), params: {}, state: {} } as any
      expect(ensureTrace(zeroCtx)).toBe(
        `00-${"0".repeat(31)}1-${"0".repeat(15)}1-01`,
      )
    } finally {
      ;(crypto as any).getRandomValues = original
    }
  })

  test("parseTraceparent/formatTraceparent/ensureTrace reuse valid state", () => {
    expect(parseTraceparent(undefined)).toBeUndefined()
    expect(parseTraceparent("not-a-trace")).toBeUndefined()
    const tp = formatTraceparent("a".repeat(32), "b".repeat(16), "00")
    expect(tp).toBe(`00-${"a".repeat(32)}-${"b".repeat(16)}-00`)
    const ctx = {
      req: new Request("http://x/"),
      params: {},
      state: { requestId: "existing", trace: "invalid" },
    } as any
    expect(ensureRequestId(ctx)).toBe("existing")
    const first = ensureTrace(ctx)
    expect(first).toMatch(TRACE_RE)
    expect(ensureTrace(ctx)).toBe(first)
    expect(traceHeaders(ctx)).toEqual({ traceparent: first })
  })
})

describe("metrics", () => {
  test("labels by route pattern or unmatched, never raw path; records final status", async () => {
    const metrics = createMetrics()
    const app = createApp()
      .use(metrics)
      .get("/users/:id", ({ params }) => Response.json({ id: params.id }))
      .get("/boom", () => {
        throw new Error("boom")
      })
    const original = console.error
    console.error = () => {}
    try {
      await app.request("/users/1")
      await app.request("/users/2")
      await app.request("/missing")
      await app.request("/boom")
    } finally {
      console.error = original
    }
    const text = metrics.render()
    expect(text).toContain('route="/users/:id"')
    expect(text).toContain('status="200"} 2')
    expect(text).toContain('route="unmatched"')
    expect(text).toContain('status="404"} 1')
    expect(text).toContain('route="/boom"')
    expect(text).toContain('status="500"} 1')
    expect(text).not.toContain("/users/1")
    expect(text).not.toContain("/users/2")
    expect(text).not.toContain("/missing")
  })

  test("endpoint renders Prometheus text and escapes label values", async () => {
    const metrics = createMetrics()
    metrics.record({
      method: "GET",
      route: 'weird"route\\x\n',
      status: 200,
      durationMs: 12,
    })
    const app = createApp().get("/metrics", metrics.handler)
    const res = await app.request("/metrics")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/plain")
    const text = await res.text()
    expect(text).toContain("# TYPE mushiki_http_requests_total counter")
    expect(text).toContain('route="weird\\"route\\\\x\\n"')
    expect(text).toContain("mushiki_http_request_duration_seconds_count")
    // Every non-comment metric line has a numeric value and balanced quotes.
    for (const line of text.split("\n")) {
      if (!line || line.startsWith("#")) continue
      expect(line).toMatch(/^[a-zA-Z_:][a-zA-Z0-9_:]*\{.*\} [0-9.eE+-]+$/)
    }
    const res2 = await app.request("/metrics")
    expect(await res2.text()).toBe(text)
    expect(metrics.handler()).toBe(metrics.handler)
    metrics.reset()
    expect(metrics.render()).not.toContain("weird")
  })

  test("metrics.middleware() alias works with use()", async () => {
    const metrics = createMetrics()
    const app = createApp()
      .use(metrics.middleware())
      .get("/x", () => new Response("ok"))
    await app.request("/x")
    expect(metrics.render()).toContain('route="/x"')
  })

  test("metrics options validation, custom prefix/labels, and sorting", () => {
    expect(() => createMetrics(null as any)).toThrow(TypeError)
    expect(() => createMetrics({ prefix: "bad prefix" })).toThrow(TypeError)
    expect(() => createMetrics({ unmatchedLabel: "" })).toThrow(TypeError)
    const metrics = createMetrics({ prefix: "app_http", unmatchedLabel: "none" })
    metrics.record({ method: "POST", route: "/b", status: 500, durationMs: 2 })
    metrics.record({ method: "GET", route: "/a", status: 200, durationMs: 1 })
    metrics.record({ method: "GET", route: "/a", status: 404 })
    metrics.record({ method: "GET", route: "", status: 200 })
    const text = metrics.render()
    expect(text).toContain("app_http_requests_total")
    expect(text).toContain('route="none"')
    const lines = text.split("\n").filter((line) => line.startsWith("app_http_requests_total{"))
    expect(lines[0]).toContain('method="GET"')
    expect(lines[0]).toContain('route="/a"')
    expect(lines[0]).toContain('status="200"')
    expect(metrics.text()).toBe(text)
    expect(metrics.endpoint()).toBe(metrics.handler)
  })

  test("normalizes unknown methods and caps cardinality with an overflow bucket", () => {
    expect(() => createMetrics({ maxEntries: 0 })).toThrow(TypeError)
    expect(() => createMetrics({ maxEntries: 1.5 })).toThrow(TypeError)
    expect(() => createMetrics({ maxEntries: Number.NaN })).toThrow(TypeError)

    const metrics = createMetrics({ maxEntries: 2 })
    metrics.record({ method: "get", route: "/a", status: 200 })
    metrics.record({ method: "PROPFIND", route: "/b", status: 200 })
    metrics.record({ method: "BREW", route: "/c", status: 200 })
    metrics.record({ method: "BREW", route: "/d", status: 201, durationMs: 5 })
    metrics.record({ method: "GET", route: "/bad-status", status: Number.NaN })
    const text = metrics.render()
    expect(text).toContain('method="GET",route="/a",status="200"} 1')
    expect(text).toContain('method="OTHER",route="/b",status="200"} 1')
    expect(text).not.toContain("PROPFIND")
    expect(text).not.toContain("BREW")
    expect(text).toContain('method="OTHER",route="overflow",status="0"} 3')
    expect(text).toContain('status="0"} 1')
    expect(text).toContain(
      'mushiki_http_request_duration_seconds_count{method="OTHER",route="overflow",status="0"} 1',
    )
    const counterLines = text
      .split("\n")
      .filter((line) => line.startsWith("mushiki_http_requests_total{"))
    expect(counterLines.length).toBeLessThanOrEqual(3)
    metrics.reset()
    expect(metrics.render()).not.toContain("overflow")
  })

  test("default cardinality cap keeps rendered series bounded and counts preserved", () => {
    const metrics = createMetrics()
    for (let i = 0; i < 1500; i++) {
      metrics.record({ method: "GET", route: `/r/${i}`, status: 200 })
    }
    const lines = metrics
      .render()
      .split("\n")
      .filter((line) => line.startsWith("mushiki_http_requests_total{"))
    expect(lines.length).toBeLessThanOrEqual(1001)
    expect(lines.some((line) => line.includes('route="overflow"'))).toBe(true)
    const total = lines.reduce((sum, line) => sum + Number(line.slice(line.lastIndexOf(" ") + 1)), 0)
    expect(total).toBe(1500)
  })

  test("metrics middleware works directly without a core request scope", async () => {
    const metrics = createMetrics()
    const ctx = {
      req: new Request("http://x/direct"),
      params: {},
      state: {},
      signal: new AbortController().signal,
    } as any
    const sync = await (metrics.middleware as any)(ctx, () => new Response("ok"))
    expect(sync.status).toBe(200)
    const asyncRes = await (metrics.middleware as any)(ctx, async () => new Response("ok"))
    expect(asyncRes.status).toBe(200)
    const original = console.error
    console.error = () => {}
    try {
      expect(() =>
        (metrics.middleware as any)(ctx, () => {
          throw new Error("direct boom")
        }),
      ).toThrow("direct boom")
    } finally {
      console.error = original
    }
    const text = metrics.render()
    expect(text).toContain('route="unmatched"')
    expect(text).toContain('status="500"')
  })
})
