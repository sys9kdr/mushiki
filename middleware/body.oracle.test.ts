// Oracle tests for middleware/body.ts, generated with ds4
// (deepseek-v4p1-flash-1214-ultrafast) in two waves, verified by
// execution against the implementation, then pruned for
// duplicates/low value. See ../RESULT.md if present.
import { describe, expect, test } from "bun:test"
import { body } from "../index.ts"

// ---- oracle wave gen1 ----
{

const encoder = new TextEncoder()

function bytes(text: string): Uint8Array {
  return encoder.encode(text)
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
  stream: ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
): Request {
  return new Request("http://localhost/body", {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  } as RequestInit & { duplex: "half" })
}

function requestWithBody(
  requestBody: NonNullable<RequestInit["body"]>,
  headers: Record<string, string> = {},
): Request {
  return new Request("http://localhost/body", {
    method: "POST",
    headers,
    body: requestBody,
  })
}

async function invoke(
  mw: ReturnType<typeof body>,
  req: Request,
  state: Record<string, unknown> = {},
  nextImpl: () => Response | Promise<Response> = () => new Response("ok"),
) {
  let nextCalls = 0
  const ctx = { req, params: {}, state }
  const res = await mw(ctx as any, async () => {
    nextCalls += 1
    return nextImpl()
  })
  return { res, state, nextCalls }
}

describe("body boundary and spec compliance", () => {
  test("throws TypeError for negative limit", () => {
    expect(() => body({ limit: -1 })).toThrow(TypeError)
  })

  test("throws TypeError for NaN limit", () => {
    expect(() => body({ limit: Number.NaN })).toThrow(TypeError)
  })

  test("allows Infinity as an explicit unlimited opt-out", async () => {
    const req = requestWithStream(streamOf(bytes("abc")), {
      "content-type": "text/plain",
    })
    const { res, state, nextCalls } = await invoke(body({ limit: Infinity }), req)
    expect(res.status).toBe(200)
    expect(nextCalls).toBe(1)
    expect(state.body).toBe("abc")
  })






  test("accepts when content-length equals the limit and body equals the limit", async () => {
    const req = requestWithStream(streamOf(bytes("abcd")), {
      "content-type": "text/plain",
      "content-length": "4",
    })
    const { res, state } = await invoke(body({ limit: 4 }), req)
    expect(res.status).toBe(200)
    expect(state.body).toBe("abcd")
  })

  test("ignores a non-numeric content-length and enforces actual bytes", async () => {
    const req = requestWithStream(streamOf(bytes("abcde")), {
      "content-type": "text/plain",
      "content-length": "abc",
    })
    const { res, nextCalls } = await invoke(body({ limit: 4 }), req)
    expect(res.status).toBe(413)
    expect(nextCalls).toBe(0)
  })


  test("rejects a multibyte body one byte over the limit", async () => {
    const req = requestWithBody(bytes("éa"), {
      "content-type": "text/plain",
    })
    const { res, nextCalls } = await invoke(body({ limit: 2 }), req)
    expect(res.status).toBe(413)
    expect(nextCalls).toBe(0)
  })

  test("treats zero-length JSON body as absent rather than invalid JSON", async () => {
    const req = requestWithStream(streamOf(), {
      "content-type": "application/json",
    })
    const { res, state, nextCalls } = await invoke(body(), req)
    expect(res.status).toBe(200)
    expect(nextCalls).toBe(1)
    expect(state.body).toBeUndefined()
  })




  test("parses uppercase application/json media type", async () => {
    const req = requestWithBody('{"x":1}', {
      "content-type": "APPLICATION/JSON",
    })
    const { res, state } = await invoke(body(), req)
    expect(res.status).toBe(200)
    expect(state.body).toEqual({ x: 1 })
  })



  test("does not treat application/jsonx as JSON", async () => {
    const req = requestWithBody('{"x":1}', {
      "content-type": "application/jsonx",
    })
    const { res, state } = await invoke(body(), req)
    expect(res.status).toBe(200)
    expect(state.body).toBe('{"x":1}')
  })

  test("rejects multipart/form-data case-insensitively", async () => {
    const req = requestWithBody("x", {
      "content-type": "Multipart/Form-Data; boundary=x",
    })
    const { res, nextCalls } = await invoke(body(), req)
    expect(res.status).toBe(400)
    expect(nextCalls).toBe(0)
  })






  test("returns 400 for unknown charset label", async () => {
    const req = requestWithBody("hi", {
      "content-type": "text/plain; charset=definitely-not-a-charset",
    })
    const { res, nextCalls } = await invoke(body(), req)
    expect(res.status).toBe(400)
    expect(nextCalls).toBe(0)
  })

  test("returns 400 for invalid UTF-8 text body", async () => {
    const req = requestWithBody(new Uint8Array([0xff]), {
      "content-type": "text/plain",
    })
    const { res, nextCalls } = await invoke(body(), req)
    expect(res.status).toBe(400)
    expect(nextCalls).toBe(0)
  })

  test("ignores charset for JSON and requires UTF-8", async () => {
    const req = requestWithBody(new Uint8Array([0x22, 0xe9, 0x22]), {
      "content-type": "application/json; charset=iso-8859-1",
    })
    const { res, nextCalls } = await invoke(body(), req)
    expect(res.status).toBe(400)
    expect(nextCalls).toBe(0)
  })


  test("stores __proto__ as an own property in urlencoded bodies", async () => {
    const req = requestWithBody("__proto__=polluted&x=1", {
      "content-type": "application/x-www-form-urlencoded",
    })
    const { res, state } = await invoke(body(), req)
    expect(res.status).toBe(200)

    const parsed = state.body as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(true)
    expect(parsed["__proto__"]).toBe("polluted")
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype)
  })


})

}

// ---- oracle wave gen2 ----
{

type Ctx = {
  req: any
  params: Record<string, string>
  state: { body?: any }
}

const encoder = new TextEncoder()
const bytes = (s: string) => encoder.encode(s)

function ctxFor(req: any, state: { body?: any } = {}): Ctx {
  return { req, params: {}, state }
}

function request(bodyInit: any, headers: Record<string, string> = {}) {
  const method = bodyInit === null ? "GET" : "POST"
  return new Request("http://localhost/test", { method, headers, body: bodyInit })
}

function fakeReq(
  bodyStream: ReadableStream<Uint8Array> | null,
  headers: Record<string, string>,
  bodyUsed = false,
) {
  const lower: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    lower[key.toLowerCase()] = value
  }
  return {
    body: bodyStream,
    bodyUsed,
    headers: {
      get(name: string) {
        return lower[name.toLowerCase()] ?? null
      },
    },
  }
}

function streamOf(...chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

async function invoke(
  mw: ReturnType<typeof body>,
  ctx: Ctx,
  next?: (ctx: any) => Response | Promise<Response>,
) {
  let nextCalls = 0
  const nextResponse = new Response("next")
  const res = await (mw as any)(ctx, async (c: any) => {
    nextCalls++
    return next ? next(c) : nextResponse
  })
  return { res: res as Response, nextCalls, nextResponse, ctx }
}

describe("body adversarial", () => {



  test("no request body clears stale state and ignores multipart/oversize headers", async () => {
    const req = fakeReq(null, {
      "content-type": "multipart/form-data",
      "content-length": "999",
    })
    const ctx = ctxFor(req, { body: "stale" })
    const { res, nextCalls } = await invoke(body(), ctx)
    expect(res.status).toBe(200)
    expect(nextCalls).toBe(1)
    expect(ctx.state.body).toBeUndefined()
  })

  test("already-consumed request preserves state and skips multipart/limit checks", async () => {
    const req = request("--x\r\n", { "content-type": "multipart/form-data" })
    await req.text()
    expect(req.bodyUsed).toBe(true)
    const ctx = ctxFor(req, { body: "keep" })
    const { res, nextCalls } = await invoke(body({ limit: 1 }), ctx)
    expect(res.status).toBe(200)
    expect(nextCalls).toBe(1)
    expect(ctx.state.body).toBe("keep")
  })

  test("applying body twice keeps the first parsed body", async () => {
    const mw = body()
    const req = request(JSON.stringify({ a: 1 }), {
      "content-type": "application/json",
    })
    const ctx = ctxFor(req)
    let secondNext = 0
    let seen: any

    const res = await (mw as any)(ctx, async (c: any) =>
      (mw as any)(c, async (c2: any) => {
        secondNext++
        seen = c2.state.body
        return new Response("ok")
      }),
    )

    expect(res.status).toBe(200)
    expect(secondNext).toBe(1)
    expect(seen).toEqual({ a: 1 })
  })

  test("content-length above limit returns 413 without consuming body", async () => {
    const stream = streamOf(bytes("small"))
    const req = fakeReq(stream, {
      "content-type": "text/plain",
      "content-length": "100",
    })
    const { res, nextCalls } = await invoke(body({ limit: 10 }), ctxFor(req))
    expect(res.status).toBe(413)
    expect(nextCalls).toBe(0)
    expect(stream.locked).toBe(false)
  })


  test("duplicate content-length values are not treated as a numeric precheck", async () => {
    const req = fakeReq(streamOf(bytes("ok")), {
      "content-type": "text/plain",
      "content-length": "1, 100",
    })
    const ctx = ctxFor(req)
    const { res, nextCalls } = await invoke(body({ limit: 5 }), ctx)
    expect(res.status).toBe(200)
    expect(nextCalls).toBe(1)
    expect(ctx.state.body).toBe("ok")
  })


  test("zero limit rejects any nonempty body", async () => {
    const req = fakeReq(streamOf(bytes("x")), { "content-type": "text/plain" })
    const { res, nextCalls } = await invoke(body({ limit: 0 }), ctxFor(req))
    expect(res.status).toBe(413)
    expect(nextCalls).toBe(0)
  })

  test("chunked body over limit is cancelled and rejected with 413", async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
        controller.enqueue(new Uint8Array([4, 5]))
      },
      cancel() {
        cancelled = true
      },
    })
    const req = fakeReq(stream, { "content-type": "text/plain" })
    const { res, nextCalls } = await invoke(body({ limit: 4 }), ctxFor(req))
    expect(res.status).toBe(413)
    expect(nextCalls).toBe(0)
    expect(cancelled).toBe(true)
  })

  test("chunked body exactly at limit is assembled in order", async () => {
    const req = fakeReq(streamOf(bytes("ab"), bytes("cd")), {
      "content-type": "text/plain",
    })
    const ctx = ctxFor(req)
    const { res, nextCalls } = await invoke(body({ limit: 4 }), ctx)
    expect(res.status).toBe(200)
    expect(nextCalls).toBe(1)
    expect(ctx.state.body).toBe("abcd")
  })

  test("locked request body stream returns 400", async () => {
    const stream = streamOf(bytes("abc"))
    const reader = stream.getReader()
    const req = fakeReq(stream, { "content-type": "text/plain" })
    const { res, nextCalls } = await invoke(body(), ctxFor(req))
    expect(res.status).toBe(400)
    expect(nextCalls).toBe(0)
    reader.releaseLock()
  })

  test("errored request body stream returns 400", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("boom"))
      },
    })
    const req = fakeReq(stream, { "content-type": "text/plain" })
    const { res, nextCalls } = await invoke(body(), ctxFor(req))
    expect(res.status).toBe(400)
    expect(nextCalls).toBe(0)
  })

  test("empty body stream clears state and passes even with zero limit", async () => {
    const req = fakeReq(streamOf(), { "content-type": "application/json" })
    const ctx = ctxFor(req, { body: "stale" })
    const { res, nextCalls } = await invoke(body({ limit: 0 }), ctx)
    expect(res.status).toBe(200)
    expect(nextCalls).toBe(1)
    expect(ctx.state.body).toBeUndefined()
  })

  test("whitespace-only JSON is rejected with 400", async () => {
    const { res, nextCalls } = await invoke(
      body(),
      ctxFor(request("   \n", { "content-type": "application/json" })),
    )
    expect(res.status).toBe(400)
    expect(nextCalls).toBe(0)
  })

  test("invalid UTF-8 in JSON returns 400", async () => {
    const req = request(new Uint8Array([0x7b, 0xff, 0x7d]), {
      "content-type": "application/json",
    })
    const { res, nextCalls } = await invoke(body(), ctxFor(req))
    expect(res.status).toBe(400)
    expect(nextCalls).toBe(0)
  })

  test("JSON null is stored as null rather than treated as no body", async () => {
    const ctx = ctxFor(request("null", { "content-type": "application/json" }))
    const { res, nextCalls } = await invoke(body(), ctx)
    expect(res.status).toBe(200)
    expect(nextCalls).toBe(1)
    expect(ctx.state.body).toBe(null)
  })

  test("+json media types are parsed case-insensitively with surrounding whitespace", async () => {
    const ctx = ctxFor(
      request(JSON.stringify({ ok: true }), {
        "content-type": " Application/Problem+JSON ; charset=utf-8",
      }),
    )
    const { res } = await invoke(body(), ctx)
    expect(res.status).toBe(200)
    expect(ctx.state.body).toEqual({ ok: true })
  })



  test("text charset parameter supports quoted UTF-16LE", async () => {
    const bytes16 = new Uint8Array([0x68, 0x00, 0x69, 0x00])
    const ctx = ctxFor(
      request(bytes16, { "content-type": 'text/plain; CHARSET="UTF-16LE"' }),
    )
    const { res } = await invoke(body(), ctx)
    expect(res.status).toBe(200)
    expect(ctx.state.body).toBe("hi")
  })

  test("the last duplicate charset parameter wins", async () => {
    const bytes16 = new Uint8Array([0x68, 0x00, 0x69, 0x00])
    const ctx = ctxFor(
      request(bytes16, {
        "content-type": "text/plain; charset=utf-8; charset=utf-16le",
      }),
    )
    const { res } = await invoke(body(), ctx)
    expect(res.status).toBe(200)
    expect(ctx.state.body).toBe("hi")
  })


  test("multipart declared content-length over limit returns 413 before parsing", async () => {
    const req = fakeReq(streamOf(bytes("x")), {
      "content-type": " Multipart/Form-Data ; boundary=x",
      "content-length": "100",
    })
    const { res, nextCalls } = await invoke(body({ limit: 1 }), ctxFor(req))
    expect(res.status).toBe(413)
    expect(nextCalls).toBe(0)
  })

  test("repeated urlencoded keys become an array in order", async () => {
    const ctx = ctxFor(
      request("a=1&a=2&a=3", {
        "content-type": "application/x-www-form-urlencoded",
      }),
    )
    await invoke(body(), ctx)
    expect(ctx.state.body.a).toEqual(["1", "2", "3"])
  })


  test("urlencoded percent-decoding replaces invalid UTF-8 with U+FFFD", async () => {
    const ctx = ctxFor(
      request("x=%FF", {
        "content-type": "application/x-www-form-urlencoded",
      }),
    )
    await invoke(body(), ctx)
    expect(ctx.state.body.x).toBe("\uFFFD")
  })

  test("raw invalid UTF-8 in urlencoded body returns 400", async () => {
    const req = request(new Uint8Array([0x78, 0x3d, 0xff]), {
      "content-type": "application/x-www-form-urlencoded",
    })
    const { res, nextCalls } = await invoke(body(), ctxFor(req))
    expect(res.status).toBe(400)
    expect(nextCalls).toBe(0)
  })

  test("urlencoded parsing always uses UTF-8 and ignores charset", async () => {
    const ctx = ctxFor(
      request("a=1", {
        "content-type": "application/x-www-form-urlencoded; charset=utf-16le",
      }),
    )
    const { res } = await invoke(body(), ctx)
    expect(res.status).toBe(200)
    expect(ctx.state.body).toEqual({ a: "1" })
  })

  test("missing content-type is decoded as UTF-8 text", async () => {
    const req = fakeReq(streamOf(bytes("hello")), {})
    const ctx = ctxFor(req)
    const { res } = await invoke(body(), ctx)
    expect(res.status).toBe(200)
    expect(ctx.state.body).toBe("hello")
  })


  test("downstream rejection propagates after body has been parsed", async () => {
    const ctx = ctxFor(
      request('{"a":1}', { "content-type": "application/json" }),
    )
    const boom = new Error("downstream")
    const mw = body()

    await expect(
      (mw as any)(ctx, async () => {
        throw boom
      }),
    ).rejects.toBe(boom)

    expect(ctx.state.body).toEqual({ a: 1 })
  })
})

}

// ---- hand-added: streaming limit must reject before EOF ----
describe("body streaming limit (hand-added)", () => {
  test("rejects an endless chunked body as soon as the limit is exceeded", async () => {
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        if (pulls > 100) controller.close()
        else controller.enqueue(new Uint8Array(1024))
      },
    })
    const req = new Request("http://x/", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: stream,
      // duplex is required for stream bodies
      duplex: "half",
    })
    const ctx: any = { req, params: {}, state: {} }
    const res = await body({ limit: 16 })(ctx, async () => new Response("ok"))
    expect(res.status).toBe(413)
    expect(pulls).toBeLessThan(10)
  })
})

describe("body locked stream (hand-added)", () => {
  test("returns 400 when the request body stream is locked upstream", async () => {
    const req = new Request("http://x/", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "abc",
    })
    const reader = req.body!.getReader()
    try {
      const ctx: any = { req, params: {}, state: {} }
      const res = await body()(ctx, async () => new Response("ok"))
      expect(res.status).toBe(400)
    } finally {
      reader.releaseLock()
    }
  })
})
