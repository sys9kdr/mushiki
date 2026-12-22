import { describe, expect, test } from "bun:test"
import { clientIp, createApp, rateLimit, type App } from "../index.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

describe("clientIp", () => {
  test("ctx.clientIp carries the socket IP without any middleware", async () => {
    const app = createApp().get("/", (ctx) => Response.json({ ip: ctx.clientIp ?? null }))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/", { headers: { "x-forwarded-for": "1.2.3.4" } })
      const { ip } = (await res.json()) as { ip: string | null }
      expect(ip).toBeTruthy()
      expect(ip).not.toBe("1.2.3.4")
    })
  })

  test("trustProxy: 1 resolves the proxied client, ignoring prepended spoofing", async () => {
    const app = createApp()
      .use(clientIp({ trustProxy: 1 }))
      .get("/", (ctx) => Response.json({ ip: ctx.clientIp ?? null }))
    await withApp(app, async (base) => {
      // One trusted proxy appended the real client 203.0.113.7; the
      // attacker-prepended 1.2.3.4 must not win.
      const res = await fetch(base + "/", {
        headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.7" },
      })
      expect(await res.json()).toEqual({ ip: "203.0.113.7" })
    })
  })

  test("rateLimit buckets by resolved client IP behind clientIp()", async () => {
    const app = createApp()
      .use(clientIp({ trustProxy: 1 }))
      .use(rateLimit({ windowMs: 60_000, limit: 1 }))
      .get("/", () => new Response("ok"))
    await withApp(app, async (base) => {
      const via = (xff: string) => fetch(base + "/", { headers: { "x-forwarded-for": xff } })
      expect((await via("203.0.113.7")).status).toBe(200)
      // Same real client, different spoofed prefix: same bucket.
      expect((await via("9.9.9.9, 203.0.113.7")).status).toBe(429)
      // Different real client: fresh bucket.
      expect((await via("198.51.100.3")).status).toBe(200)
    })
  })
})
