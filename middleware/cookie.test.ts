import { describe, expect, test } from "bun:test"
import { createApp, cookie, setCookie, type App } from "../index.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

describe("cookie", () => {
  test("parses request cookies into state", async () => {
    const app = createApp<{ cookies?: Record<string, string> }>()
      .use(cookie())
      .get("/", ({ state }) => Response.json(state.cookies))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/", {
        headers: { cookie: "session=abc123; theme=dark" },
      })
      expect(await res.json()).toEqual({ session: "abc123", theme: "dark" })
    })
  })

  test("empty cookie header yields empty map", async () => {
    const app = createApp<{ cookies?: Record<string, string> }>()
      .use(cookie())
      .get("/", ({ state }) => Response.json(state.cookies ?? {}))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/")
      expect(await res.json()).toEqual({})
    })
  })

  test("malformed encodings never 500 (raw fallback)", async () => {
    const app = createApp<{ cookies?: Record<string, string> }>()
      .use(cookie())
      .get("/", ({ state }) => Response.json(state.cookies ?? {}))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/", {
        headers: { cookie: "a=%; good=1" },
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ a: "%", good: "1" })
    })
  })

  test("setCookie appends a set-cookie header", async () => {
    const app = createApp().get("/", (_ctx) => {
      const res = new Response("ok")
      setCookie(res, "sid", "xyz", { httpOnly: true, sameSite: "lax", path: "/" })
      return res
    })
    await withApp(app, async (base) => {
      const res = await fetch(base + "/")
      const setCookieHeader = res.headers.get("set-cookie")
      expect(setCookieHeader).toContain("sid=xyz")
      expect(setCookieHeader).toContain("HttpOnly")
      expect(setCookieHeader).toContain("SameSite=Lax")
      expect(setCookieHeader).toContain("Path=/")
    })
  })

  test("multiple cookies are set as separate headers", async () => {
    const app = createApp().get("/", (_ctx) => {
      const res = new Response("ok")
      setCookie(res, "a", "1")
      setCookie(res, "b", "2")
      return res
    })
    await withApp(app, async (base) => {
      const res = await fetch(base + "/")
      const all = res.headers.getSetCookie()
      expect(all).toContain("a=1")
      expect(all).toContain("b=2")
    })
  })
})
