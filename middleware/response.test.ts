import { describe, expect, test } from "bun:test"
import { html, json, stream, text } from "../index.ts"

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
