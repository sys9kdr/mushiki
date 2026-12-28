import { describe, expect, test } from "bun:test"
import { createApp, type App, type SessionState } from "../index.ts"
import { csrf } from "./csrf.ts"
import { session } from "./session.ts"

const SECRET = "test-secret-with-plenty-of-entropy-0123456789"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

type Data = { userId?: string; count?: number }

function sessionApp(options: Partial<Parameters<typeof session<Data>>[0]> = {}) {
  return createApp<SessionState<Data>>()
    .use(session<Data>({ secret: SECRET, cookie: { secure: false }, ...options }))
    .post("/login", ({ state }) => {
      state.session!.data.userId = "u1"
      return new Response("ok")
    })
    .get("/me", ({ state }) => Response.json({ userId: state.session!.data.userId ?? null }))
    .post("/logout", async ({ state }) => {
      await state.session!.destroy()
      return new Response("ok")
    })
}

function cookiePair(res: Response): string {
  const header = res.headers.getSetCookie()[0]
  if (!header) throw new Error("expected a set-cookie header")
  return header.split(";")[0]!
}

function makeCtx(cookie?: string): any {
  return {
    req: new Request("https://example.com/", {
      headers: cookie ? { cookie } : undefined,
    }),
    params: {},
    state: {},
  }
}

describe("session", () => {
  test("login sets a signed cookie and the next request reads the data back", async () => {
    await withApp(sessionApp(), async (base) => {
      const login = await fetch(base + "/login", { method: "POST" })
      const setCookie = login.headers.getSetCookie()[0]!
      expect(setCookie).toContain("sid=")
      expect(setCookie).toContain("HttpOnly")
      expect(setCookie).toContain("SameSite=Lax")
      expect(setCookie).toContain("Path=/")
      expect(setCookie).toContain("Max-Age=604800")

      const me = await fetch(base + "/me", { headers: { cookie: cookiePair(login) } })
      expect(await me.json()).toEqual({ userId: "u1" })
      // Unchanged existing session: no cookie re-issue by default.
      expect(me.headers.getSetCookie()).toEqual([])
    })
  })

  test("anonymous request that writes nothing gets no cookie", async () => {
    await withApp(sessionApp(), async (base) => {
      const res = await fetch(base + "/me")
      expect(await res.json()).toEqual({ userId: null })
      expect(res.headers.getSetCookie()).toEqual([])
    })
  })

  test("saveUninitialized sets a cookie even without writes", async () => {
    await withApp(sessionApp({ saveUninitialized: true }), async (base) => {
      const res = await fetch(base + "/me")
      expect(res.headers.getSetCookie()[0]).toContain("sid=")
    })
  })

  test("secure cookie by default", async () => {
    const app = createApp<SessionState<Data>>()
      .use(session<Data>({ secret: SECRET }))
      .post("/login", ({ state }) => {
        state.session!.data.userId = "u1"
        return new Response("ok")
      })
    await withApp(app, async (base) => {
      const res = await fetch(base + "/login", { method: "POST" })
      expect(res.headers.getSetCookie()[0]).toContain("Secure")
    })
  })

  test("logout destroys the session and expires the cookie", async () => {
    await withApp(sessionApp(), async (base) => {
      const login = await fetch(base + "/login", { method: "POST" })
      const cookie = cookiePair(login)
      const logout = await fetch(base + "/logout", { method: "POST", headers: { cookie } })
      expect(logout.headers.getSetCookie()[0]).toContain("Max-Age=0")

      const me = await fetch(base + "/me", { headers: { cookie } })
      expect(await me.json()).toEqual({ userId: null })
    })
  })

  test("sync store and sync handler return a Response without a Promise", async () => {
    const mw = session<Data>({ secret: SECRET, cookie: { secure: false } })
    const login = mw(makeCtx(), (ctx) => {
      ctx!.state.session!.data.userId = "u1"
      return new Response("ok")
    })
    expect(login).toBeInstanceOf(Response)
    const cookie = cookiePair(login as Response)

    const read = mw(makeCtx(cookie), (ctx) => {
      return new Response(String(ctx!.state.session!.data.userId))
    })
    expect(read).toBeInstanceOf(Response)
    expect(await (read as Response).text()).toBe("u1")

    const pending = mw(makeCtx(cookie), async (ctx) => {
      return new Response(String(ctx!.state.session!.data.userId))
    })
    expect(pending).toBeInstanceOf(Promise)
    expect(await (await pending).text()).toBe("u1")
  })

  test("destroy applies synchronously for sync stores without await", async () => {
    const mw = session<Data>({ secret: SECRET, cookie: { secure: false } })
    const login = mw(makeCtx(), (ctx) => {
      ctx!.state.session!.data.userId = "u1"
      return new Response("ok")
    })
    const cookie = cookiePair(login as Response)

    const logout = mw(makeCtx(cookie), (ctx) => {
      void ctx!.state.session!.destroy()
      return new Response("ok")
    })
    expect(logout).toBeInstanceOf(Response)
    expect((logout as Response).headers.getSetCookie()[0]).toContain("Max-Age=0")

    const read = mw(makeCtx(cookie), (ctx) => {
      return new Response(String(ctx!.state.session!.data.userId ?? "none"))
    })
    expect(read).toBeInstanceOf(Response)
    expect(await (read as Response).text()).toBe("none")
  })

  test("rebuilds immutable downstream responses when issuing a session cookie", async () => {
    const mw = session<Data>({ secret: SECRET, cookie: { secure: false } })
    const response = mw(makeCtx(), (ctx) => {
      ctx!.state.session!.data.userId = "u1"
      const res = new Response("ok", { status: 201 })
      const real = res.headers
      Object.defineProperty(res, "headers", {
        value: {
          append() {
            throw new TypeError("immutable headers")
          },
          set() {
            throw new TypeError("immutable headers")
          },
          get: (name: string) => real.get(name),
          has: (name: string) => real.has(name),
          [Symbol.iterator]: () => real[Symbol.iterator](),
        },
      })
      return res
    })
    expect(response).toBeInstanceOf(Response)
    const out = response as Response
    expect(out.status).toBe(201)
    expect(await out.text()).toBe("ok")
    expect(out.headers.getSetCookie()[0]).toContain("sid=")
  })

  test("works together with csrf for cookie-authenticated POSTs", async () => {
    const app = createApp<SessionState<Data>>()
      .use(session<Data>({ secret: SECRET, cookie: { secure: false } }))
      .use(csrf())
      .post("/login", ({ state }) => {
        state.session!.data.userId = "u1"
        return new Response("ok")
      })
    await withApp(app, async (base) => {
      const crossSite = await fetch(base + "/login", {
        method: "POST",
        headers: { origin: "https://evil.example.com" },
      })
      expect(crossSite.status).toBe(403)
      const sameOrigin = await fetch(base + "/login", {
        method: "POST",
        headers: { origin: base },
      })
      expect(sameOrigin.status).toBe(200)
    })
  })

  test("passes through undefined results on WebSocket upgrades without saving", async () => {
    let sets = 0
    const store = {
      get: () => undefined,
      set: () => {
        sets++
      },
      destroy: () => {},
    }
    const mw = session<Data>({
      secret: SECRET,
      store,
      saveUninitialized: true,
      cookie: { secure: false },
    })
    const upgradeCtx = () =>
      ({
        req: new Request("https://example.com/ws", {
          headers: { upgrade: "websocket" },
        }),
        params: {},
        state: {},
      }) as any
    expect(mw(upgradeCtx(), () => undefined as any)).toBeUndefined()
    expect(await mw(upgradeCtx(), async () => undefined as any)).toBeUndefined()
    expect(sets).toBe(0)
    await expect(
      mw(makeCtx(), async () => undefined as any) as Promise<Response>,
    ).rejects.toThrow("session downstream must return a Response")
  })
})
