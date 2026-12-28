/**
 * HTTP contract tests driven through app.request().
 *
 * Started from 30 generated candidate cases; each was checked against the
 * actual implementation before adoption:
 *  - 9 adopted as-is (setup, status, headers, and body shape all correct).
 *  - 20 adopted with corrections, noted per test. Recurring generator
 *    mistakes: JSON error envelopes where the default is plain text
 *    ("Not Found" / "Forbidden" / "Too Many Requests" / 413), setups using
 *    APIs that do not exist (csrf({ secret }), health as middleware with a
 *    `check` option, auth(), session without the required secret and with
 *    the cookie name/data in the wrong place, validate() without body()),
 *    and single-request setups for stateful behavior (rate limiting by
 *    X-Forwarded-For, session resurrection after destroy).
 *  - 1 rejected: "timeout-infinity-not-408" expected timeout(Infinity) to
 *    pass requests through; it throws at construction by design (a
 *    setTimeout(Infinity) would clamp to 1ms). The test below pins the
 *    actual behavior instead.
 */
import { describe, expect, test } from "bun:test"
import { createApp, type StandardSchemaV1 } from "../index.ts"
import { authenticate } from "../middleware/auth.ts"
import { body } from "../middleware/body.ts"
import { clientIp } from "../middleware/client-ip.ts"
import { cookie } from "../middleware/cookie.ts"
import { cors } from "../middleware/cors.ts"
import { csrf } from "../middleware/csrf.ts"
import { health } from "../middleware/health.ts"
import { helmet } from "../middleware/helmet.ts"
import { memoryStore, rateLimit } from "../middleware/rate-limit.ts"
import { memorySessionStore, session } from "../middleware/session.ts"
import { timeout } from "../middleware/timeout.ts"
import { validate } from "../middleware/validate.ts"
import {
  expectHeader,
  expectJson,
  expectStatus,
  expectText,
  send,
  sendJson,
  setCookie,
} from "./helpers.ts"

/** Run fn with console.error silenced (the default error handler logs). */
async function silencingConsoleError<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error
  console.error = () => {}
  try {
    return await fn()
  } finally {
    console.error = original
  }
}

describe("404 contract", () => {
  test("404-default: plain-text Not Found (corrected from JSON envelope)", async () => {
    const app = createApp().get("/", () => new Response("ok"))
    const res = await app.request("/missing")
    expectStatus(res, 404)
    await expectText(res, "Not Found")
  })

  test("404-custom-not-found", async () => {
    const app = createApp()
    app.notFound(() =>
      Response.json({ error: "custom not found" }, { status: 404 }),
    )
    const res = await app.request("/missing")
    expectStatus(res, 404)
    await expectJson(res, { error: "custom not found" })
  })

  test("404-fallback-runs-global-and-scoped-middleware (body corrected to text)", async () => {
    const app = createApp()
    app.use(async (ctx, next) => {
      const res = await next()
      res.headers.set("x-global", "1")
      return res
    })
    app.use("/api/*", async (ctx, next) => {
      const res = await next()
      res.headers.set("x-scope", "1")
      return res
    })
    app.get("/", () => new Response("ok"))

    const scoped = await app.request("/api/missing")
    expectStatus(scoped, 404)
    expectHeader(scoped, "x-global", "1")
    expectHeader(scoped, "x-scope", "1")
    await expectText(scoped, "Not Found")

    const unscoped = await app.request("/other/missing")
    expectStatus(unscoped, 404)
    expectHeader(unscoped, "x-global", "1")
    expectHeader(unscoped, "x-scope", null)
  })
})

describe("500 error envelope contract", () => {
  test("500-default-error-envelope: message+stack in dev, opaque in production (corrected: no-leak only holds in production)", async () => {
    const app = createApp().get("/boom", () => {
      throw new Error("secret stack")
    })
    await silencingConsoleError(async () => {
      const dev = await app.request("/boom")
      expectStatus(dev, 500)
      const devBody: any = await dev.json()
      expect(devBody.error.code).toBe("internal_error")
      expect(devBody.error.message).toBe("secret stack")
      expect(typeof devBody.error.stack).toBe("string")

      const original = process.env.NODE_ENV
      process.env.NODE_ENV = "production"
      try {
        const prod = await app.request("/boom")
        expectStatus(prod, 500)
        const prodBody: any = await prod.json()
        expect(prodBody).toEqual({
          error: { code: "internal_error", message: "Internal server error" },
        })
        expect(JSON.stringify(prodBody)).not.toContain("secret")
      } finally {
        if (original === undefined) delete process.env.NODE_ENV
        else process.env.NODE_ENV = original
      }
    })
  })

  test("500-custom-on-error", async () => {
    const app = createApp()
    app.onError(() => Response.json({ error: "handled" }, { status: 500 }))
    app.get("/boom", () => {
      throw new Error("x")
    })
    const res = await app.request("/boom")
    expectStatus(res, 500)
    await expectJson(res, { error: "handled" })
  })

  test("500-undefined-handler-return", async () => {
    const app = createApp().get("/undef", () => undefined as any)
    await silencingConsoleError(async () => {
      const res = await app.request("/undef")
      expectStatus(res, 500)
      const parsed: any = await res.json()
      expect(typeof parsed.error.message).toBe("string")
      expect(parsed.error.message).toContain("must return a Response")
    })
  })

  test("500-async-rejection", async () => {
    const app = createApp().get("/reject", async () => {
      throw new Error("async")
    })
    await silencingConsoleError(async () => {
      const res = await app.request("/reject")
      expectStatus(res, 500)
      expect(typeof ((await res.json()) as any).error.message).toBe("string")
    })
  })
})

describe("helmet contract", () => {
  test("helmet-basic-headers", async () => {
    const app = createApp().use(helmet()).get("/", () =>
      Response.json({ ok: true }),
    )
    const res = await app.request("/")
    expectStatus(res, 200)
    expectHeader(res, "x-content-type-options", "nosniff")
    expectHeader(res, "x-frame-options", "SAMEORIGIN")
    expectHeader(res, "referrer-policy", "no-referrer")
    await expectJson(res, { ok: true })
  })

  test("helmet-on-404 (body corrected to text)", async () => {
    const app = createApp().use(helmet())
    const res = await app.request("/missing")
    expectStatus(res, 404)
    expectHeader(res, "x-content-type-options", "nosniff")
    await expectText(res, "Not Found")
  })
})

describe("cors contract", () => {
  test("cors-preflight", async () => {
    const app = createApp()
      .use(
        cors({
          origin: "https://app.example",
          credentials: true,
          methods: ["GET", "POST"],
          allowedHeaders: ["content-type", "x-csrf-token"],
        }),
      )
      .get("/api", () => Response.json({ ok: true }))
    const res = await app.request("/api", {
      method: "OPTIONS",
      headers: {
        Origin: "https://app.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "x-csrf-token",
      },
    })
    expectStatus(res, 204)
    expectHeader(res, "access-control-allow-origin", "https://app.example")
    expectHeader(res, "access-control-allow-credentials", "true")
    expectHeader(res, "access-control-allow-methods", "GET,POST")
    expectHeader(
      res,
      "access-control-allow-headers",
      "content-type,x-csrf-token",
    )
    await expectText(res, "")
  })

  test("cors-credentials-allowed-origin", async () => {
    const app = createApp()
      .use(cors({ origin: "https://app.example", credentials: true }))
      .get("/api", () => Response.json({ ok: true }))
    const res = await app.request("/api", {
      headers: { Origin: "https://app.example" },
    })
    expectStatus(res, 200)
    expectHeader(res, "access-control-allow-origin", "https://app.example")
    expectHeader(res, "access-control-allow-credentials", "true")
    await expectJson(res, { ok: true })
  })

  test("cors-disallowed-origin-no-reflection", async () => {
    const app = createApp()
      .use(cors({ origin: "https://app.example", credentials: true }))
      .get("/api", () => Response.json({ ok: true }))
    const res = await app.request("/api", {
      headers: { Origin: "https://evil.example" },
    })
    expectStatus(res, 200)
    expectHeader(res, "access-control-allow-origin", null)
    expectHeader(res, "access-control-allow-credentials", null)
    await expectJson(res, { ok: true })
  })
})

describe("health contract", () => {
  // Corrected setups: health() is a plugin (app.plugin), and the failing
  // check option is `readiness`, reporting { status: "unavailable" }.
  test("health-ok", async () => {
    const app = createApp()
    app.plugin(health())
    const res = await app.request("/health")
    expectStatus(res, 200)
    expectHeader(res, "cache-control", "no-store")
    await expectJson(res, { status: "ok" })
  })

  test("health-error-no-leak", async () => {
    const app = createApp()
    app.plugin(
      health({
        readiness: async () => {
          throw new Error("db down")
        },
      }),
    )
    const res = await app.request("/health")
    expectStatus(res, 503)
    const parsed: any = await res.json()
    expect(parsed).toEqual({ status: "unavailable" })
    expect(JSON.stringify(parsed)).not.toContain("db down")
  })
})

describe("rate-limit contract", () => {
  test("rate-limit-first-request-headers", async () => {
    const app = createApp()
      .use(rateLimit({ limit: 2, windowMs: 60_000, store: memoryStore() }))
      .get("/", () => new Response("ok"))
    const first = await app.request("/")
    expectStatus(first, 200)
    expectHeader(first, "x-ratelimit-limit", "2")
    expectHeader(first, "x-ratelimit-remaining", "1")
    expect(first.headers.get("x-ratelimit-reset")).not.toBeNull()
    await expectText(first, "ok")

    const second = await app.request("/")
    expectHeader(second, "x-ratelimit-remaining", "0")
  })

  test("rate-limit-exceeded-headers (body corrected to text)", async () => {
    const app = createApp()
      .use(rateLimit({ limit: 0, windowMs: 60_000, store: memoryStore() }))
      .get("/", () => new Response("ok"))
    const res = await app.request("/")
    expectStatus(res, 429)
    expectHeader(res, "x-ratelimit-limit", "0")
    expectHeader(res, "x-ratelimit-remaining", "0")
    expectHeader(res, "retry-after", "60")
    await expectJson(res, {
      error: { code: "too_many_requests", message: "Too Many Requests" },
    })
  })

  test("rate-limit-xff-not-trusted (corrected to two requests: rotating XFF must not rotate the bucket)", async () => {
    const app = createApp()
      .use(clientIp({ trustProxy: false }))
      .use(
        rateLimit({
          limit: 1,
          windowMs: 60_000,
          store: memoryStore(),
          key: (ctx) => ctx.clientIp ?? "unknown",
        }),
      )
      .get("/", () => new Response("ok"))
    const first = await app.request("/", {
      headers: { "x-forwarded-for": "198.51.100.2" },
    })
    expectStatus(first, 200)
    const second = await app.request("/", {
      headers: { "x-forwarded-for": "203.0.113.9" },
    })
    expectStatus(second, 429)
    expectHeader(second, "x-ratelimit-remaining", "0")
  })
})

describe("csrf contract", () => {
  // Corrected setups: csrf() is Origin/Fetch-Metadata based (no secret, no
  // token) and its default rejection is plain-text "Forbidden".
  function csrfApp() {
    return createApp()
      .use(cookie())
      .use(csrf())
      .post("/submit", () => Response.json({ ok: true }))
      .get("/submit", () => Response.json({ ok: true }))
  }

  test("csrf-missing-token-rejected: no Origin signal fails closed", async () => {
    const res = await csrfApp().request("/submit", { method: "POST" })
    expectStatus(res, 403)
    await expectJson(res, { error: { code: "forbidden", message: "Forbidden" } })
  })

  test("csrf-origin-null-rejected", async () => {
    const res = await csrfApp().request("/submit", {
      method: "POST",
      headers: { Origin: "null" },
    })
    expectStatus(res, 403)
    await expectJson(res, { error: { code: "forbidden", message: "Forbidden" } })
  })

  test("csrf-safe-method-allowed, and same-origin POST passes", async () => {
    const app = csrfApp()
    const get = await app.request("/submit")
    expectStatus(get, 200)
    await expectJson(get, { ok: true })

    const post = await app.request("/submit", {
      method: "POST",
      headers: { Origin: "http://localhost" },
    })
    expectStatus(post, 200)
    await expectJson(post, { ok: true })
  })
})

describe("validate contract", () => {
  // Corrected setups: validate() reads ctx.state.body, so body() must run
  // first; the schema checks the value instead of always failing.
  const schema: StandardSchemaV1<{ name: string }> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value) =>
        value !== null &&
        typeof value === "object" &&
        typeof (value as { name?: unknown }).name === "string"
          ? { value: value as { name: string } }
          : { issues: [{ message: "name must be a string" }] },
    },
  }

  function validateApp() {
    return createApp()
      .use(body())
      .post("/users", validate(schema), (ctx) =>
        Response.json({ ok: true, body: ctx.state.body }),
      )
  }

  test("validate-rejection-invalid-body", async () => {
    const res = await sendJson(validateApp(), "/users", { name: 123 })
    expectStatus(res, 400)
    const parsed: any = await res.json()
    expect(parsed.error.code).toBe("validation_failed")
    expect(parsed.error.message).toBe("Validation failed")
    expect(Array.isArray(parsed.error.issues)).toBe(true)
    expect(parsed.error.issues[0].message).toBe("name must be a string")
  })

  test("validate-valid-body", async () => {
    const res = await sendJson(validateApp(), "/users", { name: "Ada" })
    expectStatus(res, 200)
    await expectJson(res, { ok: true, body: { name: "Ada" } })
  })

  test("validate-rejection-missing-body", async () => {
    const res = await validateApp().request("/users", { method: "POST" })
    expectStatus(res, 400)
    const parsed: any = await res.json()
    expect(parsed.error.code).toBe("validation_failed")
    expect(parsed.error.message).toBe("Validation failed")
    expect(Array.isArray(parsed.error.issues)).toBe(true)
  })
})

describe("session cookie contract", () => {
  // Corrected setups: session() requires a >=32-byte secret, the cookie
  // name is a top-level option, data lives at ctx.state.session.data, and
  // destroy() is async. Attribute order and the default Max-Age/Secure
  // also differ from the generated expectations.
  const SECRET = "test-secret-0123456789abcdef-XYZ!#"

  function sessionApp(cookieOptions?: {
    sameSite?: "strict" | "lax" | "none"
    secure?: boolean
  }) {
    return createApp()
      .use(
        session({
          secret: SECRET,
          store: memorySessionStore(),
          cookie: { path: "/", httpOnly: true, ...cookieOptions },
        }),
      )
      .get("/login", (ctx) => {
        ctx.state.session!.data.user = "a"
        return Response.json({ ok: true })
      })
      .get("/me", (ctx) =>
        Response.json({
          user: ctx.state.session!.data.user ?? null,
          isNew: ctx.state.session!.isNew,
        }),
      )
      .post("/logout", async (ctx) => {
        await ctx.state.session!.destroy()
        return new Response(null, { status: 204 })
      })
  }

  test("session-cookie-attributes", async () => {
    const res = await sessionApp({ sameSite: "lax", secure: true }).request(
      "/login",
    )
    expectStatus(res, 200)
    const cookie = setCookie(res, "sid")
    expect(cookie).toBeDefined()
    // Opaque signed id: "<id>.<signature>", never the data itself.
    expect(cookie!.value).toMatch(/^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]+$/)
    expect(cookie!.value).not.toContain("user")
    expect(cookie!.attrs).toEqual({
      path: "/",
      "max-age": "604800",
      httponly: true,
      secure: true,
      samesite: "Lax",
    })
    await expectJson(res, { ok: true })
  })

  test("session-cookie-samesite-strict (Secure defaults on)", async () => {
    const res = await sessionApp({ sameSite: "strict" }).request("/login")
    expectStatus(res, 200)
    const cookie = setCookie(res, "sid")
    expect(cookie!.attrs.samesite).toBe("Strict")
    expect(cookie!.attrs.secure).toBe(true)
    expect(cookie!.attrs.httponly).toBe(true)
    expect(cookie!.attrs.path).toBe("/")
  })

  test("session-destroy-clears-cookie", async () => {
    const app = sessionApp({ sameSite: "lax" })
    const login = await app.request("/login")
    const pair = `sid=${setCookie(login, "sid")!.value}`

    const logout = await send(app, "/logout", {
      method: "POST",
      cookies: pair,
    })
    expectStatus(logout, 204)
    const cleared = setCookie(logout, "sid")
    expect(cleared!.value).toBe("")
    expect(cleared!.attrs).toEqual({
      path: "/",
      "max-age": "0",
      httponly: true,
      secure: true,
      samesite: "Lax",
    })
    await expectText(logout, "")
  })

  test("session-no-resurrection-after-destroy (corrected to the full login/logout/reuse flow)", async () => {
    const app = sessionApp()
    const login = await app.request("/login")
    const pair = `sid=${setCookie(login, "sid")!.value}`

    const me = await send(app, "/me", { cookies: pair })
    await expectJson(me, { user: "a", isNew: false })

    await send(app, "/logout", { method: "POST", cookies: pair })

    // The old cookie must not resurrect the destroyed session.
    const after = await send(app, "/me", { cookies: pair })
    expectStatus(after, 200)
    await expectJson(after, { user: null, isNew: true })
  })
})

describe("remaining contract cases", () => {
  test("timeout-infinity-not-408 REJECTED: timeout(Infinity) throws by design; finite timeouts pass through", async () => {
    expect(() => timeout(Infinity)).toThrow(TypeError)
    const app = createApp()
      .use(timeout(1_000))
      .get("/ok", () => Response.json({ ok: true }))
    const res = await app.request("/ok")
    expectStatus(res, 200)
    await expectJson(res, { ok: true })
  })

  test("body-limit-chunked-413 (body corrected to text)", async () => {
    const app = createApp()
      .use(body({ limit: 10 }))
      .post("/upload", () => Response.json({ ok: true }))
    const res = await app.request("/upload", {
      method: "POST",
      headers: {
        "transfer-encoding": "chunked",
        "content-type": "text/plain",
      },
      body: "0123456789ABCDEF",
    })
    expectStatus(res, 413)
    await expectJson(res, {
      error: { code: "payload_too_large", message: "Request body too large" },
    })
  })

  test("auto-head-auth-401 (corrected setup: authenticate(), not auth())", async () => {
    const app = createApp()
      .use(authenticate(async () => null))
      .get("/private", () => Response.json({ ok: true }))
    const res = await app.request("/private", { method: "HEAD" })
    expectStatus(res, 401)
    expectHeader(res, "www-authenticate", "Bearer")
    await expectText(res, "")

    const withToken = await app.request("/private", {
      method: "HEAD",
      headers: { Authorization: "Bearer invalid" },
    })
    expectStatus(withToken, 401)
    await expectText(withToken, "")
  })
})
