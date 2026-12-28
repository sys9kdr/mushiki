import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { body } from "./body.ts"
import { csrf, csrfToken } from "./csrf.ts"
import { runMiddleware, send, testContext, withServer } from "../test/helpers.ts"

const SECRET = "csrf-token-test-secret-0123456789-abcdef"
const OTHER_SECRET = "csrf-token-other-secret-0123456789-abcdef"

function tokenApp(options: Parameters<typeof csrf>[0] = {}) {
  let hits = 0
  const app = createApp<any>()
    .use(csrf({ mode: "token", secret: SECRET, ...options }))
    .get("/form", (ctx) => new Response(csrfToken(ctx)))
    .options("/form", () => new Response("ok"))
    .post("/submit", () => {
      hits++
      return new Response("done")
    })
  return { app, hits: () => hits }
}

async function formToken(app: ReturnType<typeof tokenApp>["app"]): Promise<string> {
  const res = await send(app, "/form")
  expect(res.status).toBe(200)
  return res.text()
}

describe("csrf token mode", () => {
  test("validates options and requires an explicit secret in production", () => {
    const prev = process.env.NODE_ENV
    try {
      process.env.NODE_ENV = "production"
      expect(() => csrf({ mode: "token" })).toThrow(TypeError)
      expect(() => csrf({ mode: "both" })).toThrow(TypeError)
      expect(() => csrfToken(testContext(), {})).toThrow(TypeError)
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prev
    }

    expect(() => csrf({ mode: "bad" as any })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: "" })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: [] as any })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: [SECRET, ""] })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: 1 as any })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, sessionId: 1 as any })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, sessionId: "" })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, expiresIn: -1 })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, expiresIn: 1.5 })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, maxAge: Infinity })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, encoding: "bad" as any })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, algorithm: "bad" as any })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, tokenSource: "bad" as any })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, tokenSource: null as any })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, tokenSource: [] as any })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, tokenSource: 1 as any })).toThrow(TypeError)
    expect(() =>
      csrf({ mode: "token", secret: SECRET, tokenSource: { header: false, formField: false } }),
    ).toThrow(TypeError)
    expect(() =>
      csrf({ mode: "token", secret: SECRET, tokenSource: { header: 1 as any } }),
    ).toThrow(TypeError)
    expect(() =>
      csrf({ mode: "token", secret: SECRET, tokenSource: { formField: 1 as any } }),
    ).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, header: "bad header" })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, headerName: "" })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, formField: "" })).toThrow(TypeError)
    expect(() => csrf({ mode: "token", secret: SECRET, bodyField: 1 as any })).toThrow(TypeError)

    const ctx = testContext()
    expect(() => csrfToken(null as any)).toThrow(TypeError)
    expect(() => csrfToken(ctx, null as any)).toThrow(TypeError)
    expect(() => csrfToken(ctx)).toThrow(TypeError)
    expect(() => csrfToken(ctx, { secret: "" })).toThrow(TypeError)
    expect(() => csrfToken(ctx, { secret: SECRET, sessionId: 1 as any })).toThrow(TypeError)
    expect(() => csrfToken(ctx, { secret: SECRET, sessionId: "" })).toThrow(TypeError)
    expect(() => csrfToken(ctx, { secret: SECRET, expiresIn: -1 })).toThrow(TypeError)
    expect(() => csrfToken(ctx, { secret: SECRET, maxAge: -1 })).toThrow(TypeError)
    expect(() => csrfToken(ctx, { secret: SECRET, encoding: "bad" as any })).toThrow(TypeError)
    expect(() => csrfToken(ctx, { secret: SECRET, algorithm: "bad" as any })).toThrow(TypeError)
    expect(() =>
      csrfToken(ctx, { secret: SECRET, sessionId: () => 123 as any }),
    ).toThrow(TypeError)
  })

  test("token mode without a secret warns once outside production and still works", async () => {
    const prev = process.env.NODE_ENV
    delete process.env.NODE_ENV
    const originalWarn = console.warn
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "))
    }
    try {
      const first = csrf({ mode: "token" })
      const second = csrf({ mode: "token" })
      expect(typeof first).toBe("function")
      expect(typeof second).toBe("function")
      expect(warnings.length).toBe(1)
      expect(warnings[0]).toContain("secret")
      const app = createApp()
        .use(first)
        .get("/form", (ctx) => new Response(csrfToken(ctx)))
        .post("/submit", () => new Response("done"))
      const token = await (await send(app, "/form")).text()
      expect(token.length).toBeGreaterThan(0)
      expect(
        (
          await send(app, "/submit", {
            method: "POST",
            headers: { "x-csrf-token": token },
          })
        ).status,
      ).toBe(200)
    } finally {
      console.warn = originalWarn
      if (prev === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prev
    }
  })

  test("accepts valid header tokens and rejects missing, invalid, and expired tokens", async () => {
    const { app, hits } = tokenApp()
    const safe = await send(app, "/form")
    const token = await safe.text()
    expect(token.length).toBeGreaterThan(20)
    expect(safe.headers.get("x-csrf-token")).toBeNull()

    const ok = await send(app, "/submit", {
      method: "POST",
      headers: { "x-csrf-token": token },
    })
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe("done")
    expect(hits()).toBe(1)

    const missing = await send(app, "/submit", { method: "POST" })
    expect(missing.status).toBe(403)
    expect(await missing.json()).toEqual({
      error: { code: "forbidden", message: "Forbidden" },
    })
    expect(missing.headers.get("x-csrf-token")).toBeNull()
    expect(hits()).toBe(1)

    for (const value of ["not-a-token", "   ", "a.b.c"]) {
      const res = await send(app, "/submit", {
        method: "POST",
        headers: { "x-csrf-token": value },
      })
      expect(res.status).toBe(403)
    }

    const wrongSecret = Bun.CSRF.generate(OTHER_SECRET)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": wrongSecret },
        })
      ).status,
    ).toBe(403)

    const expired = Bun.CSRF.generate(SECRET, { expiresIn: 1 })
    await Bun.sleep(15)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": expired },
        })
      ).status,
    ).toBe(403)

    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const res = await app.request("/form", {
        method,
        headers: { origin: "https://evil.example", "x-csrf-token": "bad" },
      })
      expect(res.status).toBe(200)
      await res.text()
    }
  })

  test("both mode requires a matching origin and a valid token", async () => {
    const { app, hits } = tokenApp({
      mode: "both",
      allowedOrigins: ["https://app.example"],
    })
    const token = await formToken(app)
    const sameOrigin = await send(app, "/submit", {
      method: "POST",
      headers: { origin: "http://localhost", "x-csrf-token": token },
    })
    expect(sameOrigin.status).toBe(200)
    expect(hits()).toBe(1)

    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": token },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { origin: "https://evil.example", "x-csrf-token": token },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { origin: "https://app.example", "x-csrf-token": token },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { origin: "http://localhost" },
        })
      ).status,
    ).toBe(403)

    const missingAllowed = tokenApp({ mode: "both", allowMissingOrigin: true })
    const token2 = await formToken(missingAllowed.app)
    expect(
      (
        await send(missingAllowed.app, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": token2 },
        })
      ).status,
    ).toBe(200)
    expect(
      (await send(missingAllowed.app, "/submit", { method: "POST" })).status,
    ).toBe(403)
    expect(
      (
        await send(app, "/form", {
          headers: { origin: "https://evil.example" },
        })
      ).status,
    ).toBe(200)
  })

  test("snapshots secret arrays and supports constant string sessionId", async () => {
    const secrets = [SECRET]
    const app = createApp()
      .use(csrf({ mode: "token", secret: secrets, sessionId: "fixed-session" }))
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", () => new Response("ok"))
    secrets[0] = OTHER_SECRET

    const token = await formToken(app)
    expect(Bun.CSRF.verify(token, { secret: SECRET, sessionId: "fixed-session" })).toBe(true)
    expect(Bun.CSRF.verify(token, { secret: OTHER_SECRET, sessionId: "fixed-session" })).toBe(false)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": token },
        })
      ).status,
    ).toBe(200)
    const unbound = Bun.CSRF.generate(SECRET)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": unbound },
        })
      ).status,
    ).toBe(403)
  })

  test("tokens are bound to sessionId and cannot be replayed across sessions", async () => {
    const app = createApp<{ sid?: string }>()
      .use((ctx, next) => {
        const sid = ctx.req.headers.get("x-test-sid")
        if (sid !== null) ctx.state.sid = sid
        return next()
      })
      .use(csrf({ mode: "token", secret: SECRET, sessionId: (ctx) => ctx.state.sid }))
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", () => new Response("ok"))

    const tokenA = await (
      await send(app, "/form", { headers: { "x-test-sid": "session-a" } })
    ).text()
    const tokenB = await (
      await send(app, "/form", { headers: { "x-test-sid": "session-b" } })
    ).text()
    expect(tokenA).not.toBe(tokenB)

    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-test-sid": "session-a", "x-csrf-token": tokenA },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-test-sid": "session-b", "x-csrf-token": tokenA },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": tokenA },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-test-sid": "session-a", "x-csrf-token": tokenB },
        })
      ).status,
    ).toBe(403)

    const unbound = Bun.CSRF.generate(SECRET)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": unbound },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-test-sid": "session-a", "x-csrf-token": unbound },
        })
      ).status,
    ).toBe(403)
    expect(() =>
      csrfToken(testContext({ state: {} }), {
        secret: SECRET,
        sessionId: (ctx) => (ctx.state as { sid?: string }).sid,
      }),
    ).toThrow(/sessionId/)

    const explicit = csrfToken(testContext({ state: { sid: "session-a" } }), {
      secret: SECRET,
      sessionId: (ctx) => ctx.state.sid,
    })
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-test-sid": "session-a", "x-csrf-token": explicit },
        })
      ).status,
    ).toBe(200)
  })

  test("reads form fields from body() state and rejects duplicate or inherited fields", async () => {
    const app = createApp<any>()
      .use(body())
      .use(csrf({ mode: "token", secret: SECRET, tokenSource: "body" }))
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", (ctx) => Response.json(ctx.state.body))

    const token = await formToken(app)
    const urlencoded = { "content-type": "application/x-www-form-urlencoded" }
    const ok = await send(app, "/submit", {
      method: "POST",
      headers: urlencoded,
      body: `_csrf=${encodeURIComponent(token)}&name=alice`,
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ _csrf: token, name: "alice" })

    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: urlencoded,
          body: "name=alice",
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: urlencoded,
          body: `_csrf=${token}&_csrf=${token}`,
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { ...urlencoded, "x-csrf-token": token },
          body: "name=alice",
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: urlencoded,
          body: `__proto__=${encodeURIComponent(token)}`,
        })
      ).status,
    ).toBe(403)

    const inherited = Object.create({ _csrf: token }) as Record<string, unknown>
    const rejected = await runMiddleware(
      csrf({ mode: "token", secret: SECRET, tokenSource: "body" }),
      {
        req: new Request("http://test.local/submit", { method: "POST" }),
        state: { body: inherited },
      },
    )
    expect(rejected.response.status).toBe(403)
    const accepted = await runMiddleware(
      csrf({ mode: "token", secret: SECRET, tokenSource: "body" }),
      {
        req: new Request("http://test.local/submit", { method: "POST" }),
        state: { body: { _csrf: token } },
      },
    )
    expect(accepted.response.status).toBe(200)

    const constructorApp = createApp<any>()
      .use(body())
      .use(
        csrf({
          mode: "token",
          secret: SECRET,
          tokenSource: { header: false, formField: "constructor" },
        }),
      )
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", () => new Response("ok"))
    const constructorToken = await formToken(constructorApp)
    expect(
      (
        await send(constructorApp, "/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ other: 1 }),
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await send(constructorApp, "/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ constructor: constructorToken }),
        })
      ).status,
    ).toBe(200)
  })

  test("supports multipart fields, async body parsing, and preserves downstream bodies", async () => {
    const withBody = createApp<any>()
      .use(body())
      .use(
        csrf({
          mode: "token",
          secret: SECRET,
          tokenSource: { header: false, formField: "csrf_token" },
        }),
      )
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", () => new Response("ok"))
    const multipartToken = await formToken(withBody)
    const form = new FormData()
    form.set("csrf_token", multipartToken)
    form.set("name", "alice")
    expect((await withBody.request("/submit", { method: "POST", body: form })).status).toBe(200)
    expect(
      (
        await send(withBody, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": multipartToken },
        })
      ).status,
    ).toBe(403)

    const cloneApp = createApp<any>()
      .use(csrf({ mode: "token", secret: SECRET, tokenSource: "body" }))
      .use(body())
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", (ctx) => Response.json(ctx.state.body))
    const cloneToken = await formToken(cloneApp)
    const payload = `_csrf=${encodeURIComponent(cloneToken)}&name=alice`
    const parsed = await send(cloneApp, "/submit", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: payload,
    })
    expect(parsed.status).toBe(200)
    expect(await parsed.json()).toEqual({ _csrf: cloneToken, name: "alice" })

    const echoApp = createApp<any>()
      .use(csrf({ mode: "token", secret: SECRET, tokenSource: "body" }))
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", async (ctx) => new Response(await ctx.req.text()))
    const echoToken = await formToken(echoApp)
    const echo = await send(echoApp, "/submit", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `_csrf=${encodeURIComponent(echoToken)}&x=1`,
    })
    expect(echo.status).toBe(200)
    expect(await echo.text()).toBe(`_csrf=${encodeURIComponent(echoToken)}&x=1`)

    const autoMultipart = new FormData()
    autoMultipart.set("_csrf", echoToken)
    const autoOk = await echoApp.request("/submit", { method: "POST", body: autoMultipart })
    expect(autoOk.status).toBe(200)
    expect(await autoOk.text()).toContain(echoToken)

    const consumed = new Request("http://test.local/submit", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `_csrf=${encodeURIComponent(echoToken)}`,
    })
    await consumed.text()
    const consumedResult = await runMiddleware(
      csrf({ mode: "token", secret: SECRET, tokenSource: "body" }),
      { req: consumed, state: {} },
    )
    expect(consumedResult.response.status).toBe(403)

    const malformed = await send(echoApp, "/submit", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=missing" },
      body: "not a multipart body",
    })
    expect(malformed.status).toBe(403)
  })

  test("supports custom headers, token sources, and custom extractors", async () => {
    const headerApp = createApp()
      .use(csrf({ mode: "token", secret: SECRET, headerName: "x-my-csrf" }))
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", () => new Response("ok"))
    const t1 = await formToken(headerApp)
    expect(
      (
        await send(headerApp, "/submit", {
          method: "POST",
          headers: { "x-my-csrf": t1 },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await send(headerApp, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": t1 },
        })
      ).status,
    ).toBe(403)

    const customApp = createApp()
      .use(
        csrf({
          mode: "token",
          secret: SECRET,
          tokenSource: { header: "x-token", bodyField: "token" },
        }),
      )
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", () => new Response("ok"))
    const t2 = await formToken(customApp)
    expect(
      (
        await send(customApp, "/submit", {
          method: "POST",
          headers: { "x-token": t2 },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await send(customApp, "/submit", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: `token=${encodeURIComponent(t2)}`,
        })
      ).status,
    ).toBe(200)

    const extractorApp = createApp()
      .use(
        csrf({
          mode: "token",
          secret: SECRET,
          tokenSource: (ctx) => ctx.req.headers.get("x-extracted") ?? undefined,
        }),
      )
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", () => new Response("ok"))
    const t3 = await formToken(extractorApp)
    expect(
      (
        await send(extractorApp, "/submit", {
          method: "POST",
          headers: { "x-extracted": t3 },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await send(extractorApp, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": t3 },
        })
      ).status,
    ).toBe(403)

    const asyncExtractorApp = createApp()
      .use(
        csrf({
          mode: "token",
          secret: SECRET,
          tokenSource: async (ctx) => ctx.req.headers.get("x-async"),
        }),
      )
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", () => new Response("ok"))
    const t4 = await formToken(asyncExtractorApp)
    expect(
      (
        await send(asyncExtractorApp, "/submit", {
          method: "POST",
          headers: { "x-async": t4 },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await send(asyncExtractorApp, "/submit", {
          method: "POST",
          headers: { "x-async": "nope" },
        })
      ).status,
    ).toBe(403)

    const aliasApp = createApp()
      .use(
        csrf({
          mode: "token",
          secret: SECRET,
          tokenSource: "form",
          formField: "token",
        }),
      )
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", () => new Response("ok"))
    const t5 = await formToken(aliasApp)
    expect(
      (
        await send(aliasApp, "/submit", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: `token=${encodeURIComponent(t5)}`,
        })
      ).status,
    ).toBe(200)

    const bothSources = createApp()
      .use(
        csrf({
          mode: "token",
          secret: SECRET,
          tokenSource: { header: true, body: false },
        }),
      )
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", () => new Response("ok"))
    const t6 = await formToken(bothSources)
    expect(
      (
        await send(bothSources, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": t6 },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await send(bothSources, "/submit", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: `_csrf=${encodeURIComponent(t6)}`,
        })
      ).status,
    ).toBe(403)
  })

  test("csrfToken reuses upstream config and accepts explicit overrides", async () => {
    const app = createApp<{ sid?: string }>()
      .use((ctx, next) => {
        const sid = ctx.req.headers.get("x-sid")
        if (sid !== null) ctx.state.sid = sid
        return next()
      })
      .use(
        csrf({
          mode: "token",
          secret: SECRET,
          sessionId: (ctx) => ctx.state.sid,
          encoding: "hex",
          algorithm: "sha512",
          expiresIn: 60_000,
        }),
      )
      .get("/form", (ctx) => new Response(csrfToken(ctx, { expiresIn: 10_000 })))
      .get("/override-secret", (ctx) => new Response(csrfToken(ctx, { secret: OTHER_SECRET })))
      .post("/submit", () => new Response("ok"))

    const token = await (
      await send(app, "/form", { headers: { "x-sid": "s1" } })
    ).text()
    expect(/^[0-9a-f]+$/.test(token)).toBe(true)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-sid": "s1", "x-csrf-token": token },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-sid": "s2", "x-csrf-token": token },
        })
      ).status,
    ).toBe(403)

    const override = await (
      await send(app, "/override-secret", { headers: { "x-sid": "s1" } })
    ).text()
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-sid": "s1", "x-csrf-token": override },
        })
      ).status,
    ).toBe(403)
  })

  test("enforces maxAge/expiresIn, rotates secret arrays, and handles onForbidden errors", async () => {
    const app = createApp()
      .use(
        csrf({
          mode: "token",
          secret: [SECRET, OTHER_SECRET],
          maxAge: 1,
          onForbidden: async () => Response.json({ error: "csrf" }, { status: 403 }),
        }),
      )
      .post("/submit", () => new Response("ok"))

    const token = Bun.CSRF.generate(SECRET)
    await Bun.sleep(15)
    const expired = await send(app, "/submit", {
      method: "POST",
      headers: { "x-csrf-token": token },
    })
    expect(expired.status).toBe(403)
    expect(await expired.json()).toEqual({ error: "csrf" })

    const rejected = await send(app, "/submit", {
      method: "POST",
      headers: { "x-csrf-token": "nope" },
    })
    expect(rejected.status).toBe(403)
    expect(await rejected.json()).toEqual({ error: "csrf" })

    const expiring = tokenApp({ expiresIn: 1 })
    const expiringToken = await formToken(expiring.app)
    await Bun.sleep(15)
    expect(
      (
        await send(expiring.app, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": expiringToken },
        })
      ).status,
    ).toBe(403)

    const rotating = createApp()
      .use(csrf({ mode: "token", secret: [SECRET, OTHER_SECRET] }))
      .post("/submit", () => new Response("ok"))
    for (const secret of [SECRET, OTHER_SECRET]) {
      const candidate = Bun.CSRF.generate(secret)
      expect(
        (
          await send(rotating, "/submit", {
            method: "POST",
            headers: { "x-csrf-token": candidate },
          })
        ).status,
      ).toBe(200)
    }

    const standalone = csrfToken(testContext(), {
      secret: SECRET,
      sessionId: "s1",
      maxAge: 1000,
    })
    expect(typeof standalone).toBe("string")
    expect(standalone.length).toBeGreaterThan(0)

    const badForbidden = csrf({
      mode: "token",
      secret: SECRET,
      onForbidden: () => "nope" as any,
    })
    await expect(
      runMiddleware(badForbidden, {
        req: new Request("http://test.local/", { method: "POST" }),
        state: {},
      }),
    ).rejects.toThrow(TypeError)
    const badAsyncForbidden = csrf({
      mode: "token",
      secret: SECRET,
      onForbidden: async () => "nope" as any,
    })
    await expect(
      runMiddleware(badAsyncForbidden, {
        req: new Request("http://test.local/", { method: "POST" }),
        state: {},
      }),
    ).rejects.toThrow(TypeError)

    const badSession = csrf({
      mode: "token",
      secret: SECRET,
      sessionId: (() => 123) as any,
    })
    await expect(
      runMiddleware(badSession, {
        req: new Request("http://test.local/", {
          method: "POST",
          headers: { "x-csrf-token": "abc" },
        }),
        state: {},
      }),
    ).rejects.toThrow(TypeError)
  })

  test("works through a real Bun.serve server", async () => {
    const { app } = tokenApp()
    await withServer(app, async (server) => {
      const token = await (await server.fetch("/form")).text()
      const ok = await server.fetch("/submit", {
        method: "POST",
        headers: { "x-csrf-token": token },
      })
      expect(ok.status).toBe(200)
      expect(await ok.text()).toBe("done")
      expect((await server.fetch("/submit", { method: "POST" })).status).toBe(403)
    })
  })
})
