import { describe, expect, test } from "bun:test"
import { createApp, type AppOptions, type Middleware } from "../index.ts"
import { expectHeader, expectStatus, expectText, withServer } from "./helpers.ts"

const mark =
  (tag: string, hits: string[]): Middleware =>
  (ctx, next) => {
    hits.push(tag)
    return next(ctx)
  }

describe("trailing slash redirect mode", () => {
  test("strict and ignore modes keep their existing behavior", async () => {
    const strict = createApp().get("/x", () => new Response("x"))
    expectStatus(await strict.request("/x"), 200)
    expectStatus(await strict.request("/x/"), 404)

    const ignore = createApp({ trailingSlash: "ignore" }).get(
      "/x",
      () => new Response("x"),
    )
    expectStatus(await ignore.request("/x"), 200)
    const ignored = await ignore.request("/x/")
    expectStatus(ignored, 200)
    expectHeader(ignored, "location", null)
    await expectText(ignored, "x")

    const strictAlias = createApp({ strict: false }).get(
      "/x",
      () => new Response("x"),
    )
    expectStatus(await strictAlias.request("/x/"), 200)
  })

  test("validates redirect mode and keeps strict alias conflicts", () => {
    expect(() => createApp({ trailingSlash: "loose" as any })).toThrow(
      /trailingSlash must be "strict", "ignore", or "redirect"/,
    )
    expect(() =>
      createApp({ trailingSlash: "redirect", strict: true } as AppOptions),
    ).toThrow(/conflicting/)
    expect(() =>
      createApp({ trailingSlash: "redirect", strict: false } as AppOptions),
    ).toThrow(/conflicting/)
    expect(() => createApp({ trailingSlash: "redirect" })).not.toThrow()
  })

  test("redirects slash variants to the declared canonical path", async () => {
    const app = createApp({ trailingSlash: "redirect" })
      .get("/users", () => new Response("users"))
      .get("/trailing/", () => new Response("trailing"))
      .get("/", () => new Response("root"))

    expect(Object.keys(app.toBun().routes).sort()).toEqual([
      "/",
      "/trailing",
      "/trailing/",
      "/users",
      "/users/",
    ])

    const canonical = await app.request("/users")
    expectStatus(canonical, 200)
    await expectText(canonical, "users")

    const redirect = await app.request("/users/")
    expectStatus(redirect, 308)
    expectHeader(redirect, "location", "/users")
    await expectText(redirect, "")

    const canonicalSlash = await app.request("/trailing/")
    expectStatus(canonicalSlash, 200)
    await expectText(canonicalSlash, "trailing")

    const redirectToSlash = await app.request("/trailing")
    expectStatus(redirectToSlash, 308)
    expectHeader(redirectToSlash, "location", "/trailing/")

    const root = await app.request("/")
    expectStatus(root, 200)
    expectHeader(root, "location", null)
    await expectText(root, "root")
  })

  test("preserves query strings and methods across redirects", async () => {
    const app = createApp({ trailingSlash: "redirect" })
      .get("/search", () => new Response("search"))
      .get("/trailing/", () => new Response("trailing"))
      .on(
        ["POST", "PUT", "PATCH", "DELETE"],
        "/submit",
        ({ req }) => new Response(req.method),
      )

    const search = await app.request("/search/?a=1&b=two%20words")
    expectStatus(search, 308)
    expectHeader(search, "location", "/search?a=1&b=two%20words")

    const trailing = await app.request("/trailing?next=%2Fsearch%2F&x=1")
    expectStatus(trailing, 308)
    expectHeader(trailing, "location", "/trailing/?next=%2Fsearch%2F&x=1")

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const redirect = await app.request("/submit/", { method })
      expectStatus(redirect, 308)
      expectHeader(redirect, "location", "/submit")
      const canonical = await app.request("/submit", { method })
      expectStatus(canonical, 200)
      await expectText(canonical, method)
    }

    const notAllowed = await app.request("/search/", { method: "POST" })
    expectStatus(notAllowed, 405)
    expectHeader(notAllowed, "allow", "GET, HEAD, OPTIONS")
    const notAllowedCanonical = await app.request("/search", { method: "POST" })
    expectStatus(notAllowedCanonical, 405)
    expectHeader(notAllowedCanonical, "allow", "GET, HEAD, OPTIONS")
  })

  test("redirects dynamic and optional-param expansions to their concrete canonical path", async () => {
    const app = createApp({ trailingSlash: "redirect" })
      .get("/items/:id", ({ params }) => Response.json(params))
      .get("/opt/:id?", ({ params }) => Response.json(params))
      .get("/trailing/:id?/", ({ params }) => Response.json(params))
      .get("/multi/:x?/:y?", ({ params }) => Response.json(params))

    for (const [path, location] of [
      ["/items/42/", "/items/42"],
      ["/items/42/?q=1", "/items/42?q=1"],
      ["/opt/", "/opt"],
      ["/opt/7/", "/opt/7"],
      ["/opt/7/?q=1", "/opt/7?q=1"],
      ["/trailing", "/trailing/"],
      ["/trailing/9", "/trailing/9/"],
      ["/trailing/9?q=1", "/trailing/9/?q=1"],
      ["/multi/7/", "/multi/7"],
      ["/multi/7/9/", "/multi/7/9"],
    ] as const) {
      const res = await app.request(path)
      expectStatus(res, 308)
      expectHeader(res, "location", location)
    }

    expect(await (await app.request("/items/42")).json()).toEqual({ id: "42" })
    expect(await (await app.request("/opt")).json()).toEqual({})
    expect(await (await app.request("/opt/7")).json()).toEqual({ id: "7" })
    expect(await (await app.request("/trailing/")).json()).toEqual({})
    expect(await (await app.request("/trailing/9/")).json()).toEqual({ id: "9" })
    expect(await (await app.request("/multi/7")).json()).toEqual({ x: "7" })
    expect(await (await app.request("/multi/7/9")).json()).toEqual({
      x: "7",
      y: "9",
    })
  })

  test("applies flattened basePath, group, and mount prefixes", async () => {
    const hits: string[] = []
    const sub = createApp()
      .use("/items", mark("sub-scope", hits))
      .finalize((_ctx, response) => {
        response.headers.set("x-sub-finalized", "1")
      })
      .get("/", () => new Response("sub-root"))
      .get("/items", () => new Response("sub-items"))
    const app = createApp({ trailingSlash: "redirect", basePath: "/v1" })
    app.group("/api", (group) => {
      group.get("/users", () => new Response("users"))
    })
    app.mount("/sub", sub)
    app.mount("/raw", (req) => new Response(new URL(req.url).pathname))

    for (const [path, location] of [
      ["/v1/api/users/", "/v1/api/users"],
      ["/v1/sub/items/", "/v1/sub/items"],
      ["/v1/sub/", "/v1/sub"],
      ["/v1/raw/", "/v1/raw"],
    ] as const) {
      const res = await app.request(path)
      expectStatus(res, 308)
      expectHeader(res, "location", location)
    }
    expect(hits).toEqual(["sub-scope"])
    expectHeader(await app.request("/v1/sub/items/"), "x-sub-finalized", "1")

    await expectText(await app.request("/v1/api/users"), "users")
    await expectText(await app.request("/v1/sub"), "sub-root")
    await expectText(await app.request("/v1/sub/items"), "sub-items")

    const rawNested = await app.request("/v1/raw/thing/")
    expectStatus(rawNested, 200)
    expectHeader(rawNested, "location", null)
    await expectText(rawNested, "/thing/")
  })

  test("runs global, scoped, and route middleware and finalizers on redirects", async () => {
    const hits: string[] = []
    const app = createApp({ trailingSlash: "redirect" })
    app.use(mark("global", hits))
    app.use("/api", mark("scope", hits))
    app.finalize((_ctx, response) => {
      response.headers.set("x-finalized", "1")
    })
    app.get("/api/items", mark("route", hits), () => new Response("items"))

    const redirect = await app.request("/api/items/?q=1")
    expectStatus(redirect, 308)
    expectHeader(redirect, "location", "/api/items?q=1")
    expectHeader(redirect, "x-finalized", "1")
    expect(hits).toEqual(["global", "scope", "route"])

    hits.length = 0
    const canonical = await app.request("/api/items")
    expectStatus(canonical, 200)
    expectHeader(canonical, "x-finalized", "1")
    expect(hits).toEqual(["global", "scope", "route"])
  })

  test("keeps root and wildcard semantics unchanged", async () => {
    const app = createApp({ trailingSlash: "redirect" })
      .get("/", () => new Response("root"))
      .get("/files/*", ({ req }) => new Response(new URL(req.url).pathname))

    const rootQuery = await app.request("/?q=1")
    expectStatus(rootQuery, 200)
    expectHeader(rootQuery, "location", null)
    await expectText(rootQuery, "root")

    expectStatus(await app.request("/files"), 404)
    const slash = await app.request("/files/")
    expectStatus(slash, 200)
    await expectText(slash, "/files/")
    const nested = await app.request("/files/a/b/")
    expectStatus(nested, 200)
    expectHeader(nested, "location", null)
    await expectText(nested, "/files/a/b/")
  })

  test("preserves auto HEAD/OPTIONS/405 behavior", async () => {
    const app = createApp({ trailingSlash: "redirect" })
      .get("/users", () => new Response("users"))
      .options("/explicit", () => new Response("options"))

    const headRedirect = await app.request("/users/", { method: "HEAD" })
    expectStatus(headRedirect, 308)
    expectHeader(headRedirect, "location", "/users")
    await expectText(headRedirect, "")

    const headCanonical = await app.request("/users", { method: "HEAD" })
    expectStatus(headCanonical, 200)
    await expectText(headCanonical, "")

    expectStatus(await app.request("/users/", { method: "OPTIONS" }), 404)
    expectStatus(await app.request("/users", { method: "OPTIONS" }), 404)

    const explicitOptions = await app.request("/explicit/", { method: "OPTIONS" })
    expectStatus(explicitOptions, 308)
    expectHeader(explicitOptions, "location", "/explicit")
    const explicitCanonical = await app.request("/explicit", {
      method: "OPTIONS",
    })
    expectStatus(explicitCanonical, 200)
    await expectText(explicitCanonical, "options")

    const mismatch = await app.request("/users/", { method: "POST" })
    expectStatus(mismatch, 405)
    expectHeader(mismatch, "allow", "GET, HEAD, OPTIONS")
    const mismatchCanonical = await app.request("/users", { method: "DELETE" })
    expectStatus(mismatchCanonical, 405)
    expectHeader(mismatchCanonical, "allow", "GET, HEAD, OPTIONS")
  })

  test("matches real Bun.serve() for redirects, middleware, and auto behavior", async () => {
    const sub = createApp().get("/items", () => new Response("sub"))
    const app = createApp({ trailingSlash: "redirect", basePath: "/v1" })
    app.finalize((_ctx, response) => {
      response.headers.set("x-finalized", "1")
    })
    app.group("/api", (group) => {
      group.get("/users/:id?", () => new Response("user"))
      group.get("/items", () => new Response("items"))
    })
    app.mount("/sub", sub)
    app.on(["POST", "PUT"], "/submit", ({ req }) => new Response(req.method))
    app.get("/files/*", ({ req }) => new Response(new URL(req.url).pathname))

    const cases: {
      path: string
      init?: RequestInit
      status: number
      location?: string
      body?: string
      allow?: string
    }[] = [
      { path: "/v1/api/items", status: 200, body: "items" },
      { path: "/v1/api/items/", status: 308, location: "/v1/api/items", body: "" },
      {
        path: "/v1/api/items/?a=1&b=2",
        status: 308,
        location: "/v1/api/items?a=1&b=2",
        body: "",
      },
      {
        path: "/v1/api/users/42/?q=1",
        status: 308,
        location: "/v1/api/users/42?q=1",
        body: "",
      },
      {
        path: "/v1/sub/items/",
        status: 308,
        location: "/v1/sub/items",
        body: "",
      },
      { path: "/v1/sub/items", status: 200, body: "sub" },
      {
        path: "/v1/submit/",
        init: { method: "POST", body: "x", redirect: "manual" },
        status: 308,
        location: "/v1/submit",
        body: "",
      },
      {
        path: "/v1/submit/",
        init: { method: "PUT", body: "x", redirect: "manual" },
        status: 308,
        location: "/v1/submit",
        body: "",
      },
      { path: "/v1/files/a/b/", status: 200, body: "/v1/files/a/b/" },
      { path: "/v1/files", status: 404, body: "Not Found" },
      {
        path: "/v1/api/items/",
        init: { method: "HEAD", redirect: "manual" },
        status: 308,
        location: "/v1/api/items",
        body: "",
      },
      {
        path: "/v1/api/items/",
        init: { method: "POST", redirect: "manual" },
        status: 405,
        body: "Method Not Allowed",
        allow: "GET, HEAD, OPTIONS",
      },
      {
        path: "/v1/api/items/",
        init: { method: "OPTIONS", redirect: "manual" },
        status: 404,
        body: "Not Found",
      },
    ]

    await withServer(app, async (server) => {
      for (const c of cases) {
        const init: RequestInit = { redirect: "manual", ...c.init }
        const viaRequest = await app.request(c.path, init)
        const viaServer = await server.fetch(c.path, init)
        const [bodyA, bodyB] = await Promise.all([
          viaRequest.text(),
          viaServer.text(),
        ])
        expect(viaRequest.status).toBe(c.status)
        expect(viaServer.status).toBe(c.status)
        expect(bodyB).toBe(bodyA)
        if (c.body !== undefined) expect(bodyA).toBe(c.body)
        if (c.location !== undefined) {
          expect(viaRequest.headers.get("location")).toBe(c.location)
          expect(viaServer.headers.get("location")).toBe(c.location)
        }
        if (c.allow !== undefined) {
          expect(viaRequest.headers.get("allow")).toBe(c.allow)
          expect(viaServer.headers.get("allow")).toBe(c.allow)
        }
        expect(viaRequest.headers.get("x-finalized")).toBe("1")
        expect(viaServer.headers.get("x-finalized")).toBe("1")
      }
    })
  })
})

test("repeated toBun snapshots reuse cached route expansions and redirect metadata", async () => {
  const app = createApp({ trailingSlash: "redirect" })
    .get("/items/:id?", ({ params }) => new Response(params.id ?? "none"))
    .post("/items", () => new Response("created"))
  const first = app.toBun()
  const second = app.toBun()
  expect(Object.keys(first.routes).sort()).toEqual([
    "/items",
    "/items/",
    "/items/:id",
    "/items/:id/",
  ])
  expect(Object.keys(second.routes).sort()).toEqual(Object.keys(first.routes).sort())
  for (const path of ["/items", "/items/", "/items/:id", "/items/:id/"]) {
    expect(Object.keys(first.routes[path]!).sort()).toEqual(
      Object.keys(second.routes[path]!).sort(),
    )
  }
  expect(await (await app.request("/items/42/")).status).toBe(308)
  expect((await app.request("/items/42/")).headers.get("location")).toBe("/items/42")
  expect(await (await app.request("/items/42")).text()).toBe("42")
  const mismatch = await app.request("/items/42", { method: "DELETE" })
  expect(mismatch.status).toBe(405)
  expect(mismatch.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
})
