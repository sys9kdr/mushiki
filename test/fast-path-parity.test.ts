// Parity between `body()`'s synchronous `Bun.peek` fast paths (known
// Content-Length) and the asynchronous streaming path (chunked, no length):
// generated JSON/text/urlencoded payloads, limits, raw/verify, compressed
// bodies, request-scoped cache reuse, and error cases must agree.
import { describe, expect, test } from "bun:test"
import { createApp, type BodyParserOptions } from "../index.ts"
import { body } from "../middleware/body.ts"
import { mulberry32 } from "./helpers.ts"

const ENCODER = new TextEncoder()

type Mode = "sync" | "async"

function makeRequest(
  mode: Mode,
  contentType: string | undefined,
  payload: string | Uint8Array,
  headers: Record<string, string> = {},
  chunkSize = 3,
): Request {
  const bytes = typeof payload === "string" ? ENCODER.encode(payload) : payload
  const h = new Headers(headers)
  if (contentType !== undefined) h.set("content-type", contentType)
  if (mode === "sync") {
    if (!h.has("content-length")) h.set("content-length", String(bytes.byteLength))
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
    return new Request("http://localhost/echo", {
      method: "POST",
      headers: h,
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
  }
  h.delete("content-length")
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.slice(i, i + chunkSize))
      }
      controller.close()
    },
  })
  return new Request("http://localhost/echo", {
    method: "POST",
    headers: h,
    body: stream,
    duplex: "half",
  } as RequestInit & { duplex: "half" })
}

type BodyRun = {
  response: Response
  sync: boolean
  state: Record<string, any>
  nextCalls: number
}

async function runBody(
  mode: Mode,
  options: BodyParserOptions,
  contentType: string | undefined,
  payload: string | Uint8Array,
  headers: Record<string, string> = {},
  chunkSize = 3,
): Promise<BodyRun> {
  const req = makeRequest(mode, contentType, payload, headers, chunkSize)
  const state: Record<string, any> = {}
  let nextCalls = 0
  const ctx: any = { req, params: {}, state }
  const result = body(options)(ctx, () => {
    nextCalls++
    return Response.json({
      hasBody: state.body !== undefined,
      body: state.body,
      raw: state.rawBody ? Array.from(state.rawBody) : null,
    })
  })
  const sync = result instanceof Response
  const response = sync ? result : await result
  return { response, sync, state, nextCalls }
}

async function runApp(mode: Mode, middlewares: BodyParserOptions[], contentType: string, payload: string | Uint8Array, headers: Record<string, string> = {}): Promise<{ status: number; text: string; hits: number }> {
  let hits = 0
  const app = createApp()
  for (const options of middlewares) app.use(body(options))
  app.post("/echo", ({ state }) => {
    hits++
    return Response.json({
      hasBody: (state as any).body !== undefined,
      body: (state as any).body,
      raw: (state as any).rawBody ? Array.from((state as any).rawBody) : null,
    })
  })
  const req = makeRequest(mode, contentType, payload, headers)
  const res = await app.request(req)
  return { status: res.status, text: await res.text(), hits }
}

type Rng = () => number
const int = (rng: Rng, min: number, max: number) =>
  min + Math.floor(rng() * (max - min + 1))
const pick = <T,>(rng: Rng, items: readonly T[]): T =>
  items[Math.floor(rng() * items.length)]!
const str = (rng: Rng, alphabet: string, min: number, max: number) =>
  Array.from({ length: int(rng, min, max) }, () => pick(rng, [...alphabet])).join("")

function genJson(rng: Rng, depth = 0): unknown {
  const kind = int(rng, 0, depth > 1 ? 4 : 6)
  switch (kind) {
    case 0:
      return int(rng, -1000, 1000)
    case 1:
      return str(rng, "abc XYZ019é\n\t\"\\", 0, 12)
    case 2:
      return rng() < 0.5
    case 3:
      return null
    case 4:
      return Math.round(rng() * 1000) / 8
    case 5:
      return Array.from({ length: int(rng, 0, 4) }, () => genJson(rng, depth + 1))
    default: {
      const out: Record<string, unknown> = {}
      for (let i = 0; i < int(rng, 0, 4); i++) {
        out[str(rng, "abcdefghijklmnopqrstuvwxyz0123456789_", 1, 8)] = genJson(
          rng,
          depth + 1,
        )
      }
      return out
    }
  }
}

function genForm(rng: Rng): string {
  const keys = ["a", "b", "x y", "__proto__", "toString", "hasOwnProperty", "é", "a+b", "k"]
  const values = ["1", "two", "a b", "é", "__proto__", "x+y", "z%20", ""]
  const pairs: string[] = []
  for (let i = 0; i < int(rng, 1, 6); i++) {
    pairs.push(
      `${encodeURIComponent(pick(rng, keys))}=${encodeURIComponent(pick(rng, values))}`,
    )
  }
  return pairs.join("&")
}

describe("body sync fast path vs streaming parity", () => {
  test("generated JSON, text, and urlencoded payloads agree", async () => {
    const rng = mulberry32(0xfa57b0d1)
    for (let i = 0; i < 24; i++) {
      const kind = i % 3
      let contentType: string
      let payloadText: string
      let expected: unknown
      if (kind === 0) {
        expected = genJson(rng)
        payloadText = JSON.stringify(expected)
        contentType = rng() < 0.5 ? "application/json" : "application/vnd.test+json"
      } else if (kind === 1) {
        payloadText = str(rng, "abc XYZ019é\n\t\"\\", 0, 40)
        expected = payloadText
        contentType = rng() < 0.5 ? "text/plain" : "text/plain; charset=utf-8"
      } else {
        payloadText = genForm(rng)
        expected = undefined
        contentType = "application/x-www-form-urlencoded"
      }
      const chunkSize = int(rng, 1, 5)
      const syncRun = await runBody("sync", {}, contentType, payloadText, {}, chunkSize)
      expect(syncRun.sync).toBe(true)
      expect(syncRun.nextCalls).toBe(1)
      expect(syncRun.response.status).toBe(200)
      const asyncRun = await runBody("async", {}, contentType, payloadText, {}, chunkSize)
      expect(asyncRun.sync).toBe(false)
      expect(asyncRun.nextCalls).toBe(1)
      expect(asyncRun.response.status).toBe(200)
      const syncText = await syncRun.response.text()
      expect(await asyncRun.response.text()).toBe(syncText)
      const parsed = JSON.parse(syncText) as { hasBody: boolean; body: unknown }
      expect(parsed.hasBody).toBe(true)
      if (kind === 0) expect(parsed.body).toEqual(expected)
      else if (kind === 1) expect(parsed.body).toBe(expected)
      else {
        expect(typeof parsed.body).toBe("object")
        expect(Object.getPrototypeOf(parsed.body)).toBe(Object.prototype)
      }
    }
  })

  test("urlencoded __proto__ and duplicate keys agree on both paths", async () => {
    const payload = "__proto__=polluted&x=1&x=2&toString=plain&toString=again"
    const syncRun = await runBody("sync", {}, "application/x-www-form-urlencoded", payload)
    const asyncRun = await runBody("async", {}, "application/x-www-form-urlencoded", payload)
    const syncText = await syncRun.response.text()
    expect(await asyncRun.response.text()).toBe(syncText)
    const parsed = JSON.parse(syncText) as {
      body: Record<string, unknown> & { __proto__?: unknown }
    }
    expect(Object.hasOwn(parsed.body, "__proto__")).toBe(true)
    expect(parsed.body["__proto__"]).toBe("polluted")
    expect(Object.getPrototypeOf(parsed.body)).toBe(Object.prototype)
    expect(parsed.body.x).toEqual(["1", "2"])
    const toStringValue: unknown = parsed.body["toString"]
    expect(toStringValue).toEqual(["plain", "again"])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  test("limits and lying Content-Length behave identically", async () => {
    const rng = mulberry32(0x11a17)
    for (let i = 0; i < 12; i++) {
      const limit = int(rng, 4, 40)
      const size = pick(rng, [Math.max(0, limit - 1), limit, limit + 1])
      const payload = "x".repeat(size)
      const syncRun = await runBody("sync", { limit }, "text/plain", payload)
      const asyncRun = await runBody(
        "async",
        { limit },
        "text/plain",
        payload,
        {},
        int(rng, 1, 7),
      )
      const expectedStatus = size <= limit ? 200 : 413
      expect(syncRun.response.status).toBe(expectedStatus)
      expect(asyncRun.response.status).toBe(expectedStatus)
      expect(syncRun.nextCalls).toBe(expectedStatus === 200 ? 1 : 0)
      expect(asyncRun.nextCalls).toBe(expectedStatus === 200 ? 1 : 0)
      expect(await asyncRun.response.text()).toBe(await syncRun.response.text())
    }

    // A shorter declared Content-Length still enforces the actual text length
    // on the sync fast path and the streamed bytes on the async path.
    const lying = await runBody(
      "sync",
      { limit: 5 },
      "text/plain",
      "abcdefghij",
      { "content-length": "1" },
    )
    expect(lying.response.status).toBe(413)
    expect(lying.nextCalls).toBe(0)
    const lyingAsync = await runBody("async", { limit: 5 }, "text/plain", "abcdefghij")
    expect(lyingAsync.response.status).toBe(413)
    expect(lyingAsync.nextCalls).toBe(0)

    // Multibyte payloads enforce byte length at the boundary.
    const multibyte = "é".repeat(4) // 8 bytes, 4 UTF-16 units
    const mbSync = await runBody("sync", { limit: 4 }, "text/plain", multibyte)
    const mbAsync = await runBody("async", { limit: 4 }, "text/plain", multibyte)
    expect(mbSync.response.status).toBe(413)
    expect(mbAsync.response.status).toBe(413)
    const mbSyncOk = await runBody("sync", { limit: 8 }, "text/plain", multibyte)
    const mbAsyncOk = await runBody("async", { limit: 8 }, "text/plain", multibyte)
    expect(mbSyncOk.response.status).toBe(200)
    expect(mbAsyncOk.response.status).toBe(200)

    // A lying small Content-Length must not bypass multibyte UTF-8 byte limits.
    const lyingMultibyte = "ééé" // 6 bytes, 3 UTF-16 code units
    for (const [limit, expectedStatus] of [
      [5, 413],
      [6, 200],
      [7, 200],
    ] as const) {
      const syncLying = await runBody(
        "sync",
        { limit },
        "text/plain",
        lyingMultibyte,
        { "content-length": "4" },
      )
      const asyncLying = await runBody("async", { limit }, "text/plain", lyingMultibyte)
      expect(syncLying.response.status).toBe(expectedStatus)
      expect(asyncLying.response.status).toBe(expectedStatus)
      expect(syncLying.nextCalls).toBe(expectedStatus === 200 ? 1 : 0)
      expect(asyncLying.nextCalls).toBe(expectedStatus === 200 ? 1 : 0)
      expect(await asyncLying.response.text()).toBe(await syncLying.response.text())
    }

    // Cache reuse re-enforces the decoded UTF-8 byte size, not UTF-16 units.
    for (const mode of ["sync", "async"] as const) {
      const reused = await runApp(
        mode,
        [{ limit: 6 }, { limit: 5 }],
        "text/plain",
        lyingMultibyte,
        { "content-length": "4" },
      )
      expect(reused.status).toBe(413)
      expect(reused.hits).toBe(0)
      const accepted = await runApp(
        mode,
        [{ limit: 6 }, { limit: 6 }],
        "text/plain",
        lyingMultibyte,
        { "content-length": "4" },
      )
      expect(accepted.status).toBe(200)
      expect(accepted.hits).toBe(1)
    }
  })

  test("raw and verify results agree across sync and streaming paths", async () => {
    const payloads: Array<{ contentType: string; text: string; expected: unknown }> = [
      { contentType: "application/json", text: '{"ok":true}', expected: { ok: true } },
      {
        contentType: "text/plain",
        text: "hello é\nworld",
        expected: "hello é\nworld",
      },
      {
        contentType: "application/x-www-form-urlencoded",
        text: "a=1&b=two",
        expected: { a: "1", b: "two" },
      },
    ]
    for (const item of payloads) {
      const bytes = ENCODER.encode(item.text)
      const syncRaw = await runBody(
        "sync",
        { raw: true },
        item.contentType,
        item.text,
      )
      expect(syncRaw.sync).toBe(true)
      const asyncRaw = await runBody(
        "async",
        { raw: true },
        item.contentType,
        item.text,
        {},
        2,
      )
      expect(asyncRaw.response.status).toBe(200)
      const syncRawText = await syncRaw.response.text()
      expect(await asyncRaw.response.text()).toBe(syncRawText)
      const parsed = JSON.parse(syncRawText) as {
        body: unknown
        raw: number[]
      }
      expect(parsed.body).toEqual(item.expected)
      expect(parsed.raw).toEqual(Array.from(bytes))
    }

    const verifyCases: Array<{
      name: string
      make: (seen: Uint8Array[]) => BodyParserOptions["verify"]
      expectedStatus: number
    }> = [
      { name: "void", make: (seen) => (raw) => void seen.push(raw), expectedStatus: 200 },
      { name: "true", make: (seen) => (raw) => (seen.push(raw), true), expectedStatus: 200 },
      { name: "false", make: (seen) => (raw) => (seen.push(raw), false), expectedStatus: 400 },
      {
        name: "throw",
        make: (seen) => (raw) => {
          seen.push(raw)
          throw new Error("verify failed")
        },
        expectedStatus: 400,
      },
      {
        name: "asyncTrue",
        make: (seen) => async (raw) => {
          seen.push(raw)
          await Promise.resolve()
          return true
        },
        expectedStatus: 200,
      },
      {
        name: "asyncFalse",
        make: (seen) => async (raw) => {
          seen.push(raw)
          return false
        },
        expectedStatus: 400,
      },
      {
        name: "asyncReject",
        make: (seen) => async (raw) => {
          seen.push(raw)
          throw new Error("async verify failed")
        },
        expectedStatus: 400,
      },
    ]
    const bodyText = '{"verified":true}'
    const wire = ENCODER.encode(bodyText)
    for (const verifyCase of verifyCases) {
      const syncSeen: Uint8Array[] = []
      const asyncSeen: Uint8Array[] = []
      const syncRun = await runBody(
        "sync",
        { raw: true, verify: verifyCase.make(syncSeen) },
        "application/json",
        bodyText,
      )
      const asyncRun = await runBody(
        "async",
        { raw: true, verify: verifyCase.make(asyncSeen) },
        "application/json",
        bodyText,
      )
      expect(syncRun.response.status).toBe(verifyCase.expectedStatus)
      expect(asyncRun.response.status).toBe(verifyCase.expectedStatus)
      expect(syncRun.nextCalls).toBe(verifyCase.expectedStatus === 200 ? 1 : 0)
      expect(asyncRun.nextCalls).toBe(verifyCase.expectedStatus === 200 ? 1 : 0)
      expect(syncSeen).toHaveLength(1)
      expect(asyncSeen).toHaveLength(1)
      expect(Array.from(syncSeen[0]!)).toEqual(Array.from(wire))
      expect(Array.from(asyncSeen[0]!)).toEqual(Array.from(wire))
      expect(await asyncRun.response.text()).toBe(await syncRun.response.text())
    }
  })

  test("compressed bodies, decompressed limits, and cache reuse agree", async () => {
    const longText = "a".repeat(1000)
    const bytes = ENCODER.encode(longText)
    const codings: Array<["gzip" | "deflate", Uint8Array]> = [
      ["gzip", Bun.gzipSync(bytes)],
      ["deflate", Bun.deflateSync(bytes)],
    ]
    for (const [coding, wire] of codings) {
      const syncRun = await runBody(
        "sync",
        {},
        "text/plain",
        wire,
        { "content-encoding": coding },
      )
      const asyncRun = await runBody(
        "async",
        {},
        "text/plain",
        wire,
        { "content-encoding": coding },
        4,
      )
      expect(syncRun.response.status).toBe(200)
      expect(asyncRun.response.status).toBe(200)
      const syncText = await syncRun.response.text()
      expect(await asyncRun.response.text()).toBe(syncText)
      expect((JSON.parse(syncText) as { body: string }).body).toBe(longText)

      // Decompressed size, not compressed wire size, is enforced by the limit.
      const limit = wire.byteLength + 5
      expect(limit).toBeLessThan(bytes.byteLength)
      const limitedSync = await runBody(
        "sync",
        { limit },
        "text/plain",
        wire,
        { "content-encoding": coding },
      )
      const limitedAsync = await runBody(
        "async",
        { limit },
        "text/plain",
        wire,
        { "content-encoding": coding },
      )
      expect(limitedSync.response.status).toBe(413)
      expect(limitedAsync.response.status).toBe(413)
      expect(limitedSync.nextCalls).toBe(0)
      expect(limitedAsync.nextCalls).toBe(0)
    }

    const gzip = Bun.gzipSync(bytes)
    const seenSync: Uint8Array[] = []
    const seenAsync: Uint8Array[] = []
    const rawSync = await runBody(
      "sync",
      { raw: true, verify: (raw) => void seenSync.push(raw) },
      "text/plain",
      gzip,
      { "content-encoding": "gzip" },
    )
    const rawAsync = await runBody(
      "async",
      { raw: true, verify: (raw) => void seenAsync.push(raw) },
      "text/plain",
      gzip,
      { "content-encoding": "gzip" },
    )
    expect(rawSync.response.status).toBe(200)
    expect(rawAsync.response.status).toBe(200)
    expect((JSON.parse(await rawSync.response.text()) as { raw: number[] }).raw).toEqual(
      Array.from(gzip),
    )
    expect((JSON.parse(await rawAsync.response.text()) as { raw: number[] }).raw).toEqual(
      Array.from(gzip),
    )
    expect(Array.from(seenSync[0]!)).toEqual(Array.from(gzip))
    expect(Array.from(seenAsync[0]!)).toEqual(Array.from(gzip))

    // Cache reuse must re-enforce the decompressed size from the cache even
    // when the compressed wire bytes fit under the second middleware's limit.
    const smallLimit = gzip.byteLength + 1
    expect(smallLimit).toBeLessThan(bytes.byteLength)
    for (const mode of ["sync", "async"] as const) {
      const reused = await runApp(
        mode,
        [{ limit: 10_000 }, { limit: smallLimit }],
        "text/plain",
        gzip,
        { "content-encoding": "gzip" },
      )
      expect(reused.status).toBe(413)
      expect(reused.hits).toBe(0)
    }

    // Cached raw/verify reuse agrees for sync and streaming requests too.
    for (const mode of ["sync", "async"] as const) {
      const rejected = await runApp(
        mode,
        [{ limit: 10_000 }, { raw: true, verify: () => false }],
        "text/plain",
        gzip,
        { "content-encoding": "gzip" },
      )
      expect(rejected.status).toBe(400)
      expect(rejected.hits).toBe(0)

      const accepted = await runApp(
        mode,
        [
          { limit: 10_000 },
          {
            raw: true,
            verify: (raw) => raw.byteLength === gzip.byteLength,
          },
        ],
        "text/plain",
        gzip,
        { "content-encoding": "gzip" },
      )
      expect(accepted.status).toBe(200)
      expect(accepted.hits).toBe(1)
      const parsed = JSON.parse(accepted.text) as { body: string; raw: number[] }
      expect(parsed.body).toBe(longText)
      expect(parsed.raw).toEqual(Array.from(gzip))
    }
  })

  test("error cases and rejected peek promises agree", async () => {
    const cases: Array<{
      name: string
      contentType: string | undefined
      payload: string | Uint8Array
      headers?: Record<string, string>
      expectedStatus: number
      expectedBody?: string
    }> = [
      {
        name: "malformed JSON",
        contentType: "application/json",
        payload: "{bad",
        expectedStatus: 400,
      },
      {
        name: "invalid UTF-8 JSON",
        contentType: "application/json",
        payload: new Uint8Array([0xff]),
        expectedStatus: 400,
      },
      {
        name: "invalid UTF-8 text",
        contentType: "text/plain",
        payload: new Uint8Array([0xff]),
        expectedStatus: 400,
      },
      {
        name: "literal replacement text",
        contentType: "text/plain",
        payload: ENCODER.encode("\uFFFD"),
        expectedStatus: 200,
      },
      {
        name: "unsupported encoding",
        contentType: "text/plain",
        payload: "abc",
        headers: { "content-encoding": "zstd" },
        expectedStatus: 415,
      },
      {
        name: "multipart without boundary",
        contentType: "multipart/form-data",
        payload: "abc",
        expectedStatus: 400,
      },
      {
        name: "empty JSON body",
        contentType: "application/json",
        payload: "",
        expectedStatus: 200,
      },
    ]
    for (const c of cases) {
      const syncRun = await runBody(
        "sync",
        {},
        c.contentType,
        c.payload,
        c.headers,
      )
      const asyncRun = await runBody(
        "async",
        {},
        c.contentType,
        c.payload,
        c.headers,
      )
      expect(syncRun.response.status).toBe(c.expectedStatus)
      expect(asyncRun.response.status).toBe(c.expectedStatus)
      expect(syncRun.nextCalls).toBe(c.expectedStatus === 200 ? 1 : 0)
      expect(asyncRun.nextCalls).toBe(c.expectedStatus === 200 ? 1 : 0)
      expect(await asyncRun.response.text()).toBe(await syncRun.response.text())
    }

    // A body stream that errors must map to a controlled 400 instead of
    // throwing out of the reader.
    for (const options of [{}, { raw: true }] as const) {
      const req = {
        method: "POST",
        url: "http://localhost/echo",
        headers: new Headers({
          "content-type": "application/json",
          "content-length": "2",
        }),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("body read failed"))
          },
        }),
        bodyUsed: false,
      } as unknown as Request
      const ctx: any = { req, params: {}, state: {} }
      const result = body(options)(ctx, () => new Response("ok"))
      const res = result instanceof Promise ? await result : result
      expect(res.status).toBe(400)
      expect(ctx.state.body).toBeUndefined()
      expect(ctx.state.rawBody).toBeUndefined()
    }
  })
})
