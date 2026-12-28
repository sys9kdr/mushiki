import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { cachePolicy, noStore } from "./cache-policy.ts"

describe("cache policy", () => {
  test("error responses default to no-store; successful responses stay untouched", async () => {
    const app = createApp()
      .use(cachePolicy())
      .get("/ok", () => new Response("ok"))
      .get("/missing-auth", () => new Response("no", { status: 401 }))
      .get("/boom", () => {
        throw new Error("boom")
      })
    const original = console.error
    console.error = () => {}
    try {
      const ok = await app.request("/ok")
      expect(ok.status).toBe(200)
      expect(ok.headers.get("cache-control")).toBeNull()
      const auth = await app.request("/missing-auth")
      expect(auth.status).toBe(401)
      expect(auth.headers.get("cache-control")).toBe("no-store")
      const boom = await app.request("/boom")
      expect(boom.status).toBe(500)
      expect(boom.headers.get("cache-control")).toBe("no-store")
      const missing = await app.request("/missing")
      expect(missing.status).toBe(404)
      expect(missing.headers.get("cache-control")).toBe("no-store")
    } finally {
      console.error = original
    }
  })

  test("cachePolicy cacheControl sets successful responses and preserves explicit headers", async () => {
    const app = createApp()
      .use(cachePolicy({ cacheControl: "public, max-age=60" }))
      .get("/public", () => new Response("ok"))
      .get("/private", () => new Response("secret", { headers: { "cache-control": "private" } }))
    const pub = await app.request("/public")
    expect(pub.headers.get("cache-control")).toBe("public, max-age=60")
    const priv = await app.request("/private")
    expect(priv.headers.get("cache-control")).toBe("private")
  })

  test("cacheControl function and validation", async () => {
    const app = createApp()
      .use(cachePolicy({ cacheControl: (_ctx, res) => `max-age=${res.status}` }))
      .get("/x", () => new Response("ok"))
    expect((await app.request("/x")).headers.get("cache-control")).toBe("max-age=200")
    expect(() => cachePolicy(null as any)).toThrow(TypeError)
    expect(() => cachePolicy({ cacheControl: 123 as any })).toThrow(TypeError)
    expect(() => cachePolicy({ cacheControl: "a\r\nb" })).toThrow(TypeError)
    expect(() => cachePolicy({ errorStatus: 99 })).toThrow(TypeError)
  })

  test("noStore helper clones without mutating the original", () => {
    const original = new Response("no", { status: 401 })
    const out = noStore(original)
    expect(out.headers.get("cache-control")).toBe("no-store")
    expect(original.headers.get("cache-control")).toBeNull()
    expect(noStore(out)).toBe(out)
    expect(noStore(Response.error()).status).toBe(0)
    expect(noStore(null as any)).toBeNull()
  })

  test("cachePolicy options: async downstream, existing error cache-control, undefined value", async () => {
    const app = createApp()
      .use(
        cachePolicy({
          cacheControl: (_ctx, res) => (res.status === 200 && res.headers.has("x-cache") ? "max-age=5" : undefined),
        }),
      )
      .get("/ok", async () => {
        await Bun.sleep(1)
        return new Response("ok", { headers: { "x-cache": "1" } })
      })
      .get("/skip", () => new Response("skip"))
    expect((await app.request("/ok")).headers.get("cache-control")).toBe("max-age=5")
    expect((await app.request("/skip")).headers.get("cache-control")).toBeNull()

    const existing = createApp()
      .use(cachePolicy())
      .get("/err", () => new Response("no", { status: 500, headers: { "cache-control": "private" } }))
    expect((await existing.request("/err")).headers.get("cache-control")).toBe("private")
  })
})
