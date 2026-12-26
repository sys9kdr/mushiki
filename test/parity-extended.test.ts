// Extended parity oracle: `app.request()` string input, `app.request()` with
// a `Request` input, and a real `Bun.serve()` must agree on tricky paths and
// method handling (percent escapes, repeated slashes, optional/wildcard/param
// routes, `__proto__`, trailing slashes, HEAD, 405, and fallback).
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { mulberry32 } from "./helpers.ts"

type Snapshot = {
  status: number
  body: string
  allow: string | null
  scope: string | null
  headContentLength: string | null
}

const app = createApp()
  .use("/users", async (_ctx, next) => {
    const res = await next()
    res.headers.set("x-scope", "users")
    return res
  })
  .get("/users/me", ({ req }) =>
    Response.json({ route: "me", q: new URL(req.url).searchParams.get("q") }),
  )
  .get("/users/:id", ({ params, req }) =>
    Response.json({
      route: "user",
      id: params.id,
      q: new URL(req.url).searchParams.get("q"),
    }),
  )
  .get("/opt/:id?", ({ params }) => Response.json({ route: "opt", params }))
  .get("/files/*", ({ req }) =>
    Response.json({ route: "files", path: new URL(req.url).pathname }),
  )
  .get("/trail", () => new Response("no-slash"))
  .get("/trail/", () => new Response("slash"))
  .get("/proto/:__proto__", ({ params }) =>
    Response.json({
      route: "proto",
      own: Object.hasOwn(params, "__proto__"),
      value: params["__proto__"] ?? null,
      prototype: Object.getPrototypeOf(params) === Object.prototype,
    }),
  )
  .post("/post-only", () => new Response("post"))
  .notFound(() => Response.json({ route: "fallback" }, { status: 404 }))

let server: ReturnType<typeof Bun.serve>
let baseUrl = ""

beforeAll(() => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, ...app.toBun() })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
})

async function snapshot(res: Response, method: string): Promise<Snapshot> {
  const body = await res.text()
  return {
    status: res.status,
    body,
    allow: res.headers.get("allow"),
    scope: res.headers.get("x-scope"),
    headContentLength:
      method === "HEAD" ? res.headers.get("content-length") : null,
  }
}

function initFor(init?: RequestInit): RequestInit | undefined {
  if (!init) return undefined
  return {
    ...init,
    headers: init.headers ? new Headers(init.headers) : undefined,
  }
}

async function assertParity(
  path: string,
  init?: RequestInit,
): Promise<void> {
  const method = (init?.method ?? "GET").toUpperCase()
  const viaString = await snapshot(await app.request(path, initFor(init)), method)
  const request = new Request(`http://localhost${path}`, initFor(init))
  const viaRequest = await snapshot(await app.request(request), method)
  const viaServer = await snapshot(await fetch(baseUrl + path, initFor(init)), method)
  expect(viaRequest).toEqual(viaString)
  expect(viaServer).toEqual(viaString)
}

const trickyPaths = [
  "/users/me",
  "/users/42",
  "/users/a%20b",
  "/users/a%2Fb",
  "/users/%zz",
  "/users/%2",
  "/users/%",
  "/users/%C3%28",
  "/users/%41%zz%42",
  "/users/a+b",
  "/users//me",
  "//users/me",
  "//users//me",
  "/users/me?x=1&y=%2F",
  "/a/../users/me",
  "/opt",
  "/opt/42",
  "/opt/42/",
  "/files/",
  "/files/a/b",
  "/files//a",
  "/files/a/",
  "/files",
  "/trail",
  "/trail/",
  "/proto/hello",
  "/proto/a%20b",
  "/proto/%zz",
  "/missing",
  "/missing/with/slash",
  "//missing",
  "/post-only",
]

describe("app.request input and matcher parity with Bun.serve", () => {
  test("string input, Request input, and real Bun.serve agree on tricky paths", async () => {
    for (const path of trickyPaths) {
      await assertParity(path)
    }
  })

  test("HEAD, 405, OPTIONS, and fallback match real Bun.serve", async () => {
    const cases: Array<{ path: string; init?: RequestInit }> = [
      { path: "/users/me", init: { method: "HEAD" } },
      { path: "/users/42", init: { method: "HEAD" } },
      { path: "/files/a/b", init: { method: "HEAD" } },
      { path: "/post-only", init: { method: "HEAD" } },
      { path: "/users/me", init: { method: "DELETE" } },
      { path: "/files/a/b", init: { method: "PUT" } },
      { path: "/post-only", init: { method: "GET" } },
      { path: "/users/42", init: { method: "OPTIONS" } },
      { path: "/users/me", init: { method: "OPTIONS" } },
      { path: "/missing", init: { method: "DELETE" } },
    ]
    for (const c of cases) {
      await assertParity(c.path, c.init)
    }
  })

  test("generated encoded path segments stay in parity", async () => {
    const rng = mulberry32(0x5eed1234)
    const tokens = [
      "a",
      "42",
      "a%20b",
      "a%2Fb",
      "%zz",
      "%C3%28",
      "a+b",
      "x_y",
      "a.b",
      "-",
      "%41%zz%42",
    ]
    const families: Array<(segment: string) => string> = [
      (s) => `/users/${s}`,
      (s) => `/files/${s}`,
      (s) => `/proto/${s}`,
      (s) => `/opt/${s}`,
      (s) => `/${s}`,
      (s) => `//users/${s}`,
      (s) => `/users/${s}?q=${encodeURIComponent(s)}`,
    ]
    for (let i = 0; i < 32; i++) {
      const token = tokens[Math.floor(rng() * tokens.length)]!
      const family = families[Math.floor(rng() * families.length)]!
      await assertParity(family(token))
    }
  })

  test("__proto__ params remain own properties on both inputs and the wire", async () => {
    for (const input of ["/proto/value", new Request("http://localhost/proto/value")]) {
      const res = await app.request(input)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        route: "proto",
        own: true,
        value: "value",
        prototype: true,
      })
    }
    const wire = await fetch(`${baseUrl}/proto/value`)
    expect(wire.status).toBe(200)
    expect(await wire.json()).toEqual({
      route: "proto",
      own: true,
      value: "value",
      prototype: true,
    })
  })
})
