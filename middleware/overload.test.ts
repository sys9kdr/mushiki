import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { createOverloadGuard } from "./overload.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = performance.now()
  while (!predicate()) {
    if (performance.now() - start > timeoutMs) throw new Error("waitFor timed out")
    await sleep(1)
  }
}

describe("createOverloadGuard", () => {
  test("limits concurrency and admits queued requests FIFO", async () => {
    const guard = createOverloadGuard({ maxConcurrent: 2, maxQueue: 3, queueTimeoutMs: 1000 })
    const order: number[] = []
    let current = 0
    let peak = 0
    const app = createApp()
      .use(guard.middleware)
      .get("/work/:id", async ({ params }) => {
        const id = Number(params.id)
        order.push(id)
        current++
        peak = Math.max(peak, current)
        await sleep(25)
        current--
        return new Response(String(id))
      })
    const responses = await Promise.all(
      [0, 1, 2, 3, 4].map((i) => app.request(`/work/${i}`)),
    )
    expect(responses.map((res) => res.status)).toEqual([200, 200, 200, 200, 200])
    expect(peak).toBe(2)
    expect(order).toEqual([0, 1, 2, 3, 4])
    expect(guard.stats()).toEqual({ active: 0, queued: 0, shed: 0 })
  })

  test("queue full sheds immediately with 503, Retry-After, and no-store", async () => {
    const guard = createOverloadGuard({
      maxConcurrent: 1,
      maxQueue: 1,
      retryAfterSeconds: 7,
    })
    const gate = deferred()
    let handlerCalls = 0
    const app = createApp()
      .use(guard.middleware)
      .get("/slow", async () => {
        handlerCalls++
        await gate.promise
        return new Response("ok")
      })
    const p1 = app.request("/slow")
    await waitFor(() => guard.stats().active === 1)
    const p2 = app.request("/slow")
    await waitFor(() => guard.stats().queued === 1)
    const p3 = await app.request("/slow")
    expect(p3.status).toBe(503)
    expect(p3.headers.get("retry-after")).toBe("7")
    expect(p3.headers.get("cache-control")).toBe("no-store")
    expect(await p3.json()).toEqual({
      error: { code: "service_unavailable", message: "Service Unavailable" },
    })
    expect(guard.stats()).toEqual({ active: 1, queued: 1, shed: 1 })
    expect(handlerCalls).toBe(1)

    gate.resolve()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(handlerCalls).toBe(2)
    expect(guard.stats()).toEqual({ active: 0, queued: 0, shed: 1 })
  })

  test("aborted waiter frees its queue slot immediately and the next waiter is admitted", async () => {
    const guard = createOverloadGuard({ maxConcurrent: 1, maxQueue: 2 })
    const gate = deferred()
    const started: number[] = []
    const app = createApp()
      .use(guard.middleware)
      .get("/work/:id", async ({ params }) => {
        started.push(Number(params.id))
        await gate.promise
        return new Response(params.id)
      })
    const p1 = app.request("/work/1")
    await waitFor(() => guard.stats().active === 1)
    const controller = new AbortController()
    const p2 = app.request("/work/2", { signal: controller.signal })
    const p3 = app.request("/work/3")
    await waitFor(() => guard.stats().queued === 2)
    controller.abort()
    const r2 = await p2
    expect(r2.status).toBe(499)
    expect(guard.stats().queued).toBe(1)
    expect(guard.stats().active).toBe(1)

    const p4 = app.request("/work/4")
    await waitFor(() => guard.stats().queued === 2)
    gate.resolve()
    const [r1, r3, r4] = await Promise.all([p1, p3, p4])
    expect([r1.status, r3.status, r4.status]).toEqual([200, 200, 200])
    expect(started).toEqual([1, 3, 4])
    expect(guard.stats()).toEqual({ active: 0, queued: 0, shed: 0 })
  })

  test("queue timeout returns 503 and the handler never runs", async () => {
    const guard = createOverloadGuard({
      maxConcurrent: 1,
      maxQueue: 1,
      queueTimeoutMs: 20,
      retryAfterSeconds: 3,
    })
    const gate = deferred()
    let calls = 0
    const app = createApp()
      .use(guard.middleware)
      .get("/slow", async () => {
        calls++
        await gate.promise
        return new Response("ok")
      })
    const p1 = app.request("/slow")
    await waitFor(() => guard.stats().active === 1)
    const p2 = await app.request("/slow")
    expect(p2.status).toBe(503)
    expect(p2.headers.get("retry-after")).toBe("3")
    expect(p2.headers.get("cache-control")).toBe("no-store")
    expect(calls).toBe(1)
    expect(guard.stats()).toEqual({ active: 1, queued: 0, shed: 1 })
    gate.resolve()
    expect((await p1).status).toBe(200)
    expect(guard.stats()).toEqual({ active: 0, queued: 0, shed: 1 })
  })

  test("skip bypasses the guard under full load (health endpoint)", async () => {
    const guard = createOverloadGuard({
      maxConcurrent: 1,
      maxQueue: 0,
      skip: (ctx) => new URL(ctx.req.url).pathname === "/health",
    })
    const gate = deferred()
    const app = createApp()
      .use(guard.middleware)
      .get("/slow", async () => {
        await gate.promise
        return new Response("slow")
      })
      .get("/health", () => Response.json({ status: "ok" }))
    const slow = app.request("/slow")
    await waitFor(() => guard.stats().active === 1)
    const health = await app.request("/health")
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: "ok" })
    expect(guard.stats()).toEqual({ active: 1, queued: 0, shed: 0 })
    const shed = await app.request("/slow")
    expect(shed.status).toBe(503)
    expect(guard.stats().shed).toBe(1)
    gate.resolve()
    expect((await slow).status).toBe(200)
    expect(guard.stats()).toEqual({ active: 0, queued: 0, shed: 1 })
  })

  test("async skip is awaited and bypasses without consuming a slot", async () => {
    const guard = createOverloadGuard({
      maxConcurrent: 1,
      maxQueue: 0,
      skip: async (ctx) => new URL(ctx.req.url).pathname === "/health",
    })
    const app = createApp()
      .use(guard.middleware)
      .get("/health", () => new Response("ok"))
    expect((await app.request("/health")).status).toBe(200)
    expect(guard.stats()).toEqual({ active: 0, queued: 0, shed: 0 })
  })

  test("countStreaming holds a slot until the response body ends or cancels", async () => {
    const guard = createOverloadGuard({
      maxConcurrent: 1,
      maxQueue: 0,
      countStreaming: true,
    })
    let finish!: () => void
    const app = createApp()
      .use(guard.middleware)
      .get("/stream", () => {
        const encoder = new TextEncoder()
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("first"))
              finish = () => {
                controller.enqueue(encoder.encode("second"))
                controller.close()
              }
            },
          }),
        )
      })
      .get("/other", () => new Response("other"))
    const p1 = app.request("/stream")
    await waitFor(() => guard.stats().active === 1)
    const res1 = await p1
    const reader = res1.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe("first")
    expect((await app.request("/other")).status).toBe(503)
    finish()
    let all = "first"
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      all += new TextDecoder().decode(chunk.value)
    }
    expect(all).toBe("firstsecond")
    await waitFor(() => guard.stats().active === 0)
    expect((await app.request("/other")).status).toBe(200)
  })

  test("sync and async handler failures release the slot", async () => {
    const guard = createOverloadGuard({ maxConcurrent: 1, maxQueue: 0 })
    const app = createApp()
      .onError((error) => new Response((error as Error).message, { status: 500 }))
      .use(guard.middleware)
      .get("/sync", () => {
        throw new Error("sync")
      })
      .get("/async", async () => {
        throw new Error("async")
      })
      .get("/ok", () => new Response("ok"))
    expect((await app.request("/sync")).status).toBe(500)
    expect(guard.stats().active).toBe(0)
    expect((await app.request("/async")).status).toBe(500)
    expect(guard.stats().active).toBe(0)
    expect((await app.request("/ok")).status).toBe(200)
    expect(guard.stats()).toEqual({ active: 0, queued: 0, shed: 0 })
  })

  test("thenable results and invalid non-Response results release slots", async () => {
    const guard = createOverloadGuard({ maxConcurrent: 1, maxQueue: 0 })
    const app = createApp()
      .onError((error) => new Response(String(error), { status: 500 }))
      .use(guard.middleware)
      .get(
        "/resolve",
        (() => ({
          then(resolve: (response: Response) => void) {
            resolve(new Response("thenable"))
          },
        })) as any,
      )
      .get(
        "/reject",
        (() => ({
          then(_resolve: unknown, reject: (error: Error) => void) {
            reject(new Error("nope"))
          },
        })) as any,
      )
      .get("/bad", (() => "bad") as any)
    expect(await (await app.request("/resolve")).text()).toBe("thenable")
    expect(guard.stats().active).toBe(0)
    expect((await app.request("/reject")).status).toBe(500)
    expect(guard.stats().active).toBe(0)
    expect((await app.request("/bad")).status).toBe(500)
    expect(guard.stats()).toEqual({ active: 0, queued: 0, shed: 0 })
  })

  test("countStreaming releases on cancel, body error, and locked-body errors", async () => {
    const guard = createOverloadGuard({
      maxConcurrent: 1,
      maxQueue: 0,
      countStreaming: true,
    })
    const encoder = new TextEncoder()
    let pulls = 0
    const app = createApp()
      .onError(() => new Response("caught", { status: 502 }))
      .use(guard.middleware)
      .get(
        "/cancel",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode("chunk"))
              },
            }),
          ),
      )
      .get(
        "/error",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (pulls++ === 0) controller.enqueue(encoder.encode("first"))
                else controller.error(new Error("stream failed"))
              },
            }),
          ),
      )
      .get("/locked", () => {
        const res = new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("x"))
            },
          }),
        )
        res.body!.getReader()
        return res
      })

    const cancelRes = await app.request("/cancel")
    const reader = cancelRes.body!.getReader()
    await reader.read()
    expect(guard.stats().active).toBe(1)
    await reader.cancel()
    await waitFor(() => guard.stats().active === 0)

    const errorRes = await app.request("/error")
    await expect(errorRes.text()).rejects.toThrow("stream failed")
    await waitFor(() => guard.stats().active === 0)

    const lockedRes = await app.request("/locked")
    expect(lockedRes.status).toBe(502)
    expect(guard.stats()).toEqual({ active: 0, queued: 0, shed: 0 })
  })

  test("queued waiter that throws synchronously releases its slot", async () => {
    const guard = createOverloadGuard({ maxConcurrent: 1, maxQueue: 1 })
    const gate = deferred()
    const app = createApp()
      .onError((error) => new Response((error as Error).message, { status: 500 }))
      .use(guard.middleware)
      .get("/first", async () => {
        await gate.promise
        return new Response("first")
      })
      .get("/second", () => {
        throw new Error("sync second")
      })
    const p1 = app.request("/first")
    await waitFor(() => guard.stats().active === 1)
    const p2 = app.request("/second")
    await waitFor(() => guard.stats().queued === 1)
    gate.resolve()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(500)
    expect(await r2.text()).toBe("sync second")
    expect(guard.stats()).toEqual({ active: 0, queued: 0, shed: 0 })
  })

  test("already-aborted queued request is removed immediately", async () => {
    const guard = createOverloadGuard({ maxConcurrent: 1, maxQueue: 1 })
    const gate = deferred()
    const app = createApp()
      .use(guard.middleware)
      .get("/slow", async () => {
        await gate.promise
        return new Response("ok")
      })
    const p1 = app.request("/slow")
    await waitFor(() => guard.stats().active === 1)
    const controller = new AbortController()
    controller.abort()
    const p2 = app.request("/slow", { signal: controller.signal })
    expect((await p2).status).toBe(499)
    expect(guard.stats().queued).toBe(0)
    gate.resolve()
    expect((await p1).status).toBe(200)
  })

  test("skip errors propagate without consuming a slot", async () => {
    const guard = createOverloadGuard({
      maxConcurrent: 1,
      skip: () => {
        throw new Error("skip boom")
      },
    })
    const app = createApp()
      .onError((error) => new Response((error as Error).message, { status: 500 }))
      .use(guard.middleware)
      .get("/x", () => new Response("x"))
    const res = await app.request("/x")
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("skip boom")
    expect(guard.stats()).toEqual({ active: 0, queued: 0, shed: 0 })
  })

  test("stats returns a snapshot copy", () => {
    const guard = createOverloadGuard({ maxConcurrent: 1 })
    const snapshot = guard.stats()
    expect(snapshot).toEqual({ active: 0, queued: 0, shed: 0 })
    ;(snapshot as { active: number }).active = 99
    expect(guard.stats().active).toBe(0)
  })

  test("validates options", () => {
    expect(() => createOverloadGuard({ maxConcurrent: 0 })).toThrow(TypeError)
    expect(() => createOverloadGuard({ maxConcurrent: 1, maxQueue: -1 })).toThrow(TypeError)
    expect(() => createOverloadGuard({ maxConcurrent: 1, queueTimeoutMs: -1 })).toThrow(TypeError)
    expect(() => createOverloadGuard({ maxConcurrent: 1, retryAfterSeconds: 1.5 })).toThrow(TypeError)
    expect(() => createOverloadGuard({ maxConcurrent: 1, skip: 1 as any })).toThrow(TypeError)
    expect(() => createOverloadGuard({ maxConcurrent: 1, countStreaming: "yes" as any })).toThrow(TypeError)
    expect(() => createOverloadGuard(null as any)).toThrow(TypeError)
  })
})
