import { describe, expect, test } from "bun:test"
import { memoryStore, rateLimit } from "./rate-limit.ts"

function makeCtx(headers?: RequestInit["headers"]): any {
  const init = headers === undefined ? undefined : { headers }
  return { req: new Request("http://x/", init), params: {}, state: {} }
}

const okNext = async () => new Response("ok")

async function withClock<T>(
  start: number,
  fn: (advance: (ms: number) => void) => Promise<T>,
): Promise<T> {
  const realNow = Date.now
  let now = start
  ;(Date as any).now = () => now
  try {
    return await fn((ms) => {
      now += ms
    })
  } finally {
    ;(Date as any).now = realNow
  }
}

describe("rate-limit oracle", () => {
  test("rejects invalid windowMs at construction", () => {
    for (const windowMs of [0, -1, -Infinity, NaN, Infinity]) {
      expect(() => rateLimit({ windowMs })).toThrow(TypeError)
    }
  })

  test("rejects invalid limit at construction", () => {
    for (const limit of [NaN, -1, 1.5, Infinity]) {
      expect(() => rateLimit({ limit })).toThrow(TypeError)
    }
  })

  test("rejects non-function key/onLimit/skip at construction", () => {
    expect(() => rateLimit({ key: "x" as any })).toThrow(TypeError)
    expect(() => rateLimit({ onLimit: "x" as any })).toThrow(TypeError)
    expect(() => rateLimit({ skip: "x" as any })).toThrow(TypeError)
  })

  test("rejects invalid store at construction", () => {
    for (const store of [null, {}, { incr: 123 }] as any[]) {
      expect(() => rateLimit({ store })).toThrow(TypeError)
    }
  })

  test("rejects null options and invalid trustForwardedFor/prefix", () => {
    expect(() => rateLimit(null as any)).toThrow(TypeError)
    expect(() => rateLimit({ trustForwardedFor: "yes" as any })).toThrow(TypeError)
    expect(() => rateLimit({ prefix: 1 as any })).toThrow(TypeError)
  })

  test("memoryStore rejects invalid maxEntries", () => {
    for (const maxEntries of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => memoryStore({ maxEntries })).toThrow(TypeError)
    }
  })

  test("limit=0 returns 429 for every request without calling downstream", async () => {
    let calls = 0
    const mw = rateLimit({ windowMs: 60_000, limit: 0 })
    const next = async () => {
      calls++
      return new Response("ok")
    }

    for (let i = 0; i < 3; i++) {
      const res = await mw(makeCtx(), next)
      expect(res.status).toBe(429)
    }
    expect(calls).toBe(0)
  })

  test("429 response has Retry-After and exact x-ratelimit-* headers", async () => {
    await withClock(1_000_000, async () => {
      const store = {
        async incr() {
          return { count: 1, resetAt: 1_005_000 }
        },
      }
      const mw = rateLimit({ windowMs: 60_000, limit: 0, store })
      const res = await mw(makeCtx(), okNext)

      expect(res.status).toBe(429)
      expect(res.headers.get("retry-after")).toBe("5")
      expect(res.headers.get("x-ratelimit-limit")).toBe("0")
      expect(res.headers.get("x-ratelimit-remaining")).toBe("0")
      expect(res.headers.get("x-ratelimit-reset")).toBe("5")
      expect(await res.json()).toEqual({
        error: { code: "too_many_requests", message: "Too Many Requests" },
      })
    })
  })

  test("computes remaining and ceil reset seconds for an allowed request", async () => {
    await withClock(2_000_000, async () => {
      const store = {
        async incr() {
          return { count: 1, resetAt: 2_002_500 }
        },
      }
      const mw = rateLimit({ windowMs: 60_000, limit: 3, store })
      const res = await mw(makeCtx(), okNext)

      expect(res.status).toBe(200)
      expect(res.headers.get("x-ratelimit-limit")).toBe("3")
      expect(res.headers.get("x-ratelimit-remaining")).toBe("2")
      expect(res.headers.get("x-ratelimit-reset")).toBe("3")
      expect(res.headers.has("retry-after")).toBe(false)
      expect(await res.text()).toBe("ok")
    })
  })

  test("count equal to limit is allowed with remaining=0 and no Retry-After", async () => {
    await withClock(3_000_000, async () => {
      const store = {
        async incr() {
          return { count: 2, resetAt: 3_001_500 }
        },
      }
      const mw = rateLimit({ windowMs: 60_000, limit: 2, store })
      const res = await mw(makeCtx(), okNext)

      expect(res.status).toBe(200)
      expect(res.headers.get("x-ratelimit-remaining")).toBe("0")
      expect(res.headers.get("x-ratelimit-reset")).toBe("2")
      expect(res.headers.has("retry-after")).toBe(false)
    })
  })

  test("reset seconds clamp to 0 when resetAt is in the past", async () => {
    await withClock(4_000_000, async () => {
      const store = {
        async incr() {
          return { count: 1, resetAt: 3_999_000 }
        },
      }
      const mw = rateLimit({ windowMs: 60_000, limit: 5, store })
      const res = await mw(makeCtx(), okNext)

      expect(res.status).toBe(200)
      expect(res.headers.get("x-ratelimit-remaining")).toBe("4")
      expect(res.headers.get("x-ratelimit-reset")).toBe("0")
      expect(res.headers.has("retry-after")).toBe(false)
    })
  })

  test("empty, whitespace, and comma-leading XFF entries all use unknown bucket", async () => {
    const mw = rateLimit({ windowMs: 60_000, limit: 1 })

    expect((await mw(makeCtx(), okNext)).status).toBe(200)

    for (const headers of [
      { "x-forwarded-for": "" },
      { "x-forwarded-for": "   " },
      { "x-forwarded-for": ", 1.2.3.4" },
    ] as RequestInit["headers"][]) {
      expect((await mw(makeCtx(headers), okNext)).status).toBe(429)
    }
  })

  test("trustForwardedFor=false ignores XFF and shares unknown bucket", async () => {
    const mw = rateLimit({
      windowMs: 60_000,
      limit: 1,
      trustForwardedFor: false,
    })

    expect(
      (await mw(makeCtx({ "x-forwarded-for": "1.1.1.1" }), okNext)).status,
    ).toBe(200)
    expect(
      (await mw(makeCtx({ "x-forwarded-for": "2.2.2.2" }), okNext)).status,
    ).toBe(429)
  })

  test("prefix isolates same keys in a shared store", async () => {
    const store = memoryStore()
    const a = rateLimit({
      windowMs: 60_000,
      limit: 1,
      store,
      prefix: "a:",
      key: () => "same",
    })
    const b = rateLimit({
      windowMs: 60_000,
      limit: 1,
      store,
      prefix: "b:",
      key: () => "same",
    })

    expect((await a(makeCtx(), okNext)).status).toBe(200)
    expect((await b(makeCtx(), okNext)).status).toBe(200)
    expect((await a(makeCtx(), okNext)).status).toBe(429)
    expect((await b(makeCtx(), okNext)).status).toBe(429)
  })

  test("skip bypasses limiting without counting or adding headers", async () => {
    let calls = 0
    const mw = rateLimit({
      windowMs: 60_000,
      limit: 1,
      skip: (ctx) => ctx.req.headers.get("x-skip") === "1",
    })
    const next = async () => {
      calls++
      return new Response("ok")
    }

    const skipped = await mw(makeCtx({ "x-skip": "1" }), next)
    expect(skipped.status).toBe(200)
    expect(skipped.headers.has("x-ratelimit-limit")).toBe(false)
    expect(calls).toBe(1)

    const first = await mw(makeCtx(), next)
    expect(first.status).toBe(200)
    expect(first.headers.get("x-ratelimit-remaining")).toBe("0")

    const second = await mw(makeCtx(), next)
    expect(second.status).toBe(429)
    expect(calls).toBe(2)
  })

  test("onLimit receives ctx and exact info", async () => {
    await withClock(5_000_000, async () => {
      let seenCtx: any
      let seenInfo: any
      const store = {
        async incr() {
          return { count: 2, resetAt: 5_005_000 }
        },
      }
      const mw = rateLimit({
        windowMs: 60_000,
        limit: 1,
        store,
        onLimit: (ctx, info) => {
          seenCtx = ctx
          seenInfo = info
          return new Response("limited", { status: 429 })
        },
      })
      const ctx = makeCtx()
      const res = await mw(ctx, okNext)

      expect(res.status).toBe(429)
      expect(seenCtx).toBe(ctx)
      expect(seenInfo).toEqual({
        limit: 1,
        remaining: 0,
        resetAt: 5_005_000,
        resetInSeconds: 5,
      })
    })
  })

  test("onLimit returning a non-Response throws TypeError", async () => {
    await withClock(6_000_000, async () => {
      const store = {
        async incr() {
          return { count: 2, resetAt: 6_001_000 }
        },
      }
      const mw = rateLimit({
        windowMs: 60_000,
        limit: 1,
        store,
        onLimit: () => "not a response" as any,
      })

      await expect(mw(makeCtx(), okNext)).rejects.toThrow(TypeError)
    })
  })

  test("key returning a non-string throws TypeError", async () => {
    const mw = rateLimit({
      key: () => 42 as any,
    })

    await expect(mw(makeCtx(), okNext)).rejects.toThrow(TypeError)
  })

  test("store returning null/undefined/incomplete buckets throws TypeError", async () => {
    for (const bad of [null, undefined, {}, { count: 1 }, { resetAt: 1 }]) {
      const store = {
        async incr() {
          return bad as any
        },
      }
      const mw = rateLimit({ store })
      await expect(mw(makeCtx(), okNext)).rejects.toThrow(TypeError)
    }
  })

  test("store returning non-finite or non-number bucket fields throws TypeError", async () => {
    for (const bad of [
      { count: NaN, resetAt: Date.now() + 1000 },
      { count: 1, resetAt: Infinity },
      { count: "1", resetAt: Date.now() + 1000 },
      { count: 1, resetAt: "999" },
    ]) {
      const store = {
        async incr() {
          return bad as any
        },
      }
      const mw = rateLimit({ store })
      await expect(mw(makeCtx(), okNext)).rejects.toThrow(TypeError)
    }
  })

  test("memoryStore returns snapshots isolated from later increments and mutation", async () => {
    const store = memoryStore()

    const first = await store.incr("k", 60_000)
    const second = await store.incr("k", 60_000)

    expect(first.count).toBe(1)
    expect(second.count).toBe(2)
    expect(second).not.toBe(first)
    expect(second.resetAt).toBe(first.resetAt)

    first.count = 999
    const third = await store.incr("k", 60_000)
    expect(third.count).toBe(3)
    expect(third.resetAt).toBe(first.resetAt)
  })

  test("memoryStore resets an expired bucket", async () => {
    await withClock(10_000, async (advance) => {
      const store = memoryStore({ maxEntries: 10 })

      const first = await store.incr("k", 50)
      expect(first).toEqual({ count: 1, resetAt: 10_050 })

      advance(50)
      const second = await store.incr("k", 50)
      expect(second.count).toBe(1)
      expect(second.resetAt).toBe(10_100)
    })
  })

  test("memoryStore evicts the soonest-expiring bucket at maxEntries", async () => {
    await withClock(20_000, async () => {
      const store = memoryStore({ maxEntries: 2 })

      const a = await store.incr("a", 1_000)
      const b = await store.incr("b", 5_000)
      const c = await store.incr("c", 5_000)

      expect(a.resetAt).toBe(21_000)
      expect(b.resetAt).toBe(25_000)
      expect(c.count).toBe(1)

      const aAgain = await store.incr("a", 5_000)
      expect(aAgain.count).toBe(1)
    })
  })

  test("long keys remain distinct buckets instead of collapsing", async () => {
    const store = memoryStore()
    const mw = rateLimit({
      windowMs: 60_000,
      limit: 1,
      store,
      key: (ctx) => ctx.req.headers.get("x-key")!,
    })
    const longA = "a".repeat(300)
    const longB = "b".repeat(300)

    expect((await mw(makeCtx({ "x-key": longA }), okNext)).status).toBe(200)
    expect((await mw(makeCtx({ "x-key": longB }), okNext)).status).toBe(200)
    expect((await mw(makeCtx({ "x-key": longA }), okNext)).status).toBe(429)
  })

  test("downstream Response is not mutated while returned Response gets headers", async () => {
    const original = new Response("payload", {
      status: 201,
      headers: { "x-downstream": "1" },
    })
    const mw = rateLimit({ windowMs: 60_000, limit: 5 })
    const res = await mw(makeCtx(), async () => original)

    expect(res).not.toBe(original)
    expect(res.status).toBe(201)
    expect(res.headers.get("x-downstream")).toBe("1")
    expect(res.headers.get("x-ratelimit-limit")).toBe("5")
    expect(original.headers.get("x-downstream")).toBe("1")
    expect(original.headers.has("x-ratelimit-limit")).toBe(false)
    expect(await res.text()).toBe("payload")
  })

  test("async skip is awaited and bypasses counting", async () => {
    let skipCalls = 0
    const mw = rateLimit({
      windowMs: 60_000,
      limit: 1,
      skip: async (ctx) => {
        skipCalls++
        await Promise.resolve()
        return ctx.req.headers.get("x-skip") === "1"
      },
    })

    expect((await mw(makeCtx({ "x-skip": "1" }), okNext)).status).toBe(200)
    expect(skipCalls).toBe(1)
    expect((await mw(makeCtx(), okNext)).status).toBe(200)
    expect((await mw(makeCtx(), okNext)).status).toBe(429)
  })

  test("long keys sharing a >256-char prefix remain distinct buckets", async () => {
    const mw = rateLimit({
      windowMs: 60_000,
      limit: 1,
      key: (ctx) => ctx.req.headers.get("x-key")!,
    })
    const prefix = "p".repeat(300)
    expect((await mw(makeCtx({ "x-key": prefix + "-a" }), okNext)).status).toBe(200)
    expect((await mw(makeCtx({ "x-key": prefix + "-b" }), okNext)).status).toBe(200)
    expect((await mw(makeCtx({ "x-key": prefix + "-a" }), okNext)).status).toBe(429)
  })
})
