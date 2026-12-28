// Ported compatibility tests adapted from Express.
//
// Upstream repository: https://github.com/expressjs/express
// Upstream version: v5.3.0 (commit cf6722bf89a86905281d9160b6482e08166b5ef0)
// Upstream test files adapted:
//   test/app.js, test/app.all.js, test/app.head.js, test/app.options.js,
//   test/app.route.js, test/app.router.js, test/app.routes.error.js,
//   test/app.use.js, test/middleware.basic.js, test/req.query.js,
//   test/express.json.js, test/express.urlencoded.js, test/express.text.js,
//   test/express.static.js, test/res.status.js, test/res.set.js,
//   test/res.append.js, test/res.redirect.js, test/res.cookie.js
//
// Copyright (c) 2009-2014 TJ Holowaychuk <tj@vision-media.ca>
// Copyright (c) 2013-2014 Roman Shtylman <shtylman+expressjs@gmail.com>
// Copyright (c) 2014-2015 Douglas Christopher Wilson <doug@somethingdoug.com>
// and Express contributors.
//
// Licensed under the MIT License. See ../licenses/EXPRESS.LICENSE for the
// full upstream license text.
//
// These tests are adapted to Mushiki's public API. Express's req/res helper
// methods (res.status, res.send, res.set, res.cookie, res.redirect, app.set,
// etc.) do not exist in Mushiki; the equivalent behavior is exercised through
// Web Request/Response, app.request(), Bun.serve(), and Mushiki's Context and
// middleware. Express-only features that have no Mushiki equivalent (views,
// app.set settings, sub-app mounting, res.render, default OPTIONS Allow
// negotiation, etc.) are omitted or noted in PROVENANCE.md.

import { afterEach, describe, expect, test } from "bun:test"
import { createApp, type App, type Middleware } from "../../../index.ts"
import { body } from "../../../middleware/body.ts"
import { cookie, setCookie } from "../../../middleware/cookie.ts"

const servers: ReturnType<typeof Bun.serve>[] = []

afterEach(() => {
  for (const server of servers) server.stop(true)
  servers.length = 0
})

function start<State>(app: App<State>): string {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  servers.push(server)
  return `http://localhost:${server.port}`
}

describe("Express-compatible routing", () => {
  // Adapted from test/app.js: "should 404 without routes".
  test("returns 404 when the app has no routes", async () => {
    const app = createApp()
    const res = await app.request("/")
    expect(res.status).toBe(404)
  })

  // Adapted from test/app.router.js: methods tests and test/app.js.
  test("dispatches each HTTP method and auto-OPTIONS returns 404", async () => {
    const app = createApp()
      .get("/method", ({ req }) => new Response(req.method))
      .post("/method", ({ req }) => new Response(req.method))
      .put("/method", ({ req }) => new Response(req.method))
      .patch("/method", ({ req }) => new Response(req.method))
      .delete("/method", ({ req }) => new Response(req.method))

    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      const res = await app.request("/method", { method })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe(method)
    }

    const mismatch = await app.request("/method", { method: "OPTIONS" })
    expect(mismatch.status).toBe(404)
  })

  // Adapted from test/app.route.js: "should return a new route" and
  // test/app.all.js: "should add a router per method".
  test("chains method registrations and handles app.all() methods", async () => {
    const app = createApp()
      .get("/foo", () => new Response("get"))
      .post("/foo", () => new Response("post"))
      .delete("/foo", () => new Response("delete"))
      .all("/tobi", ({ req }) => new Response(req.method))

    const post = await app.request("/foo", { method: "POST" })
    expect(await post.text()).toBe("post")

    const del = await app.request("/foo", { method: "DELETE" })
    expect(await del.text()).toBe("delete")

    const get = await app.request("/foo")
    expect(await get.text()).toBe("get")

    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await app.request("/tobi", { method })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe(method)
    }
  })

  // Adapted from test/app.router.js: "decode params".
  test("decodes dynamic route params including unicode and encoded slashes", async () => {
    const app = createApp().get("/:name", ({ params }) => new Response(params.name))

    expect(await (await app.request("/foo%2Fbar")).text()).toBe("foo/bar")
    expect(await (await app.request("/%ce%b1")).text()).toBe("\u03b1")
    expect(await (await app.request("/foo+bar")).text()).toBe("foo+bar")
  })

  // Adapted from test/app.all.js wildcard route and test/app.router.js
  // routing behavior, using Mushiki/Bun trailing-wildcard semantics.
  test("matches nested wildcard routes but not the bare prefix", async () => {
    const app = createApp().get(
      "/files/*",
      ({ req }) => new Response(new URL(req.url).pathname),
    )

    const nested = await app.request("/files/a/b.txt")
    expect(nested.status).toBe(200)
    expect(await nested.text()).toBe("/files/a/b.txt")

    const trailing = await app.request("/files/")
    expect(trailing.status).toBe(200)
    expect(await trailing.text()).toBe("/files/")

    const bare = await app.request("/files")
    expect(bare.status).toBe(404)
  })
})

describe("Express-compatible middleware", () => {
  // Adapted from test/middleware.basic.js: "should behave like connect".
  test("runs middleware in registration order and ends at the terminal", async () => {
    const calls: string[] = []
    const app = createApp()
      .use((ctx, next) => {
        calls.push("one")
        return next(ctx)
      })
      .use((ctx, next) => {
        calls.push("two")
        return next(ctx)
      })
      .use(async (ctx) => {
        calls.push("three")
        return new Response(await ctx.req.text(), {
          headers: { "content-type": "application/json" },
        })
      })

    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"foo":"bar"}',
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("application/json")
    expect(await res.text()).toBe('{"foo":"bar"}')
    expect(calls).toEqual(["one", "two", "three"])
  })

  // Adapted from test/app.use.js: "should accept multiple arguments".
  test("app.use() accepts multiple middleware arguments", async () => {
    const fn1: Middleware = async (ctx, next) => {
      const res = await next(ctx)
      res.headers.set("x-fn-1", "hit")
      return res
    }
    const fn2: Middleware = async (ctx, next) => {
      const res = await next(ctx)
      res.headers.set("x-fn-2", "hit")
      return res
    }
    const fn3: Middleware = () =>
      new Response("ok", { headers: { "x-fn-3": "hit" } })

    const app = createApp().use(fn1, fn2, fn3)
    const res = await app.request("/")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("ok")
    expect(res.headers.get("x-fn-1")).toBe("hit")
    expect(res.headers.get("x-fn-2")).toBe("hit")
    expect(res.headers.get("x-fn-3")).toBe("hit")
  })

  // Adapted from test/app.use.js: ".use(path, middleware)" subtree matching
  // and trailing-slash normalization. Express strips the mount path from
  // req.url; Mushiki keeps the full URL, so assertions check the full pathname.
  test("path-scoped middleware applies to the prefix and subtree, not siblings", async () => {
    const hits: string[] = []
    const app = createApp()
      .use("/foo/", (ctx, next) => {
        hits.push(new URL(ctx.req.url).pathname)
        return next(ctx)
      })
      .get("/foo", () => new Response("foo"))
      .get("/foo/bar", () => new Response("bar"))
      .get("/foobar", () => new Response("foobar"))

    expect(await (await app.request("/foo")).text()).toBe("foo")
    expect(await (await app.request("/foo/bar")).text()).toBe("bar")
    expect(await (await app.request("/foobar")).text()).toBe("foobar")
    expect(hits).toEqual(["/foo", "/foo/bar"])
  })

  // Adapted from test/app.use.js: "should invoke middleware for all requests".
  test("global middleware can respond for every method and path", async () => {
    const app = createApp().use(
      ({ req }) =>
        new Response(`saw ${req.method} ${new URL(req.url).pathname}`),
    )

    const get = await app.request("/")
    expect(await get.text()).toBe("saw GET /")

    const options = await app.request("/", { method: "OPTIONS" })
    expect(await options.text()).toBe("saw OPTIONS /")

    const post = await app.request("/foo", { method: "POST" })
    expect(await post.text()).toBe("saw POST /foo")
  })
})

describe("Express-compatible route middleware and errors", () => {
  // Adapted from test/app.route.js and test/app.router.js route callbacks:
  // route-level middleware runs in order, sees params, and may short-circuit.
  test("route-level middleware runs in order and can short-circuit with params", async () => {
    const calls: string[] = []
    const app = createApp().get(
      "/guarded/:id",
      (ctx, next) => {
        calls.push(`mw1:${ctx.params.id}`)
        if (ctx.params.id === "0") {
          return new Response("blocked", { status: 403 })
        }
        return next(ctx)
      },
      (ctx, next) => {
        calls.push("mw2")
        return next(ctx)
      },
      ({ params }) => {
        calls.push("handler")
        return new Response(`id:${params.id}`)
      },
    )

    const blocked = await app.request("/guarded/0")
    expect(blocked.status).toBe(403)
    expect(await blocked.text()).toBe("blocked")
    expect(calls).toEqual(["mw1:0"])

    calls.length = 0
    const ok = await app.request("/guarded/5")
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe("id:5")
    expect(calls).toEqual(["mw1:5", "mw2", "handler"])
  })

  // Adapted from test/app.routes.error.js: "should not get invoked without
  // error handler on error". Express uses a 4-arity error middleware; Mushiki
  // exposes onError.
  test("thrown errors reach onError", async () => {
    const app = createApp()
      .onError(
        (error) =>
          new Response(`caught: ${(error as Error).message}`, { status: 500 }),
      )
      .get("/boom", () => {
        throw new Error("boom!")
      })

    const res = await app.request("/boom")
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("caught: boom!")
  })

  // Adapted from test/app.route.js: "should pass rejected promise value".
  test("rejected promises reach onError", async () => {
    const app = createApp()
      .onError(
        (error) =>
          new Response(`caught: ${(error as Error).message}`, { status: 500 }),
      )
      .get("/reject", () => Promise.reject(new Error("boom!")))

    const res = await app.request("/reject")
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("caught: boom!")
  })

  // Adapted from test/app.routes.error.js: errors propagate to the error
  // handler and skip non-error route callbacks.
  test("route-level middleware errors skip the handler and reach onError", async () => {
    let handlerRan = false
    const app = createApp()
      .onError(
        (error) =>
          new Response(`caught: ${(error as Error).message}`, { status: 500 }),
      )
      .get(
        "/mw-error",
        (_ctx, _next) => {
          throw new Error("mw boom!")
        },
        () => {
          handlerRan = true
          return new Response("ok")
        },
      )

    const res = await app.request("/mw-error")
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("caught: mw boom!")
    expect(handlerRan).toBe(false)
  })
})

describe("Express-compatible responses, headers, redirects, and cookies", () => {
  // Adapted from test/res.status.js valid status ranges, limited to standard
  // Fetch Response status codes (100-599).
  test("returns configured response status codes", async () => {
    const app = createApp()
      .get("/created", () => new Response("created", { status: 201 }))
      .get(
        "/moved",
        () =>
          new Response(null, { status: 302, headers: { location: "/there" } }),
      )
      .get("/forbidden", () => new Response("forbidden", { status: 403 }))
      .get("/unimplemented", () =>
        new Response("unimplemented", { status: 501 }),
      )
      .delete("/nocontent", () => new Response(null, { status: 204 }))

    expect((await app.request("/created")).status).toBe(201)
    expect((await app.request("/moved")).status).toBe(302)
    expect((await app.request("/forbidden")).status).toBe(403)
    expect((await app.request("/unimplemented")).status).toBe(501)
    expect(
      (await app.request("/nocontent", { method: "DELETE" })).status,
    ).toBe(204)
  })

  // Adapted from test/res.set.js header setting/coercion and
  // test/res.append.js appending multiple Set-Cookie headers.
  test("sets custom headers and appends multiple Set-Cookie headers", async () => {
    const app = createApp().get("/headers", () => {
      const res = new Response("ok")
      res.headers.set("content-type", "text/x-foo; charset=utf-8")
      res.headers.set("x-foo", "bar")
      res.headers.set("x-number", String(123))
      res.headers.append("set-cookie", "foo=bar")
      res.headers.append("set-cookie", "fizz=buzz")
      return res
    })

    const res = await app.request("/headers")
    expect(res.headers.get("content-type")).toBe("text/x-foo; charset=utf-8")
    expect(res.headers.get("x-foo")).toBe("bar")
    expect(res.headers.get("x-number")).toBe("123")
    expect(res.headers.getSetCookie()).toEqual(["foo=bar", "fizz=buzz"])
  })

  // Adapted from test/res.cookie.js: cookie attributes and invalid expires.
  // Mushiki's setCookie uses maxAge in seconds and does not default Path=/;
  // this test passes path explicitly and checks the Web Response behavior.
  test("setCookie writes cookie attributes and rejects invalid expires via onError", async () => {
    const app = createApp()
      .onError(
        (error) => new Response((error as Error).message, { status: 500 }),
      )
      .get("/set", () => {
        const res = new Response("ok")
        setCookie(res, "name", "tobi", {
          path: "/",
          httpOnly: true,
          secure: true,
          sameSite: "lax",
        })
        return res
      })
      .get("/bad", () => {
        const res = new Response("ok")
        setCookie(res, "name", "tobi", { expires: new Date(NaN) })
        return res
      })

    const set = await app.request("/set")
    expect(set.status).toBe(200)
    expect(set.headers.get("set-cookie")).toBe(
      "name=tobi; Path=/; HttpOnly; Secure; SameSite=Lax",
    )

    const bad = await app.request("/bad")
    expect(bad.status).toBe(500)
    expect(await bad.text()).toContain("expires")
  })

  // Adapted from test/res.cookie.js (which uses cookie-parser to read
  // cookies); Mushiki exposes the equivalent through its cookie() middleware.
  test("cookie() middleware parses request cookies", async () => {
    const app = createApp()
      .use(cookie())
      .get("/read", ({ state }) => Response.json(state.cookies))

    const res = await app.request("/read", {
      headers: {
        cookie: "name=tobi; theme=dark; greeting=hello%20world",
      },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      name: "tobi",
      theme: "dark",
      greeting: "hello world",
    })
  })

  // Adapted from test/res.redirect.js: default 302, explicit status, and
  // HEAD redirects ignore the body.
  test("redirects default to 302, honor explicit status, and strip HEAD bodies", async () => {
    const app = createApp()
      .get("/default", () => Response.redirect("http://google.com/"))
      .get("/moved", () => Response.redirect("http://google.com/", 303))
      .get(
        "/body",
        () =>
          new Response("Found. Redirecting to http://google.com", {
            status: 302,
            headers: { location: "http://google.com" },
          }),
      )

    const defaultRedirect = await app.request("/default")
    expect(defaultRedirect.status).toBe(302)
    expect(defaultRedirect.headers.get("location")).toBe("http://google.com/")

    const explicit = await app.request("/moved")
    expect(explicit.status).toBe(303)
    expect(explicit.headers.get("location")).toBe("http://google.com/")

    const head = await app.request("/body", { method: "HEAD" })
    expect(head.status).toBe(302)
    expect(head.headers.get("location")).toBe("http://google.com")
    expect(await head.text()).toBe("")
  })
})

describe("Express-compatible query and body parsing", () => {
  // Adapted from test/req.query.js simple query parsing, using Web
  // URLSearchParams instead of Express's req.query setting.
  test("exposes query parameters via URLSearchParams", async () => {
    const app = createApp().get("/", ({ req }) => {
      const params = new URL(req.url).searchParams
      const out: Record<string, string | string[]> = {}
      for (const key of new Set(params.keys())) {
        const all = params.getAll(key)
        out[key] = all.length === 1 ? all[0]! : all
      }
      return Response.json(out)
    })

    expect(await (await app.request("/")).json()).toEqual({})
    expect(await (await app.request("/?user[name]=tj")).json()).toEqual({
      "user[name]": "tj",
    })
    expect(await (await app.request("/?a=1&a=2")).json()).toEqual({
      a: ["1", "2"],
    })
  })

  // Adapted from test/express.json.js: parse JSON, handle empty body, and
  // handle duplicated middleware.
  test("body() parses JSON, handles empty bodies, and tolerates duplicated middleware", async () => {
    const app = createApp()
      .use(body())
      .use(body())
      .post("/", ({ state }) => Response.json(state.body ?? {}))

    const parsed = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"user":"tobi"}',
    })
    expect(parsed.status).toBe(200)
    expect(await parsed.json()).toEqual({ user: "tobi" })

    const empty = await app.request("/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "0",
      },
    })
    expect(empty.status).toBe(200)
    expect(await empty.json()).toEqual({})
  })

  // Adapted from test/express.json.js: invalid JSON returns 400 and bodies
  // over the limit return 413 (with and without Content-Length).
  test("body() returns 400 for invalid JSON and 413 over the limit", async () => {
    const app = createApp()
      .use(body({ limit: 1024 }))
      .post("/", ({ state }) => Response.json(state.body ?? {}))

    const invalid = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{:",
    })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({
      error: { code: "bad_request", message: "Invalid request body" },
    })

    const payload = JSON.stringify({ str: ".".repeat(1024) })
    const withLength = await app.request("/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(payload.length),
      },
      body: payload,
    })
    expect(withLength.status).toBe(413)
    expect(await withLength.json()).toEqual({
      error: { code: "payload_too_large", message: "Request body too large" },
    })

    const streamed = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    })
    expect(streamed.status).toBe(413)
  })

  // Adapted from test/express.urlencoded.js and test/express.text.js:
  // urlencoded parsing (simple, repeated keys, extended syntax left literal)
  // and text/plain parsing.
  test("body() parses urlencoded and text bodies without extended syntax", async () => {
    const app = createApp()
      .use(body())
      .post("/", ({ state }) => Response.json(state.body ?? {}))

    const simple = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "user=tobi",
    })
    expect(simple.status).toBe(200)
    expect(await simple.json()).toEqual({ user: "tobi" })

    const repeated = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "user=Tobi&user=Loki",
    })
    expect(await repeated.json()).toEqual({ user: ["Tobi", "Loki"] })

    const extended = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "user[name][first]=Tobi",
    })
    expect(await extended.json()).toEqual({ "user[name][first]": "Tobi" })

    const text = await app.request("/", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "user is tobi",
    })
    expect(text.status).toBe(200)
    expect(await text.json()).toBe("user is tobi")

    const utf8 = await app.request("/", {
      method: "POST",
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: "h\u00e9llo",
    })
    expect(await utf8.json()).toBe("h\u00e9llo")
  })
})

describe("Express-compatible HEAD, OPTIONS, and static routes", () => {
  // Adapted from test/app.head.js: HEAD defaults to GET with the same headers,
  // and an explicit app.head() route overrides it.
  test("HEAD defaults to GET with matching headers and app.head() overrides", async () => {
    const app = createApp()
      .get("/tobi", () =>
        new Response("tobi", { headers: { "x-method": "get" } }),
      )
      .head("/override", () =>
        new Response(null, { headers: { "x-method": "head" } }),
      )
      .get("/override", () =>
        new Response("tobi", { headers: { "x-method": "get" } }),
      )

    const base = start(app)
    const get = await fetch(`${base}/tobi`)
    const head = await fetch(`${base}/tobi`, { method: "HEAD" })
    expect(get.status).toBe(200)
    expect(head.status).toBe(200)
    expect(await head.text()).toBe("")

    const getHeaders = new Headers(get.headers)
    const headHeaders = new Headers(head.headers)
    getHeaders.delete("date")
    headHeaders.delete("date")
    expect(Object.fromEntries(headHeaders)).toEqual(
      Object.fromEntries(getHeaders),
    )

    const override = await fetch(`${base}/override`, { method: "HEAD" })
    expect(override.status).toBe(200)
    expect(override.headers.get("x-method")).toBe("head")
    expect(await override.text()).toBe("")
  })

  // Adapted from test/app.options.js: explicit app.options() overrides the
  // default and an undefined OPTIONS path returns 404. Express's automatic
  // Allow header negotiation is intentionally omitted (Mushiki's automatic
  // OPTIONS handler is a 404 terminal).
  test("app.options() overrides OPTIONS handling and unknown paths 404", async () => {
    const app = createApp()
      .options(
        "/users",
        () => new Response("GET", { headers: { allow: "GET" } }),
      )
      .get("/users", () => new Response("users"))
      .put("/users", () => new Response("users-put"))

    const explicit = await app.request("/users", { method: "OPTIONS" })
    expect(explicit.status).toBe(200)
    expect(explicit.headers.get("allow")).toBe("GET")
    expect(await explicit.text()).toBe("GET")

    const missing = await app.request("/other", { method: "OPTIONS" })
    expect(missing.status).toBe(404)
  })

  // Adapted from test/express.static.js: serving files and repeated requests,
  // expressed through Mushiki's static Response and BunFile route values.
  test("serves static Response and BunFile routes repeatedly", async () => {
    const file = Bun.file(`${import.meta.dir}/fixtures/todo.txt`)
    const app = createApp()
      .use((ctx, next) => next(ctx))
      .get(
        "/response",
        new Response("static response", { headers: { "x-static": "yes" } }),
      )
      .get("/file", file)

    const first = await app.request("/response")
    expect(first.status).toBe(200)
    expect(first.headers.get("x-static")).toBe("yes")
    expect(await first.text()).toBe("static response")

    const second = await app.request("/response")
    expect(await second.text()).toBe("static response")

    const fileRes = await app.request("/file")
    expect(fileRes.status).toBe(200)
    expect(await fileRes.text()).toBe("- groceries")

    const head = await app.request("/file", { method: "HEAD" })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe("")
  })
})
