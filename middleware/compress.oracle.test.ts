// Oracle tests for middleware/compress.ts, generated with ds4
// (deepseek-v4p1-flash-1214-ultrafast) in two waves, verified by
// execution against the implementation, then pruned for
// duplicates/low value. See ../RESULT.md if present.
import { describe, expect, test } from "bun:test"
import { compress } from "./compress.ts"

// ---- oracle wave gen1 ----
{

const enc = new TextEncoder()

async function run(
  mw: ReturnType<typeof compress>,
  res: Response,
  headers: Record<string, string> = {},
): Promise<Response> {
  const req = new Request("http://localhost/test", { headers })
  return await mw({ req, params: {}, state: {} } as any, async () => res)
}

async function gunzipText(res: Response): Promise<string> {
  const compressed = new Uint8Array(await res.arrayBuffer())
  return new TextDecoder().decode(Bun.gunzipSync(compressed))
}

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc.encode(chunk))
      controller.close()
    },
  })
}

describe("compress boundaries", () => {
  test("throws TypeError for a negative threshold", () => {
    expect(() => compress({ threshold: -1 })).toThrow(TypeError)
  })




  test("compresses a body exactly at the threshold", async () => {
    const mw = compress({ threshold: 4 })
    const res = await run(
      mw,
      new Response("abcd", { headers: { "content-type": "text/plain" } }),
      { "accept-encoding": "gzip" },
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
    expect(await gunzipText(res)).toBe("abcd")
  })


  test("compresses when chunks reach the threshold exactly", async () => {
    const mw = compress({ threshold: 4 })
    const res = await run(
      mw,
      new Response(streamOf("ab", "cd"), {
        headers: { "content-type": "text/plain" },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
    expect(await gunzipText(res)).toBe("abcd")
  })

  test("skips responses that already have content-encoding", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("data", {
        headers: {
          "content-type": "text/plain",
          "content-encoding": "br",
        },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.headers.get("content-encoding")).toBe("br")
    expect(res.headers.get("vary")).toBeNull()
  })

  test("skips 206 Partial Content responses", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("abcd", {
        status: 206,
        headers: { "content-type": "text/plain" },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.status).toBe(206)
    expect(res.headers.get("content-encoding")).toBeNull()
    expect(res.headers.get("vary")).toBeNull()
  })

  test("skips responses with content-range even at status 200", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("abcd", {
        headers: {
          "content-type": "text/plain",
          "content-range": "bytes 0-3/4",
        },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.headers.get("content-encoding")).toBeNull()
    expect(res.headers.get("vary")).toBeNull()
  })


  test("does not treat no-transform=1 as the no-transform directive", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("data", {
        headers: {
          "content-type": "text/plain",
          "cache-control": "no-transform=1",
        },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
  })


  test("matches APPLICATION/JSON with parameters case-insensitively", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("{}", {
        headers: { "content-type": "APPLICATION/JSON; charset=utf-8" },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
  })

  test("does not match application/jsonx", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("{}", {
        headers: { "content-type": "application/jsonx" },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.headers.get("content-encoding")).toBeNull()
    expect(res.headers.get("vary")).toBeNull()
  })

  test("matches structured syntax +json media types", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("{}", {
        headers: { "content-type": "application/problem+json" },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
  })

  test("does not compress application/octet-stream by default", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("binary", {
        headers: { "content-type": "application/octet-stream" },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.headers.get("content-encoding")).toBeNull()
    expect(res.headers.get("vary")).toBeNull()
  })

  test("custom types can allow a previously excluded media type", async () => {
    const mw = compress({
      threshold: 0,
      types: /application\/octet-stream/,
    })
    const res = await run(
      mw,
      new Response("binary", {
        headers: { "content-type": "application/octet-stream" },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
  })

  test("strips stateful g and y flags from custom type regexes", async () => {
    const mwG = compress({ threshold: 0, types: /text\/plain/g })
    const resG1 = await run(
      mwG,
      new Response("a", { headers: { "content-type": "text/plain" } }),
      { "accept-encoding": "gzip" },
    )
    const resG2 = await run(
      mwG,
      new Response("b", { headers: { "content-type": "text/plain" } }),
      { "accept-encoding": "gzip" },
    )
    expect(resG1.headers.get("content-encoding")).toBe("gzip")
    expect(resG2.headers.get("content-encoding")).toBe("gzip")

    const mwY = compress({ threshold: 0, types: /text\/plain/y })
    const resY1 = await run(
      mwY,
      new Response("a", { headers: { "content-type": "text/plain" } }),
      { "accept-encoding": "gzip" },
    )
    const resY2 = await run(
      mwY,
      new Response("b", { headers: { "content-type": "text/plain" } }),
      { "accept-encoding": "gzip" },
    )
    expect(resY1.headers.get("content-encoding")).toBe("gzip")
    expect(resY2.headers.get("content-encoding")).toBe("gzip")
  })


  test("accepts the gzip token case-insensitively", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("data", { headers: { "content-type": "text/plain" } }),
      { "accept-encoding": "GZip" },
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
  })


  test("accepts a wildcard accept-encoding", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("data", { headers: { "content-type": "text/plain" } }),
      { "accept-encoding": "*" },
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
  })

  test("explicit gzip q=0 overrides an allowing wildcard", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("data", { headers: { "content-type": "text/plain" } }),
      { "accept-encoding": "*, gzip;q=0" },
    )
    expect(res.headers.get("content-encoding")).toBeNull()
  })

  test("explicit gzip q>0 overrides wildcard q=0", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("data", { headers: { "content-type": "text/plain" } }),
      { "accept-encoding": "*;q=0, gzip;q=0.001" },
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
  })


  test("parses whitespace and case in a gzip q parameter", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("data", { headers: { "content-type": "text/plain" } }),
      { "accept-encoding": "br, GZIP ; Q=0.5" },
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
  })




  test("leaves an already weak ETag unchanged when gzip-compressing", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response("data", {
        headers: {
          "content-type": "text/plain",
          etag: 'W/"abc"',
        },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
    expect(res.headers.get("etag")).toBe('W/"abc"')
  })



  test("returns null-body responses untouched without vary", async () => {
    const mw = compress({ threshold: 0 })
    const res = await run(
      mw,
      new Response(null, {
        status: 204,
        headers: { "content-type": "text/plain" },
      }),
      { "accept-encoding": "gzip" },
    )
    expect(res.status).toBe(204)
    expect(res.headers.get("content-encoding")).toBeNull()
    expect(res.headers.get("vary")).toBeNull()
  })

})

}

// ---- oracle wave gen2 ----
{

const enc = new TextEncoder()
const dec = new TextDecoder()

function makeCtx(headers: RequestInit["headers"] = {}) {
  return {
    req: new Request("http://localhost/test", { headers }),
    params: {},
    state: {},
  }
}

function textRes(
  body: string,
  init: Omit<ResponseInit, "headers"> & { headers?: RequestInit["headers"] } = {},
) {
  const headers = new Headers(init.headers)
  if (!headers.has("content-type")) headers.set("content-type", "text/plain")
  return new Response(body, { ...init, headers })
}

async function run(
  mw: ReturnType<typeof compress>,
  res: Response,
  acceptEncoding?: string,
) {
  const headers: Record<string, string> = {}
  if (acceptEncoding !== undefined) headers["accept-encoding"] = acceptEncoding
  return mw(makeCtx(headers) as any, async () => res)
}

async function gunzipText(res: Response) {
  const bytes = new Uint8Array(await res.arrayBuffer())
  return dec.decode(Bun.gunzipSync(bytes))
}

describe("compress adversarial paths", () => {


  test("accepts threshold zero and compresses a non-empty body", async () => {
    const out = await run(compress({ threshold: 0 }), textRes("x"), "gzip")
    expect(out.headers.get("content-encoding")).toBe("gzip")
    expect(await gunzipText(out)).toBe("x")
  })


  test("last duplicate gzip quality entry determines acceptance", async () => {
    const mw = compress({ threshold: 1 })
    const first = await run(mw, textRes("abcdef"), "gzip;q=0, gzip;q=1")
    const second = await run(mw, textRes("abcdef"), "gzip;q=1, gzip;q=0")
    expect(first.headers.get("content-encoding")).toBe("gzip")
    expect(second.headers.get("content-encoding")).toBeNull()
  })



  test("accepts x-gzip case-insensitively", async () => {
    const out = await run(
      compress({ threshold: 1 }),
      textRes("abcdef"),
      "X-GZIP",
    )
    expect(out.headers.get("content-encoding")).toBe("gzip")
  })

  test("treats a non-numeric gzip quality as unacceptable", async () => {
    const out = await run(
      compress({ threshold: 1 }),
      textRes("abcdef"),
      "gzip;q=bogus",
    )
    expect(out.headers.get("content-encoding")).toBeNull()
  })



  test("missing accept-encoding leaves an eligible response untouched but adds Vary", async () => {
    const res = textRes("abcdef")
    const out = await run(compress({ threshold: 1 }), res)
    expect(out).toBe(res)
    expect(out.headers.get("content-encoding")).toBeNull()
    expect(out.headers.get("vary")).toBe("accept-encoding")
  })


  test("missing content-type is not compressed and does not add Vary", async () => {
    const res = new Response(enc.encode("abcdef"))
    res.headers.delete("content-type")
    const out = await run(compress({ threshold: 1 }), res, "gzip")
    expect(out).toBe(res)
    expect(out.headers.get("content-encoding")).toBeNull()
    expect(out.headers.get("vary")).toBeNull()
  })

  test("skips text/event-stream even when a custom type regex matches", async () => {
    const res = textRes("abcdef", {
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    })
    const out = await run(
      compress({ threshold: 1, types: /text\/event-stream/ }),
      res,
      "gzip",
    )
    expect(out).toBe(res)
    expect(out.headers.get("content-encoding")).toBeNull()
    expect(out.headers.get("vary")).toBeNull()
  })





  test("honors no-transform case-insensitively among cache-control directives", async () => {
    const res = textRes("abcdef", {
      headers: { "cache-control": "public,  No-Transform , max-age=60" },
    })
    const out = await run(compress({ threshold: 1 }), res, "gzip")
    expect(out).toBe(res)
    expect(out.headers.get("content-encoding")).toBeNull()
    expect(out.headers.get("vary")).toBeNull()
  })


  test("does not duplicate accept-encoding in an existing Vary header", async () => {
    const res = textRes("abcdef", {
      headers: { vary: "Origin, Accept-Encoding" },
    })
    const out = await run(compress({ threshold: 1 }), res, "gzip")
    expect(out.headers.get("vary")).toBe("Origin, Accept-Encoding")
    expect(out.headers.get("content-encoding")).toBe("gzip")
  })

  test("does not append accept-encoding when Vary is wildcarded", async () => {
    const res = textRes("abcdef", { headers: { vary: "*" } })
    const out = await run(compress({ threshold: 1 }), res, "gzip")
    expect(out.headers.get("vary")).toBe("*")
    expect(out.headers.get("content-encoding")).toBe("gzip")
  })

  test("appends accept-encoding to existing Vary values", async () => {
    const res = textRes("abcdef", {
      headers: { vary: "Origin, User-Agent" },
    })
    const out = await run(compress({ threshold: 1 }), res, "gzip")
    expect(out.headers.get("vary")).toBe("Origin, User-Agent, accept-encoding")
  })

  test("rebuilds below-threshold identity responses with accurate length and status metadata", async () => {
    const res = textRes("short", {
      status: 201,
      statusText: "Created",
      headers: { "content-length": "999" },
    })
    const out = await run(compress({ threshold: 10 }), res, "gzip")
    expect(out).not.toBe(res)
    expect(out.headers.get("content-encoding")).toBeNull()
    expect(out.headers.get("content-length")).toBe("5")
    expect(out.headers.get("vary")).toBe("accept-encoding")
    expect(out.status).toBe(201)
    expect(out.statusText).toBe("Created")
    expect(await out.text()).toBe("short")
  })


  test("concatenates multiple below-threshold chunks and sets content-length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode("abc"))
        controller.enqueue(enc.encode("de"))
        controller.close()
      },
    })
    const res = new Response(stream, {
      headers: { "content-type": "text/plain" },
    })
    const out = await run(compress({ threshold: 10 }), res, "gzip")
    expect(out.headers.get("content-encoding")).toBeNull()
    expect(out.headers.get("content-length")).toBe("5")
    expect(await out.text()).toBe("abcde")
  })

  test("compressed responses drop content-length and preserve status and custom headers", async () => {
    const res = textRes("abcdef", {
      status: 202,
      statusText: "Accepted",
      headers: {
        "content-length": "6",
        "x-custom": "yes",
      },
    })
    const out = await run(compress({ threshold: 1 }), res, "gzip")
    expect(out.headers.get("content-encoding")).toBe("gzip")
    expect(out.headers.get("content-length")).toBeNull()
    expect(out.headers.get("x-custom")).toBe("yes")
    expect(out.status).toBe(202)
    expect(out.statusText).toBe("Accepted")
    expect(await gunzipText(out)).toBe("abcdef")
  })

  test("weakens a strong etag and removes digest headers when compressing", async () => {
    const res = textRes("abcdef", {
      headers: {
        etag: '"abc"',
        "content-digest": "sha-256=:x:",
        "repr-digest": "sha-256=:y:",
        digest: "sha-256=:z:",
        "content-md5": "deadbeef",
      },
    })
    const out = await run(compress({ threshold: 1 }), res, "gzip")
    expect(out.headers.get("etag")).toBe('W/"abc"')
    expect(out.headers.get("content-digest")).toBeNull()
    expect(out.headers.get("repr-digest")).toBeNull()
    expect(out.headers.get("digest")).toBeNull()
    expect(out.headers.get("content-md5")).toBeNull()
    expect(await gunzipText(out)).toBe("abcdef")
  })


  test("identity responses below threshold retain strong etags and digests", async () => {
    const res = textRes("short", {
      headers: {
        etag: '"abc"',
        digest: "sha-256=:x:",
      },
    })
    const out = await run(compress({ threshold: 10 }), res, "gzip")
    expect(out.headers.get("content-encoding")).toBeNull()
    expect(out.headers.get("etag")).toBe('"abc"')
    expect(out.headers.get("digest")).toBe("sha-256=:x:")
    expect(out.headers.get("content-length")).toBe("5")
  })

  test("rejects when the downstream response body is already locked", async () => {
    const res = textRes("abcdef")
    const lock = res.body!.getReader()
    await expect(
      run(compress({ threshold: 1 }), res, "gzip"),
    ).rejects.toThrow(TypeError)
    lock.releaseLock()
  })

  test("propagates errors from the downstream body stream during peeking", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("stream exploded")
      },
    })
    const res = new Response(stream, {
      headers: { "content-type": "text/plain" },
    })
    await expect(
      run(compress({ threshold: 10 }), res, "gzip"),
    ).rejects.toThrow("stream exploded")
  })

  test("propagates rejection from next", async () => {
    const mw = compress()
    await expect(
      mw(makeCtx() as any, async () => {
        throw new Error("next failed")
      }),
    ).rejects.toThrow("next failed")
  })

  test("composing compress with itself does not double-compress", async () => {
    const mw = compress({ threshold: 1 })
    const ctx = makeCtx({ "accept-encoding": "gzip" }) as any
    const out = await mw(ctx, async (innerCtx: any) =>
      mw(innerCtx, async () => textRes("abcdef")),
    )
    expect(out.headers.get("content-encoding")).toBe("gzip")
    expect(out.headers.get("vary")).toBe("accept-encoding")
    expect(await gunzipText(out)).toBe("abcdef")
  })
})

}
