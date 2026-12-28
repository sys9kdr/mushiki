/**
 * Consolidated security regression matrix.
 *
 * Each describe block covers a class of production security invariant and
 * exercises it through both `app.request()` and a real `Bun.serve()` where
 * the behavior depends on Bun's wire/router normalization. Assertions are
 * deterministic: no timing thresholds and no wall-clock races.
 */
import { describe, expect, test } from "bun:test"
import { createApp, type App, type SessionState } from "../index.ts"
import { authenticate } from "../middleware/auth.ts"
import { body } from "../middleware/body.ts"
import { clientIp, resolveClientIp } from "../middleware/client-ip.ts"
import { compress } from "../middleware/compress.ts"
import { cookie, setCookie } from "../middleware/cookie.ts"
import { cors } from "../middleware/cors.ts"
import { csrf } from "../middleware/csrf.ts"
import { helmet } from "../middleware/helmet.ts"
import { logger } from "../middleware/logger.ts"
import { memoryStore, rateLimit } from "../middleware/rate-limit.ts"
import { memorySessionStore, session } from "../middleware/session.ts"
import { timeout } from "../middleware/timeout.ts"
import { createClock, setCookie as readSetCookie, withServer } from "./helpers.ts"

const SECRET = "security-matrix-secret-with-enough-entropy-0123456789"

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function appWithScope(route: string, scope = "/api") {
  const app = createApp()
  app.use(scope, async (_ctx, next) => {
    const res = await next()
    res.headers.set("x-scope", "1")
    return res
  })
  app.get(route, () => new Response("ok"))
  return app
}

describe("security matrix: middleware scope", () => {
  test("dynamic and wildcard routes cannot skip scoped middleware via path variants", async () => {
    const paths = [
      "/api/x",
      "//api/x",
      "///api/x",
      "/api/./x",
      "/api/../api/x",
      "/api/%2e%2e/api/x",
      "/api//x",
    ]
    for (const route of ["/*", "/api/*", "/:tenant/admin"]) {
      const app = appWithScope(route)
      const pathFor = (p: string) => (route === "/:tenant/admin" ? p.replace("/x", "/admin") : p)
      await withServer(app, async (server) => {
        for (const raw of paths) {
          const path = pathFor(raw)
          const inProcess = await app.request(path)
          await inProcess.text()
          expect(inProcess.headers.get("x-scope")).toBe("1")
          const real = await server.fetch(path)
          await real.text()
          expect(real.headers.get("x-scope")).toBe("1")
        }
      })
    }
  })

  test("encoded scope prefixes do not match and are not bypassed", async () => {
    const app = appWithScope("/*")
    for (const path of ["/%61pi/x", "/api%2fx", "/api%2Fx"]) {
      const inProcess = await app.request(path)
      await inProcess.text()
      expect(inProcess.headers.get("x-scope")).toBeNull()
    }
    await withServer(app, async (server) => {
      for (const path of ["/%61pi/x", "/api%2fx"]) {
        const real = await server.fetch(path)
        await real.text()
        expect(real.headers.get("x-scope")).toBeNull()
      }
    })
  })

  test("scoped auth protects dynamic routes outside its declared pattern", async () => {
    const app = createApp()
      .use("/api", authenticate(async () => null))
      .get("/*", () => new Response("open"))
    await withServer(app, async (server) => {
      for (const path of ["/api/private", "//api/private", "///api/private"]) {
        expect((await app.request(path)).status).toBe(401)
        expect((await server.fetch(path)).status).toBe(401)
      }
      expect((await server.fetch("/public")).status).toBe(200)
    })
  })
})

describe("security matrix: cookie tossing", () => {
  test("cookie() parses first occurrence and keeps prototype keys as data", async () => {
    const app = createApp<{ cookies?: Record<string, string> }>()
      .use(cookie())
      .get("/", ({ state }) => Response.json(state.cookies))
    const res = await app.request("/", {
      headers: {
        cookie: "sid=host-only; sid=parent-tossed; __proto__=x; %5F%5FHost-sid=alias",
      },
    })
    const parsed = (await res.json()) as Record<string, string>
    expect(parsed.sid).toBe("host-only")
    expect(parsed["%5F%5FHost-sid"]).toBe("alias")
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true)
    expect(parsed.__proto__).toBe("x")
  })

  test("session adopts neither cookie when the session cookie is duplicated", async () => {
    const app = createApp<SessionState<{ user?: string }>>()
      .use(session({ secret: SECRET, store: memorySessionStore(), cookie: { secure: false } }))
      .post("/login", ({ state }) => {
        state.session!.data.user = "alice"
        return new Response("ok")
      })
      .get("/me", ({ state }) =>
        Response.json({ user: state.session!.data.user ?? null, isNew: state.session!.isNew }),
      )

    const login = await app.request("/login", { method: "POST" })
    const valid = readSetCookie(login, "sid")!.value
    expect(valid).toBeTruthy()

    for (const header of [
      `sid=${valid}; sid=attacker`,
      `sid=attacker; sid=${valid}`,
      `sid=${valid}; sid=${valid}`,
    ]) {
      const res = await app.request("/me", { headers: { cookie: header } })
      expect(await res.json()).toEqual({ user: null, isNew: true })
      expect(readSetCookie(res, "sid")).toBeUndefined()
    }

    const ok = await app.request("/me", { headers: { cookie: `sid=${valid}` } })
    expect(await ok.json()).toEqual({ user: "alice", isNew: false })
  })

  test("setCookie rejects prefix and attribute violations instead of emitting unsafe cookies", () => {
    expect(() => setCookie(new Response("ok"), "__Host-sid", "v")).toThrow(TypeError)
    expect(() =>
      setCookie(new Response("ok"), "__Host-sid", "v", { secure: true, path: "/", domain: "example.com" }),
    ).toThrow(TypeError)
    expect(() =>
      setCookie(new Response("ok"), "__Secure-sid", "v", { path: "/" }),
    ).toThrow(TypeError)
    expect(() =>
      setCookie(new Response("ok"), "sid", "v", { sameSite: "none" }),
    ).toThrow(TypeError)
    expect(() =>
      setCookie(new Response("ok"), "__Host- sid", "v", { secure: true, path: "/" }),
    ).toThrow(TypeError)
    const ok = setCookie(new Response("ok"), "__Host-sid", "v", { secure: true, path: "/" })
    expect(ok.headers.get("set-cookie")).toBe("__Host-sid=v; Path=/; Secure")
    // A percent-encoded spelling is a distinct literal cookie name, not an
    // alias for the __Host- prefix.
    const literal = setCookie(new Response("ok"), "%5F%5FHost-sid", "v", { path: "/" })
    expect(literal.headers.get("set-cookie")).toBe("%5F%5FHost-sid=v; Path=/")
  })
})

describe("security matrix: CSRF", () => {
  function csrfApp(options: Parameters<typeof csrf>[0] = {}, withCors = false) {
    let hits = 0
    let app = createApp<SessionState<{ user?: string }>>()
    if (withCors) {
      app = app.use(cors({ origin: "https://app.example", credentials: true }))
    }
    app = app
      .use(session({ secret: SECRET, store: memorySessionStore(), cookie: { secure: false } }))
      .use(csrf({ allowedOrigins: ["https://app.example"], ...options }))
      .all("/submit", ({ state }) => {
        hits++
        state.session!.data.user = "touched"
        return Response.json({ ok: true })
      })
    return { app, hits: () => hits }
  }

  test("safe methods pass regardless of origin signals", async () => {
    const { app } = csrfApp()
    const headerOptions: Record<string, string>[] = [
      {},
      { origin: "null" },
      { origin: "https://evil.example" },
    ]
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      for (const headers of headerOptions) {
        const res = await app.request("/submit", { method, headers })
        if (method === "HEAD") {
          expect(res.status).toBe(200)
          expect(await res.text()).toBe("")
        } else {
          expect(res.status).toBe(200)
        }
      }
    }
  })

  test("Origin, Sec-Fetch-Site, Referer, and missing-signal decisions match the contract", async () => {
    const cases: {
      name: string
      headers: Record<string, string>
      options?: Parameters<typeof csrf>[0]
      status: number
    }[] = [
      { name: "same-origin Origin", headers: { origin: "http://localhost" }, status: 200 },
      { name: "allowlisted Origin", headers: { origin: "https://app.example" }, status: 200 },
      { name: "foreign Origin", headers: { origin: "https://evil.example" }, status: 403 },
      { name: "opaque Origin", headers: { origin: "null" }, status: 403 },
      {
        name: "duplicate joined Origin",
        headers: { origin: "http://localhost, https://evil.example" },
        status: 403,
      },
      { name: "missing signal fails closed", headers: {}, status: 403 },
      {
        name: "missing signal allowed explicitly",
        headers: {},
        options: { allowMissingOrigin: true },
        status: 200,
      },
      {
        name: "Sec-Fetch-Site same-origin",
        headers: { "sec-fetch-site": "same-origin" },
        status: 200,
      },
      { name: "Sec-Fetch-Site none", headers: { "sec-fetch-site": "none" }, status: 200 },
      { name: "Sec-Fetch-Site cross-site", headers: { "sec-fetch-site": "cross-site" }, status: 403 },
      { name: "Sec-Fetch-Site bogus", headers: { "sec-fetch-site": "bogus" }, status: 403 },
      {
        name: "Sec-Fetch-Site same-site rejected by default",
        headers: { "sec-fetch-site": "same-site" },
        status: 403,
      },
      {
        name: "Sec-Fetch-Site same-site allowed explicitly",
        headers: { "sec-fetch-site": "same-site" },
        options: { allowSameSite: true },
        status: 200,
      },
      {
        name: "Referer same-origin",
        headers: { referer: "http://localhost/page?q=1" },
        status: 200,
      },
      {
        name: "Referer allowlisted",
        headers: { referer: "https://app.example/form" },
        status: 200,
      },
      {
        name: "Referer foreign",
        headers: { referer: "https://evil.example/page" },
        status: 403,
      },
      {
        name: "Referer malformed",
        headers: { referer: "http://[" },
        status: 403,
      },
      {
        name: "Origin wins over Sec-Fetch-Site",
        headers: { origin: "https://evil.example", "sec-fetch-site": "same-origin" },
        status: 403,
      },
      {
        name: "allowlisted Origin wins over cross-site metadata",
        headers: { origin: "https://app.example", "sec-fetch-site": "cross-site" },
        status: 200,
      },
      {
        name: "sibling subdomain is a different origin",
        headers: { origin: "https://sub.app.example" },
        status: 403,
      },
    ]

    for (const c of cases) {
      const { app, hits } = csrfApp(c.options)
      const res = await app.request("/submit", { method: "POST", headers: c.headers })
      expect(res.status).toBe(c.status)
      expect(hits()).toBe(c.status === 200 ? 1 : 0)
      await res.text()
    }
  })

  test("rejected CSRF does not save session state or emit a session cookie", async () => {
    const { app } = csrfApp()
    const res = await app.request("/submit", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: { code: "forbidden", message: "Forbidden" },
    })
    expect(readSetCookie(res, "sid")).toBeUndefined()
  })

  test("CSRF and CORS compose without reflecting a rejected origin", async () => {
    const { app } = csrfApp({}, true)
    const rejected = await app.request("/submit", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    })
    expect(rejected.status).toBe(403)
    expect(rejected.headers.get("access-control-allow-origin")).toBeNull()
    expect(rejected.headers.get("access-control-allow-credentials")).toBeNull()

    const allowed = await app.request("/submit", {
      method: "POST",
      headers: { origin: "https://app.example" },
    })
    expect(allowed.status).toBe(200)
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.example")
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true")
  })
})

describe("security matrix: CORS", () => {
  test("credentials cannot be combined with wildcard origin", () => {
    expect(() => cors({ credentials: true, origin: "*" })).toThrow(TypeError)
    expect(() => cors({ credentials: true, origin: ["https://ok.example", "*"] })).toThrow(TypeError)
  })

  test("origin reflection, null origin, and duplicate Origin are handled safely", async () => {
    const app = createApp()
      .use(cors({ origin: true, credentials: true }))
      .get("/", () => new Response("ok"))

    const reflected = await app.request("/", { headers: { origin: "https://ok.example" } })
    expect(reflected.headers.get("access-control-allow-origin")).toBe("https://ok.example")
    expect(reflected.headers.get("access-control-allow-credentials")).toBe("true")
    expect(reflected.headers.get("vary")).toContain("Origin")

    for (const origin of ["null", "https://ok.example, https://evil.example"]) {
      const res = await app.request("/", { headers: { origin } })
      expect(res.headers.get("access-control-allow-origin")).toBeNull()
      expect(res.headers.get("access-control-allow-credentials")).toBeNull()
    }
  })

  test("regex rules are stateless across repeated requests even with g/y flags", async () => {
    const app = createApp()
      .use(cors({ origin: /^https:\/\/ok\.example$/gy, credentials: true }))
      .get("/", () => new Response("ok"))
    for (let i = 0; i < 5; i++) {
      const res = await app.request("/", { headers: { origin: "https://ok.example" } })
      expect(res.headers.get("access-control-allow-origin")).toBe("https://ok.example")
    }
  })

  test("preflight, non-preflight OPTIONS, and route-level CORS behave distinctly", async () => {
    const app = createApp()
      .use(cors({ origin: "https://ok.example", credentials: true, maxAge: 600 }))
      .get("/", () => new Response("ok"))
    const preflight = await app.request("/", {
      method: "OPTIONS",
      headers: {
        origin: "https://ok.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "x-token",
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://ok.example")
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST")
    expect(preflight.headers.get("access-control-allow-headers")).toBe("x-token")
    expect(preflight.headers.get("access-control-max-age")).toBe("600")

    const notPreflight = await app.request("/", {
      method: "OPTIONS",
      headers: { "access-control-request-method": "POST" },
    })
    expect(notPreflight.status).toBe(404)

    const routeApp = createApp().get(
      "/api",
      cors({ origin: "https://ok.example", methods: ["POST"] }),
      () => new Response("handler"),
    )
    const routePreflight = await routeApp.request("/api", {
      method: "OPTIONS",
      headers: { origin: "https://ok.example", "access-control-request-method": "POST" },
    })
    expect(routePreflight.status).toBe(204)
    expect(routePreflight.headers.get("access-control-allow-origin")).toBe("https://ok.example")
  })

  test("disallowed origins strip downstream CORS headers", async () => {
    const app = createApp()
      .use(cors({ origin: "https://ok.example", exposedHeaders: ["x-safe"] }))
      .get("/", () =>
        new Response("ok", {
          headers: {
            "access-control-allow-origin": "https://evil.example",
            "access-control-allow-credentials": "true",
            "access-control-expose-headers": "x-leak",
          },
        }),
      )
    const denied = await app.request("/", { headers: { origin: "https://evil.example" } })
    expect(denied.headers.get("access-control-allow-origin")).toBeNull()
    expect(denied.headers.get("access-control-allow-credentials")).toBeNull()
    expect(denied.headers.get("access-control-expose-headers")).toBeNull()

    const allowed = await app.request("/", { headers: { origin: "https://ok.example" } })
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://ok.example")
    expect(allowed.headers.get("access-control-expose-headers")).toBe("x-safe")
  })
})

describe("security matrix: rate-limit keys", () => {
  test("spoofed XFF does not rotate the default socket-IP bucket", async () => {
    const app = createApp()
      .use(rateLimit({ limit: 1, windowMs: 60_000 }))
      .get("/", () => new Response("ok"))
    await withServer(app, async (server) => {
      const first = await server.fetch("/", { headers: { "x-forwarded-for": "1.2.3.4" } })
      expect(first.status).toBe(200)
      const second = await server.fetch("/", { headers: { "x-forwarded-for": "5.6.7.8" } })
      expect(second.status).toBe(429)
    })
  })

  test("trustProxy resolves the real client and canonicalizes equivalent IPv6 spellings", async () => {
    expect(resolveClientIp("10.0.0.1", new Headers({ "x-forwarded-for": "9.9.9.9, 203.0.113.7" }), 1)).toBe(
      "203.0.113.7",
    )
    expect(resolveClientIp("10.0.0.1", new Headers({ "x-forwarded-for": "::ffff:192.0.2.1" }), true)).toBe(
      "192.0.2.1",
    )

    const app = createApp()
      .use(clientIp({ trustProxy: true }))
      .use(rateLimit({ limit: 1, windowMs: 60_000 }))
      .get("/", () => new Response("ok"))
    expect(
      (await app.request("/", { headers: { "x-forwarded-for": "::ffff:203.0.113.7" } })).status,
    ).toBe(200)
    expect(
      (await app.request("/", { headers: { "x-forwarded-for": "203.0.113.7" } })).status,
    ).toBe(429)
    expect(
      (
        await app.request("/", {
          headers: { "x-forwarded-for": "2001:0db8:0000:0000:0000:ff00:0042:8329" },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request("/", {
          headers: { "x-forwarded-for": "2001:db8::ff00:42:8329" },
        })
      ).status,
    ).toBe(429)
  })

  test("custom keys, shared-store prefixes, skip, and bounded eviction behave", async () => {
    const store = memoryStore({ maxEntries: 2 })
    const shared = createApp()
      .use(rateLimit({ store, prefix: "a:", limit: 2, key: (ctx) => ctx.req.headers.get("x-key") ?? "" }))
      .use(rateLimit({ store, prefix: "b:", limit: 2, key: (ctx) => ctx.req.headers.get("x-key") ?? "" }))
      .get("/", () => new Response("ok"))
    expect((await shared.request("/", { headers: { "x-key": "same" } })).status).toBe(200)
    expect((await shared.request("/", { headers: { "x-key": "same" } })).status).toBe(200)
    expect((await shared.request("/", { headers: { "x-key": "same" } })).status).toBe(429)

    const skipped = createApp()
      .use(
        rateLimit({
          limit: 0,
          windowMs: 60_000,
          skip: (ctx) => ctx.req.headers.get("x-skip") === "1",
        }),
      )
      .get("/", () => new Response("ok"))
    expect((await skipped.request("/", { headers: { "x-skip": "1" } })).status).toBe(200)
    expect((await skipped.request("/")).status).toBe(429)

    const bounded = createApp()
      .use(rateLimit({ store: memoryStore({ maxEntries: 2 }), limit: 1, key: (ctx) => ctx.req.headers.get("x-key")! }))
      .get("/", () => new Response("ok"))
    const hit = (key: string) => bounded.request("/", { headers: { "x-key": key } })
    expect((await hit("a")).status).toBe(200)
    expect((await hit("b")).status).toBe(200)
    expect((await hit("c")).status).toBe(200)
    // "a" was evicted when "c" arrived; the two most recent keys remain.
    expect((await hit("b")).status).toBe(429)
    expect((await hit("c")).status).toBe(429)
    expect((await hit("a")).status).toBe(200)
  })
})

describe("security matrix: body limits", () => {
  test("oversized Content-Length is cut off with 413 through the security stack", async () => {
    const app = createApp()
      .use(helmet())
      .use(logger({ sink: () => {} }))
      .use(body({ limit: 16 }))
      .post("/upload", () => new Response("unexpected"))
    const res = await app.request("/upload", {
      method: "POST",
      headers: { "content-type": "text/plain", "content-length": "100" },
      body: "x".repeat(100),
    })
    expect(res.status).toBe(413)
    expect(await res.json()).toEqual({
      error: { code: "payload_too_large", message: "Request body too large" },
    })
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(res.headers.get("x-request-id")).toBeTruthy()
  })

  test("chunked oversized stream is rejected early and canceled", async () => {
    const chunk = new TextEncoder().encode("12345678")
    let pulls = 0
    let canceled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        if (pulls > 1000) {
          controller.close()
          return
        }
        controller.enqueue(chunk)
      },
      cancel() {
        canceled++
      },
    })
    const req = new Request("http://localhost/upload", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const app = createApp()
      .use(body({ limit: 16 }))
      .post("/upload", () => new Response("unexpected"))
    const res = await app.request(req)
    expect(res.status).toBe(413)
    expect(canceled).toBe(1)
    expect(pulls).toBeLessThanOrEqual(4)
  })

  test("malformed bodies and prototype-pollution keys are rejected or contained", async () => {
    const app = createApp<{ body?: unknown }>()
      .use(body({ limit: 64 }))
      .post("/echo", ({ state }) => Response.json(state.body ?? null))

    const invalidJson = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    })
    expect(invalidJson.status).toBe(400)

    const invalidUtf8 = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Uint8Array([0xff, 0xfe, 0xfd]),
    })
    expect(invalidUtf8.status).toBe(400)

    const multipart = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      body: "--x\r\n",
    })
    expect(multipart.status).toBe(400)

    const duplicate = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "a=1&a=2&__proto__=safe",
    })
    expect(duplicate.status).toBe(200)
    const parsed = (await duplicate.json()) as Record<string, unknown>
    expect(parsed.a).toEqual(["1", "2"])
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true)
    expect(parsed.__proto__).toBe("safe")
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    expect(() => body({ limit: Number.NaN })).toThrow(TypeError)
    expect(() => body({ limit: -1 })).toThrow(TypeError)
  })
})

describe("security matrix: static traversal", () => {
  test("static Response and BunFile routes cannot be traversed into arbitrary files", async () => {
    const file = Bun.file(`${import.meta.dir}/ported/express/fixtures/todo.txt`)
    const app = createApp()
      .get("/static", new Response("static-body"))
      .get("/public/file", file)
      .get("/public/*", file)
      .get("/files/:name", ({ params }) => Response.json({ name: params.name }))

    for (const path of [
      "/public/../package.json",
      "/public/%2e%2e/package.json",
      "/public/%2E%2E/package.json",
      "/public/..%2fpackage.json",
      "/public/%252e%252e/package.json",
      "/public/../../etc/passwd",
    ]) {
      const res = await app.request(path)
      const text = await res.text()
      expect(text).not.toContain('"name": "mushiki"')
      expect(text).not.toContain("root:x:")
      if (path === "/public/..%2fpackage.json" || path === "/public/%252e%252e/package.json") {
        expect(res.status).toBe(200)
        expect(text).toContain("groceries")
      } else {
        expect(res.status).toBe(404)
      }
    }

    // Static responses are cloned per request, so one request cannot
    // mutate the shared route value for the next.
    const first = await app.request("/static")
    first.headers.set("x-mutated", "1")
    const second = await app.request("/static")
    expect(second.headers.get("x-mutated")).toBeNull()
    expect(await second.text()).toBe("static-body")

    const param = await app.request("/files/..%2f..%2fetc%2fpasswd")
    expect(param.status).toBe(200)
    expect(await param.json()).toEqual({ name: "../../etc/passwd" })
  })
})

describe("security matrix: SSE cleanup", () => {
  test("SSE passes through the middleware stack un-compressed and cancellation reaches the source", async () => {
    const enc = new TextEncoder()
    const release = deferred()
    let pulls = 0
    let cancels = 0
    let firstEvent = ""

    const app = createApp()
      .use(helmet())
      .use(cors({ origin: "https://ok.example", credentials: true }))
      .use(logger({ sink: () => {} }))
      .use(compress({ threshold: 1, types: /text\/event-stream/ }))
      .use(timeout(5_000))
      .get("/events", () => {
        firstEvent = "data: one\n\n"
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode(firstEvent))
          },
          async pull(controller) {
            pulls++
            await release.promise
            controller.enqueue(enc.encode("data: two\n\n"))
            controller.close()
          },
          cancel() {
            cancels++
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      })

    const res = await app.request("/events", {
      headers: {
        "accept-encoding": "gzip",
        origin: "https://ok.example",
      },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-encoding")).toBeNull()
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(res.headers.get("x-request-id")).toBeTruthy()
    expect(res.headers.get("access-control-allow-origin")).toBe("https://ok.example")

    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(new TextDecoder().decode(first.value)).toBe(firstEvent)

    const cancelPromise = reader.cancel()
    release.resolve()
    await cancelPromise
    await Promise.resolve()
    expect(cancels).toBe(1)
    expect(pulls).toBeLessThanOrEqual(1)
  })
})
