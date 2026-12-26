import { describe, expect, test } from "bun:test"
import { createApp, body, type App, type Middleware } from "../index.ts"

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

describe("body sync fast paths", () => {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  function invokeSync(
    mw: Middleware<any>,
    req: Request,
    state: Record<string, any> = {},
  ) {
    const ctx: any = { req, params: {}, state }
    const res = mw(ctx, () => new Response("ok"))
    return { res, state }
  }

  test("buffered known-length JSON, text, and urlencoded bodies resolve synchronously", () => {
    const cases: Array<{ contentType: string; body: string; expected: unknown }> = [
      { contentType: "application/json", body: '{"a":1}', expected: { a: 1 } },
      { contentType: "text/plain", body: "hello", expected: "hello" },
      {
        contentType: "application/x-www-form-urlencoded",
        body: "a=1&b=two",
        expected: { a: "1", b: "two" },
      },
    ]
    for (const testCase of cases) {
      const req = new Request("http://localhost/echo", {
        method: "POST",
        headers: {
          "content-type": testCase.contentType,
          "content-length": String(encoder.encode(testCase.body).byteLength),
        },
        body: testCase.body,
      })
      const { res, state } = invokeSync(body(), req)
      expect(res instanceof Response).toBe(true)
      expect((res as Response).status).toBe(200)
      expect(state.body).toEqual(testCase.expected)
      expect(req.bodyUsed).toBe(true)
    }
  })

  test("buffered raw and sync verify resolve synchronously", () => {
    const text = '{"ok":true}'
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(text.length),
      },
      body: text,
    })
    let verified: Uint8Array | undefined
    const { res, state } = invokeSync(
      body({
        raw: true,
        verify: (raw) => {
          verified = raw
          return true
        },
      }),
      req,
    )
    expect(res instanceof Response).toBe(true)
    expect(state.body).toEqual({ ok: true })
    expect(decoder.decode(state.rawBody)).toBe(text)
    expect(decoder.decode(verified!)).toBe(text)
  })

  test("buffered malformed JSON and invalid UTF-8 reject synchronously", () => {
    const badJson = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "4" },
      body: "{bad",
    })
    const badJsonResult = invokeSync(body(), badJson)
    expect(badJsonResult.res instanceof Response).toBe(true)
    expect((badJsonResult.res as Response).status).toBe(400)

    const badUtf8 = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "1" },
      body: new Uint8Array([0xff]),
    })
    const badUtf8Result = invokeSync(body(), badUtf8)
    expect(badUtf8Result.res instanceof Response).toBe(true)
    expect((badUtf8Result.res as Response).status).toBe(400)
  })

  test("buffered cached body reuse keeps parsed/raw data", async () => {
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "11",
      },
      body: '{"ok":true}',
    })
    const first = invokeSync(body(), req)
    expect(first.res instanceof Response).toBe(true)
    expect(first.state.body).toEqual({ ok: true })

    const secondCtx: any = { req, params: {}, state: {} }
    const second = await body({ raw: true, verify: () => true })(
      secondCtx,
      () => new Response("ok"),
    )
    expect(second.status).toBe(200)
    expect(secondCtx.state.body).toEqual({ ok: true })
    expect(decoder.decode(secondCtx.state.rawBody)).toBe('{"ok":true}')
  })

  test("locked buffered body rejects synchronously without unhandled rejection", () => {
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "text/plain", "content-length": "3" },
      body: "abc",
    })
    const reader = req.body!.getReader()
    try {
      const { res } = invokeSync(body(), req)
      expect(res instanceof Response).toBe(true)
      expect((res as Response).status).toBe(400)
    } finally {
      reader.releaseLock()
    }
  })

  test("known-length async streams use the Promise fallback for text and bytes", async () => {
    const payload = '{"later":true}'
    const makeAsyncStream = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          queueMicrotask(() => {
            controller.enqueue(encoder.encode(payload))
            controller.close()
          })
        },
      })
    const textReq = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(payload.length),
      },
      body: makeAsyncStream(),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const textCtx: any = { req: textReq, params: {}, state: {} }
    const textResult = body()(textCtx, () => new Response("ok"))
    expect(textResult instanceof Promise).toBe(true)
    expect((await textResult).status).toBe(200)
    expect(textCtx.state.body).toEqual({ later: true })

    const rawReq = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(payload.length),
      },
      body: makeAsyncStream(),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const rawCtx: any = { req: rawReq, params: {}, state: {} }
    const rawResult = body({ raw: true })(rawCtx, () => new Response("ok"))
    expect(rawResult instanceof Promise).toBe(true)
    expect((await rawResult).status).toBe(200)
    expect(rawCtx.state.body).toEqual({ later: true })
    expect(decoder.decode(rawCtx.state.rawBody)).toBe(payload)
  })

  test("streaming requests and async verify keep the Promise fallback", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"stream":true}'))
        controller.close()
      },
    })
    const streamReq = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const streamCtx: any = { req: streamReq, params: {}, state: {} }
    const streamResult = body()(streamCtx, () => new Response("ok"))
    expect(streamResult instanceof Promise).toBe(true)
    const streamRes = await streamResult
    expect(streamRes.status).toBe(200)
    expect(streamCtx.state.body).toEqual({ stream: true })

    const verifyReq = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "11" },
      body: '{"ok":true}',
    })
    const verifyCtx: any = { req: verifyReq, params: {}, state: {} }
    const verifyResult = body({
      raw: true,
      verify: () => Promise.resolve().then(() => true),
    })(verifyCtx, () => new Response("ok"))
    expect(verifyResult instanceof Promise).toBe(true)
    const verifyRes = await verifyResult
    expect(verifyRes.status).toBe(200)
    expect(verifyCtx.state.body).toEqual({ ok: true })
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

  test("unknown-length buffered JSON stays async, consumes the body, and reuses cache", async () => {
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"a":1}',
    })
    const ctx: any = { req, params: {}, state: {} }
    const firstResult = body()(ctx, (c: any) => {
      expect(c.req.bodyUsed).toBe(true)
      return new Response("ok")
    })
    expect(firstResult instanceof Promise).toBe(true)
    expect((await firstResult).status).toBe(200)
    expect(ctx.state.body).toEqual({ a: 1 })

    const ctx2: any = { req, params: {}, state: {} }
    const seen: string[] = []
    const secondResult = body({
      raw: true,
      verify: (raw) => {
        seen.push(decoder.decode(raw))
        return true
      },
    })(ctx2, (c: any) =>
      Response.json({ body: c.state.body, raw: decoder.decode(c.state.rawBody) }),
    )
    const secondRes = await secondResult
    expect(await secondRes.json()).toEqual({
      body: { a: 1 },
      raw: '{"a":1}',
    })
    expect(seen).toEqual(['{"a":1}'])
  })
})
