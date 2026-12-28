import { describe, expect, test } from "bun:test"
import { createApp, type App, type LogEntry } from "../index.ts"
import { compress } from "./compress.ts"
import { cors } from "./cors.ts"
import { helmet } from "./helmet.ts"
import { HttpError } from "./http-error.ts"
import { logger } from "./logger.ts"
import { rateLimit } from "./rate-limit.ts"
import { session } from "./session.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

function collect() {
  const entries: LogEntry[] = []
  const app = createApp<{ requestId: string }>()
    .use(logger({ sink: (e) => { entries.push(e) } }))
  return { entries, app }
}

describe("logger", () => {
  test("emits a JSON entry per request", async () => {
    const { entries, app } = collect()
    app.get("/hello", () => new Response("hi"))
    await withApp(app, async (base) => {
      await fetch(base + "/hello")
    })
    expect(entries).toHaveLength(1)
    const entry = entries[0]!
    expect(entry.method).toBe("GET")
    expect(entry.path).toBe("/hello")
    expect(entry.status).toBe(200)
    expect(entry.level).toBe("info")
    expect(entry.requestId).toBeTruthy()
    expect(entry.ms).toBeGreaterThanOrEqual(0)
  })

  test("generates a request id and echoes it in the response", async () => {
    const { entries, app } = collect()
    app.get("/hello", () => new Response("hi"))
    let responseId = ""
    await withApp(app, async (base) => {
      const res = await fetch(base + "/hello")
      responseId = res.headers.get("x-request-id") ?? ""
    })
    expect(responseId).toBeTruthy()
    expect(responseId).toBe(entries[0]!.requestId)
  })

  test("forwards an incoming request id", async () => {
    const { entries, app } = collect()
    app.get("/hello", () => new Response("hi"))
    let responseId = ""
    await withApp(app, async (base) => {
      const res = await fetch(base + "/hello", {
        headers: { "x-request-id": "corr-123" },
      })
      responseId = res.headers.get("x-request-id") ?? ""
    })
    expect(responseId).toBe("corr-123")
    expect(entries[0]!.requestId).toBe("corr-123")
  })

  test("state carries the request id to the handler", async () => {
    const { app } = collect()
    let seenId = ""
    app.get("/id", ({ state }) => {
      seenId = state.requestId
      return new Response(state.requestId)
    })
    let body = ""
    await withApp(app, async (base) => {
      const res = await fetch(base + "/id")
      body = await res.text()
    })
    expect(seenId).toBeTruthy()
    expect(body).toBe(seenId)
  })

  test("levels: warn for 4xx, error for 5xx", async () => {
    const { entries, app } = collect()
    app.get("/warn", () => new Response("nope", { status: 404 }))
    app.get("/boom", () => {
      throw new Error("kaboom")
    })
    await withApp(app, async (base) => {
      await fetch(base + "/warn")
      await fetch(base + "/boom")
    })
    expect(entries[0]!.level).toBe("warn")
    expect(entries[1]!.level).toBe("error")
    expect(entries[1]!.status).toBe(500)
    expect(entries[1]!.error).toBe("kaboom")
  })

  test("logs the final status for HttpError and custom onError responses", async () => {
    const entries: LogEntry[] = []
    const app = createApp()
      .use(logger({ sink: (e) => { entries.push(e) } }))
      .onError((error) =>
        error instanceof HttpError
          ? Response.json({ error: error.message }, { status: error.status })
          : Response.json({ error: "custom" }, { status: 422 }),
      )
      .get("/missing", () => {
        throw new HttpError(404, "nope")
      })
      .get("/invalid", () => {
        throw new Error("bad")
      })
    await withApp(app, async (base) => {
      await fetch(base + "/missing")
      await fetch(base + "/invalid")
    })
    expect(entries.map((entry) => [entry.status, entry.level])).toEqual([
      [404, "warn"],
      [422, "warn"],
    ])
  })

  test("validates batch options eagerly", () => {
    expect(() => logger({ batch: { size: 0 } })).toThrow(TypeError)
    expect(() => logger({ batch: { flushMs: 0 } })).toThrow(TypeError)
    expect(() => logger({ batch: { size: 1.5 } })).toThrow(TypeError)
    expect(() => logger({ batch: null as any })).toThrow(TypeError)
  })

  test("validates sample and sampleErrors eagerly", () => {
    for (const sample of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0.1,
      1.1,
      "0.5",
      null,
    ]) {
      expect(() => logger({ sample: sample as any })).toThrow(TypeError)
    }
    for (const sampleErrors of ["true", 1, null]) {
      expect(() => logger({ sampleErrors: sampleErrors as any })).toThrow(TypeError)
    }
    expect(() => logger({ sample: 0 })).not.toThrow()
    expect(() => logger({ sample: 1 })).not.toThrow()
    expect(() => logger({ sample: 0.5 })).not.toThrow()
    expect(() => logger({ sampleErrors: false })).not.toThrow()
    expect(() => logger({ sampleErrors: true })).not.toThrow()
  })

  test("default sample logs every request and sampleErrors logs failures", async () => {
    const entries: LogEntry[] = []
    const app = createApp()
      .use(logger({ sink: (entry) => { entries.push(entry) } }))
      .get("/ok", () => new Response("ok"))
      .get("/bad", () => new Response("nope", { status: 500 }))
    await withApp(app, async (base) => {
      await fetch(base + "/ok")
      await fetch(base + "/bad")
    })
    expect(entries.map((entry) => entry.path)).toEqual(["/ok", "/bad"])
  })

  test("sample: 0 with sampleErrors false is pure passthrough", async () => {
    let calls = 0
    const app = createApp()
      .use(logger({ sample: 0, sampleErrors: false, sink: () => { calls++ } }))
      .get("/x", () => new Response("ok"))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/x")
      expect(res.status).toBe(200)
      expect(res.headers.get("x-request-id")).toBeNull()
    })
    expect(calls).toBe(0)
  })

  test("sample with sampleErrors false draws Math.random once per request", async () => {
    const entries: LogEntry[] = []
    const originalRandom = Math.random
    let calls = 0
    Math.random = () => {
      calls++
      return calls === 1 ? 0.25 : 0.75
    }
    try {
      const app = createApp()
        .use(
          logger({
            sample: 0.5,
            sampleErrors: false,
            sink: (entry) => {
              entries.push(entry)
            },
          }),
        )
        .get("/x", () => new Response("ok"))
      const res = await app.request("/x")
      expect(res.status).toBe(200)
    } finally {
      Math.random = originalRandom
    }
    expect(calls).toBe(1)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.path).toBe("/x")
  })

  test("sampleErrors logs errors even when unsampled", async () => {
    const entries: LogEntry[] = []
    const app = createApp()
      .use(logger({ sample: 0, sink: (e) => { entries.push(e) } }))
      .get("/ok", () => new Response("ok"))
      .get("/bad", () => new Response("nope", { status: 500 }))
    await withApp(app, async (base) => {
      await fetch(base + "/ok")
      await fetch(base + "/bad")
    })
    expect(entries).toHaveLength(1)
    expect(entries[0]!.path).toBe("/bad")
  })

  test("sample: 0 with sampleErrors false still resolves state.requestId", async () => {
    let seen = ""
    const app = createApp()
      .use(logger({ sample: 0, sampleErrors: false, sink: () => {} }))
      .get("/id", ({ state }) => {
        seen = state.requestId
        return new Response(state.requestId)
      })
    const res = await app.request("/id", { headers: { "x-request-id": "corr-fast" } })
    expect(seen).toBe("corr-fast")
    expect(await res.text()).toBe("corr-fast")
    expect(res.headers.get("x-request-id")).toBeNull()

    const generated = await app.request("/id")
    expect(await generated.text()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    )
  })

  test("batch flush timer is armed lazily, cleared on flush, and exposes flush()", async () => {
    const writes: string[] = []
    const originalSet = globalThis.setInterval
    const originalClear = globalThis.clearInterval
    let setCalls = 0
    let clearCalls = 0
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      setCalls++
      return originalSet(...args)
    }) as typeof setInterval
    globalThis.clearInterval = ((...args: Parameters<typeof clearInterval>) => {
      clearCalls++
      return originalClear(...args)
    }) as typeof clearInterval
    try {
      const mw = logger({
        batch: { size: 10, flushMs: 25 },
        write: (text) => writes.push(text),
      })
      expect(setCalls).toBe(0)
      const ctx = {
        req: new Request("http://x/a"),
        params: {},
        state: {},
      } as any
      await mw(ctx, async () => new Response("ok"))
      expect(setCalls).toBe(1)
      expect(writes).toHaveLength(0)
      await Bun.sleep(80)
      expect(writes).toHaveLength(1)
      expect(clearCalls).toBeGreaterThanOrEqual(1)
      const clearsAfterFlush = clearCalls
      await Bun.sleep(60)
      expect(clearCalls).toBe(clearsAfterFlush)

      await mw(ctx, async () => new Response("ok"))
      expect(setCalls).toBe(2)
      mw.flush()
      expect(writes).toHaveLength(2)
      expect(clearCalls).toBeGreaterThan(clearsAfterFlush)
    } finally {
      globalThis.setInterval = originalSet
      globalThis.clearInterval = originalClear
    }
  })

  test("WebSocket upgrade succeeds through the post-processing middleware chain", async () => {
    let errorCalls = 0
    let finalizeCalls = 0
    const entries: LogEntry[] = []
    const app = createApp()
      .use(logger({ sink: (entry) => { entries.push(entry) } }))
      .use(cors())
      .use(helmet())
      .use(compress())
      .use(rateLimit({ windowMs: 60_000, limit: 10 }))
      .use(
        session({
          secret: "test-secret-with-plenty-of-entropy-0123456789",
          cookie: { secure: false },
        }),
      )
      .onError(() => {
        errorCalls++
        return new Response("error", { status: 500 })
      })
      .finalize((_ctx, response) => {
        finalizeCalls++
        return response
      })
      .wsRoute("/ws", {
        message(ws, message) {
          ws.send(`echo:${message}`)
        },
      })
    const server = Bun.serve({ port: 0, ...app.toBun() })
    try {
      const echoed = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`ws://localhost:${server.port}/ws`)
        const timer = setTimeout(() => reject(new Error("ws timeout")), 3000)
        ws.onopen = () => ws.send("hi")
        ws.onmessage = (event) => {
          clearTimeout(timer)
          ws.close()
          resolve(String(event.data))
        }
        ws.onerror = () => {
          clearTimeout(timer)
          reject(new Error("ws error"))
        }
      })
      expect(echoed).toBe("echo:hi")
      expect(errorCalls).toBe(0)
      expect(finalizeCalls).toBe(0)
      expect(entries).toHaveLength(0)
    } finally {
      server.stop()
    }
  })

  test("batch flushes entries as one write", async () => {
    const writes: string[] = []
    const app = createApp()
      .use(logger({ batch: { size: 10 }, write: (t) => writes.push(t) }))
      .get("/x", () => new Response("ok"))
    await withApp(app, async (base) => {
      await fetch(base + "/x")
      await fetch(base + "/x")
      // size not reached: nothing flushed yet
      expect(writes).toHaveLength(0)
      await Promise.all(Array.from({ length: 8 }, () => fetch(base + "/x")))
    })
    expect(writes).toHaveLength(1)
    expect(writes[0]!.split("\n")).toHaveLength(10)
  })
})
