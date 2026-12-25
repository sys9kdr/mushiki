import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import {
  cookieHeader,
  createClock,
  expectHeader,
  expectJson,
  expectStatus,
  expectText,
  mulberry32,
  runMiddleware,
  send,
  sendJson,
  serveEphemeral,
  setCookie,
  setCookies,
  testContext,
  withServer,
} from "./helpers.ts"

describe("send helpers", () => {
  const app = createApp().all("/echo", async ({ req }) =>
    Response.json({
      method: req.method,
      contentType: req.headers.get("content-type"),
      cookie: req.headers.get("cookie"),
      x: req.headers.get("x-a"),
      body: await req.text(),
    }),
  )

  test("send defaults to GET without a body, POST with one", async () => {
    await expectJson(await send(app, "/echo"), {
      method: "GET",
      contentType: null,
      cookie: null,
      x: null,
      body: "",
    })
    const res = await send(app, "/echo", { body: "raw" })
    expect(((await res.json()) as any).method).toBe("POST")
  })

  test("send serializes json and cookies, merges headers", async () => {
    const res = await send(app, "/echo", {
      method: "PUT",
      json: { a: 1 },
      cookies: { sid: "abc" },
      headers: { "x-a": "1" },
    })
    await expectJson(res, {
      method: "PUT",
      contentType: "application/json",
      cookie: "sid=abc",
      x: "1",
      body: '{"a":1}',
    })
  })

  test("an explicit cookie/content-type header wins over the conveniences", async () => {
    const res = await send(app, "/echo", {
      json: {},
      cookies: { sid: "abc" },
      headers: { cookie: "other=1", "content-type": "text/plain" },
    })
    const parsed: any = await res.json()
    expect(parsed.cookie).toBe("other=1")
    expect(parsed.contentType).toBe("text/plain")
  })

  test("sendJson posts JSON", async () => {
    const res = await sendJson(app, "/echo", [1, 2])
    const parsed: any = await res.json()
    expect(parsed.method).toBe("POST")
    expect(parsed.body).toBe("[1,2]")
  })

  test("cookieHeader serializes records and passes strings through", () => {
    expect(cookieHeader({ a: "1", b: "2" })).toBe("a=1; b=2")
    expect(cookieHeader("a=1")).toBe("a=1")
    expect(cookieHeader({})).toBe("")
  })
})

describe("expect helpers", () => {
  test("expectStatus/expectHeader return the response and assert", () => {
    const res = new Response("ok", { status: 201, headers: { "x-a": "1" } })
    expect(expectStatus(res, 201)).toBe(res)
    expect(expectHeader(res, "x-a", "1")).toBe(res)
    expect(expectHeader(res, "x-missing", null)).toBe(res)
    expect(() => expectStatus(res, 200)).toThrow()
    expect(() => expectHeader(res, "x-a", "2")).toThrow()
  })

  test("expectJson/expectText parse and optionally assert", async () => {
    await expectJson(Response.json({ a: 1 }), { a: 1 })
    expect(await expectJson<{ a: number }>(Response.json({ a: 2 }))).toEqual({
      a: 2,
    })
    await expectText(new Response("hello"), "hello")
    expect(await expectText(new Response("world"))).toBe("world")
  })

  test("setCookies parses names, values, and attributes", () => {
    const headers = new Headers()
    headers.append(
      "set-cookie",
      "sid=abc.def; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax",
    )
    headers.append("set-cookie", "theme=dark; Path=/app")
    const res = new Response(null, { headers })
    expect(setCookies(res)).toEqual([
      {
        name: "sid",
        value: "abc.def",
        attrs: {
          path: "/",
          "max-age": "60",
          httponly: true,
          secure: true,
          samesite: "Lax",
        },
      },
      { name: "theme", value: "dark", attrs: { path: "/app" } },
    ])
    expect(setCookie(res, "theme")?.value).toBe("dark")
    expect(setCookie(res, "missing")).toBeUndefined()
    expect(setCookies(new Response("ok"))).toEqual([])
  })
})

describe("middleware unit-test helpers", () => {
  test("testContext fills defaults and optional fields", () => {
    const ctx = testContext({ state: { n: 1 }, route: "/users/:id", clientIp: "127.0.0.1" })
    expect(ctx.req).toBeInstanceOf(Request)
    expect(ctx.params).toEqual({})
    expect((ctx.state as { n: number }).n).toBe(1)
    expect(ctx.route).toBe("/users/:id")
    expect(ctx.clientIp).toBe("127.0.0.1")
    expect(ctx.signal).toBeInstanceOf(AbortSignal)
    expect(ctx.signal.aborted).toBe(false)
  })

  test("runMiddleware runs the middleware, terminal, and returns mutated context", async () => {
    const middleware = async (ctx: any, next: any) => {
      ctx.state.touched = true
      const res = await next(ctx)
      res.headers.set("x-after", "1")
      return res
    }
    const { ctx, response } = await runMiddleware(middleware, {
      state: {} as { touched?: boolean },
      terminal: () => new Response("terminal"),
    })
    expect((ctx.state as { touched?: boolean }).touched).toBe(true)
    expect(response.headers.get("x-after")).toBe("1")
    expect(await response.text()).toBe("terminal")
  })

  test("runMiddleware defaults to a 200 'ok' terminal", async () => {
    const { response } = await runMiddleware((_ctx, next) => next())
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("ok")
  })
})

describe("ephemeral server helpers", () => {
  test("serveEphemeral binds port 0 on loopback and stops", async () => {
    const app = createApp().get("/hi", () => new Response("hi"))
    const server = serveEphemeral(app)
    try {
      expect(server.port).toBeGreaterThan(0)
      expect(server.baseUrl).toBe(`http://127.0.0.1:${server.port}`)
      await expectText(await server.fetch("/hi"), "hi")
    } finally {
      server.stop()
    }
  })

  test("withServer stops the server even when fn throws", async () => {
    const app = createApp().get("/", () => new Response("ok"))
    let baseUrl = ""
    await expect(
      withServer(app, async (server) => {
        baseUrl = server.baseUrl
        throw new Error("boom")
      }),
    ).rejects.toThrow("boom")
    await expect(fetch(baseUrl + "/")).rejects.toThrow()
  })
})

describe("mulberry32", () => {
  test("same seed reproduces the same sequence in [0, 1)", () => {
    const a = mulberry32(42)
    const b = mulberry32(42)
    const seqA = Array.from({ length: 100 }, () => a())
    const seqB = Array.from({ length: 100 }, () => b())
    expect(seqA).toEqual(seqB)
    for (const value of seqA) {
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1)
    }
  })

  test("different seeds diverge", () => {
    const a = mulberry32(1)
    const b = mulberry32(2)
    const seqA = Array.from({ length: 10 }, () => a())
    const seqB = Array.from({ length: 10 }, () => b())
    expect(seqA).not.toEqual(seqB)
  })
})

describe("createClock", () => {
  test("now/advance/set are deterministic", () => {
    const clock = createClock(1_000)
    expect(clock.now()).toBe(1_000)
    expect(clock.advance(500)).toBe(1_500)
    expect(clock.advance(-200)).toBe(1_300)
    expect(clock.set(42)).toBe(42)
    expect(clock.now()).toBe(42)
    expect(createClock().now()).toBe(0)
  })

  test("install patches Date.now until restored", () => {
    const clock = createClock(123_456)
    const restore = clock.install()
    try {
      expect(Date.now()).toBe(123_456)
      clock.advance(1_000)
      expect(Date.now()).toBe(124_456)
    } finally {
      restore()
    }
    expect(Date.now()).toBeGreaterThan(123_456)
  })
})
