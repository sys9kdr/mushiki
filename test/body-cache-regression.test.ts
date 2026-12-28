import { describe, expect, test } from "bun:test"
import { type BodyParserOptions, type Middleware } from "../index.ts"
import { body } from "../middleware/body.ts"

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

describe("body pipeline specialization regression", () => {
  test("verify runs on plain known-length bodies", () => {
    const text = '{"ok":true}'
    const wire = ENCODER.encode(text)
    const { req, counters } = fakeRequest({
      headers: {
        "content-type": "application/json",
        "content-length": String(wire.byteLength),
      },
      text: () => Promise.reject(new Error("req.text should not be used")),
      bytes: () => Promise.reject(new Error("req.bytes should not be used")),
      body: () => syncStream(wire),
    })
    let verifyCalls = 0
    const run = invoke(
      body({
        verify: () => {
          verifyCalls += 1
          return false
        },
      }),
      req,
    )
    expect(run.sync).toBe(true)
    expect((run.result as Response).status).toBe(400)
    expect(run.calls).toBe(0)
    expect(verifyCalls).toBe(1)
    expect(counters.body).toBe(1)
    expect(counters.text).toBe(0)
    expect(counters.bytes).toBe(0)
  })

  test("raw plus parser keeps wire bytes and runs sync or async parsers", async () => {
    const wire = ENCODER.encode("payload")
    const makeReq = () =>
      fakeRequest({
        headers: {
          "content-type": "application/x-custom; charset=utf-8",
          "content-length": String(wire.byteLength),
        },
        bytes: () => Promise.reject(new Error("req.bytes should not be used")),
        body: () => syncStream(wire),
      })

    const syncReq = makeReq()
    const syncRun = invoke(
      body({
        raw: true,
        parsers: {
          "application/x-custom": (raw, _ctx, info) => ({
            text: DECODER.decode(raw),
            essence: info.essence,
            charset: info.charset,
          }),
        },
      }),
      syncReq.req,
    )
    expect(syncRun.sync).toBe(true)
    expect(syncRun.calls).toBe(1)
    expect(syncRun.state.body).toEqual({
      text: "payload",
      essence: "application/x-custom",
      charset: "utf-8",
    })
    expect(DECODER.decode(syncRun.state.rawBody as Uint8Array)).toBe("payload")
    expect(syncReq.counters).toEqual({ body: 1, text: 0, bytes: 0 })

    const asyncReq = makeReq()
    const asyncRun = invoke(
      body({
        raw: true,
        parsers: {
          "application/x-custom": async (raw) => ({
            text: DECODER.decode(raw),
          }),
        },
      }),
      asyncReq.req,
    )
    expect(asyncRun.sync).toBe(false)
    const settled = await settle(asyncRun)
    expect(settled.res.status).toBe(200)
    expect(settled.calls).toBe(1)
    expect(asyncRun.state.body).toEqual({ text: "payload" })
    expect(DECODER.decode(asyncRun.state.rawBody as Uint8Array)).toBe("payload")
    expect(asyncReq.counters).toEqual({ body: 1, text: 0, bytes: 0 })
  })

  test("verify plus parser sees wire bytes before decompression and parsed bytes after", async () => {
    const payload = "hello parser"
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
        verify: (raw) => {
          seenVerify.push(raw)
          return true
        },
        parsers: {
          "application/x-custom": (raw, _ctx, info) => {
            seenParser.push(raw)
            return { text: DECODER.decode(raw), essence: info.essence }
          },
        },
      }),
      req,
    )
    const { res } = await settle(run)
    expect(res.status).toBe(200)
    expect(run.calls).toBe(1)
    expect(run.state.body).toEqual({
      text: payload,
      essence: "application/x-custom",
    })
    expect(Object.hasOwn(run.state, "rawBody")).toBe(false)
    expect(seenVerify).toHaveLength(1)
    expect(Array.from(seenVerify[0]!)).toEqual(Array.from(wire))
    expect(seenParser).toHaveLength(1)
    expect(DECODER.decode(seenParser[0]!)).toBe(payload)
  })

  test("raw parser cache reuse preserves parsed data and verify sees cached wire bytes", async () => {
    let parserCalls = 0
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/x-custom" },
      body: "abc",
    })
    const firstCtx: any = { req, params: {}, state: {} }
    const first = await body({
      raw: true,
      parsers: {
        "application/x-custom": (raw) => {
          parserCalls += 1
          return { length: raw.byteLength }
        },
      },
    })(firstCtx, () => new Response("ok"))
    expect(first.status).toBe(200)
    expect(firstCtx.state.body).toEqual({ length: 3 })
    expect(DECODER.decode(firstCtx.state.rawBody)).toBe("abc")
    expect(parserCalls).toBe(1)

    let verifiedRaw: string | undefined
    const secondCtx: any = { req, params: {}, state: {} }
    const second = await body({
      verify: (raw) => {
        verifiedRaw = DECODER.decode(raw)
        return true
      },
    })(secondCtx, () => new Response("ok"))
    expect(second.status).toBe(200)
    expect(secondCtx.state.body).toEqual({ length: 3 })
    expect(Object.hasOwn(secondCtx.state, "rawBody")).toBe(false)
    expect(verifiedRaw).toBe("abc")
    expect(parserCalls).toBe(1)
  })

  test("chunked bodies cancel early over the limit across raw, verify, and parser combinations", async () => {
    const combinations: Array<BodyParserOptions> = [
      { raw: true },
      { verify: () => true },
      { parsers: { "application/json": () => ({ ok: true }) } },
      {
        raw: true,
        verify: () => true,
        parsers: { "application/json": () => ({ ok: true }) },
      },
    ]
    for (const options of combinations) {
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
      const run = invoke(body({ limit: 32, ...options }), req)
      expect(run.sync).toBe(false)
      const { res } = await settle(run)
      expect(res.status).toBe(413)
      expect(run.calls).toBe(0)
      expect(cancelled).toBe(true)
      expect(pulls).toBeLessThan(10)
    }
  })

  test("chunked and known-length async streams use the Promise fallback with parsers", async () => {
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        queueMicrotask(() => {
          controller.enqueue(ENCODER.encode("payload"))
          controller.close()
        })
      },
    })
    const chunkedReq = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/x-custom" },
      body: chunkedStream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    let verifySeen: string | undefined
    let parserSeen: string | undefined
    const chunkedRun = invoke(
      body({
        raw: true,
        verify: (raw) => {
          verifySeen = DECODER.decode(raw)
          return true
        },
        parsers: {
          "application/x-custom": async (raw) => {
            parserSeen = DECODER.decode(raw)
            return { text: parserSeen }
          },
        },
      }),
      chunkedReq,
    )
    expect(chunkedRun.sync).toBe(false)
    const chunked = await settle(chunkedRun)
    expect(chunked.res.status).toBe(200)
    expect(chunked.calls).toBe(1)
    expect(chunkedRun.state.body).toEqual({ text: "payload" })
    expect(DECODER.decode(chunkedRun.state.rawBody as Uint8Array)).toBe("payload")
    expect(verifySeen).toBe("payload")
    expect(parserSeen).toBe("payload")

    const payload = '{"later":true}'
    const knownStream = new ReadableStream<Uint8Array>({
      start(controller) {
        queueMicrotask(() => {
          controller.enqueue(ENCODER.encode(payload))
          controller.close()
        })
      },
    })
    const knownReq = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(payload.length),
      },
      body: knownStream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const knownRun = invoke(
      body({
        raw: true,
        parsers: {
          "application/json": (raw) => ({
            parsed: JSON.parse(DECODER.decode(raw)),
          }),
        },
      }),
      knownReq,
    )
    expect(knownRun.sync).toBe(false)
    const known = await settle(knownRun)
    expect(known.res.status).toBe(200)
    expect(known.calls).toBe(1)
    expect(knownRun.state.body).toEqual({ parsed: { later: true } })
    expect(DECODER.decode(knownRun.state.rawBody as Uint8Array)).toBe(payload)
  })
})
