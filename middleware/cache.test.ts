import { describe, expect, test } from "bun:test"
import { createApp, type CacheEntry, type CacheStore } from "../index.ts"
import { cache, memoryCacheStore } from "./cache.ts"
import { etag } from "./etag.ts"
import { createClock, runMiddleware, withServer } from "../test/helpers.ts"

const encoder = new TextEncoder()

describe("cache", () => {
  test("serves hits from stored bytes and invokes the handler on misses", async () => {
    let calls = 0
    let hits = 0
    let misses = 0
    const app = createApp()
      .use(
        cache({
          ttlMs: 10_000,
          onHit: (_ctx, key) => {
            hits++
            expect(key).toContain("/data")
          },
          onMiss: (_ctx, key) => {
            misses++
            expect(key).toContain("/data")
          },
        }),
      )
      .get("/data", () => {
        calls++
        return new Response(`payload-${calls}`, {
          headers: { "content-type": "text/plain", "x-custom": "value" },
        })
      })

    const first = await app.request("/data")
    expect(first.status).toBe(200)
    expect(first.headers.get("content-type")).toBe("text/plain")
    expect(first.headers.get("x-custom")).toBe("value")
    expect(await first.text()).toBe("payload-1")

    const second = await app.request("/data")
    expect(second.status).toBe(200)
    expect(second.headers.get("content-type")).toBe("text/plain")
    expect(second.headers.get("x-custom")).toBe("value")
    expect(await second.text()).toBe("payload-1")
    expect(calls).toBe(1)
    expect(hits).toBe(1)
    expect(misses).toBe(1)

    // Each hit gets a fresh Response with its own mutable headers.
    second.headers.set("x-custom", "changed")
    const third = await app.request("/data")
    expect(third.headers.get("x-custom")).toBe("value")
    expect(await third.text()).toBe("payload-1")
    expect(hits).toBe(2)
  })

  test("only caches safe methods and skips non-2xx responses", async () => {
    let postCalls = 0
    let missingCalls = 0
    let noContentCalls = 0
    let resetCalls = 0
    let partialCalls = 0
    let rangeCalls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .post("/post", () => {
        postCalls++
        return new Response("posted")
      })
      .get("/missing", () => {
        missingCalls++
        return new Response("missing", { status: 404 })
      })
      .get("/no-content", () => {
        noContentCalls++
        return new Response(null, { status: 204 })
      })
      .get("/reset", () => {
        resetCalls++
        return new Response(null, { status: 205 })
      })
      .get("/partial", () => {
        partialCalls++
        return new Response("part", { status: 206 })
      })
      .get("/range", () => {
        rangeCalls++
        return new Response("part", { headers: { "content-range": "bytes 0-3/10" } })
      })

    await app.request("/post", { method: "POST" })
    await app.request("/post", { method: "POST" })
    expect(postCalls).toBe(2)

    for (const path of ["/missing", "/no-content", "/reset", "/partial", "/range"]) {
      await app.request(path)
      await app.request(path)
    }
    expect(missingCalls).toBe(2)
    expect(noContentCalls).toBe(2)
    expect(resetCalls).toBe(2)
    expect(partialCalls).toBe(2)
    expect(rangeCalls).toBe(2)
  })

  test("expires entries after ttlMs", async () => {
    const clock = createClock(1_000)
    const restore = clock.install()
    try {
      let calls = 0
      const app = createApp()
        .use(cache({ ttlMs: 100 }))
        .get("/ttl", () => {
          calls++
          return new Response(`call-${calls}`)
        })

      expect(await (await app.request("/ttl")).text()).toBe("call-1")
      expect(await (await app.request("/ttl")).text()).toBe("call-1")
      expect(calls).toBe(1)

      clock.advance(99)
      expect(await (await app.request("/ttl")).text()).toBe("call-1")
      expect(calls).toBe(1)

      clock.advance(1)
      expect(await (await app.request("/ttl")).text()).toBe("call-2")
      expect(calls).toBe(2)
      expect(await (await app.request("/ttl")).text()).toBe("call-2")
      expect(calls).toBe(2)
    } finally {
      restore()
    }
  })

  test("varies keys by configured vary request headers", async () => {
    let calls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000, vary: ["accept-language"] }))
      .get("/lang", (ctx) => {
        calls++
        return new Response(ctx.req.headers.get("accept-language") ?? "none")
      })

    expect(await (await app.request("/lang", { headers: { "accept-language": "en" } })).text()).toBe("en")
    expect(await (await app.request("/lang", { headers: { "accept-language": "fr" } })).text()).toBe("fr")
    expect(await (await app.request("/lang", { headers: { "accept-language": "en" } })).text()).toBe("en")
    expect(await (await app.request("/lang")).text()).toBe("none")
    expect(await (await app.request("/lang", { headers: { "accept-language": "fr" } })).text()).toBe("fr")
    expect(calls).toBe(3)
  })

  test("honors response Vary headers as separate variants", async () => {
    let calls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get("/vary", (ctx) => {
        calls++
        const lang = ctx.req.headers.get("accept-language") ?? "none"
        return new Response(`${lang}:${calls}`, {
          headers: { vary: "Accept-Language, Accept-Encoding" },
        })
      })

    expect(await (await app.request("/vary", { headers: { "accept-language": "en" } })).text()).toBe("en:1")
    expect(await (await app.request("/vary", { headers: { "accept-language": "fr" } })).text()).toBe("fr:2")
    expect(await (await app.request("/vary", { headers: { "accept-language": "en" } })).text()).toBe("en:1")
    expect(
      await (
        await app.request("/vary", {
          headers: { "accept-language": "en", "accept-encoding": "gzip" },
        })
      ).text(),
    ).toBe("en:3")
    expect(await (await app.request("/vary", { headers: { "accept-language": "fr" } })).text()).toBe("fr:2")
    expect(calls).toBe(3)
  })

  test("skips Vary: * responses without caching", async () => {
    let calls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get("/star", () => {
        calls++
        return new Response(`star-${calls}`, { headers: { vary: "*" } })
      })

    expect(await (await app.request("/star")).text()).toBe("star-1")
    expect(await (await app.request("/star")).text()).toBe("star-2")
    expect(calls).toBe(2)
  })

  test("supports keyGenerator and sync/async bypass", async () => {
    let calls = 0
    const app = createApp()
      .use(
        cache({
          ttlMs: 10_000,
          keyGenerator: (ctx) => ctx.req.headers.get("x-tenant") ?? "default",
          bypass: (ctx) => {
            if (ctx.req.headers.get("x-async-bypass") === "1") return Promise.resolve(true)
            return ctx.req.headers.get("x-bypass") === "1"
          },
        }),
      )
      .get("/tenant", (ctx) => {
        calls++
        return new Response(
          `${ctx.req.headers.get("x-tenant") ?? "default"}:${calls}`,
        )
      })

    expect(
      await (await app.request("/tenant", { headers: { "x-tenant": "a" } })).text(),
    ).toBe("a:1")
    expect(
      await (await app.request("/tenant", { headers: { "x-tenant": "b" } })).text(),
    ).toBe("b:2")
    expect(
      await (await app.request("/tenant", { headers: { "x-tenant": "a" } })).text(),
    ).toBe("a:1")
    expect(calls).toBe(2)

    expect(
      await (
        await app.request("/tenant", {
          headers: { "x-tenant": "a", "x-bypass": "1" },
        })
      ).text(),
    ).toBe("a:3")
    expect(
      await (
        await app.request("/tenant", {
          headers: { "x-tenant": "a", "x-async-bypass": "1" },
        })
      ).text(),
    ).toBe("a:4")
    expect(
      await (await app.request("/tenant", { headers: { "x-tenant": "a" } })).text(),
    ).toBe("a:1")
    expect(calls).toBe(4)
  })

  test("skips no-store, private, Set-Cookie, SSE, chunked, and streaming responses", async () => {
    let noStoreCalls = 0
    let privateCalls = 0
    let cookieCalls = 0
    let sseCalls = 0
    let chunkedCalls = 0
    let streamCalls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get("/no-store", () => {
        noStoreCalls++
        return new Response(`no-store-${noStoreCalls}`, {
          headers: { "cache-control": "no-cache, no-store" },
        })
      })
      .get("/private", () => {
        privateCalls++
        return new Response(`private-${privateCalls}`, {
          headers: { "cache-control": "PRIVATE, max-age=60" },
        })
      })
      .get("/cookie", () => {
        cookieCalls++
        const headers = new Headers({ "x-cookie-test": "yes" })
        headers.append("set-cookie", "a=1; Path=/")
        headers.append("set-cookie", "b=2; Path=/")
        return new Response(`cookie-${cookieCalls}`, { headers })
      })
      .get("/sse", () => {
        sseCalls++
        return new Response(`data: ${sseCalls}\n\n`, {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        })
      })
      .get("/chunked", () => {
        chunkedCalls++
        return new Response(`chunked-${chunkedCalls}`, {
          headers: { "transfer-encoding": "chunked" },
        })
      })
      .get("/stream", () => {
        streamCalls++
        return new Response(
          (async function* () {
            yield encoder.encode(`stream-${streamCalls}-`)
            await Bun.sleep(1)
            yield encoder.encode("done")
          })(),
          { headers: { "content-type": "text/plain" } },
        )
      })

    expect(await (await app.request("/no-store")).text()).toBe("no-store-1")
    expect(await (await app.request("/no-store")).text()).toBe("no-store-2")
    expect(noStoreCalls).toBe(2)

    expect(await (await app.request("/private")).text()).toBe("private-1")
    expect(await (await app.request("/private")).text()).toBe("private-2")
    expect(privateCalls).toBe(2)

    const cookie1 = await app.request("/cookie")
    expect(await cookie1.text()).toBe("cookie-1")
    expect(cookie1.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"])
    const cookie2 = await app.request("/cookie")
    expect(await cookie2.text()).toBe("cookie-2")
    expect(cookieCalls).toBe(2)

    expect(await (await app.request("/sse")).text()).toBe("data: 1\n\n")
    expect(await (await app.request("/sse")).text()).toBe("data: 2\n\n")
    expect(sseCalls).toBe(2)

    expect(await (await app.request("/chunked")).text()).toBe("chunked-1")
    expect(await (await app.request("/chunked")).text()).toBe("chunked-2")
    expect(chunkedCalls).toBe(2)

    expect(await (await app.request("/stream")).text()).toBe("stream-1-done")
    expect(await (await app.request("/stream")).text()).toBe("stream-2-done")
    expect(streamCalls).toBe(2)
  })

  test("skips large bodies and preserves them intact", async () => {
    let unknownCalls = 0
    let knownCalls = 0
    let exactCalls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000, maxBodyBytes: 5 }))
      .get("/unknown", () => {
        unknownCalls++
        return new Response(`unknown-${unknownCalls}`)
      })
      .get("/known", () => {
        knownCalls++
        return new Response("1234567890", { headers: { "content-length": "10" } })
      })
      .get("/exact", () => {
        exactCalls++
        return new Response(`exact-${exactCalls}`.slice(0, 5))
      })

    expect(await (await app.request("/unknown")).text()).toBe("unknown-1")
    expect(await (await app.request("/unknown")).text()).toBe("unknown-2")
    expect(unknownCalls).toBe(2)

    expect(await (await app.request("/known")).text()).toBe("1234567890")
    expect(await (await app.request("/known")).text()).toBe("1234567890")
    expect(knownCalls).toBe(2)

    const first = await app.request("/exact")
    expect(await first.text()).toBe("exact")
    const second = await app.request("/exact")
    expect(await second.text()).toBe("exact")
    expect(exactCalls).toBe(1)
  })

  test("coalesces concurrent identical misses (single-flight)", async () => {
    let calls = 0
    let hits = 0
    let misses = 0
    const app = createApp()
      .use(
        cache({
          ttlMs: 10_000,
          onHit: () => hits++,
          onMiss: () => misses++,
        }),
      )
      .get("/slow", async () => {
        calls++
        await Bun.sleep(20)
        return new Response(`slow-${calls}`)
      })

    const responses = await Promise.all([
      app.request("/slow"),
      app.request("/slow"),
      app.request("/slow"),
    ])
    expect(calls).toBe(1)
    expect(misses).toBe(1)
    expect(hits).toBe(2)
    expect(responses[0]).not.toBe(responses[1])
    expect(await Promise.all(responses.map((res) => res.text()))).toEqual([
      "slow-1",
      "slow-1",
      "slow-1",
    ])
  })

  test("does not serialize non-cacheable concurrent misses", async () => {
    let calls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get("/stream-flight", async () => {
        const n = ++calls
        await Bun.sleep(5)
        return new Response(`stream-${n}`, {
          headers: { "cache-control": "no-store" },
        })
      })

    const responses = await Promise.all([
      app.request("/stream-flight"),
      app.request("/stream-flight"),
      app.request("/stream-flight"),
    ])
    expect(calls).toBe(3)
    expect(await Promise.all(responses.map((res) => res.text()))).toEqual([
      "stream-1",
      "stream-2",
      "stream-3",
    ])
  })

  test("bounds memory by maxEntries with LRU eviction", async () => {
    const calls = new Map<string, number>()
    const app = createApp()
      .use(cache({ ttlMs: 10_000, maxEntries: 2 }))
      .get("/:name", (ctx) => {
        const name = ctx.params.name!
        const count = (calls.get(name) ?? 0) + 1
        calls.set(name, count)
        return new Response(`${name}:${count}`)
      })

    expect(await (await app.request("/a")).text()).toBe("a:1")
    expect(await (await app.request("/b")).text()).toBe("b:1")
    // Refresh /a so /b becomes the LRU entry.
    expect(await (await app.request("/a")).text()).toBe("a:1")
    expect(await (await app.request("/c")).text()).toBe("c:1")
    // /b was evicted; /a and /c are both still present and refresh LRU order.
    expect(await (await app.request("/a")).text()).toBe("a:1")
    expect(await (await app.request("/c")).text()).toBe("c:1")
    // /b misses and evicts /a (now the LRU entry).
    expect(await (await app.request("/b")).text()).toBe("b:2")
    expect(await (await app.request("/b")).text()).toBe("b:2")
    expect(await (await app.request("/a")).text()).toBe("a:2")
  })

  test("bounds memory by maxBytes and skips oversized entries", async () => {
    let bigCalls = 0
    const calls = new Map<string, number>()
    const app = createApp()
      .use(cache({ ttlMs: 10_000, maxBytes: 14 }))
      .get("/big", () => {
        bigCalls++
        return new Response("012345678901234")
      })
      .get("/:name", (ctx) => {
        const name = ctx.params.name!
        const count = (calls.get(name) ?? 0) + 1
        calls.set(name, count)
        return new Response(`12345-${name}`)
      })

    expect(await (await app.request("/big")).text()).toBe("012345678901234")
    expect(await (await app.request("/big")).text()).toBe("012345678901234")
    expect(bigCalls).toBe(2)

    expect(await (await app.request("/a")).text()).toBe("12345-a")
    expect(await (await app.request("/b")).text()).toBe("12345-b")
    expect(await (await app.request("/a")).text()).toBe("12345-a")
    expect(await (await app.request("/c")).text()).toBe("12345-c")
    expect(await (await app.request("/a")).text()).toBe("12345-a")
    expect(await (await app.request("/b")).text()).toBe("12345-b")
    expect(calls.get("b")).toBe(2)
  })

  test("supports HEAD hits from cached GET and never poisons GET with HEAD", async () => {
    let calls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get("/head", () => {
        calls++
        return new Response("hello", {
          headers: { "content-type": "text/plain", "x-tag": "head-test" },
        })
      })
      .get("/fresh", () => {
        calls++
        return new Response("fresh-body")
      })
      .head("/head-only", () => {
        calls++
        return new Response(null, { headers: { "x-head-only": "yes" } })
      })

    // HEAD miss runs the handler without storing a GET entry.
    const freshHead = await app.request("/fresh", { method: "HEAD" })
    expect(freshHead.status).toBe(200)
    expect(await freshHead.text()).toBe("")
    expect(calls).toBe(1)
    const freshGet = await app.request("/fresh")
    expect(await freshGet.text()).toBe("fresh-body")
    expect(calls).toBe(2)

    const get = await app.request("/head")
    expect(await get.text()).toBe("hello")
    expect(calls).toBe(3)
    const headHit = await app.request("/head", { method: "HEAD" })
    expect(headHit.status).toBe(200)
    expect(headHit.headers.get("content-type")).toBe("text/plain")
    expect(headHit.headers.get("x-tag")).toBe("head-test")
    expect(headHit.headers.get("content-length")).toBe("5")
    expect(await headHit.text()).toBe("")
    expect(calls).toBe(3)

    await app.request("/head-only", { method: "HEAD" })
    await app.request("/head-only", { method: "HEAD" })
    expect(calls).toBe(5)
  })

  test("bypasses Authorization requests unless cacheAuthenticated is enabled", async () => {
    let calls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get("/auth", (ctx) => {
        calls++
        return new Response(`${ctx.req.headers.get("authorization") ?? "anon"}:${calls}`)
      })

    expect(
      await (await app.request("/auth", { headers: { authorization: "Bearer a" } })).text(),
    ).toBe("Bearer a:1")
    expect(await (await app.request("/auth")).text()).toBe("anon:2")
    expect(
      await (await app.request("/auth", { headers: { authorization: "Bearer a" } })).text(),
    ).toBe("Bearer a:3")
    expect(calls).toBe(3)

    let authedCalls = 0
    const authed = createApp()
      .use(cache({ ttlMs: 10_000, cacheAuthenticated: true }))
      .get("/auth", (ctx) => {
        authedCalls++
        return new Response(`${ctx.req.headers.get("authorization") ?? "anon"}:${authedCalls}`)
      })
    expect(
      await (await authed.request("/auth", { headers: { authorization: "Bearer a" } })).text(),
    ).toBe("Bearer a:1")
    expect(
      await (await authed.request("/auth", { headers: { authorization: "Bearer a" } })).text(),
    ).toBe("Bearer a:1")
    expect(authedCalls).toBe(1)
  })

  test("honors request Cache-Control: no-store and no-cache", async () => {
    let calls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get("/req-cc", () => {
        calls++
        return new Response(`call-${calls}`)
      })

    expect(
      await (
        await app.request("/req-cc", { headers: { "cache-control": "no-store" } })
      ).text(),
    ).toBe("call-1")
    expect(
      await (
        await app.request("/req-cc", { headers: { "cache-control": "no-cache" } })
      ).text(),
    ).toBe("call-2")
    expect(await (await app.request("/req-cc")).text()).toBe("call-3")
    expect(await (await app.request("/req-cc")).text()).toBe("call-3")
    expect(calls).toBe(3)
  })

  test("works with a pluggable async fake store", async () => {
    const map = new Map<string, CacheEntry>()
    const calls = { get: 0, set: 0, delete: 0 }
    const store: CacheStore = {
      async get(key) {
        calls.get++
        return map.get(key)
      },
      async set(key, entry) {
        calls.set++
        map.set(key, entry)
      },
      async delete(key) {
        calls.delete++
        map.delete(key)
      },
    }
    let handlerCalls = 0
    const middleware = cache({
      ttlMs: 10_000,
      store,
      keyGenerator: (ctx) => ctx.req.url,
    })
    const app = createApp()
      .use(middleware)
      .get("/fake", () => {
        handlerCalls++
        return new Response(`fake-${handlerCalls}`)
      })

    expect(await (await app.request("/fake")).text()).toBe("fake-1")
    expect(await (await app.request("/fake")).text()).toBe("fake-1")
    expect(handlerCalls).toBe(1)
    expect(calls.get).toBeGreaterThanOrEqual(2)
    expect(calls.set).toBe(1)
    expect(map.size).toBe(1)

    await middleware.invalidate("http://localhost/fake")
    expect(map.size).toBe(0)
    expect(await (await app.request("/fake")).text()).toBe("fake-2")
    expect(handlerCalls).toBe(2)

    await middleware.clear()
    expect(map.size).toBe(0)
    expect(await (await app.request("/fake")).text()).toBe("fake-3")
    expect(handlerCalls).toBe(3)
  })

  test("supports tag and key invalidation", async () => {
    let calls = 0
    const middleware = cache({
      ttlMs: 10_000,
      keyGenerator: (ctx) => new URL(ctx.req.url).pathname,
      tags: (ctx) => {
        const path = new URL(ctx.req.url).pathname
        return [path.startsWith("/group-a") ? "group-a" : "group-b"]
      },
    })
    const app = createApp()
      .use(middleware)
      .get("/group-a/:id", () => {
        calls++
        return new Response(`a:${calls}`)
      })
      .get("/group-b/:id", () => {
        calls++
        return new Response(`b:${calls}`)
      })

    expect(await (await app.request("/group-a/1")).text()).toBe("a:1")
    expect(await (await app.request("/group-b/1")).text()).toBe("b:2")
    expect(await (await app.request("/group-a/1")).text()).toBe("a:1")
    expect(calls).toBe(2)

    await middleware.invalidateTag("group-a")
    expect(await (await app.request("/group-a/1")).text()).toBe("a:3")
    expect(await (await app.request("/group-b/1")).text()).toBe("b:2")

    await middleware.invalidate("/group-b/1")
    expect(await (await app.request("/group-b/1")).text()).toBe("b:4")

    await middleware.clear()
    expect(await (await app.request("/group-a/1")).text()).toBe("a:5")
    expect(calls).toBe(5)
  })

  test("supports static tags and a fake store without deleteByTag/clear", async () => {
    const map = new Map<string, CacheEntry>()
    const calls = { delete: 0 }
    const store: CacheStore = {
      get: (key) => map.get(key),
      set: (key, entry) => {
        map.set(key, entry)
      },
      delete: (key) => {
        calls.delete++
        map.delete(key)
      },
    }
    let handlerCalls = 0
    const middleware = cache({
      ttlMs: 10_000,
      store,
      tags: ["static"],
      keyGenerator: (ctx) => new URL(ctx.req.url).pathname,
    })
    const app = createApp()
      .use(middleware)
      .get("/:name", (ctx) => {
        handlerCalls++
        return new Response(`${ctx.params.name}:${handlerCalls}`)
      })

    expect(await (await app.request("/a")).text()).toBe("a:1")
    expect(await (await app.request("/b")).text()).toBe("b:2")
    expect(map.size).toBe(2)
    await middleware.invalidateTag("static")
    expect(map.size).toBe(0)
    expect(calls.delete).toBe(2)
    expect(await (await app.request("/a")).text()).toBe("a:3")
    await middleware.clear()
    expect(map.size).toBe(0)
  })

  test("uses custom store deleteByTag and clear when provided", async () => {
    const map = new Map<string, CacheEntry>()
    const calls = { deleteByTag: 0, clear: 0 }
    const store: CacheStore = {
      get: (key) => map.get(key),
      set: (key, entry) => {
        map.set(key, entry)
      },
      delete: (key) => {
        map.delete(key)
      },
      deleteByTag: (tag) => {
        calls.deleteByTag++
        let removed = 0
        for (const [key, entry] of [...map]) {
          if (entry.tags?.includes(tag)) {
            map.delete(key)
            removed++
          }
        }
        return removed
      },
      clear: () => {
        calls.clear++
        map.clear()
      },
    }
    const middleware = cache({ ttlMs: 10_000, store, tags: ["t"] })
    const app = createApp()
      .use(middleware)
      .get("/x", () => new Response("x"))
    await app.request("/x")
    expect(map.size).toBe(1)
    await middleware.invalidateTag("t")
    expect(calls.deleteByTag).toBe(1)
    expect(map.size).toBe(0)
    await app.request("/x")
    await middleware.clear()
    expect(calls.clear).toBe(1)
    expect(map.size).toBe(0)
  })

  test("works over a real Bun.serve server", async () => {
    let calls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000, vary: ["accept-language"] }))
      .get("/wire", (ctx) => {
        calls++
        return new Response(`wire:${ctx.req.headers.get("accept-language") ?? "none"}:${calls}`, {
          headers: { "x-wire": "yes", "content-type": "text/plain" },
        })
      })
      .post("/wire", () => new Response("posted"))

    await withServer(app, async ({ fetch }) => {
      const first = await fetch("/wire", { headers: { "accept-language": "en" } })
      expect(await first.text()).toBe("wire:en:1")
      expect(first.headers.get("x-wire")).toBe("yes")
      const hit = await fetch("/wire", { headers: { "accept-language": "en" } })
      expect(await hit.text()).toBe("wire:en:1")
      expect(hit.headers.get("x-wire")).toBe("yes")
      expect(calls).toBe(1)

      const other = await fetch("/wire", { headers: { "accept-language": "fr" } })
      expect(await other.text()).toBe("wire:fr:2")

      const head = await fetch("/wire", {
        method: "HEAD",
        headers: { "accept-language": "en" },
      })
      expect(head.status).toBe(200)
      expect(head.headers.get("x-wire")).toBe("yes")
      expect(head.headers.get("content-length")).toBe("9")
      expect(await head.text()).toBe("")

      await fetch("/wire", { method: "POST" })
      await fetch("/wire", { method: "POST" })
      expect(calls).toBe(2)
    })
  })

  test("caches empty bodies and invalidates response-vary and configured-vary keys", async () => {
    let emptyCalls = 0
    const emptyApp = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get("/empty", () => {
        emptyCalls++
        return new Response(null, { status: 200 })
      })
    const empty1 = await emptyApp.request("/empty")
    expect(await empty1.text()).toBe("")
    const empty2 = await emptyApp.request("/empty")
    expect(await empty2.text()).toBe("")
    expect(emptyCalls).toBe(1)

    let varyCalls = 0
    const varyMiddleware = cache({
      ttlMs: 10_000,
      keyGenerator: (ctx) => new URL(ctx.req.url).pathname,
    })
    const varyApp = createApp()
      .use(varyMiddleware)
      .get("/rv", (ctx) => {
        varyCalls++
        return new Response(`${ctx.req.headers.get("accept-language")}:${varyCalls}`, {
          headers: { vary: "Accept-Language" },
        })
      })
    expect(await (await varyApp.request("/rv", { headers: { "accept-language": "en" } })).text()).toBe("en:1")
    expect(await (await varyApp.request("/rv", { headers: { "accept-language": "fr" } })).text()).toBe("fr:2")
    expect(await (await varyApp.request("/rv", { headers: { "accept-language": "en" } })).text()).toBe("en:1")
    await varyMiddleware.invalidate("/rv")
    expect(await (await varyApp.request("/rv", { headers: { "accept-language": "en" } })).text()).toBe("en:3")
    expect(await (await varyApp.request("/rv", { headers: { "accept-language": "fr" } })).text()).toBe("fr:4")

    let configuredCalls = 0
    const configuredMiddleware = cache({
      ttlMs: 10_000,
      vary: "accept-language",
      keyGenerator: (ctx) => new URL(ctx.req.url).pathname,
    })
    const configuredApp = createApp()
      .use(configuredMiddleware)
      .get("/cv", (ctx) => {
        configuredCalls++
        return new Response(`${ctx.req.headers.get("accept-language")}:${configuredCalls}`)
      })
    expect(
      await (await configuredApp.request("/cv", { headers: { "accept-language": "en" } })).text(),
    ).toBe("en:1")
    expect(
      await (await configuredApp.request("/cv", { headers: { "accept-language": "en" } })).text(),
    ).toBe("en:1")
    await configuredMiddleware.invalidate("/cv")
    expect(
      await (await configuredApp.request("/cv", { headers: { "accept-language": "en" } })).text(),
    ).toBe("en:2")
  })

  test("supports async stores with response Vary variants and fallback tag cleanup", async () => {
    const map = new Map<string, CacheEntry>()
    const store: CacheStore = {
      get: async (key) => map.get(key),
      set: async (key, entry) => {
        map.set(key, entry)
      },
      delete: async (key) => {
        map.delete(key)
      },
    }
    let calls = 0
    const middleware = cache({
      ttlMs: 10_000,
      store,
      tags: ["variant"],
    })
    const app = createApp()
      .use(middleware)
      .get("/async-vary", (ctx) => {
        calls++
        return new Response(`${ctx.req.headers.get("accept-language")}:${calls}`, {
          headers: { vary: "Accept-Language" },
        })
      })

    expect(
      await (await app.request("/async-vary", { headers: { "accept-language": "en" } })).text(),
    ).toBe("en:1")
    expect(
      await (await app.request("/async-vary", { headers: { "accept-language": "fr" } })).text(),
    ).toBe("fr:2")
    expect(
      await (await app.request("/async-vary", { headers: { "accept-language": "en" } })).text(),
    ).toBe("en:1")
    expect(calls).toBe(2)
    expect(map.size).toBe(2)
    await middleware.invalidateTag("variant")
    expect(map.size).toBe(0)
    expect(
      await (await app.request("/async-vary", { headers: { "accept-language": "en" } })).text(),
    ).toBe("en:3")
  })

  test("updates fallback tag bookkeeping when a key is overwritten", async () => {
    const clock = createClock(1_000)
    const restore = clock.install()
    try {
      const map = new Map<string, CacheEntry>()
      const store: CacheStore = {
        get: (key) => map.get(key),
        set: (key, entry) => {
          map.set(key, entry)
        },
        delete: (key) => {
          map.delete(key)
        },
      }
      let version = 0
      const middleware = cache({
        ttlMs: 10,
        store,
        tags: () => [`v${++version}`],
      })
      const app = createApp()
        .use(middleware)
        .get("/overwrite", () => new Response(`v${version}`))
      expect(await (await app.request("/overwrite")).text()).toBe("v0")
      clock.advance(11)
      expect(await (await app.request("/overwrite")).text()).toBe("v1")
      expect(map.size).toBe(1)
      await middleware.invalidateTag("v1")
      expect(map.size).toBe(1)
      await middleware.invalidateTag("v2")
      expect(map.size).toBe(0)
    } finally {
      restore()
    }
  })

  test("handles async bypass false, invalid vary, and non-Response terminals", async () => {
    let calls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000, bypass: async () => false }))
      .get("/bypass-false", () => {
        calls++
        return new Response(`call-${calls}`)
      })
    expect(await (await app.request("/bypass-false")).text()).toBe("call-1")
    expect(await (await app.request("/bypass-false")).text()).toBe("call-1")
    expect(calls).toBe(1)

    expect(() => cache({ vary: {} as any })).toThrow(TypeError)

    const { response } = await runMiddleware(cache(), {
      terminal: () => undefined as any,
    })
    expect(response).toBeUndefined()
  })

  test("handles multi-chunk bodies, body errors, cancellation, and locked bodies", async () => {
    let multiCalls = 0
    const multi = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get(
        "/multi",
        () => {
          multiCalls++
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode("hello"))
                controller.enqueue(encoder.encode("world"))
                controller.close()
              },
            }),
            { headers: { "content-type": "text/plain" } },
          )
        },
      )
    expect(await (await multi.request("/multi")).text()).toBe("helloworld")
    expect(await (await multi.request("/multi")).text()).toBe("helloworld")
    expect(multiCalls).toBe(1)

    const failing = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get(
        "/fail-stream",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              async pull() {
                throw new Error("stream boom")
              },
            }),
            { headers: { "content-type": "text/plain" } },
          ),
      )
    const failed = await failing.request("/fail-stream")
    await expect(failed.text()).rejects.toThrow("stream boom")

    let cancelled = false
    const cancellable = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get(
        "/cancel",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                await Bun.sleep(1)
                controller.enqueue(encoder.encode("chunk"))
              },
              cancel() {
                cancelled = true
              },
            }),
            { headers: { "content-type": "text/plain" } },
          ),
      )
    const cancelRes = await cancellable.request("/cancel")
    const reader = cancelRes.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("chunk")
    await reader.cancel("stop")
    expect(cancelled).toBe(true)

    let lockedError: unknown
    const locked = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .onError((error) => {
        lockedError = error
        return new Response("error", { status: 500 })
      })
      .get("/locked", () => {
        const res = new Response("locked")
        res.body!.getReader()
        return res
      })
    expect((await locked.request("/locked")).status).toBe(500)
    expect(lockedError).toBeInstanceOf(TypeError)

    let asyncError: unknown
    const asyncThrow = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .onError((error) => {
        asyncError = error
        return new Response("error", { status: 500 })
      })
      .get("/async-throw", async () => {
        await Bun.sleep(1)
        throw new Error("async handler boom")
      })
    expect((await asyncThrow.request("/async-throw")).status).toBe(500)
    expect(asyncError instanceof Error ? asyncError.message : "").toContain("async handler boom")
  })

  test("handles drainBody errors and oversized async streams", async () => {
    const encoder2 = new TextEncoder()
    let drainError: unknown
    const errorStream = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .onError((error) => {
        drainError = error
        return new Response("error", { status: 500 })
      })
      .get(
        "/drain-error",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder2.encode("first"))
              },
              async pull() {
                throw new Error("drain boom")
              },
            }),
            { headers: { "content-type": "text/plain" } },
          ),
      )
    const errorRes = await errorStream.request("/drain-error")
    expect(errorRes.status).toBe(500)
    expect(drainError instanceof Error ? drainError.message : "").toContain("drain boom")

    const oversized = createApp()
      .use(cache({ ttlMs: 10_000, maxBodyBytes: 4 }))
      .get(
        "/drain-large",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder2.encode("abc"))
              },
              async pull(controller) {
                await Bun.sleep(1)
                controller.enqueue(encoder2.encode("def"))
                controller.close()
              },
            }),
            { headers: { "content-type": "text/plain" } },
          ),
      )
    const largeRes = await oversized.request("/drain-large")
    expect(await largeRes.text()).toBe("abcdef")
  })

  test("validates options and stores", () => {
    expect(() => cache(null as any)).toThrow(TypeError)
    expect(() => cache({ ttlMs: 0 })).toThrow(TypeError)
    expect(() => cache({ ttlMs: Number.NaN })).toThrow(TypeError)
    expect(() => cache({ ttlMs: "10" as any })).toThrow(TypeError)
    expect(() => cache({ maxEntries: 0 })).toThrow(TypeError)
    expect(() => cache({ maxEntries: 1.5 })).toThrow(TypeError)
    expect(() => cache({ maxBytes: -1 })).toThrow(TypeError)
    expect(() => cache({ maxBodyBytes: -1 })).toThrow(TypeError)
    expect(() => cache({ maxBodyBytes: Number.NaN })).toThrow(TypeError)
    expect(() => cache({ vary: [""] })).toThrow(TypeError)
    expect(() => cache({ vary: ["bad header"] })).toThrow(TypeError)
    expect(() => cache({ vary: [1 as any] })).toThrow(TypeError)
    expect(() => cache({ keyGenerator: 1 as any })).toThrow(TypeError)
    expect(() => cache({ bypass: 1 as any })).toThrow(TypeError)
    expect(() => cache({ onHit: 1 as any })).toThrow(TypeError)
    expect(() => cache({ onMiss: 1 as any })).toThrow(TypeError)
    expect(() => cache({ tags: "all" as any })).toThrow(TypeError)
    expect(() => cache({ tags: [1 as any] })).toThrow(TypeError)
    expect(() => cache({ cacheAuthenticated: "yes" as any })).toThrow(TypeError)
    expect(() => cache({ cacheCookies: "yes" as any })).toThrow(TypeError)
    expect(() => cache({ store: {} as any })).toThrow(TypeError)
    expect(() => cache({ keyGenerator: () => 1 as any })).not.toThrow()
    expect(() => memoryCacheStore(null as any)).toThrow(TypeError)
    expect(() => memoryCacheStore({ maxEntries: 0 })).toThrow(TypeError)
    expect(() => memoryCacheStore({ maxBytes: -1 })).toThrow(TypeError)
  })

  test("propagates handler, tags, and store errors", async () => {
    const expectCaught = async (app: ReturnType<typeof createApp>, path: string, message: string) => {
      let caught: unknown
      app.onError((error) => {
        caught = error
        return new Response("error", { status: 500 })
      })
      const res = await app.request(path)
      expect(res.status).toBe(500)
      expect(caught instanceof Error ? caught.message : String(caught)).toContain(message)
    }

    const handlerError = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get("/boom", () => {
        throw new Error("handler boom")
      })
    await expectCaught(handlerError, "/boom", "handler boom")

    const tagsError = createApp()
      .use(
        cache({
          ttlMs: 10_000,
          tags: () => {
            throw new Error("tags boom")
          },
        }),
      )
      .get("/tags", () => new Response("ok"))
    await expectCaught(tagsError, "/tags", "tags boom")

    const badTags = createApp()
      .use(cache({ ttlMs: 10_000, tags: (() => "bad") as any }))
      .get("/bad-tags", () => new Response("ok"))
    await expectCaught(badTags, "/bad-tags", "tags function must return")

    const badTagItem = createApp()
      .use(cache({ ttlMs: 10_000, tags: (() => [1]) as any }))
      .get("/bad-tag-item", () => new Response("ok"))
    await expectCaught(badTagItem, "/bad-tag-item", "tags must contain strings")

    const storeError = createApp()
      .use(
        cache({
          ttlMs: 10_000,
          store: {
            get: () => undefined,
            set: () => {
              throw new Error("store boom")
            },
            delete: () => {},
          },
        }),
      )
      .get("/store", () => new Response("ok"))
    await expectCaught(storeError, "/store", "store boom")
  })

  test("handles sync and async store rejections and memory store validation", async () => {
    const memory = memoryCacheStore({ maxEntries: 2, maxBytes: 100 })
    const entry: CacheEntry = {
      status: 200,
      statusText: "OK",
      headers: [["content-type", "text/plain"]],
      body: encoder.encode("hi"),
      expiresAt: Date.now() + 1000,
    }
    memory.set("k", entry)
    expect(memory.get("k")).toBe(entry)
    expect(memory.deleteByTag("missing")).toBe(0)
    expect(() => memory.set("bad", { ...entry, body: "no" as any })).toThrow(TypeError)
    memory.set("expired", { ...entry, expiresAt: Date.now() - 1 })
    expect(memory.get("expired")).toBeUndefined()
    memory.delete("k")
    expect(memory.get("k")).toBeUndefined()
    memory.clear()

    const expectCaught = async (app: ReturnType<typeof createApp>, path: string, message: string) => {
      let caught: unknown
      app.onError((error) => {
        caught = error
        return new Response("error", { status: 500 })
      })
      const res = await app.request(path, { headers: { "x-bad-key": "1" } })
      expect(res.status).toBe(500)
      expect(caught instanceof Error ? caught.message : String(caught)).toContain(message)
    }

    const badKey = createApp()
      .use(
        cache({
          ttlMs: 10_000,
          keyGenerator: (ctx) => {
            if (ctx.req.headers.has("x-bad-key")) return 1 as any
            return ctx.req.url
          },
        }),
      )
      .get("/key", () => new Response("ok"))
    await expectCaught(badKey, "/key", "keyGenerator must return a string")

    const asyncStoreReject = createApp()
      .use(
        cache({
          ttlMs: 10_000,
          store: {
            get: async () => {
              throw new Error("get boom")
            },
            set: async () => {},
            delete: async () => {},
          },
        }),
      )
      .get("/async-get", () => new Response("ok"))
    await expectCaught(asyncStoreReject, "/async-get", "get boom")

    const asyncSetReject = createApp()
      .use(
        cache({
          ttlMs: 10_000,
          store: {
            get: () => undefined,
            set: async () => {
              throw new Error("async set boom")
            },
            delete: async () => {},
          },
        }),
      )
      .get("/async-set", () => new Response("ok"))
    await expectCaught(asyncSetReject, "/async-set", "async set boom")
  })

  test("bypasses cookie-bearing requests by default to avoid session leaks", async () => {
    let calls = 0
    const app = createApp()
      .use(async (ctx, next) => {
        const cookie = ctx.req.headers.get("cookie")
        if (cookie?.startsWith("sid=")) {
          ;(ctx.state as { user?: string }).user = cookie.slice(4)
        }
        return next(ctx)
      })
      .use(cache({ ttlMs: 10_000 }))
      .get("/me", (ctx) => {
        calls++
        return new Response(String((ctx.state as { user?: string }).user ?? "anon"))
      })

    expect(await (await app.request("/me", { headers: { cookie: "sid=alice" } })).text()).toBe("alice")
    expect(await (await app.request("/me", { headers: { cookie: "sid=bob" } })).text()).toBe("bob")
    expect(await (await app.request("/me")).text()).toBe("anon")
    expect(await (await app.request("/me")).text()).toBe("anon")
    expect(calls).toBe(3)
    expect(await (await app.request("/me", { headers: { cookie: "sid=alice" } })).text()).toBe("alice")
    expect(calls).toBe(4)

    let optedCalls = 0
    const opted = createApp()
      .use(cache({ ttlMs: 10_000, cacheCookies: true }))
      .get("/public", () => {
        optedCalls++
        return new Response(`public-${optedCalls}`)
      })
    expect(
      await (await opted.request("/public", { headers: { cookie: "theme=dark" } })).text(),
    ).toBe("public-1")
    expect(
      await (await opted.request("/public", { headers: { cookie: "theme=light" } })).text(),
    ).toBe("public-1")
    expect(optedCalls).toBe(1)
  })

  test("bypasses cache lookup and storage for range and conditional requests", async () => {
    let calls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .use(etag())
      .get("/cond", (ctx) => {
        calls++
        if (ctx.req.headers.get("range") === "bytes=0-1") {
          return new Response("he", {
            status: 206,
            headers: { "content-range": "bytes 0-1/5" },
          })
        }
        return new Response("hello")
      })

    const first = await app.request("/cond")
    const tag = first.headers.get("etag")
    expect(tag).toBeTruthy()
    expect(await first.text()).toBe("hello")

    const hit = await app.request("/cond")
    expect(hit.status).toBe(200)
    expect(await hit.text()).toBe("hello")
    expect(calls).toBe(1)

    const notModified = await app.request("/cond", {
      headers: { "if-none-match": tag! },
    })
    expect(notModified.status).toBe(304)
    expect(await notModified.text()).toBe("")
    expect(calls).toBe(2)

    const ranged = await app.request("/cond", { headers: { range: "bytes=0-1" } })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get("content-range")).toBe("bytes 0-1/5")
    expect(await ranged.text()).toBe("he")
    expect(calls).toBe(3)

    const afterRange = await app.request("/cond")
    expect(afterRange.status).toBe(200)
    expect(await afterRange.text()).toBe("hello")
    expect(calls).toBe(3)

    const conditionalHeaders = [
      "if-range",
      "if-modified-since",
      "if-match",
      "if-unmodified-since",
    ]
    for (const header of conditionalHeaders) {
      const value =
        header === "if-modified-since" ? "Wed, 21 Oct 2015 07:28:00 GMT" : '"tag"'
      const res = await app.request("/cond", { headers: { [header]: value } })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("hello")
    }
    expect(calls).toBe(3 + conditionalHeaders.length)

    let coldCalls = 0
    const cold = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .get("/cold", () => {
        coldCalls++
        return new Response(`cold-${coldCalls}`)
      })
    expect(
      await (await cold.request("/cold", { headers: { "if-none-match": '"x"' } })).text(),
    ).toBe("cold-1")
    expect(await (await cold.request("/cold")).text()).toBe("cold-2")
    expect(coldCalls).toBe(2)
  })

  test("invalidateTag purges tracked vary metadata with deleteByTag stores", async () => {
    const map = new Map<string, CacheEntry>()
    const calls = { get: 0, delete: 0, deleteByTag: 0 }
    const store: CacheStore = {
      get: (key) => {
        calls.get++
        return map.get(key)
      },
      set: (key, entry) => {
        map.set(key, entry)
      },
      delete: (key) => {
        calls.delete++
        map.delete(key)
      },
      deleteByTag: (tag) => {
        calls.deleteByTag++
        let removed = 0
        for (const [key, entry] of map) {
          if (entry.tags?.includes(tag)) {
            map.delete(key)
            removed++
          }
        }
        return removed
      },
    }
    let handlerCalls = 0
    const middleware = cache({
      ttlMs: 10_000,
      store,
      tags: ["t"],
      keyGenerator: (ctx) => new URL(ctx.req.url).pathname,
    })
    const app = createApp()
      .use(middleware)
      .get("/rv", (ctx) => {
        handlerCalls++
        return new Response(`${ctx.req.headers.get("accept-language")}:${handlerCalls}`, {
          headers: { vary: "Accept-Language" },
        })
      })

    expect(
      await (await app.request("/rv", { headers: { "accept-language": "en" } })).text(),
    ).toBe("en:1")
    expect(map.size).toBe(1)
    await middleware.invalidateTag("t")
    expect(calls.deleteByTag).toBe(1)
    expect(map.size).toBe(0)
    expect(calls.delete).toBe(0)

    await middleware.clear()
    expect(calls.delete).toBe(0)

    calls.get = 0
    expect(
      await (await app.request("/rv", { headers: { "accept-language": "en" } })).text(),
    ).toBe("en:2")
    expect(calls.get).toBe(1)
  })

  test("prunes expired derived-key metadata on lookup miss", async () => {
    const clock = createClock(1_000)
    const restore = clock.install()
    try {
      const map = new Map<string, CacheEntry>()
      const calls = { delete: 0 }
      const store: CacheStore = {
        get: (key) => map.get(key),
        set: (key, entry) => {
          map.set(key, entry)
        },
        delete: (key) => {
          calls.delete++
          map.delete(key)
        },
      }
      let handlerCalls = 0
      const middleware = cache({
        ttlMs: 10,
        store,
        tags: ["t"],
        keyGenerator: (ctx) => new URL(ctx.req.url).pathname,
      })
      const app = createApp()
        .use(middleware)
        .get("/rv", (ctx) => {
          handlerCalls++
          if (ctx.req.headers.has("x-no-store")) {
            return new Response("nostore", { headers: { "cache-control": "no-store" } })
          }
          return new Response(`${ctx.req.headers.get("accept-language")}:${handlerCalls}`, {
            headers: { vary: "Accept-Language" },
          })
        })

      expect(
        await (await app.request("/rv", { headers: { "accept-language": "en" } })).text(),
      ).toBe("en:1")
      expect(map.size).toBe(1)
      clock.advance(11)
      expect(
        await (
          await app.request("/rv", {
            headers: { "accept-language": "en", "x-no-store": "1" },
          })
        ).text(),
      ).toBe("nostore")

      calls.delete = 0
      await middleware.invalidateTag("t")
      expect(calls.delete).toBe(0)
      await middleware.invalidate("/rv")
      expect(calls.delete).toBe(1)
    } finally {
      restore()
    }
  })

  test("prunes derived-key metadata on memory store LRU eviction", async () => {
    const store = memoryCacheStore({ maxEntries: 2 })
    const deleted: string[] = []
    const originalDelete = store.delete
    store.delete = (key) => {
      deleted.push(key)
      originalDelete(key)
    }
    const middleware = cache({
      ttlMs: 10_000,
      store,
      tags: ["t"],
      keyGenerator: (ctx) => new URL(ctx.req.url).pathname,
    })
    const app = createApp()
      .use(middleware)
      .get("/:name", (ctx) => {
        if (ctx.params.name === "rv") {
          return new Response("rv", { headers: { vary: "Accept-Language" } })
        }
        return new Response(ctx.params.name!)
      })

    await app.request("/rv", { headers: { "accept-language": "en" } })
    await app.request("/a")
    await app.request("/b")
    deleted.length = 0
    await middleware.invalidate("/rv")
    expect(deleted).toEqual(["/rv"])
  })

  test("memoryCacheStore deleteByTag removes every tagged entry while iterating", () => {
    const store = memoryCacheStore()
    const entry = (tag: string): CacheEntry => ({
      status: 200,
      statusText: "OK",
      headers: [],
      body: encoder.encode(tag),
      expiresAt: Date.now() + 10_000,
      tags: [tag],
    })
    store.set("a", entry("t"))
    store.set("b", entry("t"))
    store.set("c", entry("u"))
    expect(store.deleteByTag("t")).toBe(2)
    expect(store.get("a")).toBeUndefined()
    expect(store.get("b")).toBeUndefined()
    expect(store.get("c")).toBeDefined()
  })
})
