import { describe, expect, test } from "bun:test"
import { createApp, type App } from "../index.ts"
import { rateLimit } from "./rate-limit.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

describe("rateLimit", () => {
  test("allows requests up to the limit", async () => {
    const app = createApp()
      .use(rateLimit({ windowMs: 60_000, limit: 2 }))
      .get("/", () => new Response("ok"))
    await withApp(app, async (base) => {
      expect((await fetch(base + "/")).status).toBe(200)
      expect((await fetch(base + "/")).status).toBe(200)
      expect((await fetch(base + "/")).status).toBe(429)
    })
  })

  test("sends rate limit headers", async () => {
    const app = createApp()
      .use(rateLimit({ windowMs: 60_000, limit: 2 }))
      .get("/", () => new Response("ok"))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/")
      expect(res.headers.get("x-ratelimit-limit")).toBe("2")
      expect(res.headers.get("x-ratelimit-remaining")).toBe("1")
      expect(res.headers.get("x-ratelimit-reset")).toBeTruthy()
    })
  })

  test("keys by socket IP by default; spoofed XFF does not rotate buckets", async () => {
    const app = createApp()
      .use(rateLimit({ windowMs: 60_000, limit: 1 }))
      .get("/", () => new Response("ok"))
    await withApp(app, async (base) => {
      expect((await fetch(base + "/", { headers: { "x-forwarded-for": "1.2.3.4" } })).status).toBe(200)
      expect((await fetch(base + "/", { headers: { "x-forwarded-for": "1.2.3.4" } })).status).toBe(429)
      // A different spoofed XFF from the same socket is the same bucket.
      expect((await fetch(base + "/", { headers: { "x-forwarded-for": "5.6.7.8" } })).status).toBe(429)
    })
  })

  test("legacy trustForwardedFor keys by forwarded IP header", async () => {
    const app = createApp()
      .use(rateLimit({ windowMs: 60_000, limit: 1, trustForwardedFor: true }))
      .get("/", () => new Response("ok"))
    await withApp(app, async (base) => {
      expect((await fetch(base + "/", { headers: { "x-forwarded-for": "1.2.3.4" } })).status).toBe(200)
      expect((await fetch(base + "/", { headers: { "x-forwarded-for": "1.2.3.4" } })).status).toBe(429)
      expect((await fetch(base + "/", { headers: { "x-forwarded-for": "5.6.7.8" } })).status).toBe(200)
    })
  })

  test("supports a custom key function", async () => {
    const app = createApp()
      .use(
        rateLimit({
          windowMs: 60_000,
          limit: 1,
          key: (ctx) => ctx.req.headers.get("x-api-key") ?? "none",
        }),
      )
      .get("/", () => new Response("ok"))
    await withApp(app, async (base) => {
      expect((await fetch(base + "/", { headers: { "x-api-key": "k1" } })).status).toBe(200)
      expect((await fetch(base + "/", { headers: { "x-api-key": "k1" } })).status).toBe(429)
      expect((await fetch(base + "/", { headers: { "x-api-key": "k2" } })).status).toBe(200)
    })
  })

  test("custom onLimit response", async () => {
    const app = createApp()
      .use(
        rateLimit({
          windowMs: 60_000,
          limit: 1,
          onLimit: () => Response.json({ error: "slow down" }, { status: 429 }),
        }),
      )
      .get("/", () => new Response("ok"))
    await withApp(app, async (base) => {
      await fetch(base + "/")
      const res = await fetch(base + "/")
      expect(res.status).toBe(429)
      expect(await res.json()).toEqual({ error: "slow down" })
    })
  })

  test("passes through undefined results on WebSocket upgrades (sync and async)", async () => {
    const mw = rateLimit({ windowMs: 60_000, limit: 5 })
    const ctx = {
      req: new Request("http://x/ws", { headers: { upgrade: "websocket" } }),
      params: {},
      state: {},
    } as any
    expect(mw(ctx, () => undefined as any)).toBeUndefined()
    expect(await mw(ctx, async () => undefined as any)).toBeUndefined()
  })
})
