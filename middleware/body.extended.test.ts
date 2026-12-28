import { describe, expect, test } from "bun:test"
import { createApp, type Middleware, type MultipartFile } from "../index.ts"
import { body } from "./body.ts"

const encoder = new TextEncoder()

function bytes(text: string): Uint8Array {
  return encoder.encode(text)
}

function concat(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

function requestWithStream(
  path: string,
  headers: Record<string, string>,
  stream: ReadableStream<Uint8Array>,
): Request {
  return new Request("http://localhost" + path, {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  } as RequestInit & { duplex: "half" })
}

function requestWithBytes(
  path: string,
  headers: Record<string, string>,
  data: Uint8Array,
): Request {
  return new Request("http://localhost" + path, {
    method: "POST",
    headers,
    body: data,
  })
}

async function invoke(
  mw: Middleware<any>,
  req: Request,
  state: Record<string, any> = {},
) {
  let calls = 0
  const ctx: any = { req, params: {}, state }
  const res = await mw(ctx, async () => {
    calls += 1
    return new Response("ok")
  })
  return { res, calls, state }
}

async function compress(
  data: Uint8Array,
  format: "gzip" | "deflate" | "deflate-raw" | "brotli",
): Promise<Uint8Array> {
  const compressed = new CompressionStream(
    format as ConstructorParameters<typeof CompressionStream>[0],
  ) as unknown as TransformStream<Uint8Array, Uint8Array>
  const stream = streamOf(data).pipeThrough(compressed)
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function hmacHex(secret: string, data: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, data as any),
  )
  let hex = ""
  for (const byte of signature) hex += byte.toString(16).padStart(2, "0")
  return hex
}

type Part = {
  name: string
  value: string | Uint8Array
  filename?: string
  contentType?: string
  extraHeaders?: string
}

function buildMultipart(parts: Part[], boundary = "----mushikiBoundary"): Uint8Array {
  const chunks: Uint8Array[] = []
  const push = (text: string) => chunks.push(encoder.encode(text))
  for (const part of parts) {
    push(`--${boundary}\r\n`)
    let disposition = `Content-Disposition: form-data; name="${part.name}"`
    if (part.filename !== undefined) {
      disposition += `; filename="${part.filename}"`
    }
    push(disposition + "\r\n")
    if (part.contentType !== undefined) {
      push(`Content-Type: ${part.contentType}\r\n`)
    }
    if (part.extraHeaders !== undefined) {
      push(part.extraHeaders.endsWith("\r\n") ? part.extraHeaders : part.extraHeaders + "\r\n")
    }
    push("\r\n")
    chunks.push(typeof part.value === "string" ? encoder.encode(part.value) : part.value)
    push("\r\n")
  }
  push(`--${boundary}--\r\n`)
  return concat(chunks)
}

describe("body known-length edge cases", () => {
  test("empty JSON with content-length 0 clears state and reaches handler", async () => {
    const mw = body()
    const req = new Request("http://localhost/echo", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "0" },
      body: "",
    })
    const state: Record<string, any> = {}
    const { res, calls } = await invoke(mw, req, state)
    expect(res.status).toBe(200)
    expect(calls).toBe(1)
    expect(state.body).toBeUndefined()
  })

  test("invalid UTF-8 with a mismatched length is rejected while literal replacement is accepted", async () => {
    const mw = body()
    const invalidReq = requestWithBytes(
      "/echo",
      { "content-type": "application/json", "content-length": "1" },
      new Uint8Array([0xff]),
    )
    const invalid = await invoke(mw, invalidReq)
    expect(invalid.res.status).toBe(400)
    expect(invalid.calls).toBe(0)

    const textMw = body()
    const replacementReq = requestWithBytes(
      "/echo",
      { "content-type": "text/plain", "content-length": "3" },
      encoder.encode("\uFFFD"),
    )
    const state: Record<string, any> = {}
    const accepted = await invoke(textMw, replacementReq, state)
    expect(accepted.res.status).toBe(200)
    expect(state.body).toBe("\uFFFD")
  })
})

describe("body raw and verify", () => {
  test("raw: true retains byte-exact bytes while parsing JSON", async () => {
    const text = '{ "b": 1,\n  "a": [2, 3] }'
    const raw = bytes(text)
    const app = createApp<any>()
      .use(body({ raw: true }))
      .post("/echo", ({ state }) =>
        Response.json({
          body: state.body,
          raw: Array.from(state.rawBody),
          isUint8: state.rawBody instanceof Uint8Array,
        }),
      )
    const res = await app.request(
      requestWithBytes("/echo", { "content-type": "application/json" }, raw),
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as any
    expect(json.body).toEqual({ b: 1, a: [2, 3] })
    expect(json.isUint8).toBe(true)
    expect(json.raw).toEqual(Array.from(raw))
  })

  test("raw: true preserves non-JSON bytes exactly", async () => {
    const raw = new Uint8Array([0, 1, 2, 13, 10, 65, 0xc3, 0xa9])
    const app = createApp<any>()
      .use(body({ raw: true }))
      .post("/echo", ({ state }) =>
        Response.json({
          raw: Array.from(state.rawBody),
          same: state.rawBody.byteLength === raw.byteLength,
        }),
      )
    const res = await app.request(
      requestWithBytes("/echo", { "content-type": "application/octet-stream" }, raw),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ raw: Array.from(raw), same: true })
  })

  test("without raw: true state.rawBody is absent", async () => {
    const app = createApp<any>()
      .use(body())
      .post("/echo", ({ state }) =>
        Response.json({
          hasRaw: Object.hasOwn(state, "rawBody"),
          raw: state.rawBody ?? null,
          body: state.body,
        }),
      )
    const res = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ hasRaw: false, raw: null, body: { ok: true } })
  })

  test("raw: true with no request body sets an empty Uint8Array", async () => {
    const app = createApp<any>()
      .use(body({ raw: true }))
      .post("/echo", ({ state }) =>
        Response.json({
          body: state.body ?? null,
          isUint8: state.rawBody instanceof Uint8Array,
          length: state.rawBody.byteLength,
        }),
      )
    const res = await app.request("/echo", { method: "POST" })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ body: null, isUint8: true, length: 0 })
  })

  test("verify receives exact bytes and runs before parsing", async () => {
    const text = '{"x": 1}'
    const seen: Uint8Array[] = []
    let verifyCalls = 0
    let handlerCalls = 0
    const app = createApp<any>()
      .use(
        body({
          raw: true,
          verify: (raw) => {
            verifyCalls += 1
            seen.push(raw)
            return true
          },
        }),
      )
      .post("/echo", ({ state }) => {
        handlerCalls += 1
        return Response.json(state.body)
      })
    const res = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: text,
    })
    expect(res.status).toBe(200)
    expect(verifyCalls).toBe(1)
    expect(handlerCalls).toBe(1)
    expect(Array.from(seen[0]!)).toEqual(Array.from(bytes(text)))
  })

  test("verify returning false rejects before parse and handler with no partial state", async () => {
    let verifyCalls = 0
    const req = requestWithBytes(
      "/echo",
      { "content-type": "application/json" },
      bytes('{"a":1}'),
    )
    const { res, calls, state } = await invoke(
      body({
        raw: true,
        verify: () => {
          verifyCalls += 1
          return false
        },
      }),
      req,
    )
    expect(res.status).toBe(400)
    expect(verifyCalls).toBe(1)
    expect(calls).toBe(0)
    expect(state.body).toBeUndefined()
    expect(state.rawBody).toBeUndefined()
  })

  test("verify throwing or rejecting produces a controlled 400 with no partial state", async () => {
    for (const verify of [
      () => {
        throw new Error("secret detail")
      },
      async () => {
        throw new Error("async secret detail")
      },
    ]) {
      const req = requestWithBytes(
        "/echo",
        { "content-type": "application/json" },
        bytes('{"a":1}'),
      )
      const { res, calls, state } = await invoke(body({ raw: true, verify }), req)
      expect(res.status).toBe(400)
      expect(await res.text()).not.toContain("secret detail")
      expect(calls).toBe(0)
      expect(state.body).toBeUndefined()
      expect(state.rawBody).toBeUndefined()
    }
  })

  test("HMAC verify accepts valid signatures and rejects tampered/wrong-secret bodies", async () => {
    const secret = "webhook-secret"
    let handlerCalls = 0
    const app = createApp<any>()
      .use(
        body({
          raw: true,
          verify: async (raw, ctx) => {
            const header = ctx.req.headers.get("x-signature")
            if (header === null) return false
            return header === (await hmacHex(secret, raw))
          },
        }),
      )
      .post("/webhook", ({ state }) => {
        handlerCalls += 1
        return Response.json(state.body)
      })

    const payload = '{"event":"paid","amount":10}'
    const signature = await hmacHex(secret, bytes(payload))
    const valid = await app.request("/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature": signature },
      body: payload,
    })
    expect(valid.status).toBe(200)
    expect(handlerCalls).toBe(1)

    const tampered = await app.request("/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature": signature },
      body: '{"event":"paid","amount":11}',
    })
    expect(tampered.status).toBe(400)
    expect(handlerCalls).toBe(1)

    const wrongSecretSignature = await hmacHex("wrong-secret", bytes(payload))
    const wrong = await app.request("/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-signature": wrongSecretSignature,
      },
      body: payload,
    })
    expect(wrong.status).toBe(400)
    expect(handlerCalls).toBe(1)
  })

  test("verify works without raw: true and still leaves rawBody absent", async () => {
    let seenLength = -1
    const app = createApp<any>()
      .use(
        body({
          verify: (raw) => {
            seenLength = raw.byteLength
          },
        }),
      )
      .post("/echo", ({ state }) =>
        Response.json({ body: state.body, hasRaw: Object.hasOwn(state, "rawBody") }),
      )
    const res = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    })
    expect(res.status).toBe(200)
    expect(seenLength).toBe(5)
    expect(await res.json()).toEqual({ body: "hello", hasRaw: false })
  })

  test("oversized raw body is rejected while streaming and exposes no state", async () => {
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
    const req = requestWithStream("/echo", { "content-type": "text/plain" }, stream)
    const { res, calls, state } = await invoke(body({ raw: true, limit: 32 }), req)
    expect(res.status).toBe(413)
    expect(calls).toBe(0)
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(10)
    expect(state.body).toBeUndefined()
    expect(state.rawBody).toBeUndefined()
  })

  test("raw body rejects lying content-length when streamed bytes exceed the limit", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64).fill(121))
        controller.enqueue(new Uint8Array(64).fill(121))
        controller.close()
      },
    })
    const req = requestWithStream(
      "/echo",
      { "content-type": "text/plain", "content-length": "4" },
      stream,
    )
    const { res, calls, state } = await invoke(body({ raw: true, limit: 32 }), req)
    expect(res.status).toBe(413)
    expect(calls).toBe(0)
    expect(state.body).toBeUndefined()
    expect(state.rawBody).toBeUndefined()
  })

  test("validates raw/verify options", () => {
    expect(() => body(null as any)).toThrow(TypeError)
    expect(() => body({ raw: "yes" } as any)).toThrow(TypeError)
    expect(() => body({ verify: 1 } as any)).toThrow(TypeError)
  })
})

describe("body decompression", () => {
  test("decompresses gzip, deflate (zlib and raw), and br bodies", async () => {
    const payload = JSON.stringify({ ok: true, value: "decompressed" })
    const cases: Array<{
      header: string
      format: "gzip" | "deflate" | "deflate-raw" | "brotli"
    }> = [
      { header: "gzip", format: "gzip" },
      { header: "GZIP", format: "gzip" },
      { header: "x-gzip", format: "gzip" },
      { header: "deflate", format: "deflate" },
      { header: "deflate", format: "deflate-raw" },
      { header: "br", format: "brotli" },
    ]
    for (const { header, format } of cases) {
      const app = createApp<any>()
        .use(body())
        .post("/echo", ({ state }) => Response.json(state.body))
      const compressed = await compress(bytes(payload), format)
      const res = await app.request(
        requestWithBytes(
          "/echo",
          {
            "content-type": "application/json",
            "content-encoding": header,
          },
          compressed,
        ),
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, value: "decompressed" })
    }
  })

  test("supports multiple codings in reverse order and identity", async () => {
    const payload = '{"multi":true}'
    const gzipped = await compress(bytes(payload), "gzip")
    const double = await compress(gzipped, "brotli")
    const app = createApp<any>()
      .use(body())
      .post("/echo", ({ state }) => Response.json(state.body))

    const res = await app.request(
      requestWithBytes(
        "/echo",
        {
          "content-type": "application/json",
          "content-encoding": "gzip, br",
        },
        double,
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ multi: true })

    const identity = await app.request(
      requestWithBytes(
        "/echo",
        {
          "content-type": "application/json",
          "content-encoding": "identity",
        },
        bytes(payload),
      ),
    )
    expect(identity.status).toBe(200)
    expect(await identity.json()).toEqual({ multi: true })
  })

  test("unsupported content-encoding returns 415 before reading the body", async () => {
    const stream = streamOf(bytes("whatever"))
    const req = requestWithStream(
      "/echo",
      { "content-type": "text/plain", "content-encoding": "zstd" },
      stream,
    )
    const { res, calls, state } = await invoke(body(), req)
    expect(res.status).toBe(415)
    expect(calls).toBe(0)
    expect(stream.locked).toBe(false)
    expect(state.body).toBeUndefined()
  })

  test("malformed compressed bodies return 400 and no partial state", async () => {
    for (const encoding of ["gzip", "deflate", "br"]) {
      const req = requestWithBytes(
        "/echo",
        { "content-type": "text/plain", "content-encoding": encoding },
        bytes("this is not a compressed stream"),
      )
      const { res, calls, state } = await invoke(body({ raw: true }), req)
      expect(res.status).toBe(400)
      expect(calls).toBe(0)
      expect(state.body).toBeUndefined()
      expect(state.rawBody).toBeUndefined()
    }

    const gzipped = await compress(bytes("hello"), "gzip")
    const truncated = gzipped.slice(0, gzipped.length - 4)
    const req = requestWithBytes(
      "/echo",
      { "content-type": "text/plain", "content-encoding": "gzip" },
      truncated,
    )
    const { res, calls, state } = await invoke(body(), req)
    expect(res.status).toBe(400)
    expect(calls).toBe(0)
    expect(state.body).toBeUndefined()
  })

  test("decompressed size limit rejects zip-bomb expansion with 413", async () => {
    const huge = new Uint8Array(100_000).fill(97)
    const gzipped = await compress(huge, "gzip")
    expect(gzipped.byteLength).toBeLessThan(2048)
    let calls = 0
    const app = createApp<any>()
      .use(body({ limit: 2048 }))
      .post("/echo", () => {
        calls += 1
        return new Response("ok")
      })
    const res = await app.request(
      requestWithBytes(
        "/echo",
        { "content-type": "text/plain", "content-encoding": "gzip" },
        gzipped,
      ),
    )
    expect(res.status).toBe(413)
    expect(calls).toBe(0)
  })

  test("raw body with content-encoding retains exact wire bytes", async () => {
    const payload = '{"compressed":true}'
    const compressed = await compress(bytes(payload), "gzip")
    let verifiedRaw: Uint8Array | undefined
    const app = createApp<any>()
      .use(
        body({
          raw: true,
          verify: (raw) => {
            verifiedRaw = raw
            return true
          },
        }),
      )
      .post("/echo", ({ state }) =>
        Response.json({
          body: state.body,
          raw: Array.from(state.rawBody),
        }),
      )
    const res = await app.request(
      requestWithBytes(
        "/echo",
        { "content-type": "application/json", "content-encoding": "gzip" },
        compressed,
      ),
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as any
    expect(json.body).toEqual({ compressed: true })
    expect(json.raw).toEqual(Array.from(compressed))
    expect(Array.from(verifiedRaw!)).toEqual(Array.from(compressed))
  })

  test("compressed stream with lying content-length over limit returns 413", async () => {
    const huge = new Uint8Array(100_000).fill(98)
    const gzipped = await compress(huge, "gzip")
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(gzipped)
        controller.close()
      },
    })
    const req = requestWithStream(
      "/echo",
      {
        "content-type": "text/plain",
        "content-encoding": "gzip",
        "content-length": "1",
      },
      stream,
    )
    const { res, calls } = await invoke(body({ limit: 1024 }), req)
    expect(res.status).toBe(413)
    expect(calls).toBe(0)
  })
})

describe("body multipart", () => {
  test("boundary-like bytes inside a part body are not treated as delimiters", async () => {
    const boundary = "BOUND"
    const raw = `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--${boundary}Xnotdelim\r\n--${boundary}--\r\n`
    const app = createApp<any>()
      .use(body())
      .post("/", ({ state }) => Response.json(state.body.fields))
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: raw,
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ note: `hello\r\n--${boundary}Xnotdelim` })
  })

  test("parses fields and files with metadata and byte-exact contents", async () => {
    const fileBytes = new Uint8Array([0, 1, 2, 255, 13, 10, 65])
    const multipart = buildMultipart([
      { name: "title", value: "hello" },
      {
        name: "avatar",
        value: fileBytes,
        filename: "a.bin",
        contentType: "application/octet-stream",
      },
    ])
    const app = createApp<any>()
      .use(body())
      .post("/upload", async ({ state }) => {
        const file = state.body.files.avatar as MultipartFile
        return Response.json({
          fields: state.body.fields,
          title: state.body.title,
          directSame: state.body.avatar === file,
          isFile: file instanceof File,
          name: file.name,
          filename: file.filename,
          originalname: file.originalname,
          type: file.type,
          contentType: file.contentType,
          mimetype: file.mimetype,
          size: file.size,
          data: Array.from(file.data),
          buffer: Array.from(file.buffer),
          bytesMethod: Array.from(await file.bytes()),
          arrayBuffer: Array.from(new Uint8Array(await file.arrayBuffer())),
        })
      })
    const res = await app.request(
      requestWithBytes(
        "/upload",
        { "content-type": "multipart/form-data; boundary=----mushikiBoundary" },
        multipart,
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      fields: { title: "hello" },
      title: "hello",
      directSame: true,
      isFile: true,
      name: "a.bin",
      filename: "a.bin",
      originalname: "a.bin",
      type: "application/octet-stream",
      contentType: "application/octet-stream",
      mimetype: "application/octet-stream",
      size: fileBytes.byteLength,
      data: Array.from(fileBytes),
      buffer: Array.from(fileBytes),
      bytesMethod: Array.from(fileBytes),
      arrayBuffer: Array.from(fileBytes),
    })
  })

  test("supports repeated fields/files, quoted boundary, escaped filename, filename*, and charset", async () => {
    const boundary = "a;b"
    const utf16 = new Uint8Array([0x68, 0x00, 0x69, 0x00])
    const raw = concat([
      bytes(`--${boundary}\r\nContent-Disposition: form-data; name="tag"\r\n\r\none\r\n`),
      bytes(`--${boundary}\r\nContent-Disposition: form-data; name="tag"\r\n\r\ntwo\r\n`),
      bytes(
        `--${boundary}\r\nContent-Disposition: form-data; name="f"; filename="a\\"b.txt"\r\nContent-Type: text/plain\r\n\r\nA\r\n`,
      ),
      bytes(
        `--${boundary}\r\nContent-Disposition: form-data; name="f"; filename="c.txt"\r\n\r\nB\r\n`,
      ),
      bytes(
        `--${boundary}\r\nContent-Disposition: form-data; name="star"; filename*=UTF-8''caf%C3%A9.txt\r\n\r\nC\r\n`,
      ),
      bytes(
        `--${boundary}\r\nContent-Disposition: form-data; name="u16"\r\nContent-Type: text/plain; charset=utf-16le\r\n\r\n`,
      ),
      utf16,
      bytes("\r\n"),
      bytes(`--${boundary}--\r\n`),
    ])
    const app = createApp<any>()
      .use(body())
      .post("/upload", ({ state }) => {
        const files = state.body.files.f as MultipartFile[]
        return Response.json({
          tags: state.body.fields.tag,
          filenames: files.map((file) => file.filename),
          fileData: files.map((file) => Array.from(file.data)),
          starName: (state.body.files.star as MultipartFile).filename,
          u16: state.body.fields.u16,
        })
      })
    const res = await app.request(
      requestWithBytes(
        "/upload",
        { "content-type": `multipart/form-data; boundary="${boundary}"` },
        raw,
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      tags: ["one", "two"],
      filenames: ['a"b.txt', "c.txt"],
      fileData: [[65], [66]],
      starName: "café.txt",
      u16: "hi",
    })
  })

  test("handles empty multipart, empty fields, empty filenames, and mixed field/file names", async () => {
    const app = createApp<any>()
      .use(body())
      .post("/upload", ({ state }) =>
        Response.json({
          fields: state.body.fields,
          files: Object.fromEntries(
            Object.entries(state.body.files).map(([key, value]) => {
              const file = value as MultipartFile
              return [key, { filename: file.filename, size: file.size }]
            }),
          ),
          mixed: state.body?.mixed
            ? (state.body.mixed as any[]).map((value) =>
                typeof value === "string" ? value : value.filename,
              )
            : null,
        }),
      )

    const empty = await app.request(
      requestWithBytes(
        "/upload",
        { "content-type": "multipart/form-data; boundary=b" },
        bytes("--b--\r\n"),
      ),
    )
    expect(empty.status).toBe(200)
    expect(await empty.json()).toEqual({ fields: {}, files: {}, mixed: null })

    const multipart = buildMultipart(
      [
        { name: "empty", value: "" },
        { name: "upload", value: "", filename: "" },
        { name: "mixed", value: "field" },
        { name: "mixed", value: "file-data", filename: "m.txt" },
      ],
      "b",
    )
    const res = await app.request(
      requestWithBytes(
        "/upload",
        { "content-type": "multipart/form-data; boundary=b" },
        multipart,
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      fields: { empty: "", mixed: "field" },
      files: { upload: { filename: "", size: 0 }, mixed: { filename: "m.txt", size: 9 } },
      mixed: ["field", "m.txt"],
    })
  })

  test("keeps __proto__ field/file names as safe own properties", async () => {
    const multipart = buildMultipart(
      [
        { name: "__proto__", value: "polluted" },
        { name: "__proto__", value: "data", filename: "p.txt" },
      ],
      "b",
    )
    const app = createApp<any>()
      .use(body())
      .post("/upload", ({ state }) => {
        const body = state.body
        return Response.json({
          hasField: Object.hasOwn(body.fields, "__proto__"),
          field: body.fields["__proto__"],
          hasFile: Object.hasOwn(body.files, "__proto__"),
          file: (body.files["__proto__"] as MultipartFile).filename,
          protoOk:
            Object.getPrototypeOf(body) === Object.prototype &&
            Object.getPrototypeOf(body.fields) === Object.prototype &&
            Object.getPrototypeOf(body.files) === Object.prototype,
          polluted: ({} as any).polluted ?? null,
        })
      })
    const res = await app.request(
      requestWithBytes(
        "/upload",
        { "content-type": "multipart/form-data; boundary=b" },
        multipart,
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      hasField: true,
      field: "polluted",
      hasFile: true,
      file: "p.txt",
      protoOk: true,
      polluted: null,
    })
  })

  test("multipart body exactly at the limit is accepted; limit+1 is 413 before handler", async () => {
    const multipart = buildMultipart(
      [
        { name: "name", value: "alice" },
        { name: "file", value: "0123456789", filename: "a.txt" },
      ],
      "b",
    )
    const contentType = "multipart/form-data; boundary=b"
    for (const limit of [multipart.byteLength, multipart.byteLength - 1]) {
      let calls = 0
      const app = createApp<any>()
        .use(body({ limit }))
        .post("/upload", ({ state }) => {
          calls += 1
          return Response.json({
            name: state.body.fields.name,
            size: (state.body.files.file as MultipartFile).size,
          })
        })
      const res = await app.request(
        requestWithBytes("/upload", { "content-type": contentType }, multipart),
      )
      if (limit === multipart.byteLength) {
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ name: "alice", size: 10 })
        expect(calls).toBe(1)
      } else {
        expect(res.status).toBe(413)
        expect(calls).toBe(0)
      }
    }
  })

  test("chunked multipart over limit is cancelled early with 413 and no partial file", async () => {
    const prefix = bytes(
      '--b\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n\r\n',
    )
    let pulls = 0
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(prefix)
      },
      pull(controller) {
        pulls += 1
        if (pulls > 100) controller.close()
        else controller.enqueue(new Uint8Array(16).fill(120))
      },
      cancel() {
        cancelled = true
      },
    })
    const req = requestWithStream(
      "/upload",
      { "content-type": "multipart/form-data; boundary=b" },
      stream,
    )
    const { res, calls, state } = await invoke(body({ raw: true, limit: 128 }), req)
    expect(res.status).toBe(413)
    expect(calls).toBe(0)
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(10)
    expect(state.body).toBeUndefined()
    expect(state.rawBody).toBeUndefined()
  })

  test("multipart declared content-length over limit is rejected without consuming the stream", async () => {
    const stream = streamOf(bytes("--b--\r\n"))
    const req = requestWithStream(
      "/upload",
      {
        "content-type": "multipart/form-data; boundary=b",
        "content-length": "1000",
      },
      stream,
    )
    const { res, calls } = await invoke(body({ limit: 10 }), req)
    expect(res.status).toBe(413)
    expect(calls).toBe(0)
    expect(stream.locked).toBe(false)
  })

  test("malformed multipart returns a controlled 400 with no partial state", async () => {
    const contentType = "multipart/form-data; boundary=b"
    const validPart = bytes(
      '--b\r\nContent-Disposition: form-data; name="title"\r\n\r\nhello\r\n',
    )
    const cases: Array<{ headers: Record<string, string>; body: Uint8Array }> = [
      { headers: { "content-type": "multipart/form-data" }, body: bytes("--b--\r\n") },
      {
        headers: { "content-type": `multipart/form-data; boundary=${"b".repeat(71)}` },
        body: bytes("--b--\r\n"),
      },
      { headers: { "content-type": contentType }, body: bytes("junk") },
      { headers: { "content-type": contentType }, body: bytes("--b\r\n") },
      { headers: { "content-type": contentType }, body: validPart },
      {
        headers: { "content-type": contentType },
        body: concat([
          bytes("--b\r\nContent-Disposition form-data; name=x\r\n\r\nv\r\n--b--\r\n"),
        ]),
      },
      {
        headers: { "content-type": contentType },
        body: concat([
          bytes('--b\r\nContent-Type: text/plain\r\n\r\nv\r\n--b--\r\n'),
        ]),
      },
      {
        headers: { "content-type": contentType },
        body: concat([
          bytes('--b\r\nContent-Disposition: form-data; filename="a.txt"\r\n\r\nv\r\n--b--\r\n'),
        ]),
      },
      {
        headers: { "content-type": contentType },
        body: concat([
          bytes('--b\r\nContent-Disposition: attachment; name="a"\r\n\r\nv\r\n--b--\r\n'),
        ]),
      },
      {
        headers: { "content-type": contentType },
        body: concat([
          bytes('--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n'),
          new Uint8Array([0xff]),
          bytes("\r\n--b--\r\n"),
        ]),
      },
      {
        headers: { "content-type": contentType },
        body: concat([
          bytes('--b\r\nContent-Disposition: form-data; name="a"\r\n\r\nv\r\n--bX'),
        ]),
      },
      {
        headers: { "content-type": contentType },
        body: concat([
          bytes('--b\r\nContent-Disposition: form-data; name="a"\r\n'),
          new Uint8Array([0xff]),
          bytes("\r\n\r\nv\r\n--b--\r\n"),
        ]),
      },
    ]

    for (const testCase of cases) {
      const req = requestWithBytes("/upload", testCase.headers, testCase.body)
      const { res, calls, state } = await invoke(body({ raw: true }), req)
      expect(res.status).toBe(400)
      expect(calls).toBe(0)
      expect(state.body).toBeUndefined()
      expect(state.rawBody).toBeUndefined()
    }
  })

  test("malformed multipart does not leak partial state into a later request", async () => {
    const app = createApp<any>()
      .use(body())
      .post("/upload", ({ state }) => Response.json(state.body.fields))
    const malformed = await app.request(
      requestWithBytes(
        "/upload",
        { "content-type": "multipart/form-data; boundary=b" },
        bytes(
          '--b\r\nContent-Disposition: form-data; name="title"\r\n\r\nhello\r\n--b',
        ),
      ),
    )
    expect(malformed.status).toBe(400)
    const valid = await app.request(
      requestWithBytes(
        "/upload",
        { "content-type": "multipart/form-data; boundary=b" },
        buildMultipart([{ name: "title", value: "ok" }], "b"),
      ),
    )
    expect(valid.status).toBe(200)
    expect(await valid.json()).toEqual({ title: "ok" })
  })

  test("raw: true retains the exact multipart wire bytes", async () => {
    const multipart = buildMultipart(
      [
        { name: "title", value: "raw" },
        { name: "file", value: "bytes", filename: "a.txt" },
      ],
      "b",
    )
    const app = createApp<any>()
      .use(body({ raw: true }))
      .post("/upload", ({ state }) =>
        Response.json({
          title: state.body.fields.title,
          raw: Array.from(state.rawBody),
        }),
      )
    const res = await app.request(
      requestWithBytes(
        "/upload",
        { "content-type": "multipart/form-data; boundary=b" },
        multipart,
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      title: "raw",
      raw: Array.from(multipart),
    })
  })

  test("scoped auth rejects unauthenticated uploads before body parsing and accepts valid auth", async () => {
    const auth: Middleware = (ctx, next) =>
      ctx.req.headers.get("authorization") === "Bearer ok"
        ? next(ctx)
        : new Response("Unauthorized", { status: 401 })
    let handlerCalls = 0
    const app = createApp<any>()
      .use(auth)
      .use(body({ limit: 1024 }))
      .post("/upload", ({ state }) => {
        handlerCalls += 1
        return Response.json(state.body.fields)
      })

    const multipart = buildMultipart([{ name: "title", value: "secret" }], "b")
    const unauthReq = requestWithBytes(
      "/upload",
      { "content-type": "multipart/form-data; boundary=b" },
      multipart,
    )
    const unauth = await app.request(unauthReq)
    expect(unauth.status).toBe(401)
    expect(unauthReq.bodyUsed).toBe(false)
    expect(handlerCalls).toBe(0)

    const authRes = await app.request(
      requestWithBytes(
        "/upload",
        {
          "content-type": "multipart/form-data; boundary=b",
          authorization: "Bearer ok",
        },
        multipart,
      ),
    )
    expect(authRes.status).toBe(200)
    expect(await authRes.json()).toEqual({ title: "secret" })
    expect(handlerCalls).toBe(1)
  })

  test("routes not using body() can still read req.formData directly", async () => {
    const app = createApp<any>().post("/direct", async ({ req }) => {
      const form = await req.formData()
      return Response.json({
        title: form.get("title"),
        filename: (form.get("file") as File).name,
      })
    })
    const res = await app.request(
      requestWithBytes(
        "/direct",
        { "content-type": "multipart/form-data; boundary=b" },
        buildMultipart(
          [
            { name: "title", value: "direct" },
            { name: "file", value: "x", filename: "d.txt" },
          ],
          "b",
        ),
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ title: "direct", filename: "d.txt" })
  })

  test("middleware state typing and order work with body({ raw: true })", async () => {
    const app = createApp<{ tag: string }>({ tag: "base" })
      .use((ctx, next) => {
        ctx.state.tag = "wrapped"
        return next(ctx)
      })
      .use(body({ raw: true }))
      .post("/upload", ({ state }) => {
        const raw: Uint8Array = state.rawBody
        return Response.json({
          tag: state.tag,
          rawLength: raw.byteLength,
          title: (state.body as any).fields.title,
        })
      })
    const multipart = buildMultipart([{ name: "title", value: "typed" }], "b")
    const res = await app.request(
      requestWithBytes(
        "/upload",
        { "content-type": "multipart/form-data; boundary=b" },
        multipart,
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      tag: "wrapped",
      rawLength: multipart.byteLength,
      title: "typed",
    })
  })
})
