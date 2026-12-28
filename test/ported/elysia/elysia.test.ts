/**
 * Ported compatibility tests from Elysia (https://github.com/elysiajs/elysia).
 *
 * Upstream revision: tag 1.4.34, commit 80f63b9ec0d32f5ba85b2ec15c840347073e2dcd.
 * Original tests copyright (c) 2022 saltyAom, licensed under the MIT License.
 * The full upstream license is preserved unchanged at
 * test/ported/licenses/ELYSIA.LICENSE.
 *
 * These tests are adapted to Mushiki's public API: `createApp()`,
 * `app.request()`, standard Web `Request`/`Response`, and `Context`.
 * Elysia-only schema/plugin/status helpers and auto-serializing return values
 * were replaced by their equivalent Mushiki/Web API behavior. See
 * test/ported/elysia/PROVENANCE.md for the upstream files and adaptations.
 */
import { describe, expect, test } from "bun:test"
import { createApp, type App, type Middleware } from "../../../index.ts"
import { body } from "../../../middleware/body.ts"
import { cookie, setCookie } from "../../../middleware/cookie.ts"

describe("ported Elysia routing", () => {
  // Adapted from upstream test/path/path.test.ts ("handle root",
  // "handle multiple level", "handle route which start with same letter")
  // and test/core/elysia.test.ts ("preserve correct index order of routes
  // if duplicated").
  test("routes static paths, same-prefix paths, and duplicate registrations", async () => {
    const app = createApp()
      .get("/", () => new Response("Hi"))
      .get("/this/is/my/deep/nested/root", () => new Response("Ok"))
      .get("/aa", () => new Response("route 1"))
      .get("/ab", () => new Response("route 2"))
      .get("/dup", () => new Response("first"))
      .get("/dup", () => new Response("second"))

    expect(await (await app.request("/")).text()).toBe("Hi")
    expect(await (await app.request("/this/is/my/deep/nested/root")).text()).toBe(
      "Ok",
    )
    expect(await (await app.request("/ab")).text()).toBe("route 2")
    expect(await (await app.request("/dup")).text()).toBe("second")
  })

  // Adapted from upstream test/path/path.test.ts ("return response",
  // "return json").
  test("returns Response status, body, headers, and JSON content type", async () => {
    const app = createApp()
      .get(
        "/response",
        () =>
          new Response("Shuba Shuba", {
            headers: { duck: "shuba duck" },
            status: 418,
          }),
      )
      .get("/json", () => Response.json({ name: "takodachi" }))

    const response = await app.request("/response")
    expect(await response.text()).toBe("Shuba Shuba")
    expect(response.status).toBe(418)
    expect(response.headers.get("duck")).toBe("shuba duck")

    const json = await app.request("/json")
    expect(await json.json()).toEqual({ name: "takodachi" })
    expect(json.headers.get("content-type")).toContain("application/json")
  })

  // Adapted from upstream test/path/path.test.ts ("parse single param",
  // "parse multiple params") and test/core/elysia.test.ts ("decode URI of
  // path parameter").
  test("parses single/multiple named params and percent-decodes them", async () => {
    const app = createApp()
      .get("/id/:id", ({ params }) => new Response(params.id))
      .get("/id/:id/:name", ({ params }) => new Response(`${params.id}/${params.name}`))
      .get("/decode/:id", ({ params }) => Response.json(params))

    expect(await (await app.request("/id/123")).text()).toBe("123")
    expect(await (await app.request("/id/fubuki/Elysia")).text()).toBe(
      "fubuki/Elysia",
    )
    expect(await (await app.request("/decode/hello%20world")).json()).toEqual({
      id: "hello world",
    })
  })

  // Adapted from upstream test/path/path.test.ts ("accept wildcard",
  // "handle *") and test/core/elysia.test.ts ("handle dynamic all method").
  test("matches wildcard and all-method wildcard routes", async () => {
    const app = createApp()
      .get("/wildcard/*", () => new Response("Wildcard"))
      .all("/all/*", () => new Response("ALL"))
      .get("/*", ({ req }) => new Response(new URL(req.url).pathname))

    expect(await (await app.request("/wildcard/okayu")).text()).toBe("Wildcard")
    expect(await (await app.request("/all/world")).text()).toBe("ALL")
    expect(
      await (await app.request("/all/world", { method: "POST" })).text(),
    ).toBe("ALL")
    expect(await (await app.request("/")).text()).toBe("/")
  })
})

describe("ported Elysia request parsing", () => {
  // Adapted from upstream test/path/path.test.ts ("parse a querystring",
  // "parse multiple querystrings", "parse a querystring with a space",
  // "decode uri").
  test("parses query strings, repeated keys, and encoded values", async () => {
    const app = createApp()
      .get("/single", ({ req }) => {
        const query = new URL(req.url).searchParams
        return new Response(query.get("id"))
      })
      .get("/multi", ({ req }) => {
        const query = new URL(req.url).searchParams
        return new Response(`${query.get("last")} ${query.get("first")}`)
      })
      .get("/all", ({ req }) => {
        const query = new URL(req.url).searchParams
        return Response.json({
          b: query.getAll("b"),
          c: query.get("c"),
          name: query.get("name"),
        })
      })
      .get("/space", ({ req }) => {
        const query = new URL(req.url).searchParams
        return new Response(query.get("id"))
      })

    expect(await (await app.request("/single?id=123")).text()).toBe("123")
    expect(
      await (await app.request("/multi?first=Fubuki&last=Shirakami")).text(),
    ).toBe("Shirakami Fubuki")
    expect(
      await (await app.request("/all?name=a%20b&c=d%20e&b=two&b=three")).json(),
    ).toEqual({ b: ["two", "three"], c: "d e", name: "a b" })
    expect(await (await app.request("/space?id=test+123%2B")).text()).toBe(
      "test 123+",
    )
  })

  // Adapted from upstream test/path/path.test.ts ("parse headers") and
  // test/core/handle-error.test.ts ("parse headers").
  test("reads request headers", async () => {
    const app = createApp().post("/", ({ req }) => {
      const headers: Record<string, string> = {}
      req.headers.forEach((value, key) => {
        headers[key] = value
      })
      return Response.json({
        headers,
        poweredBy: req.headers.get("x-powered-by"),
      })
    })

    const response = await app.request("/", {
      headers: {
        "X-Test": "Nagi",
        "x-powered-by": "Elysia",
      },
      method: "POST",
    })

    expect(await response.json()).toEqual({
      headers: { "x-powered-by": "Elysia", "x-test": "Nagi" },
      poweredBy: "Elysia",
    })
  })

  // Adapted from upstream test/path/path.test.ts ("handle body",
  // "parse JSON body").
  test("parses JSON and plain-text bodies via body() middleware", async () => {
    const app = createApp<{ body?: unknown }>()
      .use(body())
      .post("/json", ({ state }) => Response.json(state.body))
      .post("/text", ({ state }) => new Response(String(state.body)))

    const jsonResponse = await app.request("/json", {
      body: JSON.stringify({ name: "Okayu" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    expect(await jsonResponse.json()).toEqual({ name: "Okayu" })

    const textResponse = await app.request("/text", {
      body: "Botan",
      headers: { "content-type": "text/plain" },
      method: "POST",
    })
    expect(await textResponse.text()).toBe("Botan")
  })

  // Adapted from upstream test/lifecycle/error.test.ts ("handle parse
  // error"); Elysia's ParseError hook is replaced by Mushiki body()'s 400.
  test("rejects invalid JSON bodies with 400", async () => {
    const app = createApp<{ body?: unknown }>()
      .use(body())
      .post("/", ({ state }) => Response.json(state.body ?? null))

    const response = await app.request("/", {
      body: "A",
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(400)
  })
})

describe("ported Elysia lifecycle and middleware", () => {
  // Adapted from upstream test/lifecycle/request.test.ts ("request in
  // order"), test/lifecycle/transform.test.ts ("transform in order"), and
  // test/lifecycle/derive.test.ts ("derive in order").
  test("runs middleware in registration order and composes around the handler", async () => {
    const order: string[] = []

    const outer: Middleware = async (ctx, next) => {
      order.push("A:before")
      const response = await next(ctx)
      order.push("A:after")
      return response
    }
    const inner: Middleware = async (ctx, next) => {
      order.push("B:before")
      const response = await next(ctx)
      order.push("B:after")
      return response
    }

    const app = createApp()
      .use(outer)
      .use(inner)
      .get("/", () => {
        order.push("handler")
        return new Response("ok")
      })

    const response = await app.request("/")
    expect(await response.text()).toBe("ok")
    expect(order).toEqual([
      "A:before",
      "B:before",
      "handler",
      "B:after",
      "A:after",
    ])
  })

  // Adapted from upstream test/lifecycle/request.test.ts ("early return").
  test("short-circuits in middleware before the handler runs", async () => {
    let handlerRan = false

    const app = createApp()
      .use((ctx, next) => {
        if (ctx.req.headers.get("authorization") !== "Bearer valid") {
          return new Response("Unauthorized", { status: 401 })
        }
        return next(ctx)
      })
      .get("/", () => {
        handlerRan = true
        return new Response("ok")
      })

    const denied = await app.request("/")
    expect(denied.status).toBe(401)
    expect(await denied.text()).toBe("Unauthorized")
    expect(handlerRan).toBe(false)

    const allowed = await app.request("/", {
      headers: { authorization: "Bearer valid" },
    })
    expect(allowed.status).toBe(200)
    expect(await allowed.text()).toBe("ok")
    expect(handlerRan).toBe(true)
  })

  // Adapted from upstream test/lifecycle/request.test.ts ("handle async")
  // and test/response/headers.test.ts ("add headers from hook",
  // "add headers to Response").
  test("async middleware can transform response headers", async () => {
    const app = createApp()
      .use(async (ctx, next) => {
        await new Promise((resolve) => setTimeout(resolve, 1))
        const response = await next(ctx)
        response.headers.set("x-powered-by", "Elysia")
        return response
      })
      .get("/", () => new Response("Hi"))

    const response = await app.request("/")
    expect(await response.text()).toBe("Hi")
    expect(response.headers.get("x-powered-by")).toBe("Elysia")
  })

  // Adapted from upstream test/lifecycle/derive.test.ts ("work",
  // "derive in order", "derive with static analysis").
  test("derives per-request state for handlers", async () => {
    const seen: string[] = []

    const app = createApp<{ trace?: string[]; user?: string }>()
      .use(async (ctx, next) => {
        seen.push("A")
        ctx.state.user = ctx.req.headers.get("x-user") ?? "anon"
        return next(ctx)
      })
      .use((ctx, next) => {
        seen.push("B")
        ctx.state.trace = [...(ctx.state.trace ?? []), "B"]
        return next(ctx)
      })
      .get("/", ({ state }) =>
        Response.json({ trace: state.trace, user: state.user }),
      )

    const response = await app.request("/", {
      headers: { "x-user": "Elysia" },
    })
    expect(await response.json()).toEqual({ trace: ["B"], user: "Elysia" })
    expect(seen).toEqual(["A", "B"])
  })

  // Adapted from upstream test/path/guard.test.ts ("validate headers") and
  // test/lifecycle/before-handle.test.ts (authorization before handler).
  test("route-level middleware guards requests and enriches state", async () => {
    const withUser: Middleware<{ user: string }> = (ctx, next) => {
      const user = ctx.req.headers.get("x-user")
      if (!user) return new Response("Unauthorized", { status: 401 })
      ctx.state.user = user
      return next(ctx)
    }

    const app = createApp().get("/me", withUser, ({ state }) =>
      Response.json({ user: state.user }),
    )

    const denied = await app.request("/me")
    expect(denied.status).toBe(401)
    expect(await denied.text()).toBe("Unauthorized")

    const allowed = await app.request("/me", {
      headers: { "x-user": "Fubuki" },
    })
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toEqual({ user: "Fubuki" })
  })

  // Adapted from upstream test/lifecycle/transform.test.ts ("group
  // transform", "global false") and test/lifecycle/derive.test.ts
  // ("as local").
  test("path-scoped middleware only applies under its prefix", async () => {
    const hits: string[] = []

    const app = createApp()
      .use("/scoped", (ctx, next) => {
        hits.push("scoped")
        return next(ctx)
      })
      .get("/scoped/id/:id", ({ params }) => new Response(params.id))
      .get("/id/:id", ({ params }) => new Response(params.id))

    const base = await app.request("/id/1")
    const scoped = await app.request("/scoped/id/1")
    expect(await base.text()).toBe("1")
    expect(await scoped.text()).toBe("1")
    expect(hits).toEqual(["scoped"])
  })

  // Adapted from upstream test/path/path.test.ts ("handle plugin").
  test("plugin registers routes and middleware", async () => {
    const plugin = (app: App) => {
      app.get("/korone", () => new Response("Yubi Yubi!"))
      app.use("/api", async (ctx, next) => {
        const response = await next(ctx)
        response.headers.set("x-plugin", "1")
        return response
      })
    }

    const app = createApp()
      .plugin(plugin)
      .get("/api/outer", () => new Response("outer"))

    const korone = await app.request("/korone")
    expect(await korone.text()).toBe("Yubi Yubi!")

    const outer = await app.request("/api/outer")
    expect(await outer.text()).toBe("outer")
    expect(outer.headers.get("x-plugin")).toBe("1")
  })
})

describe("ported Elysia status, redirects, and headers", () => {
  // Adapted from upstream test/core/status.test.ts ("work", "ignore response
  // body of 204") using Web Response instead of Elysia's status() helper.
  test("returns custom status codes", async () => {
    const app = createApp()
      .get("/created", () => new Response("Created", { status: 201 }))
      .get("/no-content", () => new Response(null, { status: 204 }))
      .get("/teapot", () => new Response("I am a teapot", { status: 418 }))

    const created = await app.request("/created")
    expect(created.status).toBe(201)
    expect(await created.text()).toBe("Created")

    const noContent = await app.request("/no-content")
    expect(noContent.status).toBe(204)
    expect(await noContent.text()).toBe("")

    const teapot = await app.request("/teapot")
    expect(teapot.status).toBe(418)
  })

  // Adapted from upstream test/core/redirect.test.ts and
  // test/response/redirect.test.ts ("handle redirect", "handle redirect
  // status", "add set.headers to redirect", "set multiple cookie on
  // redirect").
  test("redirects with default/explicit status and decorates headers/cookies", async () => {
    const decorate: Middleware = async (ctx, next) => {
      const response = await next(ctx)
      response.headers.set("alias", "Abyssal Hunter")
      return response
    }

    const app = createApp()
      .use(decorate)
      .get(
        "/default",
        () =>
          new Response(null, {
            headers: { location: "/hello" },
            status: 302,
          }),
      )
      .get(
        "/explicit",
        () =>
          new Response(null, {
            headers: { location: "/skadi" },
            status: 301,
          }),
      )
      .get("/cookies", () => {
        const response = new Response(null, {
          headers: { location: "/skadi" },
          status: 303,
        })
        setCookie(response, "name", "a", { path: "/" })
        setCookie(response, "name2", "b", { path: "/" })
        return response
      })

    const def = await app.request("/default")
    expect(def.status).toBe(302)
    expect(def.headers.get("location")).toBe("/hello")
    expect(def.headers.get("alias")).toBe("Abyssal Hunter")

    const explicit = await app.request("/explicit")
    expect(explicit.status).toBe(301)
    expect(explicit.headers.get("location")).toBe("/skadi")

    const cookies = await app.request("/cookies")
    expect(cookies.status).toBe(303)
    expect(cookies.headers.get("location")).toBe("/skadi")
    expect(cookies.headers.getSetCookie()).toEqual([
      "name=a; Path=/",
      "name2=b; Path=/",
    ])
  })

  // Adapted from upstream test/core/elysia.test.ts ("has no side-effect").
  test("response headers set on one route do not leak to another", async () => {
    const mark: Middleware = async (ctx, next) => {
      const response = await next(ctx)
      response.headers.set("x-server", "Elysia")
      return response
    }

    const app = createApp()
      .get("/1", mark, () => new Response("hi"))
      .get("/2", () => new Response("hi"))

    const first = await app.request("/1")
    const second = await app.request("/2")

    expect(first.headers.get("x-server")).toBe("Elysia")
    expect(second.headers.get("x-server")).toBeNull()
  })
})

describe("ported Elysia error handling", () => {
  // Adapted from upstream test/core/handle-error.test.ts ("use custom
  // error", "transform any to error") and test/lifecycle/error.test.ts
  // ("custom 500", "handle error in Transform").
  test("onError handles thrown errors from handlers and middleware", async () => {
    const order: string[] = []

    const app = createApp()
      .onError(async (error) => {
        await new Promise((resolve) => setTimeout(resolve, 1))
        const message = error instanceof Error ? error.message : String(error)
        return new Response(`handled: ${message}`, { status: 418 })
      })
      .get("/handler", () => {
        throw new Error("from handler")
      })
      .get(
        "/middleware",
        () => {
          order.push("middleware")
          throw new Error("from middleware")
        },
        () => {
          order.push("handler")
          return new Response("unreachable")
        },
      )

    const handlerResponse = await app.request("/handler")
    expect(handlerResponse.status).toBe(418)
    expect(await handlerResponse.text()).toBe("handled: from handler")

    const middlewareResponse = await app.request("/middleware")
    expect(middlewareResponse.status).toBe(418)
    expect(await middlewareResponse.text()).toBe("handled: from middleware")
    expect(order).toEqual(["middleware"])
  })

  // Adapted from upstream test/core/handle-error.test.ts ("handle generic
  // error when thrown in handler"); Mushiki's default 500 is JSON.
  test("default error handler returns 500 JSON", async () => {
    const originalError = console.error
    console.error = () => {}
    try {
      const app = createApp().get("/", () => {
        throw new Error("a")
      })

      const response = await app.request("/")
      expect(response.status).toBe(500)
      expect(response.headers.get("content-type")).toContain("application/json")
      const body = (await response.json()) as { error: { code: string; message: string } }
      expect(body.error.code).toBe("internal_error")
      expect(body.error.message).toBe(
        process.env.NODE_ENV === "production" ? "Internal server error" : "a",
      )
    } finally {
      console.error = originalError
    }
  })

  // Adapted from upstream test/core/handle-error.test.ts ("use custom
  // error", "inject headers to error") and test/path/path.test.ts
  // ("custom error").
  test("custom notFound handles unmatched paths (405 for method mismatch) and runs global middleware", async () => {
    const app = createApp()
      .use(async (ctx, next) => {
        const response = await next(ctx)
        response.headers.set("x-fallback", "1")
        return response
      })
      .get("/only-get", () => new Response("get"))
      .notFound(
        (req) =>
          new Response(`Not Stonk :( ${new URL(req.url).pathname}`, {
            status: 404,
          }),
      )

    const missing = await app.request("/wildcard/okayu")
    expect(missing.status).toBe(404)
    expect(await missing.text()).toBe("Not Stonk :( /wildcard/okayu")
    expect(missing.headers.get("x-fallback")).toBe("1")

    const wrongMethod = await app.request("/only-get", { method: "POST" })
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
    expect(await wrongMethod.text()).toBe("Method Not Allowed")
    expect(wrongMethod.headers.get("x-fallback")).toBe("1")
  })
})

describe("ported Elysia streaming, cookies, HEAD/OPTIONS", () => {
  // Adapted from upstream test/response/stream.test.ts ("handle stream").
  test("streams response chunks in order", async () => {
    const encoder = new TextEncoder()

    async function* chunks() {
      yield "a"
      await Bun.sleep(1)
      yield "b"
      yield "c"
    }

    const app = createApp().get("/", () => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          for await (const chunk of chunks()) {
            controller.enqueue(encoder.encode(chunk))
          }
          controller.close()
        },
      })
      return new Response(stream)
    })

    const response = await app.request("/")
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const seen: string[] = []
    let body = ""

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const text = decoder.decode(value)
      seen.push(text)
      body += text
    }

    expect(seen).toEqual(["a", "b", "c"])
    expect(body).toBe("abc")
  })

  // Adapted from upstream test/cookie/response.test.ts ("set cookie",
  // "set multiple cookie", "remove cookie") and test/cookie/implicit.test.ts
  // ("create cookie set function", "add cookie attribute").
  test("sets one and multiple cookies with attributes", async () => {
    const app = createApp()
      .get("/create", () =>
        setCookie(new Response(null), "name", "Himari", { path: "/" }),
      )
      .get("/multiple", () => {
        const response = new Response("ok")
        setCookie(response, "name", "Himari", { path: "/" })
        setCookie(response, "president", "Rio", { path: "/" })
        return response
      })
      .get("/attrs", () =>
        setCookie(new Response(null), "session", "abc", {
          httpOnly: true,
          maxAge: 3600,
          path: "/",
          sameSite: "lax",
          secure: true,
        }),
      )
      .get("/remove", () =>
        setCookie(new Response(null), "name", "", {
          expires: new Date(0),
          maxAge: 0,
          path: "/",
        }),
      )

    const create = await app.request("/create")
    expect(create.headers.getSetCookie()).toEqual(["name=Himari; Path=/"])

    const multiple = await app.request("/multiple")
    expect(multiple.headers.getSetCookie()).toEqual([
      "name=Himari; Path=/",
      "president=Rio; Path=/",
    ])

    const attrs = await app.request("/attrs")
    const attrCookie = attrs.headers.getSetCookie()[0]!
    expect(attrCookie).toContain("session=abc")
    expect(attrCookie).toContain("Path=/")
    expect(attrCookie).toContain("HttpOnly")
    expect(attrCookie).toContain("Secure")
    expect(attrCookie).toContain("SameSite=Lax")
    expect(attrCookie).toContain("Max-Age=3600")

    const remove = await app.request("/remove")
    const removeCookie = remove.headers.getSetCookie()[0]!
    expect(removeCookie).toContain("name=;")
    expect(removeCookie).toContain("Max-Age=0")
    expect(removeCookie).toContain("Path=/")
    expect(removeCookie).toContain(`Expires=${new Date(0).toUTCString()}`)
  })

  // Adapted from upstream test/cookie/response.test.ts cookie parsing
  // behavior using Mushiki's cookie() middleware and Web Cookie headers.
  test("parses incoming cookies into state", async () => {
    const app = createApp<{ cookies?: Record<string, string> }>()
      .use(cookie())
      .get("/", ({ state }) => Response.json(state.cookies ?? {}))

    const simple = await app.request("/", {
      headers: { cookie: "session=abc123; theme=dark" },
    })
    expect(await simple.json()).toEqual({ session: "abc123", theme: "dark" })

    const encoded = await app.request("/", {
      headers: { cookie: "name=a%20b" },
    })
    expect(await encoded.json()).toEqual({ name: "a b" })
  })

  // Adapted from upstream test/core/elysia.test.ts ("automatically handle
  // HEAD request for GET static path", "automatically handle HEAD request
  // for GET dynamic path") and test/path/path.test.ts ("handle * on
  // multiple methods").
  test("handles HEAD for GET routes and explicit/automatic OPTIONS", async () => {
    const headApp = createApp()
      .get("/", () => new Response("hello world"))
      .get("/:id", () => new Response("hello world"))

    for (const path of ["/", "/1"]) {
      const head = await headApp.request(path, { method: "HEAD" })
      expect(head.status).toBe(200)
      expect(head.headers.get("content-length")).toBe("11")
      expect(await head.text()).toBe("")
    }

    const optionsApp = createApp()
      .get("/part", () => new Response("Part"))
      .options("/part", () => new Response("Hi"))
      .options("/*", () => new Response("Any"))

    expect(await (await optionsApp.request("/part")).text()).toBe("Part")
    const explicitOptions = await optionsApp.request("/part", {
      method: "OPTIONS",
    })
    expect(explicitOptions.status).toBe(200)
    expect(await explicitOptions.text()).toBe("Hi")

    const wildcardOptions = await optionsApp.request("/other", {
      method: "OPTIONS",
    })
    expect(await wildcardOptions.text()).toBe("Any")

    const auto = createApp().get(
      "/auto",
      (ctx, next) =>
        ctx.req.method === "OPTIONS"
          ? new Response("preflight", { status: 204 })
          : next(ctx),
      () => new Response("Auto"),
    )
    expect(await (await auto.request("/auto")).text()).toBe("Auto")
    const autoOptions = await auto.request("/auto", { method: "OPTIONS" })
    expect(autoOptions.status).toBe(204)
    expect(await autoOptions.text()).toBe("preflight")
  })
})
