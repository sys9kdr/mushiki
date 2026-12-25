import { describe, expect, test, beforeAll, afterAll } from "bun:test"
import fc from "fast-check"
import { createApp } from "../../index.ts"
import { FC, check } from "./support.ts"

const silent = (app: any) => app.onError(() => new Response("error", { status: 500 }))

// ---- router differential vs real Bun.serve ----
describe("router differential vs Bun.serve", () => {
  const routeTable: [string, string][] = [
    ["GET", "/"],
    ["GET", "/users/me"],
    ["GET", "/users/:id"],
    ["POST", "/users/:id"],
    ["GET", "/users/:id/posts"],
    ["GET", "/users/:id/posts/:post"],
    ["GET", "/users/*"],
    ["GET", "/files/:name"],
    ["GET", "/files/*"],
    ["GET", "/a/b/c"],
    ["GET", "/a/:x/c"],
    ["GET", "/a/b/:y"],
    ["GET", "/encoded%20space/:id"],
    ["GET", "/:one.json"],
    ["GET", "/tie/:a"],
    ["GET", "/tie/:b"],
    ["GET", "/a/*/b"],
    ["GET", "/*"],
  ]
  let server: ReturnType<typeof Bun.serve>
  let base = ""
  let app: any
  beforeAll(() => {
    app = createApp()
    silent(app)
    for (const [method, pattern] of routeTable) {
      ;(app as any)[method.toLowerCase()](pattern, ({ params }: any) =>
        Response.json(
          { route: `${method} ${pattern}`, params },
          { headers: { "x-route": `${method} ${pattern}`, "x-params": JSON.stringify(params) } },
        ),
      )
    }
    app.notFound(() =>
      Response.json({ route: "fallback", params: {} }, {
        status: 418,
        headers: { "x-route": "fallback", "x-params": "{}" },
      }),
    )
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, ...app.toBun() })
    base = `http://127.0.0.1:${server.port}`
  })
  afterAll(() => server.stop(true))

  const segments = [
    "users", "me", "files", "posts", "a", "b", "c", "encoded%20space",
    "encoded%2Fspace", "%20", "%2F", "john.doe", "x%20y", "tie", "foo.json",
    "", "9", "a%2Fb", "..", ".", "*",
  ]
  const pathArb = fc
    .array(fc.constantFrom(...segments), { minLength: 0, maxLength: 5 })
    .map((segs) => "/" + segs.join("/"))
  const methodArb = fc.constantFrom("GET", "POST", "HEAD")

  test("app.request matches real Bun.serve for generated paths/methods", async () => {
    await fc.assert(
      fc.asyncProperty(methodArb, pathArb, async (method, rawPath) => {
        let path: string
        try {
          const u = new URL(rawPath, base)
          path = u.pathname + u.search
        } catch {
          return // invalid raw path for fetch; skip
        }
        const [viaRequest, viaServer] = await Promise.all([
          app.request(path, { method }),
          fetch(base + path, { method, redirect: "manual" }),
        ])
        const [textA, textB] = await Promise.all([viaRequest.text(), viaServer.text()])
        check(viaRequest.status === viaServer.status, `${method} ${path}: status ${viaRequest.status} vs ${viaServer.status}`)
        check(
          viaRequest.headers.get("x-route") === viaServer.headers.get("x-route"),
          `${method} ${path}: route ${viaRequest.headers.get("x-route")} vs ${viaServer.headers.get("x-route")}`,
        )
        check(
          viaRequest.headers.get("x-params") === viaServer.headers.get("x-params"),
          `${method} ${path}: params ${viaRequest.headers.get("x-params")} vs ${viaServer.headers.get("x-params")}`,
        )
        check(textA === textB, `${method} ${path}: body ${JSON.stringify(textA)} vs ${JSON.stringify(textB)}`)
      }),
      { ...FC, numRuns: 80 },
    )
  })
})

// ---- scope security properties against real Bun server ----
describe("scope security vs reference", () => {
  const scopes = [
    { scope: "/api", header: "x-scope-api" },
    { scope: "/api/v2", header: "x-scope-v2" },
    { scope: "/a%20b", header: "x-scope-enc" },
    { scope: "/:id", header: "x-scope-param" },
  ]
  let server: ReturnType<typeof Bun.serve>
  let base = ""
  let app: any
  beforeAll(() => {
    app = createApp()
    silent(app)
    for (const { scope, header } of scopes) {
      app.use(scope, async (_ctx: any, next: any) => {
        const res = await next()
        res.headers.set(header, "1")
        return res
      })
    }
    for (const [pattern, label] of [
      ["/api/secret", "api-secret"],
      ["/api/:id", "api-param"],
      ["/api/*", "api-wild"],
      ["/api/v2/x", "v2"],
      ["/foo/secret", "foo-secret"],
      ["/:id/secret", "param-secret"],
      ["/a%20b/x", "enc"],
      ["/other", "other"],
      ["/*", "root-wild"],
    ] as const) {
      app.get(pattern, () => new Response(label))
    }
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, ...app.toBun() })
    base = `http://127.0.0.1:${server.port}`
  })
  afterAll(() => server.stop(true))

  const segs = ["api", "v2", "x", "secret", "foo", "a%20b", "a%2Fb", "other", "9", "", "..", ".", "%2e", "%2e%2e"]
  const pathArb = fc
    .array(fc.constantFrom(...segs), { minLength: 0, maxLength: 4 })
    .map((ss) => "/" + ss.join("/"))

  test("scoped middleware runs iff new URL pathname is in scope (dynamic/wildcard routes)", async () => {
    await fc.assert(
      fc.asyncProperty(pathArb, async (rawPath) => {
        let path: string
        let pathname: string
        try {
          const u = new URL(rawPath, base)
          path = u.pathname + u.search
          pathname = u.pathname
        } catch {
          return
        }
        const res = await fetch(base + path)
        await res.text()
        for (const { scope, header } of scopes) {
          const expected = pathname === scope || pathname.startsWith(scope + "/")
          const actual = res.headers.get(header) === "1"
          check(
            actual === expected,
            `${path} (${pathname}) scope ${scope}: expected ${expected}, got ${actual}`,
          )
        }
      }),
      { ...FC, numRuns: 100 },
    )
  })
})
