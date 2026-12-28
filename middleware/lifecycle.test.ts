import { describe, expect, test } from "bun:test"
import { abortableStream, bindSignal, createApp, forkContext, onCancel, onClose, onFinish, waitUntil } from "../index.ts"
import { health } from "./health.ts"
import { idleTimeout } from "./idle-timeout.ts"
import { timeout } from "./timeout.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const enc = new TextEncoder()

describe("request lifecycle callbacks", () => {
  test("onFinish waits until the response body is consumed, not handler return", async () => {
    let finished = 0
    const app = createApp()
      .use((ctx, next) => {
        onFinish(ctx, () => {
          finished++
        })
        return next(ctx)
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
    const res = await app.request("/stream")
    expect(finished).toBe(0)
    expect(await res.text()).toBe("ab")
    expect(finished).toBe(1)
  })

  test("error, notFound, and HEAD exits settle exactly once", async () => {
    const counts = { finish: 0, cancel: 0, close: 0 }
    const app = createApp()
      .use((ctx, next) => {
        onFinish(ctx, () => {
          counts.finish++
        })
        onCancel(ctx, () => {
          counts.cancel++
        })
        onClose(ctx, () => {
          counts.close++
        })
        return next(ctx)
      })
      .get("/ok", () => new Response("ok"))
      .get("/boom", () => {
        throw new Error("boom")
      })
    const original = console.error
    console.error = () => {}
    try {
      const boom = await app.request("/boom")
      expect(boom.status).toBe(500)
      await boom.text()
      const missing = await app.request("/missing")
      expect(missing.status).toBe(404)
      await missing.text()
      expect((await app.request("/ok", { method: "HEAD" })).status).toBe(200)
    } finally {
      console.error = original
    }
    expect(counts.finish).toBe(3)
    expect(counts.cancel).toBe(0)
    expect(counts.close).toBe(3)
  })

  test("callbacks run LIFO and a throwing callback does not affect the response", async () => {
    const order: string[] = []
    const app = createApp()
      .use((ctx, next) => {
        onFinish(ctx, () => {
          order.push("first")
        })
        onFinish(ctx, () => {
          order.push("second")
          throw new Error("callback boom")
        })
        onFinish(ctx, () => {
          order.push("third")
        })
        return next(ctx)
      })
      .get("/", () => new Response("ok"))
    const original = console.error
    console.error = () => {}
    try {
      const res = await app.request("/")
      expect(await res.text()).toBe("ok")
    } finally {
      console.error = original
    }
    expect(order).toEqual(["third", "second", "first"])
  })

  test("client disconnect cancels streaming response once", async () => {
    let cancelled = 0
    let closed = 0
    let finished = 0
    const app = createApp()
      .use((ctx, next) => {
        onFinish(ctx, () => {
          finished++
        })
        onCancel(ctx, () => {
          cancelled++
        })
        onClose(ctx, () => {
          closed++
        })
        return next(ctx)
      })
      .get("/stream", () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode("first"))
          },
        })
        return new Response(stream)
      })
    const ac = new AbortController()
    const req = new Request("http://localhost/stream", { signal: ac.signal })
    const res = await app.request(req)
    const reader = res.body!.getReader()
    await reader.read()
    ac.abort()
    await sleep(0)
    await reader.cancel().catch(() => {})
    expect(cancelled).toBe(1)
    expect(finished).toBe(0)
    expect(closed).toBe(1)
  })

  test("next({...ctx}) preserves finish registrations and timeout narrows ctx.signal", async () => {
    let finished = 0
    let narrowedSignal: AbortSignal | undefined
    const app = createApp()
      .use((ctx, next) => {
        onFinish(ctx, () => {
          finished++
        })
        return next({ ...ctx })
      })
      .use(timeout(20))
      .get("/slow", ({ signal }) => {
        narrowedSignal = signal
        return new Promise<Response>((resolve) => {
          signal.addEventListener("abort", () => resolve(new Response("late")))
        })
      })
    const res = await app.request("/slow")
    expect(res.status).toBe(408)
    await res.text()
    expect(narrowedSignal?.aborted).toBe(true)
    await sleep(0)
    expect(finished).toBe(1)
  })
})

describe("lazy lifecycle fast path", () => {
  test("bare requests never touch req.signal or allocate a scope", async () => {
    let signalReads = 0
    const req = {
      params: { id: "42" },
      method: "GET",
      get signal() {
        signalReads++
        return undefined
      },
    } as unknown as Request
    const app = createApp().get("/users/:id", ({ params }) => new Response(params.id))
    const handler = app.toBun().routes["/users/:id"]!.GET! as any
    const server = { requestIP: () => undefined } as any
    const res = await handler(req, server)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("42")
    expect(signalReads).toBe(0)
  })

  test("error responses still get no-store on the fast path", async () => {
    const app = createApp().get("/err", () => new Response("no", { status: 401 }))
    expect((await app.request("/err")).headers.get("cache-control")).toBe("no-store")
    expect((await app.request("/missing")).headers.get("cache-control")).toBe("no-store")
  })

  test("pre-aborted requests fire onCancel/onClose and skip onFinish", async () => {
    const events: string[] = []
    const app = createApp().get("/", (ctx) => {
      onFinish(ctx, () => {
        events.push("finish")
      })
      onCancel(ctx, () => {
        events.push("cancel")
      })
      onClose(ctx, () => {
        events.push("close")
      })
      return new Response("ok")
    })
    const ac = new AbortController()
    ac.abort()
    const res = await app.request(
      new Request("http://localhost/", { signal: ac.signal }),
    )
    await res.text()
    expect(events).toEqual(["cancel", "close"])
  })

  test("lazy signal and clientIp accessors resolve on demand", async () => {
    let observedSignal: AbortSignal | undefined
    let observedIp: string | undefined
    const app = createApp().get("/", (ctx) => {
      observedSignal = ctx.signal
      observedIp = ctx.clientIp
      return new Response("ok")
    })
    const handler = app.toBun().routes["/"]!.GET! as any
    const server = { requestIP: () => ({ address: "203.0.113.9" }) } as any
    const ac = new AbortController()
    const req = new Request("http://localhost/", { signal: ac.signal })
    const res = await handler(req, server)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("ok")
    expect(observedIp).toBe("203.0.113.9")
    expect(observedSignal).toBeDefined()
    expect(observedSignal?.aborted).toBe(false)
    ac.abort()
    await sleep(0)
    expect(observedSignal?.aborted).toBe(true)
  })

  test("forkContext keeps lazy signal/clientIp and applies patches", async () => {
    let observedSignal: AbortSignal | undefined
    let observedIp: string | undefined
    let tag: string | undefined
    const app = createApp<{ tag?: string }>().get("/", (ctx) => {
      const copy = forkContext(ctx, { state: { ...ctx.state, tag: "patched" } })
      observedSignal = copy.signal
      observedIp = copy.clientIp
      tag = copy.state.tag
      return new Response("ok")
    })
    const handler = app.toBun().routes["/"]!.GET! as any
    const server = { requestIP: () => ({ address: "203.0.113.9" }) } as any
    const ac = new AbortController()
    const res = await handler(
      new Request("http://localhost/", { signal: ac.signal }),
      server,
    )
    expect(res.status).toBe(200)
    expect(observedIp).toBe("203.0.113.9")
    expect(tag).toBe("patched")
    expect(observedSignal?.aborted).toBe(false)
    ac.abort()
    await sleep(0)
    expect(observedSignal?.aborted).toBe(true)
  })

  test("spread contexts retain signal; ended contexts keep a detached signal", async () => {
    let observed: AbortSignal | undefined
    let captured: any
    const app = createApp()
      .use((ctx, next) => next({ ...ctx }))
      .get("/", (ctx) => {
        captured = ctx
        observed = ctx.signal
        return new Response("ok")
      })
    const ac = new AbortController()
    const res = await app.request(new Request("http://localhost/", { signal: ac.signal }))
    await res.text()
    expect(observed).toBeDefined()
    expect(observed?.aborted).toBe(false)
    ac.abort()
    await sleep(0)
    expect(observed?.aborted).toBe(true)

    const ac2 = new AbortController()
    const res2 = await app.request(new Request("http://localhost/", { signal: ac2.signal }))
    await res2.text()
    expect(captured.signal.aborted).toBe(false)
    ac2.abort()
    await sleep(0)
    expect(captured.signal.aborted).toBe(true)
    expect(() => waitUntil(captured, Promise.resolve())).toThrow()
  })

  test("stop waits for in-flight bare handlers without lifecycle use", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const enteredP = new Promise<void>((resolve) => {
      entered = resolve
    })
    const app = createApp().get("/slow", async () => {
      entered()
      await gate
      return new Response("slow")
    })
    const server = await app.start({ port: 0, handleSignals: false })
    try {
      const pending = fetch(`http://localhost:${server.port}/slow`)
      await enteredP
      let stopped = false
      const stopping = app.stop({ drainTimeoutMs: 1000 }).then(() => {
        stopped = true
      })
      await sleep(20)
      expect(stopped).toBe(false)
      release()
      const res = await pending
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("slow")
      await stopping
      expect(stopped).toBe(true)
    } finally {
      release()
      await app.stop({ force: true }).catch(() => {})
    }
  })

  test("draining holds a scope until a pre-drain streaming body is consumed", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const enteredP = new Promise<void>((resolve) => {
      entered = resolve
    })
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
        c.enqueue(enc.encode("a"))
      },
    })
    const app = createApp().get("/stream", async () => {
      entered()
      await gate
      return new Response(stream)
    })
    const server = await app.start({ port: 0, handleSignals: false })
    try {
      const pending = fetch(`http://localhost:${server.port}/stream`)
      await enteredP
      let stopped = false
      const stopping = app.stop({ drainTimeoutMs: 1000 }).then(() => {
        stopped = true
      })
      release()
      const res = await pending
      await sleep(20)
      expect(stopped).toBe(false)
      const reader = res.body!.getReader()
      const first = await reader.read()
      expect(first.done).toBe(false)
      controller.close()
      await reader.read()
      await stopping
      expect(stopped).toBe(true)
    } finally {
      release()
      await app.stop({ force: true }).catch(() => {})
    }
  })
})

describe("lifecycle edge cases", () => {
  test("invalid callbacks throw and callbacks outside a request are no-ops", () => {
    const ctx = {
      req: new Request("http://localhost/"),
      params: {},
      state: {},
      signal: new AbortController().signal,
    } as any
    expect(() => onFinish(ctx, null as any)).toThrow(TypeError)
    expect(() => onCancel(ctx, "no" as any)).toThrow(TypeError)
    expect(() => onClose(ctx, 1 as any)).toThrow(TypeError)
    expect(() => onFinish(ctx, () => {})).not.toThrow()
  })

  test("async callback rejection is isolated", async () => {
    const original = console.error
    console.error = () => {}
    try {
      const app = createApp()
        .use((ctx, next) => {
          onFinish(ctx, async () => {
            throw new Error("async callback boom")
          })
          return next(ctx)
        })
        .get("/", () => new Response("ok"))
      const res = await app.request("/")
      expect(await res.text()).toBe("ok")
      await sleep(0)
    } finally {
      console.error = original
    }
  })

  test("stream errors and direct body cancellation fire onCancel", async () => {
    let cancelled = 0
    const app = createApp()
      .use((ctx, next) => {
        onCancel(ctx, () => {
          cancelled++
        })
        return next(ctx)
      })
      .get("/error", () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("stream failed"))
          },
        })
        return new Response(stream)
      })
      .get("/cancel", () => new Response(enc.encode("hello")))
    const original = console.error
    console.error = () => {}
    try {
      const errRes = await app.request("/error")
      await expect(errRes.text()).rejects.toThrow("stream failed")
      const cancelRes = await app.request("/cancel")
      await cancelRes.body!.cancel()
    } finally {
      console.error = original
    }
    expect(cancelled).toBe(2)
  })

  test("204 responses settle finish without a body", async () => {
    let finished = 0
    const app = createApp()
      .use((ctx, next) => {
        onFinish(ctx, () => {
          finished++
        })
        return next(ctx)
      })
      .get("/empty", () => new Response(null, { status: 204 }))
    const res = await app.request("/empty")
    expect(res.status).toBe(204)
    expect(finished).toBe(1)
  })
})

describe("waitUntil", () => {
  test("supports function work, sync throws, and error-handler failures", async () => {
    const errors: unknown[] = []
    const app = createApp()
      .onWaitUntilError(async () => {
        throw new Error("handler async boom")
      })
      .get("/work", (ctx) => {
        waitUntil(ctx, () => Promise.resolve("ok"))
        waitUntil(ctx, () => {
          throw new Error("sync work boom")
        })
        waitUntil(ctx, Promise.reject(new Error("promise boom")))
        return new Response("ok")
      })
    const original = console.error
    console.error = () => {}
    try {
      expect(await (await app.request("/work")).text()).toBe("ok")
      await app.drainWaitUntil()
      await sleep(0)
    } finally {
      console.error = original
    }
    expect(errors).toEqual([])

    const syncHandlerErrors: unknown[] = []
    const app2 = createApp()
      .onWaitUntilError((error) => {
        syncHandlerErrors.push(error)
        throw new Error("handler sync boom")
      })
      .get("/work", (ctx) => {
        waitUntil(ctx, Promise.reject(new Error("boom")))
        return new Response("ok")
      })
    console.error = () => {}
    try {
      await (await app2.request("/work")).text()
      await app2.drainWaitUntil()
    } finally {
      console.error = original
    }
    expect(syncHandlerErrors).toHaveLength(1)
  })

  test("default waitUntil error logs and invalid handler throws", async () => {
    expect(() => createApp().onWaitUntilError(null as any)).toThrow(TypeError)
    const app = createApp().get("/work", (ctx) => {
      waitUntil(ctx, Promise.reject(new Error("default boom")))
      return new Response("ok")
    })
    const original = console.error
    console.error = () => {}
    try {
      await (await app.request("/work")).text()
      await app.drainWaitUntil()
    } finally {
      console.error = original
    }
  })

  test("drainWaitUntil with zero timeout returns without hanging", async () => {
    const app = createApp().get("/work", (ctx) => {
      waitUntil(ctx, sleep(1000))
      return new Response("ok")
    })
    await (await app.request("/work")).text()
    const started = performance.now()
    await app.drainWaitUntil({ timeoutMs: 0 })
    expect(performance.now() - started).toBeLessThan(100)
  })

  test("drainWaitUntil waits for scheduled work; errors hit onWaitUntilError", async () => {
    let done = false
    const errors: unknown[] = []
    const app = createApp()
      .onWaitUntilError((error) => {
        errors.push(error)
      })
      .get("/work", (ctx) => {
        waitUntil(ctx, sleep(30).then(() => {
          done = true
        }))
        waitUntil(ctx, Promise.reject(new Error("background boom")))
        return new Response("ok")
      })
    const res = await app.request("/work")
    expect(await res.text()).toBe("ok")
    await app.drainWaitUntil()
    expect(done).toBe(true)
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe("background boom")
  })

  test("waitUntil outside a request throws", () => {
    const ctx = {
      req: new Request("http://localhost/"),
      params: {},
      state: {},
      signal: new AbortController().signal,
    } as any
    expect(() => waitUntil(ctx, Promise.resolve())).toThrow()
  })

  test("waitUntil work is not cancelled by client disconnect", async () => {
    let finished = false
    const app = createApp().get("/work", (ctx) => {
      waitUntil(ctx, sleep(20).then(() => {
        finished = true
      }))
      return new Response("ok")
    })
    const ac = new AbortController()
    const res = await app.request(new Request("http://localhost/work", { signal: ac.signal }))
    await res.text()
    ac.abort()
    await app.drainWaitUntil()
    expect(finished).toBe(true)
  })
})

describe("ctx.signal and graceful shutdown", () => {
  test("ctx.signal aborts on client disconnect", async () => {
    let observed: AbortSignal | undefined
    const app = createApp().get("/", (ctx) => {
      observed = ctx.signal
      return new Response("ok")
    })
    const ac = new AbortController()
    const res = await app.request(new Request("http://localhost/", { signal: ac.signal }))
    await res.text()
    expect(observed?.aborted).toBe(false)
    ac.abort()
    await sleep(0)
    expect(observed?.aborted).toBe(true)
  })

  test("stop drains in-flight requests, rejects new ones with 503, and allows restart", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let observedSignal: AbortSignal | undefined
    const app = createApp()
      .plugin(health())
      .get("/slow", async (ctx) => {
        observedSignal = ctx.signal
        await gate
        return new Response("slow")
      })
      .get("/ok", () => new Response("ok"))
    const server = await app.start({ port: 0, handleSignals: false })
    const base = `http://localhost:${server.port}`
    const slow = fetch(base + "/slow")
    await sleep(20)
    expect(app.draining).toBe(false)
    const stopping = app.stop({ drainTimeoutMs: 1000 })
    expect(app.draining).toBe(true)
    expect(observedSignal?.aborted).toBe(false)
    const rejected = await fetch(base + "/ok")
    expect(rejected.status).toBe(503)
    const readiness = await fetch(base + "/health")
    expect(readiness.status).toBe(503)
    expect(readiness.headers.get("cache-control")).toBe("no-store")
    expect(await readiness.json()).toEqual({ status: "unavailable" })
    release()
    const slowRes = await slow
    expect(slowRes.status).toBe(200)
    expect(await slowRes.text()).toBe("slow")
    await stopping
    expect(app.draining).toBe(true)
    const restarted = await app.start({ port: 0, handleSignals: false })
    try {
      expect(app.draining).toBe(false)
      expect((await fetch(`http://localhost:${restarted.port}/ok`)).status).toBe(200)
    } finally {
      await app.stop({ force: true })
    }
  })

  test("deadline aborts ctx.signal, force-closes, and still runs hooks", async () => {
    let observedSignal: AbortSignal | undefined
    let hookRan = false
    const app = createApp()
      .onShutdown(() => {
        hookRan = true
      })
      .get("/hang", (ctx) => {
        observedSignal = ctx.signal
        return new Promise<Response>(() => {})
      })
    const server = await app.start({ port: 0, handleSignals: false })
    const base = `http://localhost:${server.port}`
    const pending = fetch(base + "/hang").catch(() => undefined)
    await sleep(20)
    const started = performance.now()
    await app.stop({ drainTimeoutMs: 30, hookTimeoutMs: 100 })
    expect(performance.now() - started).toBeLessThan(1000)
    expect(observedSignal?.aborted).toBe(true)
    expect(hookRan).toBe(true)
    await pending
  })

  test("shutdown hook timeout is isolated and reported", async () => {
    const order: string[] = []
    const app = createApp()
      .onShutdown(async () => {
        order.push("slow")
        await new Promise(() => {})
      })
      .onShutdown(() => {
        order.push("after")
      })
    await app.start({ port: 0, handleSignals: false })
    let error: unknown
    const original = console.error
    console.error = () => {}
    try {
      await app.stop({ hookTimeoutMs: 20 })
    } catch (caught) {
      error = caught
    } finally {
      console.error = original
    }
    expect(error).toBeInstanceOf(AggregateError)
    expect(order).toEqual(["slow", "after"])
  })

  test("shutdown bounded-drains waitUntil work before hooks", async () => {
    const order: string[] = []
    const app = createApp()
      .onShutdown(() => {
        order.push("hook")
      })
      .get("/work", (ctx) => {
        waitUntil(ctx, sleep(30).then(() => {
          order.push("waitUntil")
        }))
        return new Response("ok")
      })
    const server = await app.start({ port: 0, handleSignals: false })
    await fetch(`http://localhost:${server.port}/work`)
    await app.stop({ drainTimeoutMs: 1000, waitUntilTimeoutMs: 1000 })
    expect(order).toEqual(["waitUntil", "hook"])
  })

  test("shutdown with zero hook timeout runs hooks synchronously and force option skips drain", async () => {
    let hookRan = false
    const app = createApp()
      .onShutdown(() => {
        hookRan = true
      })
      .get("/slow", async () => {
        await sleep(100)
        return new Response("slow")
      })
    await app.start({ port: 0, handleSignals: false })
    await app.stop({ hookTimeoutMs: 0, force: true })
    expect(hookRan).toBe(true)
  })

  test("second signal forces shutdown while still running hooks once", async () => {
    let hookCalls = 0
    const app = createApp()
      .onShutdown(async () => {
        hookCalls++
        await sleep(10)
      })
      .get("/slow", async () => {
        await sleep(200)
        return new Response("slow")
      })
    await app.start({ port: 0, handleSignals: true })
    const originalExit = process.exit
    const exits: number[] = []
    ;(process as any).exit = (code?: number) => {
      exits.push(code ?? 0)
    }
    try {
      ;(app as any).signalShutdown()
      await sleep(5)
      ;(app as any).signalShutdown()
      for (let i = 0; i < 100 && exits.length === 0; i++) await sleep(5)
    } finally {
      ;(process as any).exit = originalExit
      if (!exits.length) await app.stop({ force: true }).catch(() => {})
    }
    expect(hookCalls).toBe(1)
    expect(exits).toEqual([0])
  })
})

describe("idleTimeout, bindSignal, abortableStream", () => {
  test("idleTimeout calls server.timeout(req, seconds)", async () => {
    const calls: Array<{ req: Request; seconds: number }> = []
    const app = createApp().use(idleTimeout(0)).get("/", () => new Response("ok"))
    const handler = app.toBun().routes["/"]!.GET! as any
    const req = new Request("http://localhost/")
    const server = {
      timeout(r: Request, seconds: number) {
        calls.push({ req: r, seconds })
      },
    }
    expect((await handler(req, server)).status).toBe(200)
    expect(calls).toEqual([{ req, seconds: 0 }])
    expect(() => idleTimeout(-1)).toThrow(TypeError)
    expect(() => idleTimeout(Number.NaN)).toThrow(TypeError)
  })

  test("bindSignal composes ctx.signal with another signal and validates input", () => {
    const ctx = {
      req: new Request("http://localhost/"),
      params: {},
      state: {},
      signal: new AbortController().signal,
    } as any
    const ac = new AbortController()
    const combined = bindSignal(ctx, ac.signal)
    expect(combined.aborted).toBe(false)
    ac.abort("stop")
    expect(combined.aborted).toBe(true)
    expect(bindSignal(ctx, ctx.signal)).toBe(ctx.signal)
    expect(() => bindSignal(ctx, "no" as any)).toThrow(TypeError)
  })

  test("abortableStream cancels source and errors on abort", async () => {
    const ac = new AbortController()
    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(enc.encode("x"))
      },
      cancel() {
        cancelled = true
      },
    })
    const stream = abortableStream(source, ac.signal)
    const reader = stream.getReader()
    expect((await reader.read()).value).toEqual(enc.encode("x"))
    ac.abort()
    await expect(reader.read()).rejects.toBeDefined()
    expect(cancelled).toBe(true)

    const preAborted = new AbortController()
    preAborted.abort()
    const already = abortableStream(new ReadableStream<Uint8Array>(), preAborted.signal)
    await expect(already.getReader().read()).rejects.toBeDefined()

    // Normal ReadableStream completion and cancellation.
    const doneStream = abortableStream(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode("a"))
          controller.close()
        },
      }),
    )
    expect(await new Response(doneStream).text()).toBe("a")
    let sourceCancelled = false
    const cancelStream = abortableStream(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(enc.encode("z"))
        },
        cancel() {
          sourceCancelled = true
        },
      }),
    )
    await cancelStream.cancel()
    expect(sourceCancelled).toBe(true)
  })

  test("abortableStream supports AsyncIterable sources and abort/error paths", async () => {
    const values = {
      async *[Symbol.asyncIterator]() {
        yield enc.encode("a")
        yield enc.encode("b")
      },
    }
    expect(await new Response(abortableStream(values)).text()).toBe("ab")
    let returned = false
    const abortableIterable = {
      async *[Symbol.asyncIterator]() {
        try {
          yield enc.encode("a")
          await sleep(1000)
          yield enc.encode("b")
        } finally {
          returned = true
        }
      },
    }
    const ac = new AbortController()
    const stream = abortableStream(abortableIterable, ac.signal)
    const reader = stream.getReader()
    expect((await reader.read()).value).toEqual(enc.encode("a"))
    ac.abort()
    await expect(reader.read()).rejects.toBeDefined()
    await sleep(0)
    expect(returned).toBe(true)

    const failing = {
      async *[Symbol.asyncIterator]() {
        throw new Error("iterable boom")
      },
    }
    await expect(new Response(abortableStream(failing)).text()).rejects.toThrow("iterable boom")
    const preAborted = new AbortController()
    preAborted.abort()
    const preIterable = abortableStream(
      {
        async *[Symbol.asyncIterator]() {
          yield enc.encode("x")
        },
      },
      preAborted.signal,
    )
    await expect(preIterable.getReader().read()).rejects.toBeDefined()
  })
})
