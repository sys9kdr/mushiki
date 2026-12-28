/**
 * app.request() in-process dispatch.
 *
 * The matcher table below started from 40 generated candidate cases; every
 * case was verified against a real Bun.serve() before adoption. All 40
 * route choices matched Bun. Eleven expectations needed correction:
 *  - 8 wildcard cases expected `params["*"]` to hold the consumed rest;
 *    Bun exposes no wildcard param (`params` is `{}`), so app.request()
 *    matches Bun instead of inventing one.
 *  - 3 auto-OPTIONS cases expected the path's handler to run; the automatic
 *    OPTIONS entry runs the middleware chain with a 404 terminal, so the
 *    handler does not run (see the "auto-options" expectation).
 */
import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { authenticate, authorize } from "../middleware/auth.ts"
import { cors } from "../middleware/cors.ts"
import { observe } from "../middleware/observe.ts"
import { expectHeader, expectJson, expectStatus, expectText, send, withServer } from "./helpers.ts"

type MatcherCase = {
  id: string
  routes: string[]
  method: string
  path: string
  /** "METHOD /pattern", "fallback", "auto-options", or "405". */
  expect: string
  allow?: string
  params?: Record<string, string>
}

const matcherCases: MatcherCase[] = [
  { id: "exact-get-users", routes: ["GET /users"], method: "GET", path: "/users", expect: "GET /users", params: {} },
  { id: "exact-trailing-slash-route", routes: ["GET /users/"], method: "GET", path: "/users/", expect: "GET /users/", params: {} },
  { id: "exact-trailing-slash-mismatch", routes: ["GET /users"], method: "GET", path: "/users/", expect: "fallback", params: {} },
  { id: "trailing-slash-distinct-from-no-slash", routes: ["GET /users", "GET /users/"], method: "GET", path: "/users/", expect: "GET /users/", params: {} },
  { id: "param-single-segment", routes: ["GET /users/:id"], method: "GET", path: "/users/123", expect: "GET /users/:id", params: { id: "123" } },
  { id: "param-multi-segment-mismatch", routes: ["GET /users/:id"], method: "GET", path: "/users/123/profile", expect: "fallback", params: {} },
  { id: "param-empty-segment-mismatch", routes: ["GET /users/:id"], method: "GET", path: "/users/", expect: "fallback", params: {} },
  { id: "param-double-slash-mismatch", routes: ["GET /users/:id"], method: "GET", path: "/users//", expect: "fallback", params: {} },
  { id: "param-with-dots", routes: ["GET /users/:id"], method: "GET", path: "/users/john.doe", expect: "GET /users/:id", params: { id: "john.doe" } },
  { id: "param-encoded-space", routes: ["GET /users/:id"], method: "GET", path: "/users/a%20b", expect: "GET /users/:id", params: { id: "a b" } },
  { id: "param-encoded-slash-stays-one-segment", routes: ["GET /users/:id"], method: "GET", path: "/users/a%2Fb", expect: "GET /users/:id", params: { id: "a/b" } },
  { id: "param-encoded-percent", routes: ["GET /users/:id"], method: "GET", path: "/users/a%252Fb", expect: "GET /users/:id", params: { id: "a%2Fb" } },
  { id: "precedence-exact-gt-param-gt-wildcard", routes: ["GET /users/me", "GET /users/:id", "GET /users/*"], method: "GET", path: "/users/me", expect: "GET /users/me", params: {} },
  { id: "param-beats-wildcard", routes: ["GET /users/:id", "GET /users/*"], method: "GET", path: "/users/123", expect: "GET /users/:id", params: { id: "123" } },
  // Corrected: Bun gives no "*" param for wildcards.
  { id: "wildcard-multi-segment", routes: ["GET /files/*"], method: "GET", path: "/files/a/b/c", expect: "GET /files/*", params: {} },
  { id: "wildcard-empty-rest", routes: ["GET /files/*"], method: "GET", path: "/files/", expect: "GET /files/*", params: {} },
  { id: "wildcard-without-trailing-slash-fallback", routes: ["GET /files/*"], method: "GET", path: "/files", expect: "fallback", params: {} },
  { id: "wildcard-double-slash-rest", routes: ["GET /files/*"], method: "GET", path: "/files//a", expect: "GET /files/*", params: {} },
  { id: "wildcard-trailing-slash-rest", routes: ["GET /files/*"], method: "GET", path: "/files/a/", expect: "GET /files/*", params: {} },
  { id: "exact-beats-wildcard-empty-rest", routes: ["GET /files/", "GET /files/*"], method: "GET", path: "/files/", expect: "GET /files/", params: {} },
  { id: "param-empty-vs-wildcard-empty", routes: ["GET /users/:id", "GET /users/*"], method: "GET", path: "/users/", expect: "GET /users/*", params: {} },
  { id: "method-mismatch-exact-405", routes: ["GET /users"], method: "POST", path: "/users", expect: "405", allow: "GET, HEAD, OPTIONS" },
  { id: "method-mismatch-param-405", routes: ["GET /users/:id"], method: "DELETE", path: "/users/123", expect: "405", allow: "GET, HEAD, OPTIONS" },
  { id: "method-mismatch-wildcard-405", routes: ["POST /files/*"], method: "GET", path: "/files/a", expect: "405", allow: "POST, OPTIONS" },
  { id: "auto-head-mirrors-get-exact", routes: ["GET /users"], method: "HEAD", path: "/users", expect: "GET /users", params: {} },
  { id: "auto-head-mirrors-get-param", routes: ["GET /users/:id"], method: "HEAD", path: "/users/42", expect: "GET /users/:id", params: { id: "42" } },
  { id: "auto-head-mirrors-get-wildcard", routes: ["GET /files/*"], method: "HEAD", path: "/files/a/b", expect: "GET /files/*", params: {} },
  { id: "auto-head-without-get-405", routes: ["POST /users"], method: "HEAD", path: "/users", expect: "405", allow: "POST, OPTIONS" },
  // Corrected: auto OPTIONS dispatches to the path's chain with a 404
  // terminal; the GET handler does not run.
  { id: "auto-options-existing-exact-path", routes: ["GET /users"], method: "OPTIONS", path: "/users", expect: "auto-options" },
  { id: "auto-options-existing-param-path", routes: ["GET /users/:id"], method: "OPTIONS", path: "/users/123", expect: "auto-options" },
  { id: "auto-options-existing-wildcard-path", routes: ["GET /files/*"], method: "OPTIONS", path: "/files/a", expect: "auto-options" },
  { id: "auto-options-unknown-path-fallback", routes: ["GET /users"], method: "OPTIONS", path: "/unknown", expect: "fallback", params: {} },
  { id: "explicit-head-overrides-auto-head", routes: ["GET /users", "HEAD /users"], method: "HEAD", path: "/users", expect: "HEAD /users", params: {} },
  { id: "explicit-options-overrides-auto-options", routes: ["GET /users", "OPTIONS /users"], method: "OPTIONS", path: "/users", expect: "OPTIONS /users", params: {} },
  { id: "root-wildcard-empty-rest", routes: ["GET /*"], method: "GET", path: "/", expect: "GET /*", params: {} },
  { id: "root-wildcard-multi-segment", routes: ["GET /*"], method: "GET", path: "/a/b", expect: "GET /*", params: {} },
  { id: "root-exact-beats-root-wildcard", routes: ["GET /*", "GET /health"], method: "GET", path: "/health", expect: "GET /health", params: {} },
  { id: "exact-double-slash-route", routes: ["GET /a//b"], method: "GET", path: "/a//b", expect: "GET /a//b", params: {} },
  { id: "param-trailing-slash-route", routes: ["GET /users/:id/"], method: "GET", path: "/users/123/", expect: "GET /users/:id/", params: { id: "123" } },
  { id: "param-empty-middle-segment-fallback", routes: ["GET /a/:x/b"], method: "GET", path: "/a//b", expect: "fallback", params: {} },
]

function appForMatcherCase(c: MatcherCase) {
  const app = createApp()
  for (const route of c.routes) {
    const [method, path] = route.split(" ") as [string, string]
    const label = `${method} ${path}`
    ;(app as any)[method.toLowerCase()](path, (ctx: any) =>
      Response.json(
        { route: label, params: ctx.params },
        { headers: { "x-route": label, "x-params": JSON.stringify(ctx.params) } },
      ),
    )
  }
  app.notFound(() =>
    Response.json(
      { route: "fallback", params: {} },
      { status: 418, headers: { "x-route": "fallback", "x-params": "{}" } },
    ),
  )
  return app
}

describe("app.request route matching (verified against Bun.serve)", () => {
  for (const c of matcherCases) {
    test(c.id, async () => {
      const app = appForMatcherCase(c)
      const res = await app.request(c.path, { method: c.method })
      if (c.expect === "auto-options") {
        expectStatus(res, 404)
        expect(res.headers.get("x-route")).toBeNull()
        await expectText(res, "Not Found")
        return
      }
      if (c.expect === "405") {
        expectStatus(res, 405)
        expect(res.headers.get("x-route")).toBeNull()
        expect(res.headers.get("allow")).toBe(c.allow!)
        if (c.method === "HEAD") {
          expect(Number(res.headers.get("content-length"))).toBeGreaterThan(0)
          await expectText(res, "")
        } else {
          await expectText(res, "Method Not Allowed")
        }
        return
      }
      expectStatus(res, c.expect === "fallback" ? 418 : 200)
      expect(res.headers.get("x-route")).toBe(c.expect)
      expect(JSON.parse(res.headers.get("x-params")!)).toEqual(c.params ?? {})
      if (c.method === "HEAD") {
        // Body stripped like Bun on the wire; content-length still
        // describes the body the handler produced.
        expect(Number(res.headers.get("content-length"))).toBeGreaterThan(0)
        await expectText(res, "")
      } else {
        await expectJson(res, { route: c.expect, params: c.params ?? {} })
      }
    })
  }
})

describe("app.request matching beyond the generated table", () => {
  test("precedence does not depend on registration order", async () => {
    const app = createApp()
      .get("/users/*", () => new Response("wildcard"))
      .get("/users/:id", () => new Response("param"))
      .get("/users/me", () => new Response("exact"))
    await expectText(await app.request("/users/me"), "exact")
    await expectText(await app.request("/users/9"), "param")
    await expectText(await app.request("/users/9/posts"), "wildcard")
  })

  test("identical shapes resolve to the later registration, like Bun", async () => {
    const app = createApp()
      .get("/u/:a", ({ params }) => Response.json({ who: "first", params }))
      .get("/u/:b", ({ params }) => Response.json({ who: "second", params }))
    await expectJson(await app.request("/u/9"), {
      who: "second",
      params: { b: "9" },
    })
  })

  test("a deeper exact segment beats an earlier param, like Bun", async () => {
    const app = createApp()
      .get("/a/:x/c", () => new Response("param-first"))
      .get("/a/b/:y", ({ params }) => Response.json({ who: "exact-second", params }))
    await expectJson(await app.request("/a/b/c"), {
      who: "exact-second",
      params: { y: "c" },
    })
  })

  test("method mismatch falls through to another pattern that has the method", async () => {
    const app = createApp()
      .get("/users/:id", () => new Response("get-param"))
      .post("/users/*", () => new Response("post-wildcard"))
    await expectText(
      await app.request("/users/123", { method: "POST" }),
      "post-wildcard",
    )
  })

  test("explicit OPTIONS on a param pattern loses to auto OPTIONS on the exact path", async () => {
    const app = createApp()
      .get("/users/me", () => new Response("exact"))
      .options("/users/:id", () => new Response("param-options"))
    const res = await app.request("/users/me", { method: "OPTIONS" })
    expectStatus(res, 404)
    await expectText(res, "Not Found")
  })

  test("param name is the rest of the segment; a bare ':' captures nothing", async () => {
    const app = createApp()
      .get("/:id.json", ({ params }) => Response.json(params))
      .get("/u/:", ({ params }) => Response.json(params))
    await expectJson(await app.request("/foo.json"), { "id.json": "foo.json" })
    await expectJson(await app.request("/u/9"), {})
  })

  test("a non-trailing '*' is an exact segment, not a wildcard", async () => {
    const app = createApp().get("/a/*/b", () => new Response("literal"))
    await expectText(await app.request("/a/*/b"), "literal")
    expectStatus(await app.request("/a/x/b"), 404)
  })

  test("exact segments compare against the percent-encoded pathname", async () => {
    const app = createApp().get("/a%20b", () => new Response("encoded"))
    await expectText(await app.request("/a%20b"), "encoded")
    const spaced = createApp().get("/a b", () => new Response("spaced"))
    expectStatus(await spaced.request("/a%20b"), 404)
  })

  test("single trailing param fast path keeps root, slash, and query semantics", async () => {
    const app = createApp()
      .get("/:id", ({ params }) => Response.json(params))
      .get("/u/:id/", ({ params }) => Response.json(params))
    await expectJson(await app.request("/42"), { id: "42" })
    await expectJson(await app.request("/42?x=1"), { id: "42" })
    expectStatus(await app.request("/"), 404)
    expectStatus(await app.request("/42/extra"), 404)
    await expectJson(await app.request("/u/7/"), { id: "7" })
    expectStatus(await app.request("/u/7"), 404)
    expectStatus(await app.request("/u/7/extra"), 404)
  })

  test("malformed percent escapes in params stay literal, like Bun 1.5", async () => {
    const app = createApp().get("/u/:id", ({ params }) =>
      Response.json({ id: params.id }),
    )
    await expectJson(await app.request("/u/%zz"), { id: "%zz" })
    await expectJson(await app.request("/u/%2"), { id: "%2" })
    await expectJson(await app.request("/u/%"), { id: "%" })
    await expectJson(await app.request("/u/%C3%28"), { id: "�(" })
    await expectJson(await app.request("/u/%41%zz%42"), { id: "A%zzB" })
    await expectJson(await app.request("/u/a+b"), { id: "a+b" })
  })

  test("matching is case-sensitive and ignores the query string", async () => {
    const app = createApp().get("/Users/:id", ({ req, params }) =>
      Response.json({ id: params.id, q: new URL(req.url).searchParams.get("q") }),
    )
    await expectJson(await app.request("/Users/9?q=1"), { id: "9", q: "1" })
    expectStatus(await app.request("/users/9"), 404)
  })

  test("all() matches every method; unknown methods get 405 without entering Allow", async () => {
    const app = createApp().all("/x", ({ req }) => new Response(req.method))
    await expectText(await app.request("/x", { method: "DELETE" }), "DELETE")
    const unknown = await app.request("/x", { method: "PROPFIND" })
    expectStatus(unknown, 405)
    expect(unknown.headers.get("allow")).toBe("GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS")
    const getOnly = createApp().get("/x", () => new Response("get"))
    const propfind = await getOnly.request("/x", { method: "PROPFIND" })
    expectStatus(propfind, 405)
    expect(propfind.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
    expect(propfind.headers.get("allow")).not.toContain("PROPFIND")
  })

  test("auto OPTIONS runs route-level middleware but not the handler", async () => {
    let handlerRan = false
    const app = createApp().get(
      "/api",
      cors({ origin: "https://app.example", methods: ["GET", "POST"] }),
      () => {
        handlerRan = true
        return Response.json({ ok: true })
      },
    )
    const res = await app.request("/api", {
      method: "OPTIONS",
      headers: {
        Origin: "https://app.example",
        "Access-Control-Request-Method": "POST",
      },
    })
    expectStatus(res, 204)
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://app.example",
    )
    expect(handlerRan).toBe(false)
  })
})

describe("405 Method Not Allowed", () => {
  test("wrong method returns 405 with accurate Allow and skips handler/notFound/onError", async () => {
    let handlerHits = 0
    let notFoundHits = 0
    let errorHits = 0
    const app = createApp()
      .get("/items", () => {
        handlerHits++
        return new Response("get")
      })
      .post("/items", () => {
        handlerHits++
        return new Response("post")
      })
    app.notFound(() => {
      notFoundHits++
      return new Response("missing", { status: 404 })
    })
    app.onError(() => {
      errorHits++
      return new Response("error", { status: 500 })
    })

    const res = await app.request("/items", { method: "PUT" })
    expectStatus(res, 405)
    expect(res.headers.get("allow")).toBe("GET, HEAD, POST, OPTIONS")
    await expectText(res, "Method Not Allowed")
    expect(handlerHits).toBe(0)
    expect(notFoundHits).toBe(0)
    expect(errorHits).toBe(0)

    const missing = await app.request("/missing", { method: "PUT" })
    expectStatus(missing, 404)
    expect(missing.headers.get("allow")).toBeNull()
    await expectText(missing, "missing")
  })

  test("Allow is deduped and deterministic across registration order and duplicates", async () => {
    const app = createApp()
      .post("/x", () => new Response("post"))
      .put("/x", () => new Response("put"))
      .get("/x", () => new Response("get"))
      .get("/x", () => new Response("get-again"))
      .delete("/x", () => new Response("delete"))
    const res = await app.request("/x", { method: "PATCH" })
    expectStatus(res, 405)
    const allow = res.headers.get("allow")!
    expect(allow).toBe("GET, HEAD, POST, PUT, DELETE, OPTIONS")
    const parts = allow.split(", ")
    expect(new Set(parts).size).toBe(parts.length)
    expect(parts.every((part) => part.length > 0)).toBe(true)
  })

  test("param and wildcard paths list only methods for matching patterns", async () => {
    const app = createApp()
      .get("/users/:id", () => new Response("get-user"))
      .post("/users/:id", () => new Response("post-user"))
      .put("/files/*", () => new Response("put-file"))
      .delete("/other", () => new Response("delete-other"))

    const param = await app.request("/users/42?x=1", { method: "PATCH" })
    expectStatus(param, 405)
    expect(param.headers.get("allow")).toBe("GET, HEAD, POST, OPTIONS")

    const wildcard = await app.request("/files/a/b", { method: "GET" })
    expectStatus(wildcard, 405)
    expect(wildcard.headers.get("allow")).toBe("PUT, OPTIONS")

    const tooDeep = await app.request("/users/42/extra", { method: "PATCH" })
    expectStatus(tooDeep, 404)
    expect(tooDeep.headers.get("allow")).toBeNull()

    const noRest = await app.request("/files", { method: "GET" })
    expectStatus(noRest, 404)
    expect(noRest.headers.get("allow")).toBeNull()

    const unknown = await app.request("/unknown", { method: "PATCH" })
    expectStatus(unknown, 404)
    expect(unknown.headers.get("allow")).toBeNull()
  })

  test("shape conflicts union methods from every matching pattern", async () => {
    const app = createApp()
      .get("/users/me", () => new Response("me"))
      .post("/users/:id", () => new Response("post"))
      .put("/files/*", () => new Response("file"))
    const res = await app.request("/users/me", { method: "DELETE" })
    expectStatus(res, 405)
    expect(res.headers.get("allow")).toBe("GET, HEAD, POST, OPTIONS")
    const files = await app.request("/files/a", { method: "DELETE" })
    expectStatus(files, 405)
    expect(files.headers.get("allow")).toBe("PUT, OPTIONS")
  })

  test("unknown methods are excluded from Allow and spoofed request Allow is ignored", async () => {
    const app = createApp().get("/only", () => new Response("get"))
    for (const method of ["PROPFIND", "BREW"]) {
      const res = await app.request("/only", {
        method,
        headers: { Allow: "POST, BREW, GET, GET" },
      })
      expectStatus(res, 405)
      expect(res.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
      expect(res.headers.get("allow")).not.toContain(method)
    }
  })

  test("auto HEAD/OPTIONS and explicit methods shape Allow", async () => {
    const app = createApp()
      .post("/post-only", () => new Response("post"))
      .get("/get-only", () => new Response("get"))
      .get("/explicit", () => new Response("get"))
      .options("/explicit", () => new Response("options"))
      .head("/head-only", () => new Response(null, { status: 200 }))

    const headMissing = await app.request("/post-only", { method: "HEAD" })
    expectStatus(headMissing, 405)
    expect(headMissing.headers.get("allow")).toBe("POST, OPTIONS")
    expect(Number(headMissing.headers.get("content-length"))).toBeGreaterThan(0)
    await expectText(headMissing, "")

    const autoOptions = await app.request("/post-only", { method: "OPTIONS" })
    expectStatus(autoOptions, 404)

    const headOk = await app.request("/get-only", { method: "HEAD" })
    expectStatus(headOk, 200)

    const explicit = await app.request("/explicit", { method: "PUT" })
    expectStatus(explicit, 405)
    expect(explicit.headers.get("allow")).toBe("GET, HEAD, OPTIONS")

    const headOnly = await app.request("/head-only", { method: "GET" })
    expectStatus(headOnly, 405)
    expect(headOnly.headers.get("allow")).toBe("HEAD, OPTIONS")
  })

  test("405 runs global and scoped middleware but not route-level middleware or handler", async () => {
    let globalHits = 0
    let scopedHits = 0
    let routeMwHits = 0
    let handlerHits = 0
    const app = createApp()
      .use(async (_ctx, next) => {
        globalHits++
        const res = await next()
        res.headers.set("x-global", "1")
        return res
      })
      .use("/admin", (ctx, next) => {
        scopedHits++
        if (ctx.req.headers.get("authorization") !== "Bearer ok") {
          return new Response("Unauthorized", { status: 401 })
        }
        return next(ctx)
      })
      .get(
        "/admin/secret",
        (_ctx, next) => {
          routeMwHits++
          return next()
        },
        () => {
          handlerHits++
          return new Response("secret")
        },
      )

    const denied = await app.request("/admin/secret", { method: "POST" })
    expectStatus(denied, 401)
    expect(denied.headers.get("x-global")).toBe("1")
    expect(denied.headers.get("allow")).toBeNull()
    expect(scopedHits).toBe(1)
    expect(routeMwHits).toBe(0)
    expect(handlerHits).toBe(0)

    const allowed = await app.request("/admin/secret", {
      method: "POST",
      headers: { authorization: "Bearer ok" },
    })
    expectStatus(allowed, 405)
    expect(allowed.headers.get("x-global")).toBe("1")
    expect(allowed.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
    expect(scopedHits).toBe(2)
    expect(routeMwHits).toBe(0)
    expect(handlerHits).toBe(0)

    const wrongMethod = await app.request("/admin/secret", { method: "DELETE" })
    expectStatus(wrongMethod, 401)
    expect(wrongMethod.headers.get("allow")).toBeNull()
  })

  test("405 is not an error while handler throws still reach onError", async () => {
    let errorHits = 0
    const app = createApp()
      .get("/boom", () => {
        throw new Error("boom")
      })
      .post("/ok", () => new Response("ok"))
    app.onError((error) => {
      errorHits++
      return new Response((error as Error).message, { status: 500 })
    })
    const original = console.error
    console.error = () => {}
    try {
      const notAllowed = await app.request("/boom", { method: "POST" })
      expectStatus(notAllowed, 405)
      expect(notAllowed.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
      expect(errorHits).toBe(0)

      const thrown = await app.request("/boom")
      expectStatus(thrown, 500)
      await expectText(thrown, "boom")
      expect(errorHits).toBe(1)
    } finally {
      console.error = original
    }
  })
})

describe("app.request API", () => {
  test("relative paths resolve against http://localhost", async () => {
    const app = createApp().get("/echo", ({ req }) => new Response(req.url))
    await expectText(await app.request("/echo?x=1"), "http://localhost/echo?x=1")
    await expectText(await app.request("echo"), "http://localhost/echo")
  })

  test("absolute URLs and Request inputs are accepted", async () => {
    const app = createApp().post("/echo", async ({ req }) =>
      Response.json({ url: req.url, body: await req.text() }),
    )
    await expectJson(
      await app.request("https://example.com/echo", {
        method: "POST",
        body: "hi",
      }),
      { url: "https://example.com/echo", body: "hi" },
    )
    const request = new Request("http://localhost/echo", {
      method: "POST",
      body: "from-request",
    })
    await expectJson(await app.request(request), {
      url: "http://localhost/echo",
      body: "from-request",
    })
  })

  test("init overrides a Request input", async () => {
    const app = createApp().all("/echo", ({ req }) =>
      Response.json({ method: req.method, x: req.headers.get("x-a") }),
    )
    const request = new Request("http://localhost/echo", {
      headers: { "x-a": "1" },
    })
    await expectJson(
      await app.request(request, { method: "PUT", headers: { "x-a": "2" } }),
      { method: "PUT", x: "2" },
    )
  })

  test("params are on ctx.params and req.params; ctx mutation is isolated", async () => {
    const app = createApp().get("/u/:id", (ctx) => {
      const before = (ctx.req as any).params.id
      ctx.params.id = "mutated"
      return Response.json({ before, after: (ctx.req as any).params.id })
    })
    await expectJson(await app.request("/u/42"), { before: "42", after: "42" })
  })

  test("ctx.server and ctx.clientIp are undefined in-process", async () => {
    const app = createApp().get("/", (ctx) =>
      Response.json({
        server: ctx.server ?? null,
        clientIp: ctx.clientIp ?? null,
      }),
    )
    await expectJson(await app.request("/"), { server: null, clientIp: null })
  })

  test("routes registered between calls apply to later calls", async () => {
    const app = createApp().get("/a", () => new Response("a"))
    expectStatus(await app.request("/b"), 404)
    app.get("/b", () => new Response("b"))
    await expectText(await app.request("/b"), "b")
  })

  test("cached request plan picks up later middleware, notFound, and onError changes", async () => {
    const app = createApp().get("/", () => new Response("ok"))
    expect(await (await app.request("/")).text()).toBe("ok")
    expectStatus(await app.request("/missing"), 404)

    let mwHits = 0
    app.use((ctx, next) => {
      mwHits++
      return next(ctx)
    })
    app.notFound(() => new Response("custom", { status: 404 }))
    app.onError(() => new Response("handled", { status: 500 }))
    app.get("/boom", () => {
      throw new Error("boom")
    })
    const original = console.error
    console.error = () => {}
    try {
      const ok = await app.request("/")
      expect(ok.headers.get("x-unused")).toBeNull()
      expect(mwHits).toBe(1)
      await expectText(await app.request("/missing"), "custom")
      expectStatus(await app.request("/boom"), 500)
    } finally {
      console.error = original
    }
  })

  test("global middleware, state, and the error handler all run", async () => {
    const app = createApp({ count: 0 })
      .use(async (ctx, next) => {
        ctx.state.count++
        const res = await next()
        res.headers.set("x-count", String(ctx.state.count))
        return res
      })
      .get("/ok", () => new Response("ok"))
      .get("/boom", () => {
        throw new Error("boom")
      })
    app.onError(() => Response.json({ error: "handled" }, { status: 500 }))

    const ok = await app.request("/ok")
    expect(ok.headers.get("x-count")).toBe("1")
    const boom = await app.request("/boom")
    expectStatus(boom, 500)
    // The throw unwinds past the middleware's post-next() code, so its
    // header is absent on the error response (same as under Bun.serve()).
    expect(boom.headers.get("x-count")).toBeNull()
    await expectJson(boom, { error: "handled" })
  })

  test("HEAD strips the body and sets content-length when absent", async () => {
    const app = createApp().get("/x", () =>
      new Response("hello", { headers: { "x-a": "1" } }),
    )
    const res = await app.request("/x", { method: "HEAD" })
    expectStatus(res, 200)
    expect(res.headers.get("x-a")).toBe("1")
    expect(res.headers.get("content-length")).toBe("5")
    await expectText(res, "")
  })

  test("HEAD preserves an explicit content-length", async () => {
    const app = createApp().get(
      "/x",
      () => new Response("hello", { headers: { "content-length": "5" } }),
    )
    const res = await app.request("/x", { method: "HEAD" })
    expect(res.headers.get("content-length")).toBe("5")
    await expectText(res, "")
  })

  test("HEAD on a live stream resolves and cancels without buffering forever", async () => {
    let cancelled = 0
    const app = createApp().get(
      "/live",
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("first"))
            },
            cancel() {
              cancelled++
            },
          }),
          { headers: { "x-live": "1" } },
        ),
    )
    const res = await app.request("/live", { method: "HEAD" })
    expectStatus(res, 200)
    expect(res.headers.get("x-live")).toBe("1")
    expect(res.headers.get("content-length")).toBeNull()
    await expectText(res, "")
    await Bun.sleep(0)
    expect(cancelled).toBe(1)
  })

  test("HEAD on the fallback is stripped too", async () => {
    const app = createApp().get("/", () => new Response("ok"))
    const res = await app.request("/missing", { method: "HEAD" })
    expectStatus(res, 404)
    expect(res.headers.get("content-length")).toBe("9") // "Not Found"
    await expectText(res, "")
  })

  test("send() helper drives JSON and cookies through app.request", async () => {
    const app = createApp().post("/echo", async ({ req }) =>
      Response.json({
        cookie: req.headers.get("cookie"),
        body: await req.json(),
      }),
    )
    const res = await send(app, "/echo", {
      json: { a: 1 },
      cookies: { sid: "abc", theme: "dark" },
    })
    await expectJson(res, { cookie: "sid=abc; theme=dark", body: { a: 1 } })
  })
})

describe("app.request URL resolution equivalence", () => {
  const inputs = [
    "/",
    "/users/42",
    "/users/42?x=1",
    "/users/42?x=1#frag",
    "/users/42#frag",
    "/a//b",
    "/a/./b",
    "/a/../b",
    "/a/.",
    "/a/..",
    "/.?x=1",
    "/a/%2e/b",
    "/a/%2e%2e/b",
    "/a%20b",
    "/a%2Fb",
    "/a%zz",
    "/a?x=%20&y=a+b",
    "/a?x=1#y",
    "/a b",
    "/a'b",
    "/a?x=a b",
    "/a#x y",
    "/a\\b",
    "/\\host",
    "//host/path",
    "//",
    "echo",
    "echo?x=1",
    "?x=1",
    "",
    "https://example.com/echo?x=1",
    "http://user:pass@example.com/a/../b?q=%20#h",
  ]

  const app = createApp().all("/*", async ({ req }) =>
    Response.json({
      url: req.url,
      method: req.method,
      header: req.headers.get("x-test"),
      body: await req.text(),
    }),
  )

  function expectedRequest(input: string, init?: RequestInit): Request {
    const resolved = input.startsWith("//")
      ? `http://localhost${input}`
      : new URL(input, "http://localhost").href
    return new Request(resolved, init)
  }

  test("matches URL/Request resolution for common and edge inputs", async () => {
    for (const input of inputs) {
      const expected = expectedRequest(input)
      const res = await app.request(input)
      expectStatus(res, 200)
      expect(await res.json()).toEqual({
        url: expected.url,
        method: expected.method,
        header: expected.headers.get("x-test"),
        body: await expected.text(),
      })
    }
  })

  test("init applies identically on fast and fallback inputs", async () => {
    const init: RequestInit = {
      method: "POST",
      headers: { "x-test": "yes" },
      body: "payload",
    }
    for (const input of [
      "/users/42?x=1",
      "/a/../b",
      "//host/path",
      "echo",
      "https://example.com/echo",
    ]) {
      const expected = expectedRequest(input, init)
      const res = await app.request(input, init)
      expectStatus(res, 200)
      expect(await res.json()).toEqual({
        url: expected.url,
        method: expected.method,
        header: expected.headers.get("x-test"),
        body: await expected.text(),
      })
    }
  })

  test("normalized paths route like Bun", async () => {
    const routed = createApp().get("/a/b", ({ req }) => new Response(req.url))
    await expectText(
      await routed.request("/a/b?x=1#y"),
      "http://localhost/a/b?x=1#y",
    )
    await expectText(await routed.request("/a/./b"), "http://localhost/a/b")
    await expectText(await routed.request("/a/../a/b"), "http://localhost/a/b")
    await expectText(await routed.request("/a/%2e/b"), "http://localhost/a/b")
    await expectText(await routed.request("/a\\b"), "http://localhost/a/b")
    await expectText(await routed.request("//a/b"), "http://localhost//a/b")
  })
})

describe("compiled dynamic route matching", () => {
  test("multi-param and param-plus-wildcard routes decode params", async () => {
    const app = createApp()
      .get("/org/:org/users/:id", ({ params }) => Response.json(params))
      .get("/org/:org/files/:name/*", ({ params }) => Response.json(params))
    await expectJson(await app.request("/org/acme/users/a%20b"), {
      org: "acme",
      id: "a b",
    })
    await expectJson(await app.request("/org/acme/users/a%2Fb"), {
      org: "acme",
      id: "a/b",
    })
    await expectJson(await app.request("/org/acme/files/a%2Fb/rest/here"), {
      org: "acme",
      name: "a/b",
    })
  })

  test("dangerous names are own params when other params are present", async () => {
    const app = createApp().get("/p/:__proto__/:id", ({ params }) =>
      Response.json({
        own: Object.hasOwn(params, "__proto__"),
        value: params["__proto__"] ?? null,
        id: params.id,
        prototype: Object.getPrototypeOf(params) === Object.prototype,
      }),
    )
    await expectJson(await app.request("/p/value/7"), {
      own: true,
      value: "value",
      id: "7",
      prototype: true,
    })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  test("identical dynamic shapes resolve to the later registration per method", async () => {
    const app = createApp()
      .get("/u/:a", ({ params }) => Response.json({ who: "get-first", params }))
      .post("/u/:b", ({ params }) => Response.json({ who: "post", params }))
      .get("/u/:c", ({ params }) => Response.json({ who: "get-second", params }))
    await expectJson(await app.request("/u/9"), {
      who: "get-second",
      params: { c: "9" },
    })
    await expectJson(await app.request("/u/9", { method: "POST" }), {
      who: "post",
      params: { b: "9" },
    })
  })
})

describe("notFound context", () => {
  test("global middleware state and the original request reach the fallback", async () => {
    const app = createApp<{ tenant?: string; locale?: string }>()
      .use(observe())
      .use(async (ctx, next) => {
        ctx.state.tenant = "acme"
        ctx.state.locale = "ja-JP"
        return next(ctx)
      })
      .get("/ok", () => new Response("ok"))
      .notFound((req, ctx) =>
        Response.json(
          {
            url: req.url,
            method: req.method,
            header: req.headers.get("x-probe"),
            tenant: ctx.state.tenant,
            locale: ctx.state.locale,
            requestId: ctx.state.requestId,
            trace: ctx.state.trace,
            route: ctx.route ?? null,
            params: ctx.params,
            sameReq: ctx.req === req,
          },
          { status: 404 },
        ),
      )

    const res = await app.request("/missing?q=1", {
      headers: { "x-probe": "yes", "x-request-id": "req-123" },
    })
    expectStatus(res, 404)
    const body = await expectJson<Record<string, unknown>>(res)
    expect(body).toMatchObject({
      url: "http://localhost/missing?q=1",
      method: "GET",
      header: "yes",
      tenant: "acme",
      locale: "ja-JP",
      requestId: "req-123",
      route: null,
      params: {},
      sameReq: true,
    })
    expect(typeof body.trace).toBe("string")
    // observe() post-processing wraps the fallback response too.
    expectHeader(res, "x-request-id", "req-123")
    expect(res.headers.get("traceparent")).toBe(body.trace as string)
  })

  test("scoped middleware state reaches the fallback only under its scope", async () => {
    const app = createApp<{ tenant?: string }>()
      .use("/api", async (ctx, next) => {
        ctx.state.tenant = "scoped"
        return next(ctx)
      })
      .get("/api/ok", () => new Response("ok"))
      .notFound((_req, ctx) =>
        Response.json(
          { tenant: ctx.state.tenant ?? null, route: ctx.route ?? null },
          { status: 404 },
        ),
      )

    await expectJson(await app.request("/api/missing"), {
      tenant: "scoped",
      route: null,
    })
    await expectJson(await app.request("/other/missing"), {
      tenant: null,
      route: null,
    })
  })

  test("without middleware ctx.state is an empty object and the response is returned", async () => {
    const app = createApp().notFound((req, ctx) =>
      Response.json(
        {
          state: ctx.state,
          route: ctx.route ?? null,
          params: ctx.params,
          path: new URL(req.url).pathname,
        },
        { status: 404 },
      ),
    )
    const res = await app.request("/missing")
    expectStatus(res, 404)
    await expectJson(res, {
      state: {},
      route: null,
      params: {},
      path: "/missing",
    })
  })

  test("deep path and query string preserve the original URL and state", async () => {
    const app = createApp<{ trace?: string }>()
      .use((ctx, next) => {
        ctx.state.trace = "trace-deep"
        return next(ctx)
      })
      .notFound((req, ctx) => {
        const url = new URL(req.url)
        return Response.json(
          {
            pathname: url.pathname,
            search: url.search,
            q: url.searchParams.get("q"),
            trace: ctx.state.trace,
          },
          { status: 404 },
        )
      })

    await expectJson(
      await app.request("/a/b/c/d?q=hello%20world&x=1"),
      {
        pathname: "/a/b/c/d",
        search: "?q=hello%20world&x=1",
        q: "hello world",
        trace: "trace-deep",
      },
    )
  })

  test("legacy one-argument callbacks still work", async () => {
    const app = createApp().notFound((req) =>
      Response.json(
        { method: req.method, path: new URL(req.url).pathname },
        { status: 404 },
      ),
    )
    await expectJson(await app.request("/legacy"), {
      method: "GET",
      path: "/legacy",
    })
  })

  test("fallback throws go through onError with ctx and middleware state intact", async () => {
    const app = createApp<{ trace?: string }>()
      .use((ctx, next) => {
        ctx.state.trace = "trace-error"
        return next(ctx)
      })
      .notFound(() => {
        throw new Error("fallback boom")
      })
      .onError((error, ctx) =>
        Response.json(
          {
            message: error instanceof Error ? error.message : String(error),
            trace: ctx?.state.trace ?? null,
            route: ctx?.route ?? null,
            path: ctx ? new URL(ctx.req.url).pathname : null,
          },
          { status: 500 },
        ),
      )

    const res = await app.request("/missing/error?x=1")
    expectStatus(res, 500)
    await expectJson(res, {
      message: "fallback boom",
      trace: "trace-error",
      route: null,
      path: "/missing/error",
    })
  })

  test("middleware post-processing can add headers to the fallback response", async () => {
    const app = createApp()
      .use(async (ctx, next) => {
        const res = await next(ctx)
        res.headers.set("x-post", "1")
        return res
      })
      .use("/api", async (ctx, next) => {
        const res = await next(ctx)
        res.headers.set("x-scoped-post", "1")
        return res
      })
      .notFound((_req, ctx) =>
        Response.json({ ok: false }, { status: 404, headers: { "x-from": "fallback" } }),
      )

    const scoped = await app.request("/api/missing")
    expectStatus(scoped, 404)
    expectHeader(scoped, "x-post", "1")
    expectHeader(scoped, "x-scoped-post", "1")
    expectHeader(scoped, "x-from", "fallback")

    const other = await app.request("/missing")
    expectHeader(other, "x-post", "1")
    expectHeader(other, "x-scoped-post", null)
  })

  test("scoped auth rejects unmatched requests before notFound; authenticated user reaches it", async () => {
    let fallbackCalls = 0
    const app = createApp<{ user?: { name: string; role: string } }>()
      .use("/api", authenticate((token) => {
        if (token === "alice") return { name: "alice", role: "admin" }
        if (token === "bob") return { name: "bob", role: "viewer" }
        return null
      }))
      .use("/api/admin", authorize((user) => user.role === "admin"))
      .get("/api/ok", () => new Response("ok"))
      .notFound((_req, ctx) => {
        fallbackCalls++
        return Response.json(
          { user: ctx.state.user ?? null, route: ctx.route ?? null },
          { status: 404 },
        )
      })

    const unauth = await app.request("/api/missing")
    expectStatus(unauth, 401)
    expect(fallbackCalls).toBe(0)

    const forbidden = await app.request("/api/admin/missing", {
      headers: { Authorization: "Bearer bob" },
    })
    expectStatus(forbidden, 403)
    expect(fallbackCalls).toBe(0)

    const authed = await app.request("/api/missing", {
      headers: { Authorization: "Bearer alice" },
    })
    expectStatus(authed, 404)
    expect(fallbackCalls).toBe(1)
    await expectJson(authed, {
      user: { name: "alice", role: "admin" },
      route: null,
    })

    const admin = await app.request("/api/admin/missing", {
      headers: { Authorization: "Bearer alice" },
    })
    expectStatus(admin, 404)
    expect(fallbackCalls).toBe(2)
    await expectJson(admin, {
      user: { name: "alice", role: "admin" },
      route: null,
    })
  })

  test("concurrent unmatched requests do not leak state between invocations", async () => {
    const app = createApp<{ tag?: string }>()
      .use(async (ctx, next) => {
        ctx.state.tag = ctx.req.headers.get("x-tag") ?? "none"
        await Bun.sleep(ctx.state.tag === "slow" ? 20 : 1)
        return next(ctx)
      })
      .notFound(async (_req, ctx) => {
        await Bun.sleep(ctx.state.tag === "slow" ? 20 : 1)
        return Response.json({ tag: ctx.state.tag }, { status: 404 })
      })

    const responses = await Promise.all(
      ["slow", "fast", "other"].map(async (tag) => {
        const res = await app.request(`/missing/${tag}`, {
          headers: { "x-tag": tag },
        })
        return { tag, body: await res.json() }
      }),
    )
    expect(responses).toEqual([
      { tag: "slow", body: { tag: "slow" } },
      { tag: "fast", body: { tag: "fast" } },
      { tag: "other", body: { tag: "other" } },
    ])
  })
})

describe("app.request parity with a real Bun.serve()", () => {
  const app = createApp()
    .use(async (ctx, next) => {
      const res = await next()
      res.headers.set("x-global", "1")
      return res
    })
    .use(cors({ origin: "https://app.example", credentials: true }))
    .get("/users/me", () => Response.json({ who: "me" }))
    .get("/users/:id", ({ params }) => Response.json({ id: params.id }))
    .get("/files/*", ({ req }) =>
      Response.json({ path: new URL(req.url).pathname }),
    )
    .post("/echo", async ({ req }) => Response.json({ body: await req.text() }))
    .post("/post-only", () => new Response("post"))
    .options("/explicit", () => new Response("explicit-options"))

  const cases: { name: string; path: string; init?: RequestInit }[] = [
    { name: "exact", path: "/users/me" },
    { name: "param", path: "/users/42" },
    { name: "param encoded", path: "/users/a%2Fb" },
    { name: "param malformed escape", path: "/users/%zz" },
    { name: "wildcard", path: "/files/a/b/c" },
    { name: "wildcard empty rest", path: "/files/" },
    { name: "unmatched 404", path: "/missing" },
    { name: "method mismatch 405", path: "/users/me", init: { method: "DELETE" } },
    { name: "wildcard method mismatch 405", path: "/files/a/b", init: { method: "PUT" } },
    { name: "method mismatch with query 405", path: "/users/42?x=1", init: { method: "PATCH" } },
    { name: "unknown method 405", path: "/users/me", init: { method: "PROPFIND" } },
    { name: "HEAD without GET 405", path: "/post-only", init: { method: "HEAD" } },
    { name: "auto HEAD", path: "/users/42", init: { method: "HEAD" } },
    { name: "auto OPTIONS", path: "/users/me", init: { method: "OPTIONS" } },
    { name: "explicit OPTIONS", path: "/explicit", init: { method: "OPTIONS" } },
    {
      name: "POST body",
      path: "/echo",
      init: { method: "POST", body: "payload" },
    },
    {
      name: "cors preflight",
      path: "/users/me",
      init: {
        method: "OPTIONS",
        headers: {
          Origin: "https://app.example",
          "Access-Control-Request-Method": "GET",
        },
      },
    },
  ]

  for (const c of cases) {
    test(c.name, async () => {
      const inProcess = await app.request(c.path, c.init)
      const inProcessBody = await inProcess.text()
      await withServer(app, async (server) => {
        const real = await server.fetch(c.path, c.init)
        expect(real.status).toBe(inProcess.status)
        expect(await real.text()).toBe(inProcessBody)
        for (const header of [
          "x-global",
          "access-control-allow-origin",
          "access-control-allow-credentials",
          "allow",
        ]) {
          expect(real.headers.get(header)).toBe(
            inProcess.headers.get(header),
          )
        }
        // Bun's server synthesizes a default content-type for string
        // bodies that the Response constructor leaves unset, so only
        // compare it when the in-process response carries one.
        if (inProcess.headers.has("content-type")) {
          expect(real.headers.get("content-type")).toBe(
            inProcess.headers.get("content-type"),
          )
        }
        if (c.init?.method === "HEAD") {
          expect(real.headers.get("content-length")).toBe(
            inProcess.headers.get("content-length"),
          )
        }
      })
    })
  }
})

describe("routed dispatch fast-path parity", () => {
  test("request always returns a promise and converts sync setup failures to rejections", async () => {
    const app = createApp().get("/ok", () => new Response("ok"))
    const pending = app.request("/ok")
    expect(pending).toBeInstanceOf(Promise)
    expectStatus(await pending, 200)

    let thrown: unknown
    let rejected: Promise<Response> | undefined
    try {
      rejected = app.request({
        get url(): string {
          throw new Error("boom")
        },
      } as unknown as Request)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeUndefined()
    expect(rejected).toBeInstanceOf(Promise)
    await expect(rejected!).rejects.toThrow("boom")
  })

  test("default 404 and 405 responses keep headers isolated per request", async () => {
    const app = createApp().get("/known", () => new Response("ok"))

    const first = await app.request("/missing")
    expectStatus(first, 404)
    expect(first.headers.get("cache-control")).toBe("no-store")
    await expectText(first, "Not Found")
    first.headers.set("x-mutated", "1")
    first.headers.delete("cache-control")

    const second = await app.request("/missing")
    expectStatus(second, 404)
    expect(second.headers.get("x-mutated")).toBeNull()
    expect(second.headers.get("cache-control")).toBe("no-store")
    await expectText(second, "Not Found")

    const denied = await app.request("/known", { method: "POST" })
    expectStatus(denied, 405)
    expect(denied.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
    expect(denied.headers.get("cache-control")).toBe("no-store")
    await expectText(denied, "Method Not Allowed")
    denied.headers.delete("allow")
    denied.headers.delete("cache-control")

    const deniedAgain = await app.request("/known", { method: "POST" })
    expectStatus(deniedAgain, 405)
    expect(deniedAgain.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
    expect(deniedAgain.headers.get("cache-control")).toBe("no-store")
    await expectText(deniedAgain, "Method Not Allowed")
  })

  test("global and scoped middleware still resolve ctx.path", async () => {
    const seen: string[] = []
    const globalOnly = createApp()
      .use((ctx, next) => {
        seen.push(ctx.path)
        return next(ctx)
      })
      .get("/global", (ctx) => Response.json({ path: ctx.path }))
    await expectJson(await globalOnly.request("/global"), { path: "/global" })

    const scoped = createApp()
      .use((ctx, next) => {
        seen.push(`global:${ctx.path}`)
        return next(ctx)
      })
      .use("/api", (ctx, next) => {
        seen.push(`scope:${ctx.path}`)
        return next(ctx)
      })
      .get("/*", (ctx) => Response.json({ path: ctx.path }))
    await expectJson(await scoped.request("//api/users/42?x=1"), {
      path: "/api/users/42",
    })
    expect(seen).toEqual(["/global", "global:/api/users/42", "scope:/api/users/42"])
  })

  test("lazy state and params accessors preserve explicit undefined values", async () => {
    const app = createApp()
      .use((ctx, next) => {
        ctx.state = undefined as never
        ctx.params = undefined as never
        return next(ctx)
      })
      .get("/x", (ctx) =>
        Response.json({
          stateUndefined: ctx.state === undefined,
          paramsUndefined: ctx.params === undefined,
        }),
      )
    await expectJson(await app.request("/x"), {
      stateUndefined: true,
      paramsUndefined: true,
    })
  })

  test("repeated leading slashes collapse for routing and scoped middleware", async () => {
    let hits = 0
    const app = createApp()
      .use("/api", (ctx, next) => {
        hits++
        return next(ctx)
      })
      .get("/api/me", (ctx) => new Response(ctx.path))
    await expectText(await app.request("///api/me"), "/api/me")
    expect(hits).toBe(1)
  })

  test("single-param fast path decodes percent escapes and leaves plain values intact", async () => {
    const app = createApp().get("/v/:id", ({ params }) => Response.json(params))
    await expectJson(await app.request("/v/plain"), { id: "plain" })
    await expectJson(await app.request("/v/a%20b"), { id: "a b" })
    await expectJson(await app.request("/v/a%252Fb"), { id: "a%2Fb" })
    await expectJson(await app.request("/v/%zz"), { id: "%zz" })
  })

  test("HEAD strips bodies for both sync and async handlers", async () => {
    const app = createApp()
      .get("/sync", () => new Response("sync"))
      .get("/async", async () => new Response("async"))
    for (const [path, length] of [
      ["/sync", "4"],
      ["/async", "5"],
    ] as const) {
      const res = await app.request(path, { method: "HEAD" })
      expectStatus(res, 200)
      expect(res.headers.get("content-length")).toBe(length)
      await expectText(res, "")
    }
  })
})
