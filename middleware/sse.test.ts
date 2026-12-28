import { describe, expect, test } from "bun:test"
import { createApp, type SSEStream } from "../index.ts"
import { authenticate } from "./auth.ts"
import { compress } from "./compress.ts"
import { sse } from "./sse.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate: () => boolean, timeoutMs = 1000) => {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error("timed out waiting for condition")
    await sleep(1)
  }
}

describe("sse", () => {
  test("valid GET frames events with SSE headers and blank-line termination", async () => {
    const app = createApp().get(
      "/events",
      sse((stream) => {
        stream.write({ data: "hello" })
        stream.write({
          event: "update",
          id: "42",
          retry: 1500,
          data: "line1\nline2\r\nline3",
        })
        stream.write({ data: "" })
      }),
    )
    const res = await app.request("/events")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    expect(res.headers.get("cache-control")).toContain("no-cache")
    expect(res.headers.get("x-accel-buffering")).toBe("no")
    const text = await res.text()
    expect(text).toBe(
      "data: hello\n\n" +
        "event: update\nid: 42\nretry: 1500\n" +
        "data: line1\ndata: line2\ndata: line3\n\n" +
        "data: \n\n",
    )
  })

  test("multi-line data and CRLF payloads cannot inject fields or events", async () => {
    const app = createApp().get(
      "/events",
      sse((stream) => {
        stream.write({
          event: "ok\nevent: hacked",
          id: "1\r\nid: 2\0",
          data: "safe\r\nevent: injected\r\ndata: evil\n\nid: 9",
        })
      }),
    )
    const res = await app.request("/events")
    const text = await res.text()
    const lines = text.split("\n")
    expect(lines.filter((line) => line.startsWith("event:"))).toEqual([
      "event: ok event: hacked",
    ])
    expect(lines.filter((line) => line.startsWith("id:"))).toEqual(["id: 1 id: 2"])
    expect(lines.some((line) => line === "event: injected")).toBe(false)
    expect(lines.some((line) => line === "data: evil")).toBe(false)
    expect(text.endsWith("\n\n")).toBe(true)
    expect(text.includes("\n\n\n")).toBe(false)
    expect(lines.filter((line) => line.startsWith("data:"))).toEqual([
      "data: safe",
      "data: event: injected",
      "data: data: evil",
      "data: ",
      "data: id: 9",
    ])
  })

  test("empty data produces a valid frame and does not throw", async () => {
    const app = createApp().get(
      "/events",
      sse((stream) => {
        expect(stream.write({ data: "" })).toBe(true)
      }),
    )
    const res = await app.request("/events")
    expect(await res.text()).toBe("data: \n\n")
  })

  test("initial retry option and comment frames", async () => {
    const app = createApp().get(
      "/events",
      sse(
        (stream) => {
          stream.comment("hello\nworld")
          stream.write("plain")
        },
        { retry: 2000 },
      ),
    )
    const res = await app.request("/events")
    expect(await res.text()).toBe(
      "retry: 2000\n\n: hello\n: world\n\ndata: plain\n\n",
    )
  })

  test("heartbeat frames appear after idle interval and writes reset idleness", async () => {
    const start = performance.now()
    const app = createApp().get(
      "/events",
      sse(
        async (stream) => {
          stream.write({ data: "a" })
          await sleep(20)
          stream.write({ data: "b" })
          await sleep(45)
          stream.close()
        },
        { heartbeatMs: 25 },
      ),
    )
    const res = await app.request("/events")
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    const chunks: { text: string; at: number }[] = []
    let all = ""
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      const text = decoder.decode(chunk.value, { stream: true })
      chunks.push({ text, at: performance.now() - start })
      all += text
    }
    expect(all).toContain("data: a\n\n")
    expect(all).toContain("data: b\n\n")
    const beats = chunks.filter((chunk) => chunk.text.includes(": heartbeat"))
    expect(beats.length).toBeGreaterThanOrEqual(1)
    expect(beats[0]!.at).toBeGreaterThanOrEqual(30)
  })

  test("no heartbeat before the configured interval", async () => {
    const app = createApp().get(
      "/events",
      sse(
        async (stream) => {
          await sleep(20)
          stream.write({ data: "done" })
        },
        { heartbeatMs: 60 },
      ),
    )
    const res = await app.request("/events")
    const text = await res.text()
    expect(text).toBe("data: done\n\n")
    expect(text).not.toContain(": heartbeat")
  })

  test("disconnect stops writes and runs cleanup exactly once", async () => {
    let cleanups = 0
    let streamRef: SSEStream | undefined
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const app = createApp().get(
      "/events",
      sse(
        (stream) => {
          streamRef = stream
          stream.write({ data: "first" })
          return new Promise<void>((resolve) => {
            stream.onClose(resolve)
          })
        },
        {
          heartbeatMs: 10,
          onClose: () => {
            cleanups++
            resolveDone()
          },
        },
      ),
    )
    const res = await app.request("/events")
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n")
    await reader.cancel()
    await done
    await sleep(30)
    expect(cleanups).toBe(1)
    expect(streamRef?.closed).toBe(true)
    expect(streamRef?.write({ data: "nope" })).toBe(false)
    expect(streamRef?.comment("nope")).toBe(false)
    expect(cleanups).toBe(1)
  })

  test("real server disconnect closes the stream and runs cleanup once", async () => {
    let cleanups = 0
    let streamRef: SSEStream | undefined
    const app = createApp().get(
      "/events",
      sse(
        (stream) => {
          streamRef = stream
          stream.write({ data: "hello" })
          return new Promise<void>((resolve) => {
            stream.onClose(resolve)
          })
        },
        {
          heartbeatMs: 10,
          onClose: () => {
            cleanups++
          },
        },
      ),
    )
    const server = Bun.serve({ port: 0, ...app.toBun() })
    try {
      const controller = new AbortController()
      const res = await fetch(`http://localhost:${server.port}/events`, {
        signal: controller.signal,
      })
      const reader = res.body!.getReader()
      const first = await reader.read()
      expect(new TextDecoder().decode(first.value)).toContain("data: hello")
      controller.abort()
      await reader.cancel().catch(() => {})
      await sleep(40)
      expect(streamRef?.closed).toBe(true)
      expect(cleanups).toBe(1)
    } finally {
      server.stop(true)
    }
  })

  test("async producer failure after headers closes the stream without unhandled rejection", async () => {
    let cleanups = 0
    const app = createApp().get(
      "/events",
      sse(
        async (stream) => {
          stream.write({ data: "one" })
          await sleep(5)
          throw new Error("boom")
        },
        {
          onClose: () => {
            cleanups++
          },
        },
      ),
    )
    const res = await app.request("/events")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("data: one\n\n")
    await sleep(10)
    expect(cleanups).toBe(1)
  })

  test("async producer failure after await before first event reaches onError", async () => {
    let cleanups = 0
    let onErrorCalls = 0
    const app = createApp()
      .onError((error) => {
        onErrorCalls++
        return Response.json({ error: (error as Error).message }, { status: 418 })
      })
      .get(
        "/events",
        sse(
          async () => {
            await sleep(5)
            throw new Error("late boom")
          },
          {
            onClose: () => {
              cleanups++
            },
          },
        ),
      )
    const res = await app.request("/events")
    expect(res.status).toBe(418)
    expect(res.headers.get("content-type")).toContain("application/json")
    expect(await res.json()).toEqual({ error: "late boom" })
    expect(onErrorCalls).toBe(1)
    await sleep(5)
    expect(cleanups).toBe(1)
  })

  test("async producer that writes then throws before await still reaches onError", async () => {
    const app = createApp()
      .onError(() => new Response("early error", { status: 500 }))
      .get(
        "/events",
        sse(async (stream) => {
          stream.write({ data: "discarded" })
          throw new Error("early boom")
        }),
      )
    const res = await app.request("/events")
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("early error")
  })

  test("async iterable source failure before first event reaches onError", async () => {
    const source: AsyncIterable<{ data: string }> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<{ data: string }>> {
            await sleep(5)
            throw new Error("source boom")
          },
        }
      },
    }
    const app = createApp()
      .onError((error) => new Response((error as Error).message, { status: 500 }))
      .get("/events", sse(source))
    const res = await app.request("/events")
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("source boom")
  })

  test("async producer that emits an event before throwing closes the stream cleanly", async () => {
    let cleanups = 0
    let onErrorCalls = 0
    const app = createApp()
      .onError(() => {
        onErrorCalls++
        return new Response("error", { status: 500 })
      })
      .get(
        "/events",
        sse(
          async (stream) => {
            await sleep(5)
            stream.write({ data: "first" })
            await sleep(5)
            throw new Error("after first event")
          },
          {
            onClose: () => {
              cleanups++
            },
          },
        ),
      )
    const res = await app.request("/events")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    expect(await res.text()).toBe("data: first\n\n")
    await sleep(10)
    expect(onErrorCalls).toBe(0)
    expect(cleanups).toBe(1)
  })

  test("initial retry frame does not commit the response before an async producer settles", async () => {
    let onErrorCalls = 0
    const okApp = createApp()
      .onError(() => {
        onErrorCalls++
        return new Response("error", { status: 500 })
      })
      .get(
        "/events",
        sse(
          async (stream) => {
            await sleep(5)
            await stream.writeAsync({ data: "ok" })
          },
          { retry: 1000 },
        ),
      )
    const ok = await okApp.request("/events")
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe("retry: 1000\n\ndata: ok\n\n")
    expect(onErrorCalls).toBe(0)

    const failApp = createApp()
      .onError(() => new Response("failed", { status: 500 }))
      .get(
        "/events",
        sse(
          async () => {
            await sleep(5)
            throw new Error("before retry response")
          },
          { retry: 1000 },
        ),
      )
    const fail = await failApp.request("/events")
    expect(fail.status).toBe(500)
    expect(await fail.text()).toBe("failed")
  })

  test("non-Promise thenable producer results are awaited", async () => {
    const app = createApp().get(
      "/events",
      sse((() => ({
        then(resolve: (value: void) => void) {
          resolve()
          return undefined
        },
      })) as any),
    )
    const res = await app.request("/events")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("")
  })

  test("aborting while an async producer awaits before its first event returns 499", async () => {
    let cleanups = 0
    let started = false
    const controller = new AbortController()
    const app = createApp().get(
      "/events",
      sse(
        async (stream) => {
          started = true
          await sleep(50)
          stream.write({ data: "late" })
        },
        {
          onClose: () => {
            cleanups++
          },
        },
      ),
    )
    const pending = app.request("/events", { signal: controller.signal })
    await waitFor(() => started)
    controller.abort()
    const res = await pending
    expect(res.status).toBe(499)
    await sleep(10)
    expect(cleanups).toBe(1)
  })

  test("compress does not buffer SSE events", async () => {
    const start = performance.now()
    const app = createApp()
      .use(compress({ threshold: 0 }))
      .get(
        "/events",
        sse(async (stream) => {
          stream.write({ data: "first" })
          await sleep(80)
          stream.write({ data: "second" })
        }),
      )
      .get("/plain", () => new Response("x".repeat(2048), { headers: { "content-type": "text/plain" } }))
    const res = await app.request("/events", {
      headers: { "accept-encoding": "gzip" },
    })
    expect(res.headers.get("content-encoding")).toBeNull()
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    const reader = res.body!.getReader()
    const first = await reader.read()
    const elapsed = performance.now() - start
    expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n")
    expect(elapsed).toBeLessThan(60)
    let rest = ""
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      rest += new TextDecoder().decode(chunk.value)
    }
    expect(rest).toBe("data: second\n\n")

    const plain = await app.request("/plain", {
      headers: { "accept-encoding": "gzip" },
    })
    expect(plain.headers.get("content-encoding")).toBe("gzip")
  })

  test("throw before headers goes to onError without an SSE response", async () => {
    let asyncCalls = 0
    const app = createApp()
      .onError((error) =>
        Response.json({ error: (error as Error).message }, { status: 418 }),
      )
      .get(
        "/sync",
        sse(() => {
          throw new Error("sync boom")
        }),
      )
      .get(
        "/async",
        sse(async () => {
          asyncCalls++
          throw new Error("async boom")
        }),
      )
    const syncRes = await app.request("/sync")
    expect(syncRes.status).toBe(418)
    expect(syncRes.headers.get("content-type")).toContain("application/json")
    expect(await syncRes.json()).toEqual({ error: "sync boom" })

    const asyncRes = await app.request("/async")
    expect(asyncRes.status).toBe(418)
    expect(asyncRes.headers.get("content-type")).not.toContain("text/event-stream")
    expect(await asyncRes.json()).toEqual({ error: "async boom" })
    expect(asyncCalls).toBe(1)
  })

  test("scoped auth denies unauthorized SSE before the stream opens", async () => {
    let opened = 0
    const app = createApp()
      .use("/events", authenticate((token) => (token === "ok" ? { name: "a" } : null)))
      .get(
        "/events",
        sse((stream) => {
          opened++
          stream.write({ data: "secret" })
        }),
      )
    const denied = await app.request("/events")
    expect(denied.status).toBe(401)
    expect(denied.headers.get("content-type")).not.toBe("text/event-stream")
    expect(opened).toBe(0)

    const allowed = await app.request("/events", {
      headers: { authorization: "Bearer ok" },
    })
    expect(allowed.status).toBe(200)
    expect(await allowed.text()).toBe("data: secret\n\n")
    expect(opened).toBe(1)
  })

  test("aborted request returns 499 before the producer runs", async () => {
    const controller = new AbortController()
    controller.abort()
    let ran = false
    const app = createApp().get(
      "/events",
      sse(() => {
        ran = true
      }),
    )
    const res = await app.request("/events", { signal: controller.signal })
    expect(res.status).toBe(499)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(ran).toBe(false)
  })

  test("async producer that resolves immediately closes the stream", async () => {
    const app = createApp().get(
      "/events",
      sse(async (stream) => {
        stream.write({ data: "quick" })
      }),
    )
    const res = await app.request("/events")
    expect(await res.text()).toBe("data: quick\n\n")
  })

  test("cleanup callback errors are isolated and late onClose runs once", async () => {
    const order: string[] = []
    let streamRef: SSEStream | undefined
    let typeError = false
    const app = createApp().get(
      "/events",
      sse((stream) => {
        streamRef = stream
        try {
          stream.onClose(123 as any)
        } catch {
          typeError = true
        }
        stream.onClose(() => {
          order.push("throws")
          throw new Error("cleanup")
        })
        stream.onClose(() => {
          order.push("second")
        })
        const off = stream.onClose(() => {
          order.push("removed")
        })
        off()
        stream.write({ data: "x" })
      }),
    )
    const res = await app.request("/events")
    expect(await res.text()).toBe("data: x\n\n")
    expect(typeError).toBe(true)
    expect(order).toEqual(["throws", "second"])
    const late: string[] = []
    streamRef!.onClose(() => {
      late.push("late")
      throw new Error("late")
    })
    expect(late).toEqual(["late"])
    const noop = streamRef!.onClose(() => {})
    expect(typeof noop).toBe("function")
  })

  test("write failure during formatting returns false without breaking the stream", async () => {
    const app = createApp().get(
      "/events",
      sse((stream) => {
        const bad = {
          toString() {
            throw new Error("bad data")
          },
        }
        expect(stream.write({ data: bad as any })).toBe(false)
        expect(stream.write({ data: "ok" })).toBe(true)
      }),
    )
    const res = await app.request("/events")
    expect(await res.text()).toBe("data: ok\n\n")
  })

  test("async writes preserve order and wait for consumer backpressure", async () => {
    const written: number[] = []
    const app = createApp().get(
      "/events",
      sse(async (stream) => {
        for (let i = 0; i < 4; i++) {
          expect(await stream.writeAsync({ data: String(i) })).toBe(true)
          written.push(i)
        }
      }),
    )
    const res = await app.request("/events")
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    await waitFor(() => written.length === 1)
    await sleep(10)
    // The consumer has not read yet, so only the first frame may be queued.
    expect(written).toEqual([0])
    const chunks: string[] = []
    for (let i = 0; i < 4; i++) {
      const chunk = await reader.read()
      expect(chunk.done).toBe(false)
      chunks.push(decoder.decode(chunk.value))
      if (i < 3) {
        await waitFor(() => written.length === i + 2)
      }
    }
    expect(chunks).toEqual([
      "data: 0\n\n",
      "data: 1\n\n",
      "data: 2\n\n",
      "data: 3\n\n",
    ])
    expect(written).toEqual([0, 1, 2, 3])
  })

  test("concurrent writeAsync calls preserve FIFO order and resolve in order", async () => {
    const resolved: string[] = []
    const app = createApp().get(
      "/events",
      sse(async (stream) => {
        await Promise.all(
          ["a", "b", "c"].map((data) =>
            stream.writeAsync({ data }).then((ok) => {
              expect(ok).toBe(true)
              resolved.push(data)
            }),
          ),
        )
      }),
    )
    const res = await app.request("/events")
    await waitFor(() => resolved.length === 1)
    await sleep(10)
    expect(resolved).toEqual(["a"])
    expect(await res.text()).toBe("data: a\n\ndata: b\n\ndata: c\n\n")
    expect(resolved).toEqual(["a", "b", "c"])
  })

  test("pending writeAsync resolves false when the request aborts mid-stream", async () => {
    let cleanups = 0
    let streamRef: SSEStream | undefined
    let pendingResult: boolean | undefined
    let pendingStarted = false
    let resolvePending!: () => void
    const pendingDone = new Promise<void>((resolve) => {
      resolvePending = resolve
    })
    const app = createApp().get(
      "/events",
      sse(
        async (stream) => {
          streamRef = stream
          expect(await stream.writeAsync({ data: "first" })).toBe(true)
          pendingStarted = true
          const ok = await stream.writeAsync({ data: "second" })
          pendingResult = ok
          resolvePending()
        },
        {
          heartbeatMs: 10,
          onClose: () => {
            cleanups++
          },
        },
      ),
    )
    const controller = new AbortController()
    const res = await app.request("/events", { signal: controller.signal })
    await waitFor(() => pendingStarted)
    await sleep(10)
    expect(pendingResult).toBeUndefined()
    controller.abort()
    await pendingDone
    expect(pendingResult).toBe(false)
    await sleep(20)
    expect(cleanups).toBe(1)
    expect(streamRef?.closed).toBe(true)
    expect(await streamRef!.writeAsync({ data: "late" })).toBe(false)
    expect(await streamRef!.commentAsync("late")).toBe(false)
    expect(res.status).toBe(200)
  })

  test("pending writeAsync resolves false on reader cancel and runs cleanup once", async () => {
    let cleanups = 0
    let pendingResult: boolean | undefined
    let pendingStarted = false
    let resolvePending!: () => void
    const pendingDone = new Promise<void>((resolve) => {
      resolvePending = resolve
    })
    const app = createApp().get(
      "/events",
      sse(
        async (stream) => {
          await stream.writeAsync({ data: "first" })
          pendingStarted = true
          pendingResult = await stream.writeAsync({ data: "second" })
          resolvePending()
        },
        {
          onClose: () => {
            cleanups++
          },
        },
      ),
    )
    const res = await app.request("/events")
    const reader = res.body!.getReader()
    await waitFor(() => pendingStarted)
    await sleep(10)
    expect(pendingResult).toBeUndefined()
    await reader.cancel()
    await pendingDone
    expect(pendingResult).toBe(false)
    await sleep(10)
    expect(cleanups).toBe(1)
  })

  test("close ends async writes and rejects later writes without hanging", async () => {
    let cleanups = 0
    let streamRef: SSEStream | undefined
    const app = createApp().get(
      "/events",
      sse(
        async (stream) => {
          streamRef = stream
          expect(await stream.writeAsync({ data: "one" })).toBe(true)
          expect(await stream.commentAsync("note")).toBe(true)
          stream.close()
          stream.close()
          expect(stream.closed).toBe(true)
          expect(stream.write({ data: "late" })).toBe(false)
          expect(await stream.writeAsync({ data: "late" })).toBe(false)
          expect(await stream.commentAsync("late")).toBe(false)
        },
        {
          onClose: () => {
            cleanups++
          },
        },
      ),
    )
    const res = await app.request("/events")
    expect(await res.text()).toBe("data: one\n\n: note\n\n")
    expect(cleanups).toBe(1)
    expect(streamRef?.closed).toBe(true)
  })

  test("writeAsync formatting failure resolves false without closing the stream", async () => {
    const app = createApp().get(
      "/events",
      sse(async (stream) => {
        const bad = {
          toString() {
            throw new Error("bad data")
          },
        }
        expect(await stream.writeAsync({ data: bad as any })).toBe(false)
        expect(await stream.writeAsync({ data: "ok" })).toBe(true)
      }),
    )
    const res = await app.request("/events")
    expect(await res.text()).toBe("data: ok\n\n")
  })

  test("validates options and ignores invalid retry values", async () => {
    expect(() => sse(() => {}, null as any)).toThrow(TypeError)
    expect(() => sse(() => {}, { heartbeatMs: -1 })).toThrow(TypeError)
    expect(() => sse(() => {}, { heartbeatMs: 2_147_483_648 })).toThrow(TypeError)
    expect(() => sse(() => {}, { retry: -1 })).toThrow(TypeError)
    expect(() => sse(() => {}, { heartbeatComment: 1 as any })).toThrow(TypeError)
    expect(() => sse(() => {}, { onClose: 1 as any })).toThrow(TypeError)
    expect(() => sse("nope" as any)).toThrow(TypeError)
    const app = createApp().get(
      "/events",
      sse((stream) => {
        stream.write({ data: "x", retry: Number.NaN })
      }),
    )
    const res = await app.request("/events")
    expect(await res.text()).toBe("data: x\n\n")
  })

  test("async iterable source frames events with backpressure and cleanup", async () => {
    const yielded: number[] = []
    let returned = 0
    let index = 0
    const source: AsyncIterable<{ data: string }> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<{ data: string }>> {
            if (index >= 4) return { done: true, value: undefined }
            yielded.push(index)
            return { done: false, value: { data: String(index++) } }
          },
          async return(): Promise<IteratorResult<{ data: string }>> {
            returned++
            return { done: true, value: undefined }
          },
        }
      },
    }
    const app = createApp().get("/events", sse(source))
    const res = await app.request("/events")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    await waitFor(() => yielded.length >= 2)
    await sleep(10)
    expect(yielded.length).toBeLessThan(4)
    const first = await reader.read()
    expect(decoder.decode(first.value)).toBe("data: 0\n\n")
    const chunks: string[] = []
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      chunks.push(decoder.decode(chunk.value))
    }
    expect(chunks.join("")).toBe("data: 1\n\ndata: 2\n\ndata: 3\n\n")
    expect(returned).toBe(0)
  })

  test("async iterable cancellation calls iterator.return", async () => {
    let returned = 0
    const source: AsyncIterable<{ data: string }> = {
      [Symbol.asyncIterator]() {
        let i = 0
        return {
          async next(): Promise<IteratorResult<{ data: string }>> {
            return { done: false, value: { data: String(i++) } }
          },
          async return(): Promise<IteratorResult<{ data: string }>> {
            returned++
            return { done: true, value: undefined }
          },
        }
      },
    }
    const app = createApp().get("/events", sse(source))
    const res = await app.request("/events")
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe("data: 0\n\n")
    await reader.cancel()
    await waitFor(() => returned === 1)
    expect(returned).toBe(1)
  })

  test("producer returning an async iterable frames its events", async () => {
    const app = createApp()
      .get(
        "/sync",
        sse(() =>
          (async function* () {
            yield { event: "tick", data: "one" }
            yield "two"
          })(),
        ),
      )
      .get(
        "/async",
        sse(async (stream) => {
          stream.write({ data: "before" })
          return (async function* () {
            yield { data: "after" }
          })()
        }),
      )
    const syncRes = await app.request("/sync")
    expect(await syncRes.text()).toBe(
      "event: tick\ndata: one\n\ndata: two\n\n",
    )
    const asyncRes = await app.request("/async")
    expect(await asyncRes.text()).toBe("data: before\n\ndata: after\n\n")
  })
})
