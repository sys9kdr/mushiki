import { describe, expect, test } from "bun:test"
import { createApp, body, type App } from "../index.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

function jsonApp() {
  return createApp<{ body?: unknown }>()
    .use(body())
    .post("/echo", ({ state }) => Response.json(state.body ?? null))
}

describe("body", () => {
  test("parses JSON bodies", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "alice", age: 30 }),
      })
      expect(await res.json()).toEqual({ name: "alice", age: 30 })
    })
  })

  test("parses urlencoded bodies", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "name=alice&age=30",
      })
      expect(await res.json()).toEqual({ name: "alice", age: "30" })
    })
  })

  test("treats text bodies as strings", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "plain text",
      })
      expect(await res.json()).toEqual("plain text")
    })
  })

  test("requests without a body still reach the handler", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", { method: "POST" })
      expect(res.status).toBe(200)
    })
  })

  test("invalid JSON returns 400", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      })
      expect(res.status).toBe(400)
    })
  })

  test("rejects bodies over the size limit", async () => {
    const app = createApp<{ body?: unknown }>()
      .use(body({ limit: 16 }))
      .post("/echo", ({ state }) => Response.json(state.body))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "this body is way too long",
      })
      expect(res.status).toBe(413)
    })
  })

  test("multipart is rejected", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x" },
        body: "--x\r\n",
      })
      expect(res.status).toBe(400)
    })
  })

  test("rejects early when content-length lies", async () => {
    const app = createApp<{ body?: unknown }>()
      .use(body({ limit: 16 }))
      .post("/echo", ({ state }) => Response.json(state.body))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "text/plain", "content-length": "10" },
        body: "y".repeat(10_000),
      })
      expect(res.status).toBe(413)
    })
  })
})

describe("body request-scoped cache", () => {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  test("repeated body() reuses raw/parsed data without re-reading a single-use stream", async () => {
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        controller.enqueue(encoder.encode('{"a":1}'))
        controller.close()
      },
    })
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const ctx: any = { req, params: {}, state: {} }
    const first = body()
    const second = body({ raw: true })
    const res = await first(ctx, (c: any) =>
      second(c, (c2: any) =>
        Response.json({
          body: c2.state.body,
          raw: decoder.decode(c2.state.rawBody),
          used: c2.req.bodyUsed,
        }),
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ body: { a: 1 }, raw: '{"a":1}', used: true })
    expect(pulls).toBe(1)
  })

  test("fast-path JSON body can be upgraded to raw and verified on reuse", async () => {
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "11" },
      body: '{"ok":true}',
    })
    const ctx: any = { req, params: {}, state: {} }
    const seen: string[] = []
    const first = body()
    const second = body({
      raw: true,
      verify: (raw) => {
        seen.push(decoder.decode(raw))
        return true
      },
    })
    const res = await first(ctx, (c: any) =>
      second(c, (c2: any) =>
        Response.json({
          body: c2.state.body,
          raw: decoder.decode(c2.state.rawBody),
          verifyCalls: seen.length,
        }),
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      body: { ok: true },
      raw: '{"ok":true}',
      verifyCalls: 1,
    })
    expect(seen).toEqual(['{"ok":true}'])
  })

  test("reuse re-enforces limits and verify without touching the stream", async () => {
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "11" },
      body: '{"ok":true}',
    })
    const ctx: any = { req, params: {}, state: {} }
    const first = body()
    const tooSmall = body({ limit: 2 })
    let handlerCalls = 0
    const limited = await first(ctx, (c: any) =>
      tooSmall(c, () => {
        handlerCalls++
        return new Response("ok")
      }),
    )
    expect(limited.status).toBe(413)
    expect(handlerCalls).toBe(0)

    const ctx2: any = { req, params: {}, state: {} }
    const second = body()
    const rejecting = body({ verify: () => false })
    const invalid = await second(ctx2, (c: any) =>
      rejecting(c, () => {
        handlerCalls++
        return new Response("ok")
      }),
    )
    expect(invalid.status).toBe(400)
    expect(handlerCalls).toBe(0)
  })

  test("repeated body() reuses multipart parsed data and exact raw bytes", async () => {
    const multipart =
      '--b\r\nContent-Disposition: form-data; name="title"\r\n\r\nhello\r\n--b--\r\n'
    const req = new Request("http://localhost/upload", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=b" },
      body: multipart,
    })
    const ctx: any = { req, params: {}, state: {} }
    const first = body()
    const second = body({ raw: true })
    const res = await first(ctx, (c: any) =>
      second(c, (c2: any) =>
        Response.json({
          title: c2.state.body.fields.title,
          raw: decoder.decode(c2.state.rawBody),
        }),
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ title: "hello", raw: multipart })
  })

  test("repeated body() reuses compressed raw bytes and parsed body", async () => {
    const payload = encoder.encode('{"message":"compressed"}')
    const compressedStream = new Response(
      new Blob([payload]).stream().pipeThrough(new CompressionStream("gzip")),
    )
    const wire = new Uint8Array(await compressedStream.arrayBuffer())
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": String(wire.byteLength),
      },
      body: wire,
    })
    const ctx: any = { req, params: {}, state: {} }
    const first = body({ raw: true })
    const second = body()
    const res = await first(ctx, (c: any) =>
      second(c, (c2: any) =>
        Response.json({
          body: c2.state.body,
          rawLength: c2.state.rawBody.byteLength,
          wireLength: wire.byteLength,
        }),
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      body: { message: "compressed" },
      rawLength: wire.byteLength,
      wireLength: wire.byteLength,
    })

    const ctx2: any = { req, params: {}, state: {} }
    const cached = body({ raw: true })
    const small = body({ limit: 8 })
    const limited = await cached(ctx2, (c: any) =>
      small(c, () => new Response("should not run")),
    )
    expect(limited.status).toBe(413)
  })
})
