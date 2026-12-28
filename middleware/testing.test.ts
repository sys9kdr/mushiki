import { describe, expect, test } from "bun:test"
import { createApp, type StandardSchemaV1 } from "../index.ts"
import { body } from "./body.ts"
import { HttpError } from "./http-error.ts"
import { validate } from "./validate.ts"
import { ClientError, defineClientRoutes, isClientError } from "./client.ts"
import { CookieJar, createTestClient, testClient } from "./testing.ts"

const userSchema: StandardSchemaV1<unknown, { name: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => {
      const name = (value as { name?: unknown } | null)?.name
      if (typeof name !== "string" || name.length === 0) {
        return { issues: [{ message: "Invalid name", path: ["name"] }] }
      }
      return { value: { name } }
    },
    types: { input: {} as unknown, output: {} as { name: string } },
  },
}

function makeApp() {
  return createApp<{ body?: { name?: string } }>()
    .get("/users/:id", ({ params }) => Response.json({ id: params.id }))
    .get("/search", ({ req }) => Response.json({ url: req.url }))
    .get("/text", () => new Response("plain text"))
    .post(
      "/users",
      body(),
      validate(userSchema),
      ({ state }) => Response.json(state.body, { status: 201 }),
    )
    .post("/echo-form", async ({ req }) => {
      const form = await req.formData()
      return Response.json({
        name: form.get("name"),
        file: form.get("file") instanceof File ? await (form.get("file") as File).text() : null,
      })
    })
    .get("/fail", () => {
      throw new HttpError(404, "Missing user", { code: "user_missing" })
    })
    .delete("/users/:id", ({ params }) => Response.json({ deleted: params.id }))
}

describe("mushiki/testing", () => {
  test("createTestClient dispatches through app.request without a server", async () => {
    const app = makeApp()
    const client = createTestClient(app)
    const res = await client.get("/users/:id", { params: { id: "42" } })
    expect(res).toBeInstanceOf(Response)
    expect(res.status).toBe(200)
    expect((await res.json()) as any).toEqual({ id: "42" })
    expect(await client.get("/text", { parse: "text" })).toBe("plain text")
    expect(await client.delete("/users/:id", { params: { id: "7" }, parse: "json" })).toEqual({
      deleted: "7",
    })
  })

  test("supports query, JSON bodies, validation, and FormData", async () => {
    const app = makeApp()
    const client = testClient(app)
    const search = await client.get("/search", {
      query: { q: "hello", page: 2 },
      parse: "json",
    })
    expect(search).toEqual({ url: "http://localhost/search?q=hello&page=2" })

    const created = await client.post("/users", {
      body: { name: "alice" },
      parse: "json",
    })
    expect(created).toEqual({ name: "alice" })

    const form = new FormData()
    form.set("name", "bob")
    form.set("file", new File(["file-body"], "note.txt", { type: "text/plain" }))
    const echoed = await client.post("/echo-form", { body: form, parse: "json" })
    expect(echoed).toEqual({ name: "bob", file: "file-body" })

    let caught: unknown
    try {
      await client.post("/users", { body: { name: "" } })
    } catch (error) {
      caught = error
    }
    expect(isClientError(caught)).toBe(true)
    const error = caught as ClientError
    expect(error.status).toBe(400)
    expect(error.code).toBe("validation_failed")
    expect(error.issues).toEqual([{ message: "Invalid name", path: ["name"] }])
  })

  test("parses HttpError envelopes and respects throwOnError", async () => {
    const app = makeApp()
    const client = createTestClient(app)
    await expect(client.get("/fail")).rejects.toMatchObject({
      status: 404,
      code: "user_missing",
      message: "Missing user",
    })
    const res = await client.get("/fail", { throwOnError: false })
    expect(res.status).toBe(404)
    expect((await res.json()) as any).toEqual({
      error: { code: "user_missing", message: "Missing user" },
    })
  })

  test("bakes app basePath into route-map paths for client calls", async () => {
    const app = createApp()
      .basePath("/api")
      .get("/users/:id", ({ params }) => Response.json({ id: params.id }))
    const client = createTestClient(app, { baseUrl: "http://localhost" })
    expect(await client.get("/api/users/:id", { params: { id: "9" }, parse: "json" })).toEqual({
      id: "9",
    })
    expect(client.get("/api/users/:id", { params: { id: "9" } })).toBeInstanceOf(Promise)
  })

  test("supports typed route maps and the testClient alias", async () => {
    const app = makeApp()
    const userResponseSchema: StandardSchemaV1<unknown, { id: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => ({ value: value as { id: string } }),
        types: { input: {} as unknown, output: {} as { id: string } },
      },
    }
    const routes = defineClientRoutes({
      "/users/:id": {
        get: { response: userResponseSchema },
        delete: {},
      },
      "/users": {
        post: { body: userSchema },
      },
    })
    const viaOptions = createTestClient(app, { routes })
    const res = await viaOptions.get("/users/:id", { params: { id: "5" }, parse: "json" })
    expect(res).toEqual({ id: "5" })

    const positional = testClient(app, routes)
    const deleted = await positional.delete("/users/:id", { params: { id: "6" }, parse: "json" })
    expect(deleted).toEqual({ deleted: "6" })
  })

  test("uses the defineClientRoutes brand before route/options heuristics", async () => {
    const app = makeApp()
    const routes = defineClientRoutes({
      cookies: { get: {} },
      "/users/:id": { get: {}, delete: {} },
    })
    const client = createTestClient(app, routes)
    expect(
      await client.get("/users/:id", { params: { id: "3" }, parse: "json" }),
    ).toEqual({ id: "3" })
    expect(
      await client.delete("/users/:id", { params: { id: "4" }, parse: "json" }),
    ).toEqual({ deleted: "4" })
  })

  test("accepts a custom fetch override and rejects non-app values", async () => {
    const app = makeApp()
    const seen: string[] = []
    const client = createTestClient(app, {
      baseUrl: "http://custom.test",
      fetch: async (input, init) => {
        seen.push(input)
        return app.request(input, init)
      },
    })
    const res = await client.get("/users/:id", { params: { id: "1" }, parse: "json" })
    expect(res).toEqual({ id: "1" })
    expect(seen).toEqual(["http://custom.test/users/1"])

    expect(() => createTestClient(null as any)).toThrow(/requires an app with request/)
    expect(() => createTestClient({} as any)).toThrow(/requires an app with request/)
  })

  test("accepts routes plus options in the three-argument overload and validates routes", async () => {
    const app = makeApp()
    const routes = defineClientRoutes({
      "/users/:id": { get: {}, delete: {} },
    })
    const viaOptions = createTestClient(app, routes, { baseUrl: "http://localhost" })
    expect(
      await viaOptions.get("/users/:id", { params: { id: "11" }, parse: "json" }),
    ).toEqual({ id: "11" })
    const alias = testClient(app, routes, { baseUrl: "http://localhost" })
    expect(
      await alias.delete("/users/:id", { params: { id: "12" }, parse: "json" }),
    ).toEqual({ deleted: "12" })

    expect(() => createTestClient(app, null as any, {})).toThrow(
      /createTestClient routes must be an object/,
    )
    expect(() => createTestClient(app, [] as any, {})).toThrow(
      /createTestClient routes must be an object/,
    )
    expect(() => createTestClient(app, "routes" as any, {})).toThrow(
      /createTestClient routes must be an object/,
    )
  })

  test("rejects unknown test-client option keys while keeping route-map fallback", async () => {
    const app = makeApp()
    expect(() => createTestClient(app, { baseURL: "http://localhost" } as any)).toThrow(
      /unknown createTestClient option "baseURL"/,
    )
    expect(() =>
      createTestClient(app, { baseUrl: "http://localhost", typo: true } as any),
    ).toThrow(/unknown createTestClient option "typo"/)
    const routes = { "/users/:id": { get: {} } } as const
    expect(() =>
      createTestClient(app, routes, { baseUrl: "http://localhost", typo: true } as any),
    ).toThrow(/unknown createTestClient option "typo"/)
    expect(() => testClient(app, { baseURL: "http://localhost" } as any)).toThrow(
      /unknown createTestClient option "baseURL"/,
    )

    const plain = createTestClient(app, routes)
    expect(await plain.get("/users/:id", { params: { id: "8" }, parse: "json" })).toEqual({
      id: "8",
    })
    const empty = createTestClient(app, {})
    expect(await empty.get("/users/:id", { params: { id: "9" }, parse: "json" })).toEqual({
      id: "9",
    })
  })
})

describe("mushiki/testing cookies and redirects", () => {
  function cookieApp() {
    return createApp()
      .get("/set", (_ctx) => {
        const res = new Response("set")
        res.headers.append("set-cookie", "sid=abc; Path=/; HttpOnly")
        res.headers.append("set-cookie", "theme=dark; Path=/")
        return res
      })
      .get("/me", ({ req }) => Response.json({ cookie: req.headers.get("cookie") }))
      .get("/clear", () => {
        const res = new Response("cleared")
        res.headers.append("set-cookie", "sid=; Path=/; Max-Age=0")
        return res
      })
      .get("/scoped", () => {
        const res = new Response("scoped")
        res.headers.append("set-cookie", "area=yes; Path=/admin")
        return res
      })
      .get("/admin/panel", ({ req }) => Response.json({ cookie: req.headers.get("cookie") }))
      .get("/other", ({ req }) => Response.json({ cookie: req.headers.get("cookie") }))
  }

  test("exposes typed cookie jar properties and omits them when disabled", async () => {
    const app = cookieApp()
    const defaultClient = createTestClient(app)
    expect(defaultClient.cookies).toBe(defaultClient.jar)
    expect(defaultClient.cookies).toBeInstanceOf(CookieJar)
    await defaultClient.get("/set", { parse: "text" })
    expect(defaultClient.jar.get("sid")).toBe("abc")

    const customJar = new CookieJar()
    const customClient = createTestClient(app, { cookies: customJar })
    expect(customClient.cookies).toBe(customJar)
    expect(customClient.jar).toBe(customJar)
    const aliasClient = testClient(app, { cookies: customJar })
    expect(aliasClient.cookies).toBe(customJar)
    expect(aliasClient.jar).toBe(customJar)

    const disabled = createTestClient(app, { cookies: false })
    expect(disabled.cookies).toBeUndefined()
    expect(disabled.jar).toBeUndefined()
    expect("cookies" in disabled).toBe(false)
    expect("jar" in disabled).toBe(false)
  })

  test("stores Set-Cookie headers and sends matching cookies on later requests", async () => {
    const client = createTestClient(cookieApp())
    await client.get("/set", { parse: "text" })
    expect(await client.get("/me", { parse: "json" })).toEqual({
      cookie: "sid=abc; theme=dark",
    })
    const jar = (client as any).cookies
    expect(jar).toBeInstanceOf(Object)
    expect(jar.get("sid")).toBe("abc")
    expect(jar.size).toBe(2)

    await client.get("/clear", { parse: "text" })
    expect(await client.get("/me", { parse: "json" })).toEqual({ cookie: "theme=dark" })
  })

  test("respects path scoping, custom jars, and disabling cookies", async () => {
    const jar = new (await import("./testing.ts")).CookieJar()
    const client = createTestClient(cookieApp(), { cookies: jar })
    await client.get("/scoped", { parse: "text" })
    expect(await client.get("/admin/panel", { parse: "json" })).toEqual({
      cookie: "area=yes",
    })
    expect(await client.get("/other", { parse: "json" })).toEqual({ cookie: null })
    jar.clear()
    expect(await client.get("/admin/panel", { parse: "json" })).toEqual({ cookie: null })

    const disabled = createTestClient(cookieApp(), { cookies: false })
    await disabled.get("/set", { parse: "text" })
    expect(await disabled.get("/me", { parse: "json" })).toEqual({ cookie: null })
  })

  test("follows redirects with browser-like method/body semantics", async () => {
    const seen: Array<{ method: string; url: string; body: string; cookie: string | null }> = []
    const app = createApp()
      .get("/start", () => new Response(null, { status: 302, headers: { location: "/final" } }))
      .post("/see-other", () => new Response(null, { status: 303, headers: { location: "/final" } }))
      .post("/temporary", () => new Response(null, { status: 307, headers: { location: "/final" } }))
      .get("/cookie-redirect", () => {
        const res = new Response(null, { status: 302, headers: { location: "/final" } })
        res.headers.append("set-cookie", "hop=1; Path=/")
        return res
      })
      .all("/final", async (ctx) => {
        seen.push({
          method: ctx.req.method,
          url: ctx.req.url,
          body: await ctx.req.text(),
          cookie: ctx.req.headers.get("cookie"),
        })
        return new Response("done")
      })
      .all("/loop", () => new Response(null, { status: 302, headers: { location: "/loop" } }))

    const client = createTestClient(app, { followRedirects: true })
    expect(await client.get("/start", { parse: "text" })).toBe("done")
    expect(await client.post("/see-other", { body: "x", parse: "text" })).toBe("done")
    expect(await client.post("/temporary", { body: "keep", parse: "text" })).toBe("done")
    expect(await client.get("/cookie-redirect", { parse: "text" })).toBe("done")

    expect(seen[0]!.method).toBe("GET")
    expect(seen[0]!.url).toContain("/final")
    expect(seen[1]!.method).toBe("GET")
    expect(seen[1]!.body).toBe("")
    expect(seen[2]!.method).toBe("POST")
    expect(seen[2]!.body).toBe("keep")
    expect(seen[3]!.cookie).toBe("hop=1")

    await expect(
      createTestClient(app, { followRedirects: 2 }).post("/loop", { parse: "text" }),
    ).rejects.toThrow(/redirect hops/)
    expect(await client.get("/start", { redirect: "manual", parse: "text" })).toBe("")

    const noFollow = createTestClient(app)
    expect((await noFollow.get("/start")).status).toBe(302)
    expect(() => createTestClient(app, { followRedirects: -1 })).toThrow(TypeError)
    expect(() => createTestClient(app, { followRedirects: { maxHops: 1.5 } })).toThrow(TypeError)
    expect(() => createTestClient(app, { cookies: "yes" as any })).toThrow(TypeError)
  })
})

describe("CookieJar unit behavior", () => {
  test("supports direct set/get/delete/expiry/domain/path/secure options", async () => {
    const { CookieJar, createCookieJar } = await import("./testing.ts")
    const jar = createCookieJar()
    expect(jar).toBeInstanceOf(CookieJar)
    jar.set("p", "1", { path: "/admin" })
    expect(jar.get("p")).toBe("1")
    expect(jar.get("p", "http://localhost/admin/panel")).toBe("1")
    expect(jar.get("p", "http://localhost/other")).toBeUndefined()
    jar.set("quoted", '"hi"', { path: "/" })
    expect(jar.get("quoted")).toBe("hi")
    jar.set("raw", "a%ZZ", { path: "/" })
    expect(jar.get("raw")).toBe("a%ZZ")
    jar.set("enc", "hello%20world", { path: "/" })
    expect(jar.get("enc")).toBe("hello world")
    jar.set("temp", "x", { maxAge: 0 })
    expect(jar.get("temp")).toBeUndefined()
    jar.set("ttl", "x", { maxAge: 60, httpOnly: true, sameSite: "lax" })
    expect(jar.size).toBeGreaterThanOrEqual(4)
    jar.set("ttl", "updated", { maxAge: 60, path: "/" })
    expect(jar.get("ttl")).toBe("updated")
    jar.set("old", "x", { expires: new Date(0) })
    expect(jar.get("old")).toBeUndefined()
    jar.set("dom", "1", { domain: ".example.com", url: "http://example.com/" })
    expect(jar.headerFor("http://api.example.com/")).toContain("dom=1")
    expect(jar.headerFor("http://example.com/")).toContain("dom=1")
    jar.set("sec", "1", { secure: true, url: "http://example.com/" })
    expect(jar.headerFor("http://example.com/")).not.toContain("sec=1")
    expect(jar.headerFor("https://example.com/")).toContain("sec=1")
    jar.set("url-path", "1", { url: "http://example.com/a/b" })
    expect(jar.get("url-path", "http://example.com/a/x")).toBe("1")
    expect(jar.get("url-path", "http://example.com/other")).toBeUndefined()
    jar.set("url-override", "1", { url: "http://example.com/a/b", path: "/" })
    expect(jar.get("url-override", "http://example.com/other")).toBe("1")
    expect(jar.delete("dom")).toBe(true)
    expect(jar.delete("dom")).toBe(false)
    expect(jar.delete("p", "http://localhost/admin/panel")).toBe(true)
    expect(jar.headerFor("http://localhost/")).not.toContain("p=1")
    jar.clear()
    expect(jar.size).toBe(0)
  })

  test("parses Set-Cookie attributes, default paths, expiry, and fallback headers", async () => {
    const { CookieJar } = await import("./testing.ts")
    const jar = new CookieJar()
    jar.addFromResponse(
      new Response("ok", {
        headers: {
          "set-cookie":
            "a=1; Path=/a; Domain=.example.com; Secure; HttpOnly; SameSite=Lax; Max-Age=60",
        },
      }),
      "http://sub.example.com/a/b",
    )
    expect(jar.get("a", "http://sub.example.com/a/x")).toBe("1")
    jar.addFromResponse(
      new Response("ok", {
        headers: { "set-cookie": "e=1; Expires=Wed, 21 Oct 2035 07:28:00 GMT; Path=/" },
      }),
      "http://example.com/",
    )
    expect(jar.get("e")).toBe("1")
    jar.addFromResponse(
      new Response("ok", { headers: { "set-cookie": "e2=1; Expires=bad; Path=/" } }),
      "http://example.com/",
    )
    expect(jar.get("e2")).toBe("1")
    jar.addFromResponse(
      new Response("ok", { headers: { "set-cookie": "d=1" } }),
      "http://example.com/a/b/c",
    )
    expect(jar.get("d", "http://example.com/a/b/x")).toBe("1")
    expect(jar.get("d", "http://example.com/other")).toBeUndefined()
    jar.addFromResponse(
      new Response("ok", { headers: { "set-cookie": "nope" } }),
      "http://example.com/",
    )
    jar.addFromResponse(
      new Response("ok", {
        headers: { "set-cookie": "a=; Path=/a; Domain=example.com; Max-Age=0" },
      }),
      "http://sub.example.com/a/b",
    )
    expect(jar.get("a")).toBeUndefined()
    jar.addFromResponse(
      new Response("ok", { headers: { "set-cookie": "bad=1; Domain=other.com" } }),
      "http://example.com/",
    )
    expect(jar.get("bad")).toBeUndefined()

    const fake = {
      headers: {
        getSetCookie: undefined,
        get: (name: string) =>
          name === "set-cookie" ? "f1=1; Path=/, f2=2; Path=/" : null,
      },
    }
    jar.addFromResponse(fake as any, "http://example.com/")
    expect(jar.get("f1")).toBe("1")
    expect(jar.get("f2")).toBe("2")
    const emptyFake = { headers: { getSetCookie: undefined, get: () => null } }
    jar.addFromResponse(emptyFake as any, "http://example.com/")
  })

  test("validates followRedirects object forms and no-cookie responses", async () => {
    const app = createApp().get("/", () => new Response("ok"))
    expect(await createTestClient(app, { followRedirects: { maxHops: 1 } }).get("/", { parse: "text" })).toBe("ok")
    expect(() => createTestClient(app, { followRedirects: null as any })).toThrow(TypeError)
    expect(() => createTestClient(app, { followRedirects: [] as any })).toThrow(TypeError)
    expect(() => createTestClient(app, { followRedirects: { maxHops: -1 } })).toThrow(TypeError)
  })
})
