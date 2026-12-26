import { describe, expect, test } from "bun:test"
import { HttpError, body, createApp, validate, type StandardSchemaV1 } from "../index.ts"
import { ClientError, defineClientRoutes, isClientError } from "./client.ts"
import { createTestClient, testClient } from "./testing.ts"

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
})
