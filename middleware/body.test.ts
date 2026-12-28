import { describe, expect, test } from "bun:test"
import { createApp, type App, type Middleware } from "../index.ts"
import { body } from "./body.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

function syncStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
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
      const wire = encoder.encode(testCase.body)
      const req = new Request("http://localhost/echo", {
        method: "POST",
        headers: {
          "content-type": testCase.contentType,
          "content-length": String(wire.byteLength),
        },
        body: syncStream(wire),
        duplex: "half",
      } as RequestInit & { duplex: "half" })
      const { res, state } = invokeSync(body(), req)
      expect(res instanceof Response).toBe(true)
      expect((res as Response).status).toBe(200)
      expect(state.body).toEqual(testCase.expected)
      expect(req.bodyUsed).toBe(true)
    }
  })

  test("buffered raw and sync verify resolve synchronously", () => {
    const text = '{"ok":true}'
    const wire = encoder.encode(text)
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(wire.byteLength),
      },
      body: syncStream(wire),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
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
      body: syncStream(encoder.encode("{bad")),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const badJsonResult = invokeSync(body(), badJson)
    expect(badJsonResult.res instanceof Response).toBe(true)
    expect((badJsonResult.res as Response).status).toBe(400)

    const badUtf8 = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "1" },
      body: syncStream(new Uint8Array([0xff])),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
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
      body: syncStream(encoder.encode('{"ok":true}')),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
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

  test("chunked JSON, form, and text bodies parse and cache exact wire bytes", async () => {
    const cases: Array<{ contentType: string; text: string; expected: unknown }> = [
      { contentType: "application/json", text: '{"ok":true}', expected: { ok: true } },
      {
        contentType: "application/x-www-form-urlencoded",
        text: "a=1&a=2",
        expected: { a: ["1", "2"] },
      },
      { contentType: "text/plain; charset=utf-8", text: "héllo", expected: "héllo" },
    ]
    for (const testCase of cases) {
      const wire = encoder.encode(testCase.text)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(wire.slice(0, 2))
          controller.enqueue(wire.slice(2))
          controller.close()
        },
      })
      const req = new Request("http://localhost/echo", {
        method: "POST",
        headers: { "content-type": testCase.contentType },
        body: stream,
        duplex: "half",
      } as RequestInit & { duplex: "half" })
      let rawSeen: string | undefined
      const ctx: any = { req, params: {}, state: {} }
      const result = body()(ctx, (c: any) =>
        body({ raw: true })(c, (c2: any) => {
          rawSeen = decoder.decode(c2.state.rawBody)
          return Response.json(c2.state.body ?? null)
        }),
      )
      expect(result instanceof Promise).toBe(true)
      const res = await result
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual(testCase.expected)
      expect(rawSeen).toBe(testCase.text)
    }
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

describe("body custom parsers", () => {
  test("parses custom content types, async parsers, and wildcard fallback", async () => {
    const app = createApp<{ body?: unknown }>()
      .use(
        body({
          parsers: {
            "application/x-custom": (raw) => {
              const text = new TextDecoder().decode(raw)
              return { custom: text.toUpperCase() }
            },
            "application/x-async": async (raw) => ({ async: raw.byteLength }),
            "*": (raw) => ({ fallback: raw.byteLength }),
          },
        }),
      )
      .post("/echo", ({ state }) => Response.json(state.body ?? null))
    await withApp(app, async (base) => {
      const custom = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "application/x-custom; charset=utf-8" },
        body: "hello",
      })
      expect(await custom.json()).toEqual({ custom: "HELLO" })

      const asyncRes = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "application/x-async" },
        body: "abc",
      })
      expect(await asyncRes.json()).toEqual({ async: 3 })

      const fallback = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "application/unknown" },
        body: "abcd",
      })
      expect(await fallback.json()).toEqual({ fallback: 4 })
    })
  })

  test("custom parser overrides default json, sees decompressed bytes, and maps throws to 400", async () => {
    const seen: Array<{ essence: string; charset?: string }> = []
    const app = createApp<{ body?: unknown }>()
      .use(
        body({
          raw: true,
          verify: (raw) => raw.byteLength > 0,
          parsers: {
            "application/json": (raw, _ctx, info) => {
              seen.push({ essence: info.essence, charset: info.charset })
              const text = new TextDecoder().decode(raw)
              if (text === "boom") throw new Error("bad custom body")
              return { customJson: text }
            },
          },
        }),
      )
      .post("/echo", ({ state }) => Response.json({ body: state.body, raw: state.rawBody!.byteLength }))
    await withApp(app, async (base) => {
      const plain = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: '{"a":1}',
      })
      expect(await plain.json()).toEqual({ body: { customJson: '{"a":1}' }, raw: 7 })
      expect(seen[0]).toEqual({ essence: "application/json", charset: "utf-8" })

      const gzipBytes = Bun.gzipSync(new TextEncoder().encode('{"g":1}'))
      const compressed = await fetch(base + "/echo", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-encoding": "gzip",
        },
        body: gzipBytes,
      })
      expect(await compressed.json()).toEqual({
        body: { customJson: '{"g":1}' },
        raw: gzipBytes.byteLength,
      })

      const bad = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "boom",
      })
      expect(bad.status).toBe(400)
      expect((await bad.json()) as any).toMatchObject({
        error: { code: "bad_request", message: "Invalid request body" },
      })
    })
  })

  test("custom parser result is reused from the body cache and options validate eagerly", async () => {
    let calls = 0
    const middleware = body({
      parsers: {
        "text/x-count": (raw) => {
          calls++
          return { count: raw.byteLength }
        },
      },
    })
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "text/x-count" },
      body: "hello",
    })
    const firstCtx: any = { req, params: {}, state: {} }
    const first = await middleware(firstCtx, () => new Response("ok"))
    expect(first.status).toBe(200)
    expect(firstCtx.state.body).toEqual({ count: 5 })
    const secondCtx: any = { req, params: {}, state: {} }
    await middleware(secondCtx, () => new Response("ok"))
    expect(secondCtx.state.body).toEqual({ count: 5 })
    expect(calls).toBe(1)

    expect(() => body({ parsers: null as any })).toThrow(TypeError)
    expect(() => body({ parsers: [] as any })).toThrow(TypeError)
    expect(() => body({ parsers: { "": () => null } })).toThrow(TypeError)
    expect(() => body({ parsers: { "a/b;c=d": () => null } })).toThrow(TypeError)
    expect(() => body({ parsers: { "a/b": null as any } })).toThrow(TypeError)
  })
})

describe("body parser and verify error paths", () => {
  test("async parser rejection and async verify rejection return 400", async () => {
    const app = createApp<{ body?: unknown }>()
      .use(
        body({
          parsers: {
            "application/x-reject": async () => {
              throw new Error("parser failed")
            },
            "application/x-thenable": () => ({
              then(_resolve: any, reject: any) {
                reject(new Error("thenable failed"))
              },
            }) as any,
          },
        }),
      )
      .post("/echo", ({ state }) => Response.json(state.body))
    const res = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/x-reject" },
      body: "x",
    })
    expect(res.status).toBe(400)
    const thenableRes = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/x-thenable" },
      body: "x",
    })
    expect(thenableRes.status).toBe(400)

    const verifyApp = createApp<{ body?: unknown }>()
      .use(
        body({
          verify: async () => {
            throw new Error("verify failed")
          },
        }),
      )
      .post("/echo", ({ state }) => Response.json(state.body))
    const verifyRes = await verifyApp.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(verifyRes.status).toBe(400)
  })

  test("cached body reuse re-runs async verify and maps rejection to 400", async () => {
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
    })
    const firstCtx: any = { req, params: {}, state: {} }
    await body()(firstCtx, () => new Response("ok"))
    const secondCtx: any = { req, params: {}, state: {} }
    const res = await body({
      verify: async () => {
        throw new Error("cached verify failed")
      },
    })(secondCtx, () => new Response("ok"))
    expect(res.status).toBe(400)
    const thirdCtx: any = { req, params: {}, state: {} }
    const falseRes = await body({ verify: async () => false })(thirdCtx, () => new Response("ok"))
    expect(falseRes.status).toBe(400)
  })
})

describe("body known-length fast path", () => {
  test("reads the bounded body stream instead of req.text or req.bytes", () => {
    let bodyReads = 0
    const wire = new TextEncoder().encode('{"a":1}')
    const fakeReq: any = {
      method: "POST",
      headers: new Headers({
        "content-type": "application/json",
        "content-length": String(wire.byteLength),
      }),
      bodyUsed: false,
      get body() {
        bodyReads++
        return syncStream(wire)
      },
      text() {
        throw new Error("req.text should not be used")
      },
      bytes() {
        throw new Error("req.bytes should not be used")
      },
    }
    const ctx: any = { req: fakeReq, params: {}, state: {} }
    const res = body()(ctx, () => new Response("ok"))
    expect(res instanceof Response).toBe(true)
    expect(bodyReads).toBe(1)
    expect(ctx.state.body).toEqual({ a: 1 })
  })
})

describe("body UTF-8 byte-length fast path", () => {
  function invoke(options: Parameters<typeof body>[0], req: Request) {
    let calls = 0
    const state: Record<string, any> = {}
    const ctx: any = { req, params: {}, state }
    const result = body(options)(ctx, () => {
      calls++
      return new Response("ok")
    })
    return { result, state, calls }
  }

  function makeTextRequest(text: string, contentLength: string) {
    return new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "content-length": contentLength,
      },
      body: syncStream(new TextEncoder().encode(text)),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
  }

  test("enforces multibyte limits at, below, and above byte length", async () => {
    const cases = [
      { text: "ééé", bytes: 6, limit: 5, status: 413 },
      { text: "ééé", bytes: 6, limit: 6, status: 200 },
      { text: "ééé", bytes: 6, limit: 7, status: 200 },
      { text: "😀", bytes: 4, limit: 3, status: 413 },
      { text: "😀", bytes: 4, limit: 4, status: 200 },
      { text: "😀", bytes: 4, limit: 5, status: 200 },
      { text: "aé", bytes: 3, limit: 2, status: 413 },
      { text: "aé", bytes: 3, limit: 3, status: 200 },
    ]
    for (const item of cases) {
      // A lying small Content-Length keeps the request on the text fast path
      // while its declared size stays under the limit.
      const req = makeTextRequest(item.text, "1")
      expect(new TextEncoder().encode(item.text).byteLength).toBe(item.bytes)
      const { result, state, calls } = invoke({ limit: item.limit }, req)
      expect(result instanceof Response).toBe(true)
      const res = result as Response
      expect(res.status).toBe(item.status)
      if (item.status === 200) {
        expect(calls).toBe(1)
        expect(state.body).toBe(item.text)
      } else {
        expect(calls).toBe(0)
        expect(state.body).toBeUndefined()
        expect(await res.json()).toEqual({
          error: { code: "payload_too_large", message: "Request body too large" },
        })
      }
    }
  })

  test("rejects a multibyte body with lying Content-Length instead of accepting it", () => {
    const req = makeTextRequest("ééé", "4")
    const { result, state, calls } = invoke({ limit: 5 }, req)
    expect(result instanceof Response).toBe(true)
    expect((result as Response).status).toBe(413)
    expect(calls).toBe(0)
    expect(state.body).toBeUndefined()

    const jsonReq = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "4",
      },
      body: syncStream(new TextEncoder().encode(JSON.stringify("ééé"))),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const json = invoke({ limit: 7 }, jsonReq)
    expect(json.result instanceof Response).toBe(true)
    expect((json.result as Response).status).toBe(413)
    expect(json.calls).toBe(0)
    expect(json.state.body).toBeUndefined()
  })

  test("cached multibyte bodies re-enforce byte limits on reuse", async () => {
    const text = "ééé" // 6 UTF-8 bytes, 3 UTF-16 code units
    const req = makeTextRequest(text, "4")
    const firstCtx: any = { req, params: {}, state: {} }
    const first = body({ limit: 6 })(firstCtx, () => new Response("ok"))
    expect(first instanceof Response).toBe(true)
    expect((first as Response).status).toBe(200)
    expect(firstCtx.state.body).toBe(text)

    for (const limit of [3, 5]) {
      const ctx: any = { req, params: {}, state: {} }
      let calls = 0
      const res = await body({ limit })(ctx, () => {
        calls++
        return new Response("ok")
      })
      expect(res.status).toBe(413)
      expect(calls).toBe(0)
      expect(ctx.state.body).toBeUndefined()
    }

    const rawCtx: any = { req, params: {}, state: {} }
    const raw = await body({ raw: true, limit: 5 })(rawCtx, () => new Response("ok"))
    expect(raw.status).toBe(413)
    expect(rawCtx.state.body).toBeUndefined()
    expect(rawCtx.state.rawBody).toBeUndefined()

    const okCtx: any = { req, params: {}, state: {} }
    const ok = await body({ limit: 6 })(okCtx, () => new Response("ok"))
    expect(ok.status).toBe(200)
    expect(okCtx.state.body).toBe(text)
  })

  test("ASCII fast path stays synchronous and unchanged", async () => {
    const text = "abcdefghij" // 10 ASCII bytes, 10 UTF-16 code units
    const req = makeTextRequest(text, "4")
    const { result, state, calls } = invoke({ limit: 10 }, req)
    expect(result instanceof Response).toBe(true)
    expect((result as Response).status).toBe(200)
    expect(calls).toBe(1)
    expect(state.body).toBe(text)

    const overCtx: any = { req: makeTextRequest(text, "4"), params: {}, state: {} }
    const over = body({ limit: 9 })(overCtx, () => new Response("ok"))
    expect(over instanceof Response).toBe(true)
    expect((over as Response).status).toBe(413)
    expect(overCtx.state.body).toBeUndefined()

    const reuseCtx: any = { req, params: {}, state: {} }
    const reuse = await body({ limit: 9 })(reuseCtx, () => new Response("ok"))
    expect(reuse.status).toBe(413)
    expect(reuseCtx.state.body).toBeUndefined()
  })
})
