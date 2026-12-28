/**
 * Bounded load/soak and operational-lifecycle tests.
 *
 * These tests intentionally avoid tight timing thresholds. They assert
 * bounded completion, correct responses, bounded queues/stores, bounded
 * stream buffering, and graceful shutdown behavior using deterministic
 * synchronization (deferred promises, fixed counts) rather than sleeps.
 */
import { describe, expect, test } from "bun:test"
import { createApp, type SessionState } from "../index.ts"
import { compress } from "../middleware/compress.ts"
import { cors } from "../middleware/cors.ts"
import { health } from "../middleware/health.ts"
import { helmet } from "../middleware/helmet.ts"
import { logger } from "../middleware/logger.ts"
import { memoryStore, rateLimit } from "../middleware/rate-limit.ts"
import { memorySessionStore, session } from "../middleware/session.ts"
import { createClock, setCookie as readSetCookie, withServer } from "./helpers.ts"

const SECRET = "load-soak-secret-with-plenty-of-entropy-0123456789"

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("load/soak: bounded throughput and memory sanity", () => {
  test("sustained concurrency completes with correct responses and bounded logger batches", async () => {
    const batchSize = 16
    const writes: string[] = []
    let maxLinesPerWrite = 0
    const app = createApp()
      .use(helmet())
      .use(cors())
      .use(
        logger({
          batch: { size: batchSize },
          write: (text) => {
            const lines = text.split("\n")
            maxLinesPerWrite = Math.max(maxLinesPerWrite, lines.length)
            writes.push(text)
          },
        }),
      )
      .get("/users/:id", ({ params }) => Response.json({ id: params.id }))

    const total = 240
    const warmup = 32
    const concurrency = 12
    let completed = 0
    let errors = 0

    await withServer(app, async (server) => {
      const drive = async (count: number, offset = 0) => {
        let next = offset
        const worker = async () => {
          for (;;) {
            const i = next++
            if (i >= offset + count) return
            const expected = String(i % 97)
            const res = await server.fetch(`/users/${expected}`)
            if (res.status !== 200) {
              errors++
              await res.arrayBuffer()
              continue
            }
            const body = (await res.json()) as { id: string }
            if (body.id !== expected) errors++
            completed++
          }
        }
        await Promise.all(Array.from({ length: concurrency }, () => worker()))
      }

      await drive(warmup, 0)
      Bun.gc(true)
      const heapBefore = process.memoryUsage().heapUsed
      const started = performance.now()
      await drive(total, warmup)
      const elapsedMs = performance.now() - started
      Bun.gc(true)
      Bun.gc(true)
      const heapAfter = process.memoryUsage().heapUsed

      expect(errors).toBe(0)
      expect(completed).toBe(warmup + total)
      expect(elapsedMs).toBeGreaterThan(0)
      expect(elapsedMs).toBeLessThan(15_000)
      // Sanity floor only — not a benchmark assertion.
      expect(total / (elapsedMs / 1000)).toBeGreaterThan(1)

      // Memory growth after forced GC stays far below an unbounded leak.
      expect(heapAfter - heapBefore).toBeLessThan(64 * 1024 * 1024)

      // Logger batching is bounded by batch size and never queues per request.
      expect(maxLinesPerWrite).toBeLessThanOrEqual(batchSize)
      const totalLines = writes.reduce((sum, w) => sum + w.split("\n").length, 0)
      expect(totalLines).toBeLessThanOrEqual(warmup + total)
      expect(writes.length).toBeLessThanOrEqual(Math.ceil((warmup + total) / batchSize) + 1)
    })
  })
})

describe("load/soak: backpressure and stream cleanup", () => {
  test("oversized streamed compression buffers only up to maxSize + one chunk and cancels cleanly", async () => {
    const chunk = new Uint8Array(1024)
    let pulls = 0
    let canceled = 0
    const app = createApp()
      .use(compress({ threshold: 1, maxSize: 4096 }))
      .get(
        "/big",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                pulls++
                if (pulls <= 100) controller.enqueue(chunk)
                else controller.close()
              },
              cancel() {
                canceled++
              },
            }),
            { headers: { "content-type": "text/plain" } },
          ),
      )
    const res = await app.request("/big", { headers: { "accept-encoding": "gzip" } })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-encoding")).toBeNull()
    expect(pulls).toBeLessThanOrEqual(8)
    await res.body!.cancel()
    expect(canceled).toBe(1)
  })

  test("canceling a compressed response propagates cancellation to the source stream", async () => {
    const canceledSignal = deferred()
    let canceled = 0
    const app = createApp()
      .use(compress({ threshold: 1, maxSize: 10 * 1024 * 1024 }))
      .get(
        "/compressed",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new TextEncoder().encode("chunk-data-".repeat(64)))
              },
              cancel() {
                canceled++
                canceledSignal.resolve()
              },
            }),
            {
              headers: {
                "content-type": "text/plain",
                "content-length": String(10 * 1024 * 1024),
              },
            },
          ),
      )
    const res = await app.request("/compressed", {
      headers: { "accept-encoding": "gzip" },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-encoding")).toBe("gzip")
    const reader = res.body!.getReader()
    await reader.read()
    await reader.cancel()
    await canceledSignal.promise
    expect(canceled).toBe(1)
  })
})

describe("load/soak: graceful shutdown", () => {
  test("shutdown hook gates server stop; health reports 503; concurrent stop is idempotent", async () => {
    const gate = deferred()
    const entered = deferred()
    const events: string[] = []
    const app = createApp()
      .plugin(health())
      .onStart(() => {
        events.push("start")
      })
      .onShutdown(async () => {
        events.push("shutdown-start")
        entered.resolve()
        await gate.promise
        events.push("shutdown-end")
      })
      .get("/live", () => new Response("live"))

    const server = await app.start({ port: 0, hostname: "127.0.0.1", handleSignals: false })
    const base = `http://127.0.0.1:${server.port}`
    try {
      expect((await fetch(`${base}/health`)).status).toBe(200)

      const stop1 = app.stop()
      const stop2 = app.stop()
      await entered.promise

      // New requests are rejected during shutdown hooks; readiness reports
      // unavailable and normal routes get the drain 503.
      const healthDuring = await fetch(`${base}/health`)
      expect(healthDuring.status).toBe(503)
      expect(await healthDuring.json()).toEqual({ status: "unavailable" })
      expect((await fetch(`${base}/live`)).status).toBe(503)

      gate.resolve()
      await Promise.all([stop1, stop2])
      expect(events).toEqual(["start", "shutdown-start", "shutdown-end"])
    } finally {
      gate.resolve()
      await app.stop().catch(() => {})
    }

    await expect(fetch(`${base}/live`)).rejects.toThrow()
  })

  test("static routes also reject during shutdown hooks", async () => {
    const gate = deferred()
    const entered = deferred()
    const app = createApp()
      .onShutdown(async () => {
        entered.resolve()
        await gate.promise
      })
      .get("/static", new Response("static-ok"))
    const server = await app.start({ port: 0, hostname: "127.0.0.1", handleSignals: false })
    const base = `http://127.0.0.1:${server.port}`
    try {
      expect((await fetch(`${base}/static`)).status).toBe(200)
      const stopping = app.stop()
      await entered.promise
      const during = await fetch(`${base}/static`)
      expect(during.status).toBe(503)
      gate.resolve()
      await stopping
    } finally {
      gate.resolve()
      await app.stop().catch(() => {})
    }
  })
})

describe("load/soak: bounded stores and queues", () => {
  test("logger batch buffer flushes in bounded chunks", async () => {
    const writes: string[] = []
    const app = createApp()
      .use(logger({ batch: { size: 7 }, write: (text) => writes.push(text) }))
      .get("/", () => new Response("ok"))
    const requests = 100
    for (let i = 0; i < requests; i++) {
      const res = await app.request("/")
      await res.text()
    }
    expect(writes.length).toBeLessThanOrEqual(Math.ceil(requests / 7) + 1)
    let lines = 0
    for (const write of writes) {
      const chunkLines = write.split("\n")
      expect(chunkLines.length).toBeLessThanOrEqual(7)
      lines += chunkLines.length
    }
    expect(lines).toBeLessThanOrEqual(requests)
  })

  test("memoryStore and memorySessionStore evict oldest entries at their bounds", async () => {
    const store = memoryStore({ maxEntries: 2 })
    const limited = createApp()
      .use(
        rateLimit({
          store,
          limit: 1,
          windowMs: 60_000,
          key: (ctx) => ctx.req.headers.get("x-key")!,
        }),
      )
      .get("/", () => new Response("ok"))
    const hit = (key: string) => limited.request("/", { headers: { "x-key": key } })
    expect((await hit("a")).status).toBe(200)
    expect((await hit("b")).status).toBe(200)
    expect((await hit("c")).status).toBe(200)
    expect((await hit("b")).status).toBe(429)
    expect((await hit("c")).status).toBe(429)
    expect((await hit("a")).status).toBe(200)

    const clock = createClock(1_000_000)
    const restoreClock = clock.install()
    try {
      const sessions = memorySessionStore({ maxEntries: 2 })
      const app = createApp<SessionState<{ user?: string }>>()
        .use(session({ secret: SECRET, store: sessions, cookie: { secure: false } }))
        .post("/login/:user", ({ params, state }) => {
          state.session!.data.user = params.user
          return new Response("ok")
        })
        .get("/me", ({ state }) =>
          Response.json({ user: state.session!.data.user ?? null, isNew: state.session!.isNew }),
        )
      const login = async (user: string) => {
        const res = await app.request(`/login/${user}`, { method: "POST" })
        return readSetCookie(res, "sid")!.value
      }
      const me = async (cookie: string) =>
        (await app.request("/me", { headers: { cookie: `sid=${cookie}` } })).json()

      const a = await login("a")
      clock.advance(1000)
      const b = await login("b")
      clock.advance(1000)
      const c = await login("c")

      expect(await me(a)).toEqual({ user: null, isNew: true })
      expect(await me(b)).toEqual({ user: "b", isNew: false })
      expect(await me(c)).toEqual({ user: "c", isNew: false })
    } finally {
      restoreClock()
    }
  })
})
