import { describe, expect, test } from "bun:test"
import { createApp, type BodyParserOptions } from "../index.ts"
import { body } from "./body.ts"

const ENCODER = new TextEncoder()

function syncStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function chunkedStream(bytes: Uint8Array, chunkSize = 2): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.slice(i, i + chunkSize))
      }
      controller.close()
    },
  })
}

function knownLengthRequest(
  bytes: Uint8Array,
  contentType: string,
  contentLength = bytes.byteLength,
): Request {
  return new Request("http://localhost/echo", {
    method: "POST",
    headers: {
      "content-type": contentType,
      "content-length": String(contentLength),
    },
    body: syncStream(bytes),
    duplex: "half",
  } as RequestInit & { duplex: "half" })
}

function chunkedRequest(bytes: Uint8Array, contentType: string): Request {
  return new Request("http://localhost/echo", {
    method: "POST",
    headers: { "content-type": contentType },
    body: chunkedStream(bytes),
    duplex: "half",
  } as RequestInit & { duplex: "half" })
}

async function invoke(
  options: BodyParserOptions,
  req: Request,
  state: Record<string, any> = {},
) {
  let calls = 0
  const ctx: any = { req, params: {}, state }
  const result = body(options)(ctx, () => {
    calls += 1
    return new Response("ok")
  })
  const res = result instanceof Promise ? await result : result
  return { res, state, calls }
}

describe("body known-length UTF-8 validation", () => {
  test("rejects truncated UTF-8 whose lossy replacement matches Content-Length", async () => {
    // A truncated 4-byte sequence decodes lossily to one U+FFFD (3 bytes), so
    // the re-encoded text length equals the declared 5-byte length. Fatal
    // validation must still reject it.
    const wire = new Uint8Array([0x22, 0xf0, 0x90, 0x80, 0x22])
    for (const contentType of ["application/json", "text/plain"]) {
      const known = await invoke(
        {},
        knownLengthRequest(wire, contentType, wire.byteLength),
      )
      expect(known.res.status).toBe(400)
      expect(known.calls).toBe(0)
      expect(known.state.body).toBeUndefined()

      const chunked = await invoke({}, chunkedRequest(wire, contentType))
      expect(chunked.res.status).toBe(400)
      expect(chunked.calls).toBe(0)
      expect(chunked.state.body).toBeUndefined()
    }
  })

  test("rejects other invalid UTF-8 sequences and still accepts literal U+FFFD", async () => {
    const invalidCases = [
      new Uint8Array([0x22, 0xed, 0xa0, 0x80, 0x22]), // UTF-8 surrogate
      new Uint8Array([0x22, 0xc0, 0xaf, 0x22]), // overlong slash
      new Uint8Array([0x22, 0x80, 0x22]), // lone continuation
    ]
    for (const wire of invalidCases) {
      const known = await invoke(
        {},
        knownLengthRequest(wire, "application/json", wire.byteLength),
      )
      expect(known.res.status).toBe(400)
      expect(known.calls).toBe(0)
    }

    const literal = ENCODER.encode('"\uFFFD"')
    const accepted = await invoke(
      {},
      knownLengthRequest(literal, "application/json", literal.byteLength),
    )
    expect(accepted.res.status).toBe(200)
    expect(accepted.calls).toBe(1)
    expect(accepted.state.body).toBe("\uFFFD")
  })

  test("accepts valid multibyte UTF-8 with exact Content-Length", async () => {
    const wire = ENCODER.encode('{"text":"héllo 😀"}')
    const accepted = await invoke(
      {},
      knownLengthRequest(wire, "application/json", wire.byteLength),
    )
    expect(accepted.res.status).toBe(200)
    expect(accepted.state.body).toEqual({ text: "héllo 😀" })
  })
})

describe("body BOM raw and verify cache preservation", () => {
  test("keeps exact BOM bytes for later raw and verify middleware", async () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf])
    const cases: Array<{
      contentType: string
      payload: string
      expected: unknown
    }> = [
      { contentType: "application/json", payload: '{"ok":true}', expected: { ok: true } },
      { contentType: "text/plain", payload: "hello", expected: "hello" },
    ]
    for (const item of cases) {
      const payloadBytes = ENCODER.encode(item.payload)
      const wire = new Uint8Array(bom.length + payloadBytes.length)
      wire.set(bom, 0)
      wire.set(payloadBytes, bom.length)

      const req = knownLengthRequest(wire, item.contentType, wire.byteLength)
      const first = await invoke({}, req)
      expect(first.res.status).toBe(200)
      expect(first.state.body).toEqual(item.expected)

      const seen: Uint8Array[] = []
      const second = await invoke(
        {
          raw: true,
          verify: (raw) => {
            seen.push(raw)
            return true
          },
        },
        req,
      )
      expect(second.res.status).toBe(200)
      expect(second.state.body).toEqual(item.expected)
      expect(Array.from(second.state.rawBody as Uint8Array)).toEqual(Array.from(wire))
      expect(seen).toHaveLength(1)
      expect(Array.from(seen[0]!)).toEqual(Array.from(wire))
    }
  })

  test("chunked BOM bodies preserve exact raw bytes on cache reuse", async () => {
    const wire = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...ENCODER.encode('{"chunked":true}'),
    ])
    const req = chunkedRequest(wire, "application/json")
    const first = await invoke({}, req)
    expect(first.res.status).toBe(200)
    expect(first.state.body).toEqual({ chunked: true })

    const second = await invoke({ raw: true }, req)
    expect(second.res.status).toBe(200)
    expect(second.state.body).toEqual({ chunked: true })
    expect(Array.from(second.state.rawBody as Uint8Array)).toEqual(Array.from(wire))
  })
})

describe("body lying Content-Length bounded streaming", () => {
  test("cancels known-length streams as soon as the limit is exceeded", async () => {
    for (const options of [
      {},
      { raw: true },
      { verify: () => true },
    ] satisfies BodyParserOptions[]) {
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
        headers: {
          "content-type": "text/plain",
          "content-length": "4",
        },
        body: stream,
        duplex: "half",
      } as RequestInit & { duplex: "half" })
      const run = await invoke({ limit: 32, ...options }, req)
      expect(run.res.status).toBe(413)
      expect(run.calls).toBe(0)
      expect(cancelled).toBe(true)
      expect(pulls).toBeLessThan(10)
      expect(run.state.body).toBeUndefined()
      expect(run.state.rawBody).toBeUndefined()
    }
  })

  test("rejects lying Content-Length through app.request before buffering the full stream", async () => {
    let pulls = 0
    let cancelled = false
    let hits = 0
    const app = createApp()
      .use(body({ limit: 32 }))
      .post("/echo", () => {
        hits += 1
        return new Response("ok")
      })
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        if (pulls > 100) controller.close()
        else controller.enqueue(new Uint8Array(16).fill(121))
      },
      cancel() {
        cancelled = true
      },
    })
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "4",
      },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const res = await app.request(req)
    expect(res.status).toBe(413)
    expect(hits).toBe(0)
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(10)
  })

  test("parses actual bytes when Content-Length is shorter but still within limit", async () => {
    const wire = ENCODER.encode("abcdefghij")
    const req = knownLengthRequest(wire, "text/plain", 4)
    const run = await invoke({ limit: 10 }, req)
    expect(run.res.status).toBe(200)
    expect(run.calls).toBe(1)
    expect(run.state.body).toBe("abcdefghij")
  })
})

describe("multipart linear delimiter search", () => {
  test("skips overlapping boundary-like prefixes and finds the real delimiter", async () => {
    const boundary = "aba"
    const value = "x\r\n--abaX\r\n--ababa\r\n--abaY"
    const raw = `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\n${value}\r\n--${boundary}--\r\n`
    const req = new Request("http://localhost/upload", {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: syncStream(ENCODER.encode(raw)),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const run = await invoke({}, req)
    expect(run.res.status).toBe(200)
    expect((run.state.body as any).fields.note).toBe(value)
  })

  test("handles large payloads full of boundary-like prefixes", async () => {
    const boundary = "B".repeat(64)
    const noise = "\r\n--" + boundary + "X"
    const value = "a" + noise.repeat(20_000) + "z"
    const raw = `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\n${value}\r\n--${boundary}--\r\n`
    const bytes = ENCODER.encode(raw)
    const req = new Request("http://localhost/upload", {
      method: "POST",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "content-length": String(bytes.byteLength),
      },
      body: syncStream(bytes),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const run = await invoke({ limit: 2 * 1024 * 1024 }, req)
    expect(run.res.status).toBe(200)
    expect((run.state.body as any).fields.note).toBe(value)
  })

  test("keeps strict malformed boundary errors", async () => {
    const boundary = "b"
    const cases = [
      `--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\nv\r\n--${boundary}X`,
      `--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\nv`,
    ]
    for (const raw of cases) {
      const req = new Request("http://localhost/upload", {
        method: "POST",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        body: syncStream(ENCODER.encode(raw)),
        duplex: "half",
      } as RequestInit & { duplex: "half" })
      const run = await invoke({}, req)
      expect(run.res.status).toBe(400)
      expect(run.calls).toBe(0)
      expect(run.state.body).toBeUndefined()
    }
  })
})
