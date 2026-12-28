import { describe, expect, test } from "bun:test"
import { createApp, type App } from "../index.ts"
import { cookie, setCookie } from "./cookie.ts"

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

  test("parses cookies lazily on first access and caches the parsed map", async () => {
    let cookieReads = 0
    const headers = {
      get(name: string) {
        if (name !== "cookie") return null
        cookieReads++
        return "session=abc; theme=dark"
      },
    }
    const ctx: any = { req: { headers }, params: {}, state: {} }
    const res = await cookie()(ctx, () => new Response("ok"))
    expect(res.status).toBe(200)
    expect(cookieReads).toBe(0)
    expect(Object.keys(ctx.state)).toContain("cookies")
    expect(cookieReads).toBe(0)

    expect(ctx.state.cookies).toEqual({ session: "abc", theme: "dark" })
    expect(cookieReads).toBe(1)
    expect(ctx.state.cookies.session).toBe("abc")
    expect(cookieReads).toBe(1)
  })

  test("lazy cookies stay enumerable and support overwrite, spread, and repeated cookie()", async () => {
    let cookieReads = 0
    const headers = {
      get(name: string) {
        if (name !== "cookie") return null
        cookieReads++
        return "a=1"
      },
    }
    const state: any = {}
    const ctx: any = { req: { headers }, params: {}, state }
    await cookie()(ctx, () => new Response("ok"))
    expect(Object.getOwnPropertyDescriptor(state, "cookies")?.enumerable).toBe(true)
    const spread = { ...state }
    expect(cookieReads).toBe(1)
    expect(spread.cookies.a).toBe("1")

    state.cookies = { custom: "yes" }
    expect(state.cookies).toEqual({ custom: "yes" })
    expect(cookieReads).toBe(1)

    const state2: any = { cookies: { stale: "yes" } }
    const ctx2: any = { req: { headers }, params: {}, state: state2 }
    await cookie()(ctx2, () => new Response("ok"))
    state2.cookies = { assigned: "before-read" }
    expect(state2.cookies).toEqual({ assigned: "before-read" })
    await cookie()(ctx2, () => new Response("ok"))
    expect(state2.cookies.a).toBe("1")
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

describe("cookie helpers", () => {
  test("getCookie returns decoded value and rejects duplicates", async () => {
    const { getCookie } = await import("./cookie.ts")
    expect(getCookie("a=hello%20world; b=2", "a")).toBe("hello world")
    expect(getCookie("a=1; a=2", "a")).toBeUndefined()
    expect(getCookie(null, "a")).toBeUndefined()
  })

  test("clearCookie expires a cookie while preserving attributes", async () => {
    const { clearCookie } = await import("./cookie.ts")
    const res = clearCookie(new Response("ok"), "sid", {
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
    })
    const header = res.headers.get("set-cookie") ?? ""
    expect(header).toContain("sid=")
    expect(header).toContain("Max-Age=0")
    expect(header).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT")
    expect(header).toContain("Path=/")
    expect(header).toContain("HttpOnly")
    expect(header).toContain("Secure")
    expect(header).toContain("SameSite=Lax")
  })
})
