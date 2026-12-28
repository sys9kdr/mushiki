/**
 * Ported compatibility tests adapted from Hono upstream.
 *
 * Upstream repository: https://github.com/honojs/hono
 * Upstream tag: v5.0.5
 * Upstream commit: 10314ab3bf8d90105a520dda1090aebeafc322e8
 *
 * Copyright (c) 2021 - present, Yusuke Wada and Hono contributors
 * Licensed under the MIT License. See test/ported/licenses/HONO.LICENSE.
 * Provenance and adaptation notes: test/ported/hono/PROVENANCE.md.
 *
 * These tests port behavior, not Hono-only APIs, to Mushiki's public API
 * (`createApp`, `Context { req, params, state }`, Web `Request`/`Response`).
 * Upstream files adapted:
 * - src/hono.test.ts
 * - src/compose.test.ts
 * - src/context.test.ts
 * - src/request.test.ts
 * - src/helper/cookie/index.test.ts
 * - src/helper/streaming/stream.test.ts
 * - src/middleware/cors/index.test.ts
 * - src/middleware/compress/index.test.ts
 * - src/middleware/csrf/index.test.ts
 * - src/middleware/body-limit/index.test.ts
 * - src/middleware/secure-headers/index.test.ts
 * - src/middleware/timeout/index.test.ts
 */
import { describe, expect, test } from "bun:test"
import { createApp } from "../../../index.ts"
import { body } from "../../../middleware/body.ts"
import { compress } from "../../../middleware/compress.ts"
import { cookie, setCookie } from "../../../middleware/cookie.ts"
import { cors } from "../../../middleware/cors.ts"
import { csrf } from "../../../middleware/csrf.ts"
import { helmet } from "../../../middleware/helmet.ts"
import { timeout } from "../../../middleware/timeout.ts"

describe("routing and request basics", () => {
  test("GET request returns status, statusText, and body", async () => {
    const app = createApp().get(
      "/hello",
      () =>
        new Response("hello", {
          status: 200,
          statusText: "Hono is OK",
        }),
    )

    for (const path of ["http://localhost/hello", "/hello", "hello"]) {
      const res = await app.request(path)
      expect(res.status).toBe(200)
      expect(res.statusText).toBe("Hono is OK")
      expect(await res.text()).toBe("hello")
    }

    const miss = await app.request("httphello")
    expect(miss.status).toBe(404)
    const root = await app.request("/")
    expect(root.status).toBe(404)
  })

  test("route precedence, encoded params, trailing slash, and method mismatch", async () => {
    const app = createApp()
      .get("/users/:id", ({ params }) => new Response(`param:${params.id}`))
      .get("/users/new", () => new Response("static"))
      .get("/files/*", ({ req }) => new Response(new URL(req.url).pathname))
      .get("/encoded/:id", ({ params }) => new Response(params.id ?? "missing"))

    expect(await (await app.request("/users/new")).text()).toBe("static")
    expect(await (await app.request("/users/7")).text()).toBe("param:7")
    expect(await (await app.request("/files/a/b.txt")).text()).toBe("/files/a/b.txt")
    expect(await (await app.request("/encoded/%C3%A7awa%20y%C3%AE%3F")).text()).toBe(
      "çawa yî?",
    )
    expect(await (await app.request("/encoded/hono%2Fposts")).text()).toBe("hono/posts")
    expect(await (await app.request("/encoded/%2525")).text()).toBe("%25")
    expect(await (await app.request("/encoded/%a")).text()).toBe("%a")

    expect((await app.request("/users/new")).status).toBe(200)
    expect((await app.request("/users/new/")).status).toBe(404)
    const mismatch = await app.request("/users/new", { method: "POST" })
    expect(mismatch.status).toBe(405)
    expect(mismatch.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
  })

  test("params, query strings, headers, and pathname are exposed via Web APIs", async () => {
    const app = createApp()
      .get("/entry/:id", ({ params }) => new Response(`id is ${params.id}`))
      .get("/search", ({ req }) => {
        const url = new URL(req.url)
        return new Response(`name is ${url.searchParams.get("name")}`)
      })
      .get("/multiple-values", ({ req }) => {
        const url = new URL(req.url)
        const q = url.searchParams.getAll("q")
        const limit = url.searchParams.getAll("limit")
        return new Response(`q is ${q[0]} and ${q[1]}, limit is ${limit[0]}`)
      })
      .get("/decode", ({ req }) => {
        const url = new URL(req.url)
        return Response.json({
          mail: url.searchParams.get("mail"),
          tags: url.searchParams.getAll("tag"),
        })
      })
      .get("/headers", ({ req }) => new Response(`foo is ${req.headers.get("x-foo")}`))
      .get("/path", ({ req }) => new Response(new URL(req.url).pathname))
      .get("/missing/:foo", ({ params }) =>
        Response.json({
          present: Object.hasOwn(params, "foo"),
          missing: params.bar ?? null,
        }),
      )

    expect(await (await app.request("http://localhost/entry/123")).text()).toBe("id is 123")
    expect(await (await app.request("http://localhost/entry/key")).text()).toBe("id is key")
    expect(await (await app.request("http://localhost/search?name=sam")).text()).toBe(
      "name is sam",
    )
    expect(
      await (await app.request("http://localhost/search?name=sam&name=tom")).text(),
    ).toBe("name is sam")
    expect(
      await (
        await app.request("http://localhost/multiple-values?q=foo&q=bar&limit=10")
      ).text(),
    ).toBe("q is foo and bar, limit is 10")
    expect(
      await (
        await app.request("http://localhost/decode?mail=framework%40hono.dev&tag=%401&tag=%402")
      ).json(),
    ).toEqual({ mail: "framework@hono.dev", tags: ["@1", "@2"] })

    const headerReq = new Request("http://localhost/headers")
    headerReq.headers.append("X-Foo", "Bar")
    expect(await (await app.request(headerReq)).text()).toBe("foo is Bar")

    expect(await (await app.request("http://localhost/path?query=hono")).text()).toBe(
      "/path",
    )
    expect(
      await (await app.request("http://localhost/missing/foo")).json(),
    ).toEqual({ present: true, missing: null })
  })
})

describe("responses", () => {
  test("response shortcuts set status, custom headers, JSON, HTML, and redirects", async () => {
    const app = createApp()
      .get(
        "/json",
        () =>
          Response.json(
            { message: "Hello" },
            { status: 201, headers: { "X-Custom": "Message" } },
          ),
      )
      .get(
        "/html",
        () =>
          new Response("<h1>Hono!!!</h1>", {
            status: 201,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "X-Custom": "This is Hono",
            },
          }),
      )
      .get(
        "/text",
        () =>
          new Response("text in c", {
            status: 201,
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "X-Custom": "Message",
            },
          }),
      )
      .get("/blob", () => new Response(new Blob(["Hi"])))
      .get("/file", () => new Response(new File(["Hi"], "greeting.txt")))
      .get("/redirect", () => new Response(null, { status: 302, headers: { Location: "/" } }))
      .get("/redirect-absolute", () =>
        Response.redirect("https://example.com/destination", 302),
      )

    const json = await app.request("/json")
    expect(json.status).toBe(201)
    expect(json.headers.get("Content-Type")).toMatch(/^application\/json/)
    expect(json.headers.get("X-Custom")).toBe("Message")
    expect(await json.json()).toEqual({ message: "Hello" })

    const html = await app.request("/html")
    expect(html.status).toBe(201)
    expect(html.headers.get("Content-Type")).toMatch(/^text\/html/)
    expect(html.headers.get("X-Custom")).toBe("This is Hono")
    expect(await html.text()).toBe("<h1>Hono!!!</h1>")

    const text = await app.request("/text")
    expect(text.status).toBe(201)
    expect(text.headers.get("Content-Type")).toMatch(/^text\/plain/)
    expect(text.headers.get("X-Custom")).toBe("Message")
    expect(await text.text()).toBe("text in c")

    expect(await (await app.request("/blob")).text()).toBe("Hi")
    expect(await (await app.request("/file")).text()).toBe("Hi")

    const redirect = await app.request("https://example.com/redirect")
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get("Location")).toBe("/")
    const absolute = await app.request("/redirect-absolute")
    expect(absolute.status).toBe(302)
    expect(absolute.headers.get("Location")).toBe("https://example.com/destination")
  })

  test("streaming responses deliver chunks in order", async () => {
    const app = createApp().get(
      "/stream",
      () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              for (let i = 0; i < 3; i++) {
                controller.enqueue(new Uint8Array([i]))
                await Bun.sleep(1)
              }
              controller.close()
            },
          }),
          { headers: { "Content-Type": "text/plain" } },
        ),
    )

    const res = await app.request("/stream")
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toMatch(/^text\/plain/)
    if (!res.body) throw new Error("Body is null")
    const reader = res.body.getReader()
    for (let i = 0; i < 3; i++) {
      const { value } = await reader.read()
      expect(value).toEqual(new Uint8Array([i]))
    }
    expect((await reader.read()).done).toBe(true)
  })
})

describe("middleware composition", () => {
  test("middleware composes as an onion in registration order", async () => {
    const order: number[] = []
    const app = createApp()
      .use(async (_ctx, next) => {
        order.push(1)
        const res = await next()
        order.push(6)
        return res
      })
      .use(async (_ctx, next) => {
        order.push(2)
        const res = await next()
        order.push(5)
        return res
      })
      .use(async (_ctx, next) => {
        order.push(3)
        const res = await next()
        order.push(4)
        return res
      })
      .get("/", () => new Response("ok"))

    const res = await app.request("/")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("ok")
    expect(order).toEqual([1, 2, 3, 4, 5, 6])
  })

  test("middleware short-circuits without invoking downstream handlers", async () => {
    const calls: string[] = []
    const app = createApp()
      .use(async (_ctx, next) => {
        calls.push("outer")
        const res = await next()
        calls.push("outer:after")
        return res
      })
      .use(async (ctx, next) => {
        calls.push("blocker")
        if (ctx.req.headers.get("x-allow") !== "1") {
          return new Response("blocked", { status: 401 })
        }
        return next(ctx)
      })
      .get("/", () => {
        calls.push("handler")
        return new Response("ok")
      })

    const blocked = await app.request("/")
    expect(blocked.status).toBe(401)
    expect(await blocked.text()).toBe("blocked")
    expect(calls).toEqual(["outer", "blocker", "outer:after"])

    const allowed = await app.request("/", { headers: { "x-allow": "1" } })
    expect(allowed.status).toBe(200)
    expect(await allowed.text()).toBe("ok")
    expect(calls).toEqual([
      "outer",
      "blocker",
      "outer:after",
      "outer",
      "blocker",
      "handler",
      "outer:after",
    ])
  })

  test("middleware can mutate request headers before and response headers after next()", async () => {
    const app = createApp()
      .use(async (ctx, next) => {
        ctx.req.headers.append("x-custom", "foo")
        const res = await next()
        res.headers.set("x-after", "bar")
        return res
      })
      .get("/", ({ req }) => new Response(req.headers.get("x-custom") ?? "blank"))

    const res = await app.request("/")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("foo")
    expect(res.headers.get("x-after")).toBe("bar")
  })

  test("middleware can replace the downstream response after next()", async () => {
    const app = createApp()
      .use("/protected", async (_ctx, next) => {
        await next()
        return new Response("Not authorized", { status: 401 })
      })
      .get("/protected", () => new Response("Hello"))

    const res = await app.request("/protected")
    expect(res.status).toBe(401)
    expect(await res.text()).toBe("Not authorized")
  })

  test("path-scoped middleware runs only for matching paths", async () => {
    const seen: string[] = []
    const app = createApp()
      .use("/api/*", async (ctx, next) => {
        seen.push(new URL(ctx.req.url).pathname)
        return next(ctx)
      })
      .get("/api/hello", () => new Response("api"))
      .get("/public", () => new Response("public"))

    expect(await (await app.request("/api/hello")).text()).toBe("api")
    expect(await (await app.request("/public")).text()).toBe("public")
    expect(seen).toEqual(["/api/hello"])
  })
})

describe("error handling and notFound", () => {
  test("onError handles thrown errors from handlers and middleware with context", async () => {
    const app = createApp()
      .use("/error-middleware", async () => {
        throw new Error("This is Middleware Error")
      })
      .get("/error", () => {
        throw new Error("This is Error")
      })
      .get("/error-string", () => {
        throw "This is Error"
      })
      .onError(async (error, ctx) => {
        await Promise.resolve()
        const message = error instanceof Error ? error.message : String(error)
        const path = ctx ? new URL(ctx.req.url).pathname : ""
        return new Response("Custom Error Message", {
          status: 500,
          headers: { "x-debug": message, "x-path": path },
        })
      })

    const res = await app.request("https://example.com/error")
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("Custom Error Message")
    expect(res.headers.get("x-debug")).toBe("This is Error")
    expect(res.headers.get("x-path")).toBe("/error")

    const middlewareRes = await app.request("https://example.com/error-middleware")
    expect(middlewareRes.status).toBe(500)
    expect(await middlewareRes.text()).toBe("Custom Error Message")
    expect(middlewareRes.headers.get("x-debug")).toBe("This is Middleware Error")

    const stringRes = await app.request("/error-string")
    expect(stringRes.status).toBe(500)
    expect(await stringRes.text()).toBe("Custom Error Message")
    expect(stringRes.headers.get("x-debug")).toBe("This is Error")
  })

  test("errors thrown by notFound are routed to onError", async () => {
    const app = createApp()
      .notFound(() => {
        throw new Error("Error in Not Found")
      })
      .onError(
        (error) =>
          new Response(error instanceof Error ? error.message : String(error), {
            status: 400,
          }),
      )

    const res = await app.request("http://localhost/")
    expect(res.status).toBe(400)
    expect(await res.text()).toBe("Error in Not Found")
  })

  test("custom notFound and global middleware wrap unmatched requests", async () => {
    const app = createApp()
      .use(async (_ctx, next) => {
        const res = await next()
        const headers = new Headers(res.headers)
        headers.delete("content-length")
        return new Response(`${await res.text()} + Middleware`, {
          status: res.status,
          headers,
        })
      })
      .notFound(() => new Response("Custom 404 Not Found", { status: 404 }))
      .get("/hello", () => new Response("hello"))

    const hello = await app.request("/hello")
    expect(hello.status).toBe(200)
    expect(await hello.text()).toBe("hello + Middleware")

    const missing = await app.request("/foo")
    expect(missing.status).toBe(404)
    expect(await missing.text()).toBe("Custom 404 Not Found + Middleware")
  })
})

describe("cookies", () => {
  test("cookie middleware parses request cookies", async () => {
    const app = createApp<{ cookies?: Record<string, string> }>()
      .use(cookie())
      .get("/cookie", ({ state }) => {
        const yummyCookie = state.cookies?.yummy_cookie
        const tastyCookie = state.cookies?.tasty_cookie
        const res = new Response("Good cookie")
        if (yummyCookie && tastyCookie) {
          res.headers.set("Yummy-Cookie", yummyCookie)
          res.headers.set("Tasty-Cookie", tastyCookie)
        }
        return res
      })
      .get("/empty", ({ state }) =>
        new Response(state.cookies?.yummy_cookie ? "set" : "unset"),
      )

    const req = new Request("http://localhost/cookie")
    req.headers.set("Cookie", "yummy_cookie=choco; tasty_cookie = strawberry")
    const res = await app.request(req)
    expect(res.headers.get("Yummy-Cookie")).toBe("choco")
    expect(res.headers.get("Tasty-Cookie")).toBe("strawberry")

    const emptyReq = new Request("http://localhost/empty")
    emptyReq.headers.set("Cookie", "yummy_cookie=")
    expect(await (await app.request(emptyReq)).text()).toBe("unset")
  })

  test("setCookie appends attributes and multiple Set-Cookie headers", async () => {
    const app = createApp()
      .get("/set-cookie", () =>
        setCookie(new Response("Give cookie"), "delicious_cookie", "macha", { path: "/" }),
      )
      .get("/a/set-cookie-path", () =>
        setCookie(new Response("Give cookie"), "delicious_cookie", "macha", { path: "/a" }),
      )
      .get("/set-cookie-attrs", () =>
        setCookie(new Response("Give cookie"), "delicious_cookie", "macha", {
          path: "/",
          domain: "example.com",
          maxAge: 60,
          expires: new Date("Wed, 21 Oct 2015 07:28:00 GMT"),
          httpOnly: true,
          secure: true,
          sameSite: "lax",
        }),
      )
      .get("/multiple", () => {
        const res = new Response("ok")
        setCookie(res, "a", "1")
        setCookie(res, "b", "2")
        return res
      })

    const res = await app.request("http://localhost/set-cookie")
    expect(res.status).toBe(200)
    expect(res.headers.get("Set-Cookie")).toBe("delicious_cookie=macha; Path=/")

    const pathRes = await app.request("http://localhost/a/set-cookie-path")
    expect(pathRes.status).toBe(200)
    expect(pathRes.headers.get("Set-Cookie")).toBe("delicious_cookie=macha; Path=/a")

    const attrs = await app.request("http://localhost/set-cookie-attrs")
    expect(attrs.headers.get("Set-Cookie")).toBe(
      "delicious_cookie=macha; Path=/; Domain=example.com; Max-Age=60; Expires=Wed, 21 Oct 2015 07:28:00 GMT; HttpOnly; Secure; SameSite=Lax",
    )

    const multiple = await app.request("http://localhost/multiple")
    expect(multiple.headers.getSetCookie()).toEqual(["a=1", "b=2"])
  })
})

describe("CORS middleware", () => {
  test("cors adds wildcard headers and answers preflight with 204", async () => {
    const app = createApp()
      .use("/api/*", cors())
      .get("/api/abc", () => Response.json({ success: true }))

    const res = await app.request("http://localhost/api/abc")
    expect(res.status).toBe(200)
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*")
    expect(res.headers.get("Vary")).toBeNull()

    const req = new Request("https://localhost/api/abc", {
      method: "OPTIONS",
      headers: {
        Origin: "https://localhost",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "X-PINGOTHER, Content-Type",
      },
    })
    const preflight = await app.request(req)
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("Access-Control-Allow-Methods")?.split(",")).toEqual([
      "GET",
      "HEAD",
      "PUT",
      "PATCH",
      "POST",
      "DELETE",
    ])
    expect(
      preflight
        .headers.get("Access-Control-Allow-Headers")
        ?.split(",")
        .map((value) => value.trim()),
    ).toEqual(["X-PINGOTHER", "Content-Type"])
  })

  test("cors honors configured origin, methods, headers, expose headers, credentials, and allowlist", async () => {
    const app = createApp()
      .use(
        "/api2/*",
        cors({
          origin: "http://example.com",
          allowedHeaders: ["X-Custom-Header", "Upgrade-Insecure-Requests"],
          methods: ["POST", "GET", "OPTIONS"],
          exposedHeaders: ["Content-Length", "X-Kuma-Revision"],
          maxAge: 600,
          credentials: true,
        }),
      )
      .use(
        "/api3/*",
        cors({
          origin: ["http://example.com", "http://example.org", "http://example.dev"],
        }),
      )
      .get("/api2/abc", () => Response.json({ success: true }))
      .get("/api3/abc", () => Response.json({ success: true }))

    const preflightReq = new Request("https://localhost/api2/abc", {
      method: "OPTIONS",
      headers: {
        Origin: "http://example.com",
        "Access-Control-Request-Method": "POST",
      },
    })
    const preflight = await app.request(preflightReq)
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("http://example.com")
    expect(preflight.headers.get("Vary")?.split(/\s*,\s*/)).toContain("Origin")
    expect(
      preflight.headers.get("Access-Control-Allow-Headers")?.split(/\s*,\s*/),
    ).toEqual(["X-Custom-Header", "Upgrade-Insecure-Requests"])
    expect(
      preflight.headers.get("Access-Control-Allow-Methods")?.split(/\s*,\s*/),
    ).toEqual(["POST", "GET", "OPTIONS"])
    expect(preflight.headers.get("Access-Control-Max-Age")).toBe("600")
    expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBe("true")

    const actual = await app.request("https://localhost/api2/abc", {
      headers: { Origin: "http://example.com" },
    })
    expect(actual.status).toBe(200)
    expect(actual.headers.get("Access-Control-Allow-Origin")).toBe("http://example.com")
    expect(
      actual.headers.get("Access-Control-Expose-Headers")?.split(/\s*,\s*/),
    ).toEqual(["Content-Length", "X-Kuma-Revision"])
    expect(actual.headers.get("Access-Control-Allow-Credentials")).toBe("true")

    const denied = await app.request("https://localhost/api2/abc", {
      headers: { Origin: "http://example.net" },
    })
    expect(denied.headers.has("Access-Control-Allow-Origin")).toBe(false)

    const allowed = await app.request("http://localhost/api3/abc", {
      headers: { Origin: "http://example.org" },
    })
    expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe("http://example.org")
    expect(allowed.headers.get("Vary")).toBe("Origin")

    const unmatched = await app.request("http://localhost/api3/abc")
    expect(unmatched.headers.has("Access-Control-Allow-Origin")).toBe(false)
  })
})

describe("compression middleware", () => {
  test("compress gzips large responses, leaves small ones alone, and sets Vary", async () => {
    const app = createApp()
      .use(compress())
      .get(
        "/small",
        () =>
          new Response("small", {
            headers: { "Content-Type": "text/plain", "Content-Length": "5" },
          }),
      )
      .get(
        "/large",
        () =>
          new Response("a".repeat(1024), {
            headers: { "Content-Type": "text/plain", "Content-Length": "1024" },
          }),
      )
      .get("/large-json", () =>
        Response.json({ data: "a".repeat(1024), message: "Large JSON" }),
      )

    const large = await app.request("/large", { headers: { "Accept-Encoding": "gzip" } })
    expect(large.headers.get("Content-Encoding")).toBe("gzip")
    expect(large.headers.get("Content-Length")).toBeNull()
    expect(large.headers.get("Vary")?.toLowerCase()).toBe("accept-encoding")
    expect((await large.arrayBuffer()).byteLength).toBeLessThan(1024)

    const small = await app.request("/small", { headers: { "Accept-Encoding": "gzip" } })
    expect(small.headers.get("Content-Encoding")).toBeNull()
    expect(small.headers.get("Content-Length")).toBe("5")
    expect(await small.text()).toBe("small")

    const identity = await app.request("/large")
    expect(identity.headers.get("Content-Encoding")).toBeNull()
    expect(identity.headers.get("Vary")?.toLowerCase()).toBe("accept-encoding")

    const q0 = await app.request("/large", {
      headers: { "Accept-Encoding": "gzip;q=0" },
    })
    expect(q0.headers.get("Content-Encoding")).toBeNull()

    const jsonRes = await app.request("/large-json", {
      headers: { "Accept-Encoding": "gzip" },
    })
    expect(jsonRes.headers.get("Content-Encoding")).toBe("gzip")
    const raw = new Uint8Array(await jsonRes.arrayBuffer())
    const parsed = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(raw))) as {
      data: string
      message: string
    }
    expect(parsed.message).toBe("Large JSON")
    expect(parsed.data.length).toBe(1024)
  })

  test("compress skips ineligible responses and preserves Vary", async () => {
    const app = createApp()
      .use(compress())
      .get(
        "/no-transform",
        () =>
          new Response("a".repeat(1024), {
            headers: {
              "Content-Type": "text/plain",
              "Cache-Control": "no-transform",
              "Content-Length": "1024",
            },
          }),
      )
      .get(
        "/image",
        () =>
          new Response(new Uint8Array(1024), {
            headers: { "Content-Type": "image/jpeg", "Content-Length": "1024" },
          }),
      )
      .get(
        "/already",
        () =>
          new Response(new Uint8Array(1024), {
            headers: {
              "Content-Type": "text/plain",
              "Content-Encoding": "br",
              "Content-Length": "1024",
            },
          }),
      )
      .get(
        "/partial",
        () =>
          new Response("a".repeat(1024), {
            status: 206,
            headers: {
              "Content-Type": "text/plain",
              "Content-Range": "bytes 0-1023/2048",
              "Content-Length": "1024",
            },
          }),
      )
      .get(
        "/existing-vary",
        () =>
          new Response("a".repeat(1024), {
            headers: {
              "Content-Type": "text/plain",
              Vary: "Cookie",
              "Content-Length": "1024",
            },
          }),
      )

    const image = await app.request("/image", { headers: { "Accept-Encoding": "gzip" } })
    expect(image.headers.get("Content-Encoding")).toBeNull()
    expect(image.headers.get("Vary")).toBeNull()

    const noTransform = await app.request("/no-transform", {
      headers: { "Accept-Encoding": "gzip" },
    })
    expect(noTransform.headers.get("Content-Encoding")).toBeNull()
    expect(noTransform.headers.get("Vary")).toBeNull()

    const already = await app.request("/already", {
      headers: { "Accept-Encoding": "gzip" },
    })
    expect(already.headers.get("Content-Encoding")).toBe("br")
    expect(already.headers.get("Content-Length")).toBe("1024")

    const partial = await app.request("/partial", {
      headers: { "Accept-Encoding": "gzip" },
    })
    expect(partial.status).toBe(206)
    expect(partial.headers.get("Content-Range")).toBe("bytes 0-1023/2048")
    expect(partial.headers.get("Content-Encoding")).toBeNull()

    const vary = await app.request("/existing-vary", {
      headers: { "Accept-Encoding": "gzip" },
    })
    expect(vary.headers.get("Content-Encoding")).toBe("gzip")
    expect(vary.headers.get("Vary")?.toLowerCase()).toBe("cookie, accept-encoding")
  })
})

describe("csrf, body, timeout, helmet, and methods", () => {
  test("csrf allows safe and same-origin requests and rejects cross-origin or signal-less unsafe requests", async () => {
    const calls: string[] = []
    const app = createApp()
      .use(csrf())
      .get(
        "/form",
        () =>
          new Response("<form></form>", {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          }),
      )
      .options("/form", () => new Response("OK"))
      .post("/form", () => {
        calls.push("post")
        return new Response("hono")
      })

    expect((await app.request("http://localhost/form")).status).toBe(200)
    expect((await app.request("http://localhost/form", { method: "HEAD" })).status).toBe(200)
    const options = await app.request("http://localhost/form", { method: "OPTIONS" })
    expect(options.status).toBe(200)
    expect(await options.text()).toBe("OK")

    const sameOrigin = await app.request("http://localhost/form", {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "name=hono",
    })
    expect(sameOrigin.status).toBe(200)
    expect(await sameOrigin.text()).toBe("hono")
    expect(calls).toEqual(["post"])

    const crossOrigin = await app.request("http://localhost/form", {
      method: "POST",
      headers: {
        origin: "http://example.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "name=hono",
    })
    expect(crossOrigin.status).toBe(403)

    const missingOrigin = await app.request("http://localhost/form", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "name=hono",
    })
    expect(missingOrigin.status).toBe(403)
    expect(calls).toEqual(["post"])
  })

  test("body middleware parses JSON, urlencoded, and text bodies", async () => {
    const app = createApp<{ body?: unknown }>()
      .use(body())
      .post("/echo", ({ state }) => Response.json(state.body ?? null))

    const json = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice" }),
    })
    expect(json.status).toBe(200)
    expect(await json.json()).toEqual({ name: "alice" })

    const form = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "name=alice&tag=a&tag=b",
    })
    expect(form.status).toBe(200)
    expect(await form.json()).toEqual({ name: "alice", tag: ["a", "b"] })

    const text = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "plain text",
    })
    expect(text.status).toBe(200)
    expect(await text.json()).toBe("plain text")

    const invalid = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    })
    expect(invalid.status).toBe(400)
  })

  test("body middleware rejects bodies over the limit with 413", async () => {
    const exampleText = "hono is so hot"
    const exampleText2 = "hono is so hot and cute"
    const app = createApp<{ body?: unknown }>()
      .use(body({ limit: 14 }))
      .post(
        "/echo",
        ({ state }) =>
          new Response(typeof state.body === "string" ? state.body : ""),
      )

    const ok = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: exampleText,
    })
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe(exampleText)

    const tooLarge = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: exampleText2,
    })
    expect(tooLarge.status).toBe(413)
    expect(await tooLarge.json()).toEqual({
      error: { code: "payload_too_large", message: "Request body too large" },
    })
  })

  test("timeout returns a custom timeout response and lets fast handlers pass", async () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const app = createApp()
      .use(
        "/slow",
        timeout(
          10,
          () =>
            new Response("Request timeout. Please try again later.", { status: 408 }),
        ),
      )
      .use("/fast", timeout(50))
      .get("/slow", async () => {
        await sleep(100)
        return new Response("This should not show up")
      })
      .get("/fast", () => new Response("ok"))

    const slow = await app.request("http://localhost/slow")
    expect(slow.status).toBe(408)
    expect(await slow.text()).toContain("Request timeout. Please try again later.")

    const fast = await app.request("http://localhost/fast")
    expect(fast.status).toBe(200)
    expect(await fast.text()).toBe("ok")
  })

  test("helmet sets security headers and honors custom options", async () => {
    const app = createApp()
      .use(helmet())
      .get("/test", () => new Response("test"))

    const res = await app.request("/test")
    expect(res.status).toBe(200)
    expect(res.headers.get("X-Frame-Options")).toBe("SAMEORIGIN")
    expect(res.headers.get("Strict-Transport-Security")).toBe(
      "max-age=15552000; includeSubDomains",
    )
    expect(res.headers.get("X-Download-Options")).toBe("noopen")
    expect(res.headers.get("X-XSS-Protection")).toBe("0")
    expect(res.headers.get("X-Powered-By")).toBeNull()
    expect(res.headers.get("X-DNS-Prefetch-Control")).toBe("off")
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(res.headers.get("X-Permitted-Cross-Domain-Policies")).toBe("none")
    expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    expect(res.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin")
    expect(res.headers.get("Origin-Agent-Cluster")).toBe("?1")

    const custom = createApp()
      .use(
        helmet({
          hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
          xFrameOptions: "DENY",
          contentSecurityPolicy: false,
          referrerPolicy: false,
        }),
      )
      .get("/test", () => new Response("test"))

    const customRes = await custom.request("/test")
    expect(customRes.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains; preload",
    )
    expect(customRes.headers.get("X-Frame-Options")).toBe("DENY")
    expect(customRes.headers.get("Content-Security-Policy")).toBeNull()
    expect(customRes.headers.get("Referrer-Policy")).toBeNull()
  })

  test("HEAD mirrors GET without a body and explicit OPTIONS wins", async () => {
    const app = createApp()
      .get(
        "/page",
        ({ req }) =>
          new Response("/page", {
            headers: { "X-Message": "Foo", "X-Method": req.method },
          }),
      )
      .options("/opt", () => new Response("OK"))

    const get = await app.request("/page")
    expect(get.status).toBe(200)
    expect(get.headers.get("X-Message")).toBe("Foo")
    expect(get.headers.get("X-Method")).toBe("GET")
    expect(await get.text()).toBe("/page")

    const head = await app.request("/page", { method: "HEAD" })
    expect(head.status).toBe(200)
    expect(head.headers.get("X-Message")).toBe("Foo")
    expect(head.headers.get("X-Method")).toBe("HEAD")
    expect(head.body).toBeNull()

    const opt = await app.request("/opt", { method: "OPTIONS" })
    expect(opt.status).toBe(200)
    expect(await opt.text()).toBe("OK")

    const post = await app.request("/page", { method: "POST" })
    expect(post.status).toBe(405)
    expect(post.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
  })
})
