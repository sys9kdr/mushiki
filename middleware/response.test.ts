import { describe, expect, test } from "bun:test"
import { createApp, html, json, stream, text, textStream } from "../index.ts"
import { testContext } from "../test/helpers.ts"

const NULL_BODY_STATUSES = [101, 204, 205, 304] as const

describe("typed response helpers", () => {
  test("json matches Response.json semantics", async () => {
    const response = json({ ok: true, count: 2 }, { status: 201, statusText: "Created" })
    expect(response).toBeInstanceOf(Response)
    expect(response.status).toBe(201)
    expect(response.statusText).toBe("Created")
    expect(response.headers.get("content-type")).toBe(
      Response.json({}).headers.get("content-type"),
    )
    expect(await response.json()).toEqual({ ok: true, count: 2 })
    expect(() => json(undefined)).toThrow(TypeError)
  })

  test("json preserves user headers and custom content-type", async () => {
    const response = json(
      { ok: true },
      {
        headers: {
          "content-type": "application/vnd.mushiki+json",
          "x-custom": "yes",
        },
      },
    )
    expect(response.headers.get("content-type")).toBe("application/vnd.mushiki+json")
    expect(response.headers.get("x-custom")).toBe("yes")
    expect(await response.json()).toEqual({ ok: true })
  })

  test("text sets a plain-text default content-type only when absent", async () => {
    const response = text("hello", { status: 202, headers: { "x-keep": "1" } })
    expect(response.status).toBe(202)
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8")
    expect(response.headers.get("x-keep")).toBe("1")
    expect(await response.text()).toBe("hello")

    const custom = text("hello", {
      headers: new Headers({ "Content-Type": "text/csv", "x-keep": "1" }),
    })
    expect(custom.headers.get("content-type")).toBe("text/csv")
    expect(custom.headers.get("x-keep")).toBe("1")
  })

  test("html sets an HTML default content-type only when absent", async () => {
    const response = html("<h1>Hello</h1>", { headers: { "x-keep": "1" } })
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(response.headers.get("x-keep")).toBe("1")
    expect(await response.text()).toBe("<h1>Hello</h1>")

    const custom = html("<p>hi</p>", {
      headers: [["content-type", "application/xhtml+xml"]],
    })
    expect(custom.headers.get("content-type")).toBe("application/xhtml+xml")
  })

  test("stream returns a streaming Response without buffering", async () => {
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
    })
    const response = stream(source, {
      status: 200,
      headers: { "content-type": "application/octet-stream", "x-keep": "1" },
    })
    expect(response.body).toBe(source)
    expect(response.headers.get("content-type")).toBe("application/octet-stream")
    expect(response.headers.get("x-keep")).toBe("1")

    const reader = response.body!.getReader()
    controller.enqueue(encoder.encode("first"))
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(decoder.decode(first.value)).toBe("first")
    controller.enqueue(encoder.encode("second"))
    controller.close()
    const second = await reader.read()
    expect(decoder.decode(second.value)).toBe("second")
    expect((await reader.read()).done).toBe(true)
  })

  test("null-body statuses omit the body and preserve user headers", async () => {
    for (const status of NULL_BODY_STATUSES) {
      const init = { status, headers: { "x-keep": "1" } }

      const jsonResponse = json({ ok: true }, init)
      expect(jsonResponse.status).toBe(status)
      expect(jsonResponse.body).toBeNull()
      expect(jsonResponse.headers.get("x-keep")).toBe("1")
      expect(jsonResponse.headers.get("content-type")).toBe("application/json;charset=utf-8")

      const textResponse = text("ignored", init)
      expect(textResponse.status).toBe(status)
      expect(textResponse.body).toBeNull()
      expect(textResponse.headers.get("x-keep")).toBe("1")
      expect(textResponse.headers.get("content-type")).toBe("text/plain; charset=utf-8")

      const htmlResponse = html("<p>ignored</p>", init)
      expect(htmlResponse.status).toBe(status)
      expect(htmlResponse.body).toBeNull()
      expect(htmlResponse.headers.get("x-keep")).toBe("1")
      expect(htmlResponse.headers.get("content-type")).toBe("text/html; charset=utf-8")

      const streamResponse = stream(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array([1]))
          },
        }),
        init,
      )
      expect(streamResponse.status).toBe(status)
      expect(streamResponse.body).toBeNull()
      expect(streamResponse.headers.get("x-keep")).toBe("1")
      expect(await streamResponse.text()).toBe("")
    }
  })

  test("stream cancels the source when a null-body status omits it", async () => {
    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true
      },
    })
    const response = stream(source, { status: 204 })
    expect(response.body).toBeNull()
    await Promise.resolve()
    expect(cancelled).toBe(true)
  })
})

describe("stream async iterables and textStream", () => {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  test("stream converts async iterables of strings and bytes to byte chunks", async () => {
    const response = stream(
      (async function* () {
        yield "hello "
        yield encoder.encode("world")
        yield "!"
      })(),
      { headers: { "content-type": "text/plain" } },
    )
    expect(response.body).toBeInstanceOf(ReadableStream)
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.value).toBeInstanceOf(Uint8Array)
    expect(decoder.decode(first.value)).toBe("hello ")
    let rest = ""
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      expect(chunk.value).toBeInstanceOf(Uint8Array)
      rest += decoder.decode(chunk.value)
    }
    expect(rest).toBe("world!")
  })

  test("stream accepts ReadableStream<string> sources", async () => {
    const source = new ReadableStream<string>({
      start(controller) {
        controller.enqueue("a")
        controller.enqueue("b")
        controller.close()
      },
    })
    const response = stream(source)
    expect(await response.text()).toBe("ab")
  })

  test("stream async iterables pull with backpressure", async () => {
    let pulled = 0
    const source = {
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < 20; i++) {
          pulled++
          yield `chunk-${i}`
        }
      },
    }
    const response = stream(source)
    const reader = response.body!.getReader()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(pulled).toBeLessThan(20)
    const first = await reader.read()
    expect(decoder.decode(first.value)).toBe("chunk-0")
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(pulled).toBeLessThan(20)
    await reader.cancel()
  })

  test("stream cancel calls iterator.return once and cleanup", async () => {
    let returned = 0
    let index = 0
    const source: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return { done: false, value: `chunk-${index++}` }
          },
          async return() {
            returned++
            return { done: true, value: undefined }
          },
        }
      },
    }
    const response = stream(source)
    const reader = response.body!.getReader()
    expect(decoder.decode((await reader.read()).value)).toBe("chunk-0")
    await reader.cancel("stop")
    expect(returned).toBe(1)
    await reader.cancel()
    expect(returned).toBe(1)
  })

  test("stream iterator errors and rejections propagate and cleanup", async () => {
    let returned = 0
    const failing: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            throw new Error("iterable boom")
          },
          async return() {
            returned++
            return { done: true, value: undefined }
          },
        }
      },
    }
    await expect(stream(failing).text()).rejects.toThrow("iterable boom")
    expect(returned).toBe(1)

    const syncFail = {
      [Symbol.asyncIterator]() {
        throw new Error("sync boom")
      },
    } as unknown as AsyncIterable<Uint8Array>
    await expect(stream(syncFail).text()).rejects.toThrow("sync boom")
  })

  test("stream ctx abort returns the iterator and errors the body", async () => {
    let returned = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let index = 0
    const source: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (index++ === 0) return Promise.resolve({ done: false, value: "one" })
            return gate.then(() => ({ done: false, value: "two" }))
          },
          async return() {
            returned++
            return { done: true, value: undefined }
          },
        }
      },
    }
    const ac = new AbortController()
    const ctx = testContext({ signal: ac.signal })
    const response = stream(ctx, source)
    const reader = response.body!.getReader()
    expect(decoder.decode((await reader.read()).value)).toBe("one")
    await new Promise((resolve) => setTimeout(resolve, 5))
    ac.abort(new Error("stop"))
    await expect(reader.read()).rejects.toThrow("stop")
    release()
    expect(returned).toBe(1)
  })

  test("stream binds request abort and init signal", async () => {
    for (const kind of ["request", "init"] as const) {
      let returned = 0
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let index = 0
      const source: AsyncIterable<string> = {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (index++ === 0) return Promise.resolve({ done: false, value: "one" })
              return gate.then(() => ({ done: false, value: "two" }))
            },
            async return() {
              returned++
              return { done: true, value: undefined }
            },
          }
        },
      }
      const ac = new AbortController()
      const response =
        kind === "request"
          ? stream(
              testContext({ req: new Request("http://test.local/", { signal: ac.signal }) }),
              source,
            )
          : stream(source, { signal: ac.signal })
      const reader = response.body!.getReader()
      expect(decoder.decode((await reader.read()).value)).toBe("one")
      await new Promise((resolve) => setTimeout(resolve, 5))
      ac.abort()
      await expect(reader.read()).rejects.toBeDefined()
      release()
      expect(returned).toBe(1)
    }
  })

  test("stream already-aborted signal does not pull and disposes the source", async () => {
    const ac = new AbortController()
    ac.abort("stop")
    let nextCalls = 0
    let returned = 0
    const source: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            nextCalls++
            return { done: false, value: "x" }
          },
          async return() {
            returned++
            return { done: true, value: undefined }
          },
        }
      },
    }
    const response = stream(source, { signal: ac.signal })
    expect(response.status).toBe(200)
    const error = await response.text().then(
      () => undefined,
      (reason) => reason,
    )
    expect(error).toBe("stop")
    expect(nextCalls).toBe(0)
    expect(returned).toBe(1)

    let cancelled = false
    const byteSource = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true
      },
    })
    const abortedResponse = stream(byteSource, { signal: ac.signal })
    await expect(abortedResponse.text()).rejects.toBe("stop")
    expect(cancelled).toBe(true)
  })

  test("stream null-body statuses dispose async iterable sources", async () => {
    for (const status of NULL_BODY_STATUSES) {
      let returned = 0
      const source: AsyncIterable<string> = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              return { done: false, value: "ignored" }
            },
            async return() {
              returned++
              return { done: true, value: undefined }
            },
          }
        },
      }
      const response = stream(source, { status, headers: { "x-keep": "1" } })
      expect(response.status).toBe(status)
      expect(response.body).toBeNull()
      expect(response.headers.get("x-keep")).toBe("1")
      await Promise.resolve()
      expect(returned).toBe(1)
    }
  })

  test("textStream defaults headers and preserves overrides", async () => {
    const response = textStream(
      (async function* () {
        yield "hello"
        yield " "
        yield "world"
      })(),
    )
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await response.text()).toBe("hello world")

    const custom = textStream(
      new ReadableStream<string>({
        start(controller) {
          controller.enqueue("a,b")
          controller.close()
        },
      }),
      {
        headers: {
          "content-type": "text/csv",
          "x-content-type-options": "none",
          "x-keep": "1",
        },
      },
    )
    expect(custom.headers.get("content-type")).toBe("text/csv")
    expect(custom.headers.get("x-content-type-options")).toBe("none")
    expect(custom.headers.get("x-keep")).toBe("1")
    const customChunk = await custom.body!.getReader().read()
    expect(customChunk.value).toBeInstanceOf(Uint8Array)
    expect(new TextDecoder().decode(customChunk.value)).toBe("a,b")
  })

  test("textStream supports ctx binding, app routes, and null-body statuses", async () => {
    const ac = new AbortController()
    const ctx = testContext({ signal: ac.signal })
    const ctxResponse = textStream(
      ctx,
      (async function* () {
        yield "one"
        yield "two"
      })(),
    )
    expect(await ctxResponse.text()).toBe("onetwo")

    const app = createApp().get("/gen", (c) =>
      textStream(
        c,
        (async function* () {
          yield "streamed"
        })(),
      ),
    )
    const routed = await app.request("/gen")
    expect(routed.headers.get("content-type")).toBe("text/plain; charset=utf-8")
    expect(routed.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await routed.text()).toBe("streamed")

    let returned = 0
    const empty = textStream(
      {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              return { done: false, value: "ignored" }
            },
            async return() {
              returned++
              return { done: true, value: undefined }
            },
          }
        },
      },
      { status: 204, headers: { "x-keep": "1" } },
    )
    expect(empty.status).toBe(204)
    expect(empty.body).toBeNull()
    expect(empty.headers.get("content-type")).toBe("text/plain; charset=utf-8")
    expect(empty.headers.get("x-content-type-options")).toBe("nosniff")
    expect(empty.headers.get("x-keep")).toBe("1")
    await Promise.resolve()
    expect(returned).toBe(1)
  })
})

describe("redirect helper", () => {
  test("builds redirects with default 302 and custom status/headers", async () => {
    const { redirect } = await import("../index.ts")
    const res = redirect("/next")
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe("/next")
    expect(res.body).toBeNull()

    const custom = redirect("https://example.com/a", 308, {
      statusText: "Permanent Redirect",
      headers: { "x-keep": "1", location: "/ignored" },
    })
    expect(custom.status).toBe(308)
    expect(custom.statusText).toBe("Permanent Redirect")
    expect(custom.headers.get("location")).toBe("https://example.com/a")
    expect(custom.headers.get("x-keep")).toBe("1")
    expect(custom.body).toBeNull()
  })

  test("validates location and redirect status", async () => {
    const { redirect } = await import("../index.ts")
    expect(() => redirect("")).toThrow(TypeError)
    expect(() => redirect("/x", 200 as any)).toThrow(TypeError)
  })
})
