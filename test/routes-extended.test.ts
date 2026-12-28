import { describe, expect, test } from "bun:test"
import { createApp, defineRoutes, type App, type AppOptions, type DuplicateRouteDiagnostic, type Middleware } from "../index.ts"
import { helmet } from "../middleware/helmet.ts"
import {
  expectHeader,
  expectJson,
  expectStatus,
  expectText,
  withServer,
} from "./helpers.ts"

const jsonHandler =
  (label: string) =>
  ({ params }: { params: Record<string, string> }) =>
    Response.json({ label, params }, { headers: { "x-label": label } })

const mark =
  (tag: string, hits: string[]): Middleware =>
  (ctx, next) => {
    hits.push(tag)
    return next(ctx)
  }

async function expectParity<State extends object>(
  app: App<State>,
  cases: { path: string; init?: RequestInit; status: number; body?: string }[],
) {
  await withServer(app, async (server) => {
    for (const c of cases) {
      const inProcess = await app.request(c.path, c.init)
      const bodyA = await inProcess.text()
      const real = await server.fetch(c.path, c.init)
      const bodyB = await real.text()
      expect(inProcess.status).toBe(c.status)
      expect(real.status).toBe(c.status)
      expect(bodyA).toBe(bodyB)
      if (c.body !== undefined) expect(bodyA).toBe(c.body)
      for (const header of [
        "allow",
        "x-label",
        "x-group",
        "x-scope",
        "x-route-mw",
      ]) {
        expect(real.headers.get(header)).toBe(inProcess.headers.get(header))
      }
    }
  })
}

describe("route groups", () => {
  test("group flattens nested prefixes, scoped middleware, and route middleware", async () => {
    const hits: string[] = []
    const app = createApp()
    app.group("/api/", (group) => {
      group.use(mark("api", hits))
      group.get("/users", mark("route", hits), jsonHandler("users"))
      group.group("/admin//", (admin) => {
        admin.use(mark("admin", hits))
        admin.get("/stats", jsonHandler("stats"))
      })
    })
    app.get("/public", jsonHandler("public"))

    const routes = app.toBun().routes
    expect(Object.keys(routes).sort()).toEqual([
      "/api/admin/stats",
      "/api/users",
      "/public",
    ])

    const users = await app.request("/api/users")
    await expectJson(users, { label: "users", params: {} })
    expectHeader(users, "x-label", "users")
    expect(hits).toEqual(["api", "route"])

    hits.length = 0
    await expectJson(await app.request("/api/admin/stats"), {
      label: "stats",
      params: {},
    })
    expect(hits).toEqual(["api", "admin"])

    hits.length = 0
    await expectJson(await app.request("/public"), {
      label: "public",
      params: {},
    })
    expect(hits).toEqual([])
  })

  test("group middleware covers notFound and 405, and HEAD/OPTIONS inherit the chain", async () => {
    const hits: string[] = []
    const app = createApp()
    app.group("/api", (group) => {
      group.use(mark("auth", hits))
      group.get("/items", jsonHandler("items"))
    })
    app.notFound(() => new Response("missing", { status: 404 }))

    const missing = await app.request("/api/missing")
    expectStatus(missing, 404)
    await expectText(missing, "missing")
    expect(hits).toEqual(["auth"])

    hits.length = 0
    const notAllowed = await app.request("/api/items", { method: "POST" })
    expectStatus(notAllowed, 405)
    expectHeader(notAllowed, "allow", "GET, HEAD, OPTIONS")
    expect(hits).toEqual(["auth"])

    hits.length = 0
    const head = await app.request("/api/items", { method: "HEAD" })
    expectStatus(head, 200)
    expectHeader(head, "x-label", "items")
    await expectText(head, "")
    expect(hits).toEqual(["auth"])

    hits.length = 0
    const options = await app.request("/api/items", { method: "OPTIONS" })
    expectStatus(options, 404)
    expect(hits).toEqual(["auth"])
  })

  test("plugins registered inside a group inherit the active prefix", async () => {
    const app = createApp()
    app.group("/api", (group) => {
      group.plugin((pluginApp) => {
        pluginApp.get("/health", () => new Response("ok"))
      })
    })
    await expectText(await app.request("/api/health"), "ok")
    expectStatus(await app.request("/health"), 404)
  })

  test("group, plugin, and defineRoutes callbacks may return route fragments", async () => {
    const app = createApp()
      .get("/known", () => new Response("known"))
      .group("/api", (group) => {
        const list = group.get("/items", jsonHandler("items"))
        const item = group.get("/items/:id", jsonHandler("item"))
        return [list, item]
      })
      .plugin((pluginApp) => [
        pluginApp.get("/plugin-a", () => new Response("a")),
        pluginApp.post("/plugin-b", () => new Response("b")),
      ])
    await expectJson(await app.request("/api/items"), { label: "items", params: {} })
    await expectJson(await app.request("/api/items/42"), {
      label: "item",
      params: { id: "42" },
    })
    await expectText(await app.request("/plugin-a"), "a")
    await expectText(await app.request("/plugin-b", { method: "POST" }), "b")

    const defined = defineRoutes("/v1/api", (route) => {
      return [
        route.get("/items", jsonHandler("items")),
        route.get("/items/:id", jsonHandler("item")),
      ]
    })
    expect(Object.keys(defined.toBun().routes).sort()).toEqual([
      "/v1/api/items",
      "/v1/api/items/:id",
    ])
    await expectJson(await defined.request("/v1/api/items"), {
      label: "items",
      params: {},
    })

    expect(() => defineRoutes("api", () => {})).toThrow(TypeError)
    expect(() => defineRoutes("/api", null as any)).toThrow(/callback must be a function/)
    expect(() =>
      defineRoutes("/api", (async () => {}) as unknown as (route: any) => void),
    ).toThrow(/synchronous/)
  })

  test("route methods accept more than three route-level middleware in order", async () => {
    const hits: string[] = []
    const app = createApp().get(
      "/six",
      mark("1", hits),
      mark("2", hits),
      mark("3", hits),
      mark("4", hits),
      mark("5", hits),
      mark("6", hits),
      () => new Response("ok"),
    )
    await expectText(await app.request("/six"), "ok")
    expect(hits).toEqual(["1", "2", "3", "4", "5", "6"])
  })

  test("group validates prefixes and synchronous callbacks", () => {
    expect(() => createApp().group("api", () => {})).toThrow(TypeError)
    expect(() =>
      createApp().group("/api", (async () => {}) as unknown as (group: any) => void),
    ).toThrow(/synchronous/)
    const app = createApp()
    expect(() =>
      app.group("/api", () => {
        throw new Error("boom")
      }),
    ).toThrow("boom")
    app.get("/after", () => new Response("after"))
    expect(app.toBun().routes["/after"]).toBeDefined()
  })
})

describe("basePath", () => {
  test("prefixes subsequent routes and scopes, and normalizes prefix forms", async () => {
    const hits: string[] = []
    const app = createApp().basePath("//v1//")
    app.use("/api", mark("api", hits))
    app.get("/users", jsonHandler("users"))
    app.get("/", jsonHandler("root"))
    app.basePath("/")
    app.get("/raw", jsonHandler("raw"))

    expect(Object.keys(app.toBun().routes).sort()).toEqual([
      "/raw",
      "/v1",
      "/v1/users",
    ])
    await expectJson(await app.request("/v1/users"), {
      label: "users",
      params: {},
    })
    await expectJson(await app.request("/v1"), { label: "root", params: {} })
    expect(hits).toEqual([])
    await expectJson(await app.request("/raw"), { label: "raw", params: {} })
  })

  test("basePath applies to group and mount prefixes and works from createApp options", async () => {
    const sub = createApp().get("/ping", () => new Response("pong"))
    const app = createApp({ basePath: "/v1" })
    app.group("/api", (group) => {
      group.get("/items", () => new Response("items"))
    })
    app.mount("/sub", sub)
    await expectText(await app.request("/v1/api/items"), "items")
    await expectText(await app.request("/v1/sub/ping"), "pong")
    expectStatus(await app.request("/api/items"), 404)
  })

  test("basePath and group prefixes apply to path-scoped WebSocket routes", () => {
    const app = createApp({ basePath: "/v1" })
    app.group("/api", (group) => {
      group.wsRoute("/rooms/:room", { message() {} })
    })
    app.ws("/feed", { message() {} })
    expect(Object.keys(app.toBun().routes).sort()).toEqual([
      "/v1/api/rooms/:room",
      "/v1/feed",
    ])
  })
})

describe("mount and route sub-apps", () => {
  test("mount flattens routes, scoped middleware, route middleware, and finalizers", async () => {
    const hits: string[] = []
    const sub = createApp()
    sub.use(mark("sub", hits))
    sub.use("/admin", mark("admin", hits))
    sub.get("/users", mark("route", hits), jsonHandler("users"))
    sub.group("/admin", (group) => {
      group.get("/stats", jsonHandler("stats"))
    })
    sub.finalize((_ctx, response) => {
      response.headers.set("x-sub-final", "1")
      return response
    })

    const app = createApp()
    app.use(mark("parent", hits))
    app.route("/api", sub)
    app.get("/outside", jsonHandler("outside"))

    expect(Object.keys(app.toBun().routes).sort()).toEqual([
      "/api/admin/stats",
      "/api/users",
      "/outside",
    ])

    const users = await app.request("/api/users")
    await expectJson(users, { label: "users", params: {} })
    expectHeader(users, "x-sub-final", "1")
    expect(hits).toEqual(["parent", "sub", "route"])

    hits.length = 0
    const stats = await app.request("/api/admin/stats")
    await expectJson(stats, { label: "stats", params: {} })
    expectHeader(stats, "x-sub-final", "1")
    expect(hits).toEqual(["parent", "sub", "admin"])

    hits.length = 0
    const outside = await app.request("/outside")
    await expectJson(outside, { label: "outside", params: {} })
    expectHeader(outside, "x-sub-final", null)
    expect(hits).toEqual(["parent"])
  })

  test("mounted routes participate in parent 405/HEAD/OPTIONS and scoped fallback middleware", async () => {
    const hits: string[] = []
    const sub = createApp().use(mark("sub", hits)).get("/items", jsonHandler("items"))
    const app = createApp().mount("/api/", sub)

    const mismatch = await app.request("/api/items", { method: "DELETE" })
    expectStatus(mismatch, 405)
    expectHeader(mismatch, "allow", "GET, HEAD, OPTIONS")
    expect(hits).toEqual(["sub"])

    hits.length = 0
    const head = await app.request("/api/items", { method: "HEAD" })
    expectStatus(head, 200)
    await expectText(head, "")
    expect(hits).toEqual(["sub"])

    hits.length = 0
    const missing = await app.request("/api/missing")
    expectStatus(missing, 404)
    expect(hits).toEqual(["sub"])
    expectStatus(await app.request("/missing"), 404)
    expect(hits).toEqual(["sub"])
  })

  test("mount re-scopes sub-app middleware finalizers under the mount prefix", async () => {
    const sub = createApp()
    sub.use("/admin", helmet())
    sub.get("/admin/boom", () => {
      throw new Error("boom")
    })
    sub.get("/ok", () => new Response("ok"))
    const app = createApp().mount("/api", sub)
    app.onError(() => new Response("error", { status: 500 }))
    const original = console.error
    console.error = () => {}
    try {
      const boom = await app.request("/api/admin/boom")
      expectStatus(boom, 500)
      expectHeader(boom, "x-content-type-options", "nosniff")
      const ok = await app.request("/api/ok")
      expectHeader(ok, "x-content-type-options", null)
    } finally {
      console.error = original
    }
  })

  test("mount preserves sub-app basePath/group and validates target", () => {
    const sub = createApp().basePath("/v2")
    sub.group("/admin", (group) => {
      group.get("/x", () => new Response("x"))
    })
    const app = createApp().route("/api", sub)
    expect(app.toBun().routes["/api/v2/admin/x"]).toBeDefined()
    expect(() => createApp().mount("/self", createApp())).not.toThrow()
    const self = createApp()
    expect(() => self.mount("/self", self)).toThrow(/itself/)
    expect(() => (createApp() as any).mount("/bad", {})).toThrow(TypeError)
  })
})

describe("optional route parameters", () => {
  test(":id? expands to both with and without the segment with correct params", async () => {
    const app = createApp().get("/users/:id?", jsonHandler("user"))
    expect(Object.keys(app.toBun().routes).sort()).toEqual([
      "/users",
      "/users/:id",
    ])
    await expectJson(await app.request("/users"), {
      label: "user",
      params: {},
    })
    await expectJson(await app.request("/users/42"), {
      label: "user",
      params: { id: "42" },
    })
    expectStatus(await app.request("/users/42/extra"), 404)
  })

  test("optional segments work in the middle and multiple optionals prefer earlier params", async () => {
    const app = createApp()
      .get("/a/:x?/b", jsonHandler("middle"))
      .get("/multi/:x?/:y?", jsonHandler("multi"))

    await expectJson(await app.request("/a/b"), {
      label: "middle",
      params: {},
    })
    await expectJson(await app.request("/a/one/b"), {
      label: "middle",
      params: { x: "one" },
    })
    await expectJson(await app.request("/multi/42"), {
      label: "multi",
      params: { x: "42" },
    })
    await expectJson(await app.request("/multi/1/2"), {
      label: "multi",
      params: { x: "1", y: "2" },
    })
  })

  test("optional routes support 405/HEAD/OPTIONS and group/mount prefixes", async () => {
    const app = createApp()
    app.group("/api", (group) => {
      group.get("/users/:id?", jsonHandler("user"))
    })

    expect(Object.keys(app.toBun().routes).sort()).toEqual([
      "/api/users",
      "/api/users/:id",
    ])
    const mismatch = await app.request("/api/users", { method: "POST" })
    expectStatus(mismatch, 405)
    expectHeader(mismatch, "allow", "GET, HEAD, OPTIONS")
    const mismatchParam = await app.request("/api/users/9", {
      method: "DELETE",
    })
    expectStatus(mismatchParam, 405)
    expectHeader(mismatchParam, "allow", "GET, HEAD, OPTIONS")

    const head = await app.request("/api/users/9", { method: "HEAD" })
    expectStatus(head, 200)
    await expectText(head, "")

    const options = await app.request("/api/users/9", { method: "OPTIONS" })
    expectStatus(options, 404)
  })

  test("optional expansion limit and invalid syntax throw clear TypeErrors", () => {
    const app = createApp()
    expect(() => app.get("/a/:b?/:c?/:d?/:e?", () => new Response())).not.toThrow()
    expect(() => app.get("/a/:b?/:c?/:d?/:e?/:f?", () => new Response())).toThrow(
      /at most 4 optional/,
    )
    expect(() => app.get("/x/:?", () => new Response())).toThrow(/optional/)
    expect(() => app.get("/x/:id??", () => new Response())).toThrow(/optional/)
  })

  test("regex parameters are rejected at registration with a clear error", () => {
    const app = createApp()
    expect(() =>
      app.get("/users/:id{[0-9]+}", () => new Response()),
    ).toThrow(/regex route parameters are not supported/)
  })
})

describe("trailing slash modes", () => {
  test("strict remains the default and keeps slash variants distinct", async () => {
    const app = createApp().get("/x", () => new Response("x"))
    expectStatus(await app.request("/x"), 200)
    expectStatus(await app.request("/x/"), 404)
  })

  test("ignore matches both slash forms for static and dynamic routes", async () => {
    const app = createApp({ trailingSlash: "ignore", duplicateRoutes: "ignore" })
      .get("/users", jsonHandler("users"))
      .get("/users/:id", jsonHandler("user"))
      .get("/users/:id?", jsonHandler("optional"))

    for (const [path, body] of [
      ["/users", { label: "optional", params: {} }],
      ["/users/", { label: "optional", params: {} }],
      ["/users/42", { label: "optional", params: { id: "42" } }],
      ["/users/42/", { label: "optional", params: { id: "42" } }],
    ] as const) {
      const res = await app.request(path)
      expectStatus(res, 200)
      await expectJson(res, body)
    }
  })

  test("ignore supports strict:false alias, state options, scopes, groups, and 405/HEAD", async () => {
    const hits: string[] = []
    const stateOptions: AppOptions<{ count: number }> = { trailingSlash: "ignore" }
    const app = createApp<{ count: number }>({ count: 1 }, stateOptions)
    app.use("/api", mark("scope", hits))
    app.group("/api", (group) => {
      group.get("/items", ({ state }) =>
        Response.json({ count: state.count }),
      )
    })
    expect(app.toBun().routes["/api/items/"]).toBeDefined()
    const res = await app.request("/api/items/")
    expectStatus(res, 200)
    await expectJson(res, { count: 1 })
    expect(hits).toEqual(["scope"])

    const strictAlias = createApp({ strict: false }).get(
      "/alias",
      () => new Response("ok"),
    )
    expect(await (await strictAlias.request("/alias/")).text()).toBe("ok")

    const mismatch = await app.request("/api/items/", { method: "POST" })
    expectStatus(mismatch, 405)
    expectHeader(mismatch, "allow", "GET, HEAD, OPTIONS")
    const head = await app.request("/api/items/", { method: "HEAD" })
    expectStatus(head, 200)
    await expectText(head, "")
  })

  test("conflicting or invalid trailing-slash options throw", () => {
    expect(() =>
      createApp({ trailingSlash: "ignore", strict: true } as AppOptions),
    ).toThrow(/conflicting/)
    expect(() =>
      createApp({ trailingSlash: "loose" as any }),
    ).toThrow(/trailingSlash/)
  })

  test("ignore mode works on mounted sub-apps and keeps wildcard semantics", async () => {
    const sub = createApp().get("/items", () => new Response("items"))
    const app = createApp({ trailingSlash: "ignore" })
      .mount("/api", sub)
      .get("/files/*", ({ req }) => new Response(new URL(req.url).pathname))

    expect(await (await app.request("/api/items/")).text()).toBe("items")
    expect(await (await app.request("/files/a/b/")).text()).toBe("/files/a/b/")
    expectStatus(await app.request("/files"), 404)
  })
})

describe("duplicate route diagnostics", () => {
  test("warns by default for optional/group/mount collisions and keeps last wins", async () => {
    const warnings: string[] = []
    const original = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "))
    }
    try {
      const app = createApp()
      app.get("/users/:id?", () => new Response("optional"))
      app.group("/users", (group) => {
        group.get("/", () => new Response("exact"))
      })
      app.get("/users/", () => new Response("exact-slash"))
      const res = await app.request("/users")
      expect(await res.text()).toBe("exact")
    } finally {
      console.warn = original
    }
    expect(warnings.length).toBeGreaterThan(0)
    expect(warnings.some((line) => line.includes("duplicate route"))).toBe(true)
  })

  test("duplicateRoutes: error throws, ignore stays silent, callback receives diagnostics", async () => {
    const errorApp = createApp({ duplicateRoutes: "error" })
    errorApp.get("/x", () => new Response("first"))
    expect(() => errorApp.get("/x", () => new Response("second"))).toThrow(
      /duplicate route/,
    )

    const original = console.warn
    let warned = 0
    console.warn = () => {
      warned++
    }
    try {
      const ignoreApp = createApp({ duplicateRoutes: "ignore" })
      ignoreApp.get("/x", () => new Response("first"))
      ignoreApp.get("/x", () => new Response("second"))
      expect(await (await ignoreApp.request("/x")).text()).toBe("second")
      expect(warned).toBe(0)
    } finally {
      console.warn = original
    }

    const seen: DuplicateRouteDiagnostic[] = []
    const callbackApp = createApp({
      onDuplicateRoute: (diagnostic) => seen.push(diagnostic),
    })
    callbackApp.get("/a/:id?", () => new Response("optional"))
    callbackApp.get("/a", () => new Response("exact"))
    expect(seen).toHaveLength(1)
    expect(seen[0]!.path).toBe("/a")
    expect(seen[0]!.methods).toEqual(["GET"])
    expect(seen[0]!.declaredPath).toBe("/a")
    expect(seen[0]!.previousDeclaredPaths).toEqual(["/a/:id?"])
    expect(callbackApp.diagnostics()).toEqual(seen)

    const sub = createApp().get("/same", () => new Response("sub"))
    const mountApp = createApp({ duplicateRoutes: "error" })
    mountApp.get("/api/same", () => new Response("parent"))
    expect(() => mountApp.mount("/api", sub)).toThrow(/duplicate route/)
  })

  test("duplicate trailing-slash forms collide in ignore mode", () => {
    const seen: DuplicateRouteDiagnostic[] = []
    const app = createApp({
      trailingSlash: "ignore",
      duplicateRoutes: (diagnostic) => seen.push(diagnostic),
    })
    app.get("/x", () => new Response("first"))
    app.get("/x/", () => new Response("second"))
    expect(seen.map((d) => d.path)).toEqual(["/x", "/x/"])
  })
})

describe("app.request / Bun.serve parity", () => {
  test("groups, mounts, optional params, and ignore mode match on the wire", async () => {
    const sub = createApp()
      .use("/scoped", (ctx, next) => {
        const res = next(ctx)
        return Promise.resolve(res).then((r) => {
          r.headers.set("x-scope", "1")
          return r
        })
      })
      .get("/scoped/thing", () => new Response("scoped"))

    const app = createApp({ trailingSlash: "ignore" })
    app.use((ctx, next) => {
      const res = next(ctx)
      return Promise.resolve(res).then((r) => {
        r.headers.set("x-group", "1")
        return r
      })
    })
    app.group("/api", (group) => {
      group.use(mark("group-mw", []))
      group.get("/users/:id?", jsonHandler("user"))
      group.get("/multi/:x?/:y?", jsonHandler("multi"))
    })
    app.mount("/sub", sub)
    app.get("/files/*", ({ req }) => new Response(new URL(req.url).pathname))

    await expectParity(app, [
      { path: "/api/users", status: 200, body: '{"label":"user","params":{}}' },
      { path: "/api/users/", status: 200, body: '{"label":"user","params":{}}' },
      {
        path: "/api/users/42/",
        status: 200,
        body: '{"label":"user","params":{"id":"42"}}',
      },
      {
        path: "/api/multi/7/",
        status: 200,
        body: '{"label":"multi","params":{"x":"7"}}',
      },
      {
        path: "/api/multi/7/9/",
        status: 200,
        body: '{"label":"multi","params":{"x":"7","y":"9"}}',
      },
      { path: "/sub/scoped/thing/", status: 200, body: "scoped" },
      { path: "/sub/scoped/missing", status: 404, body: "Not Found" },
      { path: "/api/users/42", status: 405, init: { method: "DELETE" } },
      { path: "/api/users/42/", status: 200, init: { method: "HEAD" } },
      { path: "/api/users/42/", status: 404, init: { method: "OPTIONS" } },
      { path: "/files/a/b/", status: 200, body: "/files/a/b/" },
      { path: "/files", status: 404, body: "Not Found" },
    ])
  })
})
