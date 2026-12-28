import { describe, expect, test } from "bun:test"
import { type BodyParserOptions, type Middleware } from "../index.ts"
import { body } from "./body.ts"

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

function invoke(
  mw: Middleware<any>,
  req: Request,
  state: Record<string, any> = {},
) {
  let calls = 0
  const ctx: any = { req, params: {}, state }
  const result = mw(ctx, () => {
    calls += 1
    return new Response("ok")
  })
  const sync = result instanceof Response
  return {
    result,
    sync,
    state,
    get calls() {
      return calls
    },
  }
}

async function settle(run: ReturnType<typeof invoke>) {
  const res = run.sync ? (run.result as Response) : await run.result
  return { res, sync: run.sync, state: run.state, calls: run.calls }
}

function fakeRequest(options: {
  method?: string
  headers: Record<string, string>
  text?: () => Promise<string>
  bytes?: () => Promise<Uint8Array>
  body?: () => unknown
}) {
  const counters = { body: 0, text: 0, bytes: 0 }
  const req = {
    method: options.method ?? "POST",
    url: "http://localhost/echo",
    headers: new Headers(options.headers),
    bodyUsed: false,
    get body() {
      counters.body += 1
      return options.body ? options.body() : new ReadableStream()
    },
    text: () => {
      counters.text += 1
      return options.text ? options.text() : Promise.reject(new Error("text not expected"))
    },
    bytes: () => {
      counters.bytes += 1
      return options.bytes ? options.bytes() : Promise.reject(new Error("bytes not expected"))
    },
  } as unknown as Request
  return { req, counters }
}

function gzipBytes(text: string): Uint8Array {
  return Bun.gzipSync(ENCODER.encode(text))
}

function syncStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

describe("body construction-time specialization", () => {
  test("default body() uses the bounded stream path with known length", () => {
    const text = '{"a":1}'
    const wire = ENCODER.encode(text)
    const { req, counters } = fakeRequest({
      headers: {
        "content-type": "application/json",
        "content-length": String(wire.byteLength),
      },
      body: () => syncStream(wire),
      text: () => Promise.reject(new Error("req.text should not be used")),
    })
    const run = invoke(body(), req)
    expect(run.sync).toBe(true)
    expect(run.calls).toBe(1)
    expect(run.state.body).toEqual({ a: 1 })
    expect(Object.hasOwn(run.state, "rawBody")).toBe(false)
    expect(counters).toEqual({ body: 1, text: 0, bytes: 0 })
  })

  test("default body() still streams chunked bodies and cancels early over limit", async () => {
    let pulls = 0
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        if (pulls > 100) controller.close()
        else controller.enqueue(new Uint8Array(16).fill(120))
      },
      cancel() {
        cancelled = true
      },
    })
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const run = invoke(body({ limit: 32 }), req)
    expect(run.sync).toBe(false)
    const { res } = await settle(run)
    expect(res.status).toBe(413)
    expect(run.calls).toBe(0)
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(10)
  })

  test("raw-only reads bytes, preserves wire bytes, and keeps presence checks", () => {
    const wire = ENCODER.encode('{"raw":true}')
    const { req, counters } = fakeRequest({
      headers: {
        "content-type": "application/json",
        "content-length": String(wire.byteLength),
      },
      bytes: () => Promise.reject(new Error("req.bytes should not be used")),
      body: () => syncStream(wire),
    })
    const run = invoke(body({ raw: true }), req)
    expect(run.sync).toBe(true)
    expect(run.calls).toBe(1)
    expect(run.state.body).toEqual({ raw: true })
    expect(Array.from(run.state.rawBody as Uint8Array)).toEqual(Array.from(wire))
    expect(counters).toEqual({ body: 1, text: 0, bytes: 0 })
  })

  test("verify-only sees wire bytes before decompression and leaves rawBody absent", async () => {
    const payload = '{"verified":true}'
    const wire = gzipBytes(payload)
    const seen: Uint8Array[] = []
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": String(wire.byteLength),
      },
      body: wire,
    })
    const run = invoke(
      body({
        verify: (raw) => {
          seen.push(raw)
          return true
        },
      }),
      req,
    )
    const { res } = await settle(run)
    expect(res.status).toBe(200)
    expect(run.calls).toBe(1)
    expect(run.state.body).toEqual({ verified: true })
    expect(Object.hasOwn(run.state, "rawBody")).toBe(false)
    expect(seen).toHaveLength(1)
    expect(Array.from(seen[0]!)).toEqual(Array.from(wire))
  })

  test("parsers keep the default parser when no custom parser matches", () => {
    const text = '{"fallback":true}'
    const wire = ENCODER.encode(text)
    const { req, counters } = fakeRequest({
      headers: {
        "content-type": "application/json",
        "content-length": String(wire.byteLength),
      },
      body: () => syncStream(wire),
      text: () => Promise.reject(new Error("req.text should not be used")),
    })
    const run = invoke(
      body({ parsers: { "application/x-custom": () => ({ custom: true }) } }),
      req,
    )
    expect(run.sync).toBe(true)
    expect(run.calls).toBe(1)
    expect(run.state.body).toEqual({ fallback: true })
    expect(counters).toEqual({ body: 1, text: 0, bytes: 0 })
  })

  test("parser specialization keeps sync parsers sync and async parsers Promise-based", async () => {
    const payload = "hello"
    const wire = ENCODER.encode(payload)
    const infos: Array<{ essence: string; charset?: string }> = []
    const makeReq = () =>
      fakeRequest({
        headers: {
          "content-type": "application/x-custom; charset=utf-8",
          "content-length": String(wire.byteLength),
        },
        bytes: () => Promise.reject(new Error("req.bytes should not be used")),
        body: () => syncStream(wire),
      }).req

    const syncRun = invoke(
      body({
        parsers: {
          "application/x-custom": (_raw, _ctx, info) => {
            infos.push(info)
            return { sync: true }
          },
        },
      }),
      makeReq(),
    )
    expect(syncRun.sync).toBe(true)
    expect(syncRun.calls).toBe(1)
    expect(syncRun.state.body).toEqual({ sync: true })
    expect(infos[0]).toEqual({ essence: "application/x-custom", charset: "utf-8" })

    const asyncRun = invoke(
      body({
        parsers: {
          "application/x-custom": async () => ({ async: true }),
        },
      }),
      makeReq(),
    )
    expect(asyncRun.sync).toBe(false)
    const { res } = await settle(asyncRun)
    expect(res.status).toBe(200)
    expect(asyncRun.calls).toBe(1)
    expect(asyncRun.state.body).toEqual({ async: true })
  })

  test("limit specialization rejects wire size before verify and decompressed size after verify", async () => {
    let verifyCalls = 0
    const verify = () => {
      verifyCalls += 1
      return true
    }

    const plainWire = ENCODER.encode("1234567890")
    const overWire = fakeRequest({
      headers: {
        "content-type": "text/plain",
        "content-length": String(plainWire.byteLength),
      },
      bytes: () => Promise.reject(new Error("req.bytes should not be used")),
      body: () => syncStream(plainWire),
    })
    const wireRun = invoke(body({ limit: 5, verify }), overWire.req)
    expect(wireRun.sync).toBe(true)
    expect((wireRun.result as Response).status).toBe(413)
    expect(wireRun.calls).toBe(0)
    expect(verifyCalls).toBe(0)

    const payload = "x".repeat(200)
    const wire = gzipBytes(payload)
    const limit = wire.byteLength + 4
    expect(limit).toBeLessThan(payload.length)
    const compressed = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "content-encoding": "gzip",
        "content-length": String(wire.byteLength),
      },
      body: wire,
    })
    const decompressedRun = invoke(body({ limit, verify }), compressed)
    const { res } = await settle(decompressedRun)
    expect(res.status).toBe(413)
    expect(decompressedRun.calls).toBe(0)
    expect(verifyCalls).toBe(1)
    expect(decompressedRun.state.body).toBeUndefined()
  })

  test("cache reuse re-enforces wire and decoded limits around verify", async () => {
    const text = '{"ok":true}'
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: text,
    })
    const firstCtx: any = { req, params: {}, state: {} }
    await body()(firstCtx, () => new Response("ok"))
    expect(firstCtx.state.body).toEqual({ ok: true })

    let wireVerifyCalls = 0
    const secondCtx: any = { req, params: {}, state: {} }
    const wireLimited = await body({
      limit: 2,
      verify: () => {
        wireVerifyCalls += 1
        return true
      },
    })(secondCtx, () => new Response("ok"))
    expect(wireLimited.status).toBe(413)
    expect(wireVerifyCalls).toBe(0)
    expect(secondCtx.state.body).toBeUndefined()

    const payload = "y".repeat(200)
    const wire = gzipBytes(payload)
    const gzipReq = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "content-encoding": "gzip",
        "content-length": String(wire.byteLength),
      },
      body: wire,
    })
    const gzipCtx: any = { req: gzipReq, params: {}, state: {} }
    await body({ limit: 10_000 })(gzipCtx, () => new Response("ok"))
    expect(gzipCtx.state.body).toBe(payload)

    let decodedVerifyCalls = 0
    const limit = wire.byteLength + 1
    expect(limit).toBeLessThan(payload.length)
    const decodedCtx: any = { req: gzipReq, params: {}, state: {} }
    const decodedLimited = await body({
      limit,
      verify: () => {
        decodedVerifyCalls += 1
        return true
      },
    })(decodedCtx, () => new Response("ok"))
    expect(decodedLimited.status).toBe(413)
    expect(decodedVerifyCalls).toBe(1)
    expect(decodedCtx.state.body).toBeUndefined()
  })

  test("malformed, negative, and infinite Content-Length fall back to streaming", async () => {
    const wire = ENCODER.encode('{"streamed":true}')
    for (const contentLength of ["abc", "-1", "Infinity"]) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(wire.slice(0, 4))
          controller.enqueue(wire.slice(4))
          controller.close()
        },
      })
      const req = new Request("http://localhost/echo", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": contentLength,
        },
        body: stream,
        duplex: "half",
      } as RequestInit & { duplex: "half" })
      const run = invoke(body({ limit: wire.byteLength }), req)
      expect(run.sync).toBe(false)
      const { res, state, calls } = await settle(run)
      expect(res.status).toBe(200)
      expect(calls).toBe(1)
      expect(state.body).toEqual({ streamed: true })
    }
  })

  test("skipPresence only skips for dynamic method and positive content-length", () => {
    for (const method of ["GET", "HEAD"]) {
      const text = '{"method":true}'
      const { req, counters } = fakeRequest({
        method,
        headers: {
          "content-type": "application/json",
          "content-length": String(text.length),
        },
        body: () => syncStream(ENCODER.encode(text)),
        text: () => Promise.reject(new Error("req.text should not be used")),
      })
      const run = invoke(body(), req)
      expect(run.sync).toBe(true)
      expect(run.calls).toBe(1)
      expect(counters.body).toBe(1)
    }

    const zeroLength = fakeRequest({
      headers: { "content-type": "application/json", "content-length": "0" },
      body: () => undefined,
    })
    const zeroRun = invoke(body(), zeroLength.req)
    expect(zeroRun.sync).toBe(true)
    expect(zeroRun.calls).toBe(1)
    expect(zeroRun.state.body).toBeUndefined()
    expect(zeroLength.counters.body).toBe(1)

    const wire = ENCODER.encode("ok")
    for (const options of [
      { raw: true },
      { verify: () => true },
    ] satisfies BodyParserOptions[]) {
      const { req, counters } = fakeRequest({
        headers: {
          "content-type": "text/plain",
          "content-length": String(wire.byteLength),
        },
        bytes: () => Promise.reject(new Error("req.bytes should not be used")),
        body: () => syncStream(wire),
      })
      const run = invoke(body(options), req)
      expect(run.sync).toBe(true)
      expect(run.calls).toBe(1)
      expect(counters.body).toBe(1)
    }
  })

  test("raw+verify+parser specialization preserves order, raw bytes, and decompressed parser input", async () => {
    const payload = "hello custom"
    const wire = gzipBytes(payload)
    const seenVerify: Uint8Array[] = []
    const seenParser: Uint8Array[] = []
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "application/x-custom",
        "content-encoding": "gzip",
        "content-length": String(wire.byteLength),
      },
      body: wire,
    })
    const run = invoke(
      body({
        raw: true,
        verify: (raw) => {
          seenVerify.push(raw)
          return true
        },
        parsers: {
          "application/x-custom": (raw) => {
            seenParser.push(raw)
            return { text: DECODER.decode(raw) }
          },
        },
      }),
      req,
    )
    const { res } = await settle(run)
    expect(res.status).toBe(200)
    expect(run.calls).toBe(1)
    expect(run.state.body).toEqual({ text: payload })
    expect(Array.from(run.state.rawBody as Uint8Array)).toEqual(Array.from(wire))
    expect(seenVerify).toHaveLength(1)
    expect(Array.from(seenVerify[0]!)).toEqual(Array.from(wire))
    expect(seenParser).toHaveLength(1)
    expect(DECODER.decode(seenParser[0]!)).toBe(payload)
  })

  test("rejected native bytes read maps to a synchronous 400", () => {
    const req = {
      method: "POST",
      url: "http://localhost/echo",
      headers: new Headers({
        "content-type": "application/json",
        "content-length": "2",
      }),
      bodyUsed: false,
      bytes: () => Promise.reject(new Error("native read failed")),
      get body() {
        throw new Error("stream should not be read on the native path")
      },
    } as unknown as Request
    const ctx: any = { req, params: {}, state: {}, server: {} }
    const result = body()(ctx, () => new Response("ok"))
    expect(result).toBeInstanceOf(Response)
    expect((result as Response).status).toBe(400)
  })

  test("raw empty body and reused raw cache keep their specialized state", async () => {
    const noBody = fakeRequest({
      headers: { "content-type": "application/json", "content-length": "0" },
      body: () => undefined,
    })
    const emptyRun = invoke(body({ raw: true }), noBody.req)
    expect(emptyRun.sync).toBe(true)
    expect(emptyRun.calls).toBe(1)
    expect(emptyRun.state.body).toBeUndefined()
    expect(emptyRun.state.rawBody).toBeInstanceOf(Uint8Array)
    expect((emptyRun.state.rawBody as Uint8Array).byteLength).toBe(0)

    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"reuse":true}',
    })
    const firstCtx: any = { req, params: {}, state: {} }
    await body()(firstCtx, () => new Response("ok"))
    const secondCtx: any = { req, params: {}, state: {} }
    const reused = await body({ raw: true })(secondCtx, () => new Response("ok"))
    expect(reused.status).toBe(200)
    expect(secondCtx.state.body).toEqual({ reuse: true })
    expect(DECODER.decode(secondCtx.state.rawBody)).toBe('{"reuse":true}')
  })
})
