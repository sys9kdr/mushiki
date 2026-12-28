import { describe, expect, test } from "bun:test"
import { createApp, type Middleware } from "../index.ts"
import { etag } from "./etag.ts"
import { runMiddleware, withServer } from "../test/helpers.ts"

const encoder = new TextEncoder()

describe("etag", () => {
  test("generates strong ETags and honors If-None-Match with retained headers", async () => {
    const app = createApp()
      .use(etag())
      .get("/text", () => {
        const headers = new Headers({
          "cache-control": "public, max-age=60",
          "content-location": "/text",
          date: "Wed, 01 Jan 2025 00:00:00 GMT",
          expires: "Thu, 01 Jan 2026 00:00:00 GMT",
          vary: "Accept-Encoding",
          "content-type": "text/plain",
          "x-other": "drop-me",
        })
        headers.append("set-cookie", "a=1; Path=/")
        headers.append("set-cookie", "b=2; Path=/")
        return new Response("hello", { headers })
      })

    const first = await app.request("/text")
    expect(first.status).toBe(200)
    const tag = first.headers.get("etag")
    expect(tag).toMatch(/^"[0-9a-f]{64}"$/)
    expect(await first.text()).toBe("hello")
    expect(first.headers.get("cache-control")).toBe("public, max-age=60")
    expect(first.headers.get("vary")).toBe("Accept-Encoding")
    expect(first.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"])

    const hit = await app.request("/text", { headers: { "if-none-match": tag! } })
    expect(hit.status).toBe(304)
    expect(await hit.text()).toBe("")
    expect(hit.headers.get("etag")).toBe(tag)
    expect(hit.headers.get("cache-control")).toBe("public, max-age=60")
    expect(hit.headers.get("content-location")).toBe("/text")
    expect(hit.headers.get("date")).toBe("Wed, 01 Jan 2025 00:00:00 GMT")
    expect(hit.headers.get("expires")).toBe("Thu, 01 Jan 2026 00:00:00 GMT")
    expect(hit.headers.get("vary")).toBe("Accept-Encoding")
    expect(hit.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"])
    expect(hit.headers.get("content-type")).toBeNull()
    expect(hit.headers.get("content-length")).toBeNull()
    expect(hit.headers.get("x-other")).toBeNull()

    const miss = await app.request("/text", { headers: { "if-none-match": '"stale"' } })
    expect(miss.status).toBe(200)
    expect(miss.headers.get("etag")).toBe(tag)
    expect(await miss.text()).toBe("hello")
  })

  test("supports weak tags and weak comparison rules", async () => {
    const app = createApp()
      .use(etag({ weak: true }))
      .get("/weak", () => new Response("weak-body"))

    const first = await app.request("/weak")
    const tag = first.headers.get("etag")!
    expect(tag.startsWith('W/"')).toBe(true)
    const opaque = tag.slice(2)

    const weakHit = await app.request("/weak", { headers: { "if-none-match": tag } })
    expect(weakHit.status).toBe(304)
    const strongHit = await app.request("/weak", {
      headers: { "if-none-match": opaque },
    })
    expect(strongHit.status).toBe(304)

    const strongApp = createApp()
      .use(etag())
      .get("/strong", () => new Response("strong-body"))
    const strongTag = (await strongApp.request("/strong")).headers.get("etag")!
    expect(strongTag.startsWith('"')).toBe(true)
    const weakMatch = await strongApp.request("/strong", {
      headers: { "if-none-match": `W/${strongTag}` },
    })
    expect(weakMatch.status).toBe(304)
  })

  test("handles lists, wildcard, quoted commas, and malformed If-None-Match", async () => {
    const app = createApp()
      .use(etag({ generateDigest: () => "a,b" }))
      .get("/list", () => new Response("body"))

    const tag = '"a,b"'
    const first = await app.request("/list")
    expect(first.headers.get("etag")).toBe(tag)

    for (const header of [
      tag,
      `"other", ${tag}`,
      `"other" , ${tag} ,`,
      `W/${tag}`,
      "*",
      "  *  ",
    ]) {
      const res = await app.request("/list", { headers: { "if-none-match": header } })
      expect(res.status).toBe(304)
    }

    for (const header of [
      "",
      "not-a-tag",
      '"unterminated',
      'W/ "a,b"',
      `*, ${tag}`,
      `${tag} garbage`,
      'w/"a,b"',
      " , , ",
    ]) {
      const res = await app.request("/list", { headers: { "if-none-match": header } })
      expect(res.status).toBe(200)
      expect(res.headers.get("etag")).toBe(tag)
    }
  })

  test("preserves an existing ETag and evaluates it without hashing", async () => {
    let digestCalls = 0
    const app = createApp()
      .use(
        etag({
          generateDigest: () => {
            digestCalls++
            return "generated"
          },
        }),
      )
      .get("/existing", () => new Response("cached", { headers: { etag: 'W/"precomputed"' } }))
      .get("/malformed-existing", () => new Response("bad", { headers: { etag: "unquoted" } }))

    const first = await app.request("/existing")
    expect(first.status).toBe(200)
    expect(first.headers.get("etag")).toBe('W/"precomputed"')
    expect(await first.text()).toBe("cached")
    expect(digestCalls).toBe(0)

    const hit = await app.request("/existing", {
      headers: { "if-none-match": '"precomputed"' },
    })
    expect(hit.status).toBe(304)
    expect(hit.headers.get("etag")).toBe('W/"precomputed"')
    expect(await hit.text()).toBe("")
    expect(digestCalls).toBe(0)

    const miss = await app.request("/existing", { headers: { "if-none-match": '"other"' } })
    expect(miss.status).toBe(200)
    expect(miss.headers.get("etag")).toBe('W/"precomputed"')
    expect(await miss.text()).toBe("cached")

    const malformed = await app.request("/malformed-existing", {
      headers: { "if-none-match": '"unquoted"' },
    })
    expect(malformed.status).toBe(200)
    expect(malformed.headers.get("etag")).toBe("unquoted")
    expect(await malformed.text()).toBe("bad")
  })

  test("skips ineligible methods, statuses, encodings, ranges, and streams", async () => {
    const app = createApp()
      .use(etag())
      .post("/post", () => new Response("posted"))
      .get("/no-content", () => new Response(null, { status: 204 }))
      .get("/reset", () => new Response(null, { status: 205 }))
      .get("/partial", () =>
        new Response("part", {
          status: 206,
          headers: { "content-range": "bytes 0-3/10" },
        }),
      )
      .get("/range-200", () =>
        new Response("part", { headers: { "content-range": "bytes 0-3/10" } }),
      )
      .get("/not-found", () => new Response("missing", { status: 404 }))
      .get("/gzip", () => new Response("zip", { headers: { "content-encoding": "gzip" } }))
      .get("/identity", () => new Response("plain", { headers: { "content-encoding": "identity" } }))
      .get("/sse", () =>
        new Response("data: x\n\n", { headers: { "content-type": "text/event-stream; charset=utf-8" } }),
      )
      .get("/chunked", () =>
        new Response("chunked", { headers: { "transfer-encoding": "chunked" } }),
      )

    expect((await app.request("/post", { method: "POST" })).headers.get("etag")).toBeNull()
    expect((await app.request("/no-content")).status).toBe(204)
    expect((await app.request("/no-content")).headers.get("etag")).toBeNull()
    expect((await app.request("/reset")).headers.get("etag")).toBeNull()
    expect((await app.request("/partial")).headers.get("etag")).toBeNull()
    expect((await app.request("/range-200")).headers.get("etag")).toBeNull()
    expect((await app.request("/not-found")).headers.get("etag")).toBeNull()
    const gzip = await app.request("/gzip")
    expect(gzip.headers.get("etag")).toBeNull()
    expect(await gzip.text()).toBe("zip")
    expect((await app.request("/identity")).headers.get("etag")).not.toBeNull()
    const sse = await app.request("/sse")
    expect(sse.headers.get("etag")).toBeNull()
    expect(await sse.text()).toBe("data: x\n\n")
    const chunked = await app.request("/chunked")
    expect(chunked.headers.get("etag")).toBeNull()
    expect(await chunked.text()).toBe("chunked")
  })

  test("handles HEAD and real Bun.serve wire responses", async () => {
    const app = createApp()
      .use(etag())
      .get("/head", () => new Response("hello"))
      .get("/async", async () => {
        await Bun.sleep(1)
        return new Response("async-body")
      })

    const get = await app.request("/head")
    const tag = get.headers.get("etag")!
    const head = await app.request("/head", { method: "HEAD" })
    expect(head.status).toBe(200)
    expect(head.headers.get("etag")).toBe(tag)
    expect(await head.text()).toBe("")
    const headHit = await app.request("/head", {
      method: "HEAD",
      headers: { "if-none-match": tag },
    })
    expect(headHit.status).toBe(304)
    expect(headHit.headers.get("etag")).toBe(tag)
    expect(await headHit.text()).toBe("")

    const asyncRes = await app.request("/async")
    expect(asyncRes.headers.get("etag")).toMatch(/^"[0-9a-f]{64}"$/)
    expect(await asyncRes.text()).toBe("async-body")

    await withServer(app, async ({ fetch }) => {
      const wire = await fetch("/head")
      expect(wire.status).toBe(200)
      const wireTag = wire.headers.get("etag")!
      expect(wireTag).toBe(tag)
      expect(await wire.text()).toBe("hello")

      const wireHit = await fetch("/head", { headers: { "if-none-match": wireTag } })
      expect(wireHit.status).toBe(304)
      expect(wireHit.headers.get("etag")).toBe(wireTag)
      expect(await wireHit.text()).toBe("")

      const wireHead = await fetch("/head", { method: "HEAD" })
      expect(wireHead.status).toBe(200)
      expect(wireHead.headers.get("etag")).toBe(wireTag)
      expect(await wireHead.text()).toBe("")
    })
  })

  test("handles null bodies and large in-memory bodies", async () => {
    const app = createApp()
      .use(etag())
      .get("/empty", () => new Response(null, { status: 200 }))
      .get("/large", () => new Response("y".repeat(50_000)))

    const empty = await app.request("/empty")
    const emptyTag = empty.headers.get("etag")
    expect(emptyTag).toMatch(/^"[0-9a-f]{64}"$/)
    expect(await empty.text()).toBe("")
    const emptyHit = await app.request("/empty", { headers: { "if-none-match": emptyTag! } })
    expect(emptyHit.status).toBe(304)

    const large = await app.request("/large")
    const largeTag = large.headers.get("etag")!
    expect(await large.text()).toBe("y".repeat(50_000))
    const largeHit = await app.request("/large", { headers: { "if-none-match": largeTag } })
    expect(largeHit.status).toBe(304)
    expect(await largeHit.text()).toBe("")
  })

  test("bypasses responses over maxSize while preserving their bodies", async () => {
    const known = createApp()
      .use(etag({ maxSize: 10 }))
      .get("/known", () =>
        new Response("x".repeat(100), { headers: { "content-length": "100" } }),
      )
    const knownRes = await known.request("/known")
    expect(knownRes.headers.get("etag")).toBeNull()
    expect(await knownRes.text()).toBe("x".repeat(100))

    const unknown = createApp()
      .use(etag({ maxSize: 10 }))
      .get("/unknown", () => new Response("x".repeat(100)))
    const unknownRes = await unknown.request("/unknown")
    expect(unknownRes.headers.get("etag")).toBeNull()
    expect(await unknownRes.text()).toBe("x".repeat(100))

    const streamed = createApp()
      .use(etag({ maxSize: 4 }))
      .get(
        "/stream",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode("hello"))
                controller.enqueue(encoder.encode("world"))
                controller.close()
              },
            }),
            { headers: { "content-type": "text/plain" } },
          ),
      )
    const streamedRes = await streamed.request("/stream")
    expect(streamedRes.headers.get("etag")).toBeNull()
    expect(await streamedRes.text()).toBe("helloworld")

    const zero = createApp()
      .use(etag({ maxSize: 0 }))
      .get("/zero", () => new Response("x"))
      .get("/empty", () => new Response(""))
    const zeroRes = await zero.request("/zero")
    expect(zeroRes.headers.get("etag")).toBeNull()
    expect(await zeroRes.text()).toBe("x")
    expect((await zero.request("/empty")).headers.get("etag")).not.toBeNull()

    const lying = createApp()
      .use(etag({ maxSize: 4 }))
      .get("/lying", () => new Response("12345678", { headers: { "content-length": "2" } }))
    const lyingRes = await lying.request("/lying")
    expect(lyingRes.headers.get("etag")).toBeNull()
    expect(await lyingRes.text()).toBe("12345678")

    const knownSmall = createApp()
      .use(etag())
      .get("/known-small", () => new Response("abc", { headers: { "content-length": "3" } }))
      .get(
        "/known-stream",
        () =>
          new Response(
            (async function* () {
              yield encoder.encode("hello")
            })(),
            { headers: { "content-length": "5" } },
          ),
      )
    const knownSmallRes = await knownSmall.request("/known-small")
    const knownTag = knownSmallRes.headers.get("etag")
    expect(knownTag).not.toBeNull()
    expect(await knownSmallRes.text()).toBe("abc")
    expect(
      (await knownSmall.request("/known-small", { headers: { "if-none-match": knownTag! } })).status,
    ).toBe(304)
    const knownStream = await knownSmall.request("/known-stream")
    expect(knownStream.headers.get("etag")).not.toBeNull()
    expect(await knownStream.text()).toBe("hello")

    const live = createApp()
      .use(etag())
      .get(
        "/live",
        () =>
          new Response(
            (async function* () {
              yield encoder.encode("streamed")
            })(),
            { headers: { "content-type": "text/plain" } },
          ),
      )
    const liveRes = await live.request("/live")
    expect(liveRes.headers.get("etag")).toBeNull()
    expect(await liveRes.text()).toBe("streamed")
  })

  test("supports custom sync and async digest hooks", async () => {
    let seen: { length: number; method: string; status: number } | undefined
    const sync = createApp()
      .use(
        etag({
          generateDigest: (body, ctx, res) => {
            seen = { length: body.byteLength, method: ctx.req.method, status: res.status }
            return `len-${body.byteLength}`
          },
        }),
      )
      .get("/custom", () => new Response("abc"))
    const res = await sync.request("/custom")
    expect(res.headers.get("etag")).toBe('"len-3"')
    expect(seen).toEqual({ length: 3, method: "GET", status: 200 })
    const hit = await sync.request("/custom", { headers: { "if-none-match": '"len-3"' } })
    expect(hit.status).toBe(304)

    const asyncApp = createApp()
      .use(etag({ weak: true, generateDigest: async () => "async-digest" }))
      .get("/async-digest", () => new Response("abc"))
    const asyncRes = await asyncApp.request("/async-digest")
    expect(asyncRes.headers.get("etag")).toBe('W/"async-digest"')
    const asyncHit = await asyncApp.request("/async-digest", {
      headers: { "if-none-match": '"async-digest"' },
    })
    expect(asyncHit.status).toBe(304)

    for (const bad of ["", 'has"quote', "has space", "line\nbreak"]) {
      const middleware = etag({ generateDigest: () => bad })
      await expect(
        runMiddleware(middleware, { terminal: () => new Response("x") }),
      ).rejects.toThrow(TypeError)
    }
  })

  test("custom retainedHeaders and option validation", async () => {
    const app = createApp()
      .use(etag({ retainedHeaders: ["X-Custom", "x-custom", "cache-control"] }))
      .get("/retain", () => {
        const headers = new Headers({
          "cache-control": "private",
          "content-type": "text/plain",
          "x-custom": "yes",
          vary: "Accept",
        })
        headers.append("set-cookie", "sid=1")
        return new Response("body", { headers })
      })
    const first = await app.request("/retain")
    const hit = await app.request("/retain", {
      headers: { "if-none-match": first.headers.get("etag")! },
    })
    expect(hit.status).toBe(304)
    expect(hit.headers.get("cache-control")).toBe("private")
    expect(hit.headers.get("x-custom")).toBe("yes")
    expect(hit.headers.get("vary")).toBe("Accept")
    expect(hit.headers.getSetCookie()).toEqual(["sid=1"])
    expect(hit.headers.get("content-type")).toBeNull()

    expect(() => etag(null as any)).toThrow(TypeError)
    expect(() => etag({ weak: "yes" as any })).toThrow(TypeError)
    expect(() => etag({ maxSize: -1 })).toThrow(TypeError)
    expect(() => etag({ maxSize: Number.NaN })).toThrow(TypeError)
    expect(() => etag({ maxSize: "10" as any })).toThrow(TypeError)
    expect(() => etag({ generateDigest: 1 as any })).toThrow(TypeError)
    expect(() => etag({ retainedHeaders: "etag" as any })).toThrow(TypeError)
    expect(() => etag({ retainedHeaders: [1 as any] })).toThrow(TypeError)
    expect(() => etag({ retainedHeaders: ["bad header"] })).toThrow(TypeError)
  })

  test("body read errors propagate and bypass streams remain cancellable", async () => {
    const failing = createApp()
      .use(etag())
      .onError(() => new Response("error", { status: 500 }))
      .get("/failing", () => {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("first-chunk-16kb"))
            },
            pull() {
              throw new Error("stream failed")
            },
          }),
        )
      })
    const failed = await failing.request("/failing")
    expect(failed.status).toBe(500)
    expect(await failed.text()).toBe("error")

    let cancelled = false
    const streamApp = createApp()
      .use(etag({ maxSize: 4 }))
      .get("/cancel", () => {
        let sent = false
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sent) {
                sent = true
                controller.enqueue(encoder.encode("prefix"))
                return
              }
              return new Promise(() => {})
            },
            cancel() {
              cancelled = true
            },
          }),
        )
      })
    const response = await streamApp.request("/cancel")
    expect(response.headers.get("etag")).toBeNull()
    await response.body!.cancel()
    expect(cancelled).toBe(true)
  })

  test("cancels the response body before a matching existing ETag returns 304", async () => {
    let cancelled = false
    const app = createApp()
      .use(etag())
      .get("/stream-etag", () => {
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(encoder.encode("never-sent"))
            },
            cancel() {
              cancelled = true
            },
          }),
          { headers: { etag: 'W/"precomputed"' } },
        )
      })
    const miss = await app.request("/stream-etag", {
      headers: { "if-none-match": '"other"' },
    })
    expect(miss.status).toBe(200)
    await miss.body!.cancel()
    expect(cancelled).toBe(true)
    cancelled = false

    const hit = await app.request("/stream-etag", {
      headers: { "if-none-match": '"precomputed"' },
    })
    expect(hit.status).toBe(304)
    expect(hit.headers.get("etag")).toBe('W/"precomputed"')
    expect(cancelled).toBe(true)
    expect(await hit.text()).toBe("")
  })

  test("reads a lying Content-Length with a bounded collector instead of buffering", async () => {
    let cancelled = false
    const app = createApp()
      .use(etag({ maxSize: 4 }))
      .get("/lying-stream", () => {
        let sent = false
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sent) {
                sent = true
                controller.enqueue(encoder.encode("12345"))
                return
              }
              return new Promise(() => {})
            },
            cancel() {
              cancelled = true
            },
          }),
          { headers: { "content-length": "1", "content-type": "text/plain" } },
        )
      })
    const res = await app.request("/lying-stream")
    expect(res.status).toBe(200)
    expect(res.headers.get("etag")).toBeNull()
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe("12345")
    await reader.cancel()
    expect(cancelled).toBe(true)
  })

  test("middleware can be typed as Middleware and works via runMiddleware", async () => {
    const middleware: Middleware = etag()
    const { response } = await runMiddleware(middleware, {
      req: new Request("http://test.local/", { method: "GET" }),
      terminal: () => new Response("ok"),
    })
    expect(response.headers.get("etag")).not.toBeNull()
  })
})
