import { describe, expect, test } from "bun:test"
import { createApp, type App, type StandardSchemaV1 } from "../index.ts"
import { body } from "./body.ts"
import { validateResponse } from "./validate-response.ts"
import { validate, withJsonSchema } from "./validate.ts"
import { getResponseValidationMeta, getValidationMeta } from "./route-meta.ts"
import { getAttachedJsonSchema } from "./validate.ts"
import { generateOpenApi } from "./openapi.ts"
import { generateMcpTools } from "./mcp.ts"

function objectSchema(fields: Record<string, (v: unknown) => boolean>): StandardSchemaV1<unknown, Record<string, unknown>> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value: unknown) => {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          return { issues: [{ message: "Expected an object" }] }
        }
        const record = value as Record<string, unknown>
        for (const [key, check] of Object.entries(fields)) {
          if (!check(record[key])) {
            return { issues: [{ message: `Invalid ${key}`, path: [key] }] }
          }
        }
        return { value: { ...record } }
      },
      types: { input: {} as unknown, output: {} as Record<string, unknown> },
    },
  }
}

const userSchema = objectSchema({
  name: (v) => typeof v === "string" && v.length > 0,
  age: (v) => typeof v === "number" && v > 0,
})

function customThenable<T>(value: T): Promise<T> {
  return {
    then(onFulfilled?: ((value: T) => unknown) | null) {
      return Promise.resolve(onFulfilled ? onFulfilled(value) : value)
    },
  } as unknown as Promise<T>
}

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

describe("validate", () => {
  test("passes valid bodies through to the handler", async () => {
    const app = createApp<{ body?: Record<string, unknown> }>()
      .use(body())
      .post("/users", validate(userSchema), ({ state }) => Response.json(state.body))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "alice", age: 30 }),
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ name: "alice", age: 30 })
    })
  })

  test("returns 400 with issues for invalid bodies", async () => {
    const app = createApp<{ body?: Record<string, unknown> }>()
      .use(body())
      .post("/users", validate(userSchema), ({ state }) => Response.json(state.body))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "", age: -1 }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as {
        error: { code: string; message: string; issues: { message: string }[] }
      }
      expect(body.error.code).toBe("validation_failed")
      expect(body.error.issues.length).toBeGreaterThan(0)
    })
  })

  test("missing body fails validation", async () => {
    const app = createApp<{ body?: Record<string, unknown> }>()
      .use(body())
      .post("/users", validate(userSchema), ({ state }) => Response.json(state.body))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/users", { method: "POST" })
      expect(res.status).toBe(400)
    })
  })

  test("custom onError handler", async () => {
    const app = createApp<{ body?: Record<string, unknown> }>()
      .use(body())
      .post(
        "/users",
        validate(userSchema, { onError: (issues) => Response.json({ issues }, { status: 422 }) }),
        ({ state }) => Response.json(state.body),
      )
    await withApp(app, async (base) => {
      const res = await fetch(base + "/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "", age: 1 }),
      })
      expect(res.status).toBe(422)
    })
  })

  test("validates route params into state.params by default", async () => {
    const paramSchema: StandardSchemaV1<unknown, { id: number }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => {
          const id = (value as Record<string, unknown> | null)?.id
          if (typeof id !== "string" || !/^\d+$/.test(id)) {
            return { issues: [{ message: "Invalid id", path: ["id"] }] }
          }
          return { value: { id: Number(id) } }
        },
        types: { input: {} as unknown, output: {} as { id: number } },
      },
    }
    const app = createApp<{ params?: { id: number } }>().get(
      "/users/:id",
      validate(paramSchema, { source: "params" }),
      ({ state }) => Response.json(state.params),
    )
    const ok = await app.request("/users/42")
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ id: 42 })
    const bad = await app.request("/users/abc")
    expect(bad.status).toBe(400)
  })

  test("validates headers into state.headers with lowercase names", async () => {
    const headerSchema = objectSchema({
      "x-api-key": (v) => typeof v === "string" && v.length > 0,
    })
    const app = createApp<{ headers?: Record<string, unknown> }>().get(
      "/secure",
      validate(headerSchema, { source: "headers" }),
      ({ state }) => Response.json(state.headers),
    )
    const ok = await app.request("/secure", { headers: { "X-API-Key": "secret" } })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ "x-api-key": "secret" })
    const combinedHeaders = new Headers()
    combinedHeaders.append("X-API-Key", "secret")
    combinedHeaders.append("X-Extra", "a")
    combinedHeaders.append("X-Extra", "b")
    const combined = await app.request("/secure", { headers: combinedHeaders })
    expect(combined.status).toBe(200)
    expect(await combined.json()).toEqual({
      "x-api-key": "secret",
      "x-extra": "a, b",
    })
    const bad = await app.request("/secure")
    expect(bad.status).toBe(400)
  })

  test("validates cookies into state.cookies by default", async () => {
    const cookieSchema = objectSchema({
      session: (v) => typeof v === "string" && v === "ok",
    })
    const app = createApp<{ cookies?: Record<string, unknown> }>().get(
      "/cookie",
      validate(cookieSchema, { source: "cookie" }),
      ({ state }) => Response.json(state.cookies),
    )
    const ok = await app.request("/cookie", {
      headers: { cookie: "session=ok; other=x" },
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ session: "ok", other: "x" })
    const bad = await app.request("/cookie", { headers: { cookie: "session=no" } })
    expect(bad.status).toBe(400)
  })

  test("custom stateKey writes validated output without touching state.body", async () => {
    const app = createApp<{ body?: unknown; validated?: Record<string, unknown> }>()
      .use(body())
      .post(
        "/custom",
        validate(userSchema, { stateKey: "validated" }),
        ({ state }) => Response.json({ body: state.body, validated: state.validated }),
      )
    const res = await app.request("/custom", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", age: 30 }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      body: { name: "alice", age: 30 },
      validated: { name: "alice", age: 30 },
    })
  })

  test("query custom stateKey does not overwrite state.body", async () => {
    const pageSchema = objectSchema({ page: (v) => typeof v === "string" && /^\d+$/.test(v) })
    const app = createApp<{ body?: unknown; query?: Record<string, unknown> }>().get(
      "/list",
      validate(pageSchema, { source: "query", stateKey: "query" }),
      ({ state }) => Response.json({ body: state.body, query: state.query }),
    )
    const res = await app.request("/list?page=2")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ query: { page: "2" } })
  })

  test("default error response bounds and projects issues", async () => {
    const issues = Array.from({ length: 120 }, (_, index) => ({
      message: `issue ${index}`,
      path: ["field", index],
      input: `secret-${index}`,
      expected: "redacted",
    }))
    const schema: StandardSchemaV1 = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: () => ({ issues }),
      },
    }
    const app = createApp().post("/many", validate(schema), () => new Response("ok"))
    const res = await app.request("/many", { method: "POST" })
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(text).not.toContain("secret-")
    expect(text).not.toContain("redacted")
    const body = JSON.parse(text) as {
      error: { issues: Array<{ message: string; path: unknown[] }> }
    }
    expect(body.error.issues).toHaveLength(50)
    expect(body.error.issues[0]).toEqual({ message: "issue 0", path: ["field", 0] })
    expect(body.error.issues[49]).toEqual({ message: "issue 49", path: ["field", 49] })
  })

  test("default error response projects malformed issue entries safely", async () => {
    const schema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate: () => ({
          issues: [
            null,
            { message: 42, path: "not-an-array" },
            { message: "ok", path: [{ key: "field" }, { bad: true }, "tail"] },
          ] as any,
        }),
      },
    }
    const app = createApp().post("/issues", validate(schema), () => new Response("ok"))
    const res = await app.request("/issues", { method: "POST" })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: {
        code: "validation_failed",
        message: "Validation failed",
        issues: [
          { message: "Invalid input" },
          { message: "Invalid input" },
          { message: "ok", path: [{ key: "field" }, "tail"] },
        ],
      },
    })
  })

  test("custom onError still receives the original unbounded issues", async () => {
    const issues = Array.from({ length: 60 }, (_, index) => ({
      message: `issue ${index}`,
      input: "raw",
    }))
    let received: unknown
    const schema: StandardSchemaV1 = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: () => ({ issues }),
      },
    }
    const app = createApp().post(
      "/raw",
      validate(schema, {
        onError: (value) => {
          received = value
          return new Response("custom", { status: 422 })
        },
      }),
      () => new Response("ok"),
    )
    const res = await app.request("/raw", { method: "POST" })
    expect(res.status).toBe(422)
    expect(received).toBe(issues)
  })

  test("validates query strings", async () => {
    const pageSchema = objectSchema({ page: (v) => typeof v === "string" && /^\d+$/.test(v) })
    const app = createApp<{ body?: Record<string, unknown> }>().get(
      "/list",
      validate(pageSchema, { source: "query" }),
      ({ state }) => Response.json(state.body),
    )
    await withApp(app, async (base) => {
      const ok = await fetch(base + "/list?page=2")
      expect(ok.status).toBe(200)
      const bad = await fetch(base + "/list?page=abc")
      expect(bad.status).toBe(400)
    })
  })

  test("thenable schema results and onError responses resolve like promises", async () => {
    const thenableSchema: StandardSchemaV1<unknown, { name: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) =>
          customThenable({
            value: { name: (value as { name: string }).name },
          }),
      },
    }
    const app = createApp<{ body?: { name: string } }>()
      .use(body())
      .post(
        "/thenable",
        validate(thenableSchema),
        ({ state }) => Response.json(state.body),
      )
    const ok = await app.request("/thenable", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice" }),
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ name: "alice" })

    const seen: unknown[] = []
    const failingSchema: StandardSchemaV1 = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: () => customThenable({ issues: [{ message: "bad" }] }),
      },
    }
    const failed = createApp().post(
      "/fail",
      validate(failingSchema, {
        onError: (issues) => {
          seen.push(issues)
          return customThenable(
            Response.json({ custom: true }, { status: 422 }),
          )
        },
      }),
      () => new Response("ok"),
    )
    const failRes = await failed.request("/fail", { method: "POST" })
    expect(failRes.status).toBe(422)
    expect(await failRes.json()).toEqual({ custom: true })
    expect(seen).toEqual([[{ message: "bad" }]])
  })
})

describe("withJsonSchema", () => {
  const jsonSchema = {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
  }
  const responseJsonSchema = {
    type: "object",
    properties: { id: { type: "number" } },
  }
  const responseSchema = objectSchema({ id: (v) => typeof v === "number" })

  test("attaches metadata while preserving ~standard validate/version/vendor/types", () => {
    const original: StandardSchemaV1<{ name: string }, { name: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => ({ value: value as { name: string } }),
        types: { input: {} as { name: string }, output: {} as { name: string } },
      },
    }
    const attached = withJsonSchema(original, jsonSchema)
    expect(attached).not.toBe(original)
    expect(attached["~standard"]).toBe(original["~standard"])
    expect(attached["~standard"].version).toBe(1)
    expect(attached["~standard"].vendor).toBe("test")
    expect(attached["~standard"].validate({ name: "alice" })).toEqual({
      value: { name: "alice" },
    })
    expect(attached["~standard"].types).toBe(original["~standard"].types)
    expect(getAttachedJsonSchema(attached)).toBe(jsonSchema)
    expect(getAttachedJsonSchema(original)).toBeUndefined()

    expect(() => withJsonSchema(null as any, jsonSchema)).toThrow(TypeError)
    expect(() =>
      withJsonSchema({ "~standard": { version: 2, vendor: "x", validate: () => ({ value: 1 }) } } as any, jsonSchema),
    ).toThrow(TypeError)
    expect(() => withJsonSchema(original, null as any)).toThrow(TypeError)
    expect(() => withJsonSchema(original, [] as any)).toThrow(TypeError)
    expect(() => withJsonSchema(original, "nope" as any)).toThrow(TypeError)
    expect(() => withJsonSchema(original, true)).not.toThrow()
  })

  test("preserves class instances, getters, and non-enumerable descriptors", async () => {
    const standard = {
      version: 1 as const,
      vendor: "class",
      validate: (value: unknown) => ({ value: value as { id: number } }),
      types: { input: {} as unknown, output: {} as { id: number } },
    }
    class ClassSchema {
      get "~standard"() {
        return standard
      }
    }
    const instance = new ClassSchema()
    const attachedClass = withJsonSchema(instance, jsonSchema)
    expect(attachedClass).not.toBe(instance)
    expect(attachedClass).toBeInstanceOf(ClassSchema)
    expect(Object.getPrototypeOf(attachedClass)).toBe(ClassSchema.prototype)
    expect(attachedClass["~standard"]).toBe(standard)
    expect(getAttachedJsonSchema(attachedClass)).toBe(jsonSchema)
    expect(getAttachedJsonSchema(instance)).toBeUndefined()
    const reattached = withJsonSchema(attachedClass, { type: "string" })
    expect(getAttachedJsonSchema(reattached)).toEqual({ type: "string" })
    expect(getAttachedJsonSchema(attachedClass)).toBe(jsonSchema)

    const getter = () => standard
    const getterSchema = Object.defineProperty({}, "~standard", {
      get: getter,
      enumerable: true,
      configurable: true,
    }) as StandardSchemaV1
    const attachedGetter = withJsonSchema(getterSchema, jsonSchema)
    expect(Object.getOwnPropertyDescriptor(attachedGetter, "~standard")?.get).toBe(
      getter,
    )
    expect(attachedGetter["~standard"]).toBe(standard)
    expect(getAttachedJsonSchema(attachedGetter)).toBe(jsonSchema)
    expect(getAttachedJsonSchema(getterSchema)).toBeUndefined()

    const nonEnumerable: Record<PropertyKey, unknown> = {}
    Object.defineProperty(nonEnumerable, "~standard", {
      value: standard,
      enumerable: false,
      configurable: true,
    })
    const attachedNonEnumerable = withJsonSchema(
      nonEnumerable as unknown as StandardSchemaV1,
      jsonSchema,
    )
    expect(attachedNonEnumerable["~standard"]).toBe(standard)
    expect(
      Object.getOwnPropertyDescriptor(attachedNonEnumerable, "~standard")
        ?.enumerable,
    ).toBe(false)
    expect(getAttachedJsonSchema(attachedNonEnumerable)).toBe(jsonSchema)
    expect(getValidationMeta(validate(attachedNonEnumerable))?.jsonSchema).toBe(
      jsonSchema,
    )
    const res = await createApp()
      .use(body())
      .post("/class-schema", validate(attachedNonEnumerable), ({ state }) =>
        Response.json(state.body),
      )
      .request("/class-schema", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: 7 }),
      })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 7 })
  })

  test("validate() reads attached metadata and explicit jsonSchema overrides it", () => {
    const attached = withJsonSchema(userSchema, jsonSchema)
    expect(getValidationMeta(validate(attached))?.jsonSchema).toBe(jsonSchema)
    const override = { type: "string" }
    expect(
      getValidationMeta(validate(attached, { jsonSchema: override }))?.jsonSchema,
    ).toBe(override)
  })

  test("validateResponse() reads attached metadata per status and explicit jsonSchema overrides it", () => {
    const attached = withJsonSchema(userSchema, jsonSchema)
    const single = validateResponse(attached)
    expect(getResponseValidationMeta(single)?.jsonSchema).toEqual({
      "200": jsonSchema,
    })

    const otherJson = { type: "array", items: { type: "string" } }
    const other = withJsonSchema(responseSchema, otherJson)
    const mapped = validateResponse({ 200: attached, "4xx": other })
    expect(getResponseValidationMeta(mapped)?.jsonSchema).toEqual({
      "200": jsonSchema,
      "4xx": otherJson,
    })

    const override = { type: "string" }
    expect(
      getResponseValidationMeta(
        validateResponse(attached, { jsonSchema: override }),
      )?.jsonSchema,
    ).toEqual({ "200": override })

    const partialOverride = { type: "number" }
    expect(
      getResponseValidationMeta(
        validateResponse(
          { 200: attached, "4xx": other },
          { jsonSchema: { 200: partialOverride } },
        ),
      )?.jsonSchema,
    ).toEqual({ "200": partialOverride, "4xx": otherJson })
  })

  test("OpenAPI and MCP use attached JSON Schema metadata", async () => {
    const attachedBody = withJsonSchema(userSchema, jsonSchema)
    const attachedResponse = withJsonSchema(responseSchema, responseJsonSchema)
    const app = createApp()
      .use(body())
      .post(
        "/users",
        validate(attachedBody, { responseSchema: attachedResponse }),
        () => Response.json({ id: 1 }),
      )
    const document = generateOpenApi(app)
    const operation = document.paths["/users"]!.post!
    expect(operation.requestBody?.content["application/json"]?.schema).toEqual(
      jsonSchema,
    )
    expect(operation.responses["200"]?.content?.["application/json"]?.schema).toEqual(
      responseJsonSchema,
    )
    const tools = generateMcpTools(app)
    expect(tools[0]?.inputSchema.properties?.name).toEqual({ type: "string" })
    expect(tools[0]?.outputSchema).toEqual(responseJsonSchema)

    const responseApp = createApp().get(
      "/response",
      validateResponse(attachedResponse),
      () => Response.json({ id: 1 }),
    )
    const responseDocument = generateOpenApi(responseApp)
    expect(
      responseDocument.paths["/response"]!.get!.responses["200"]?.content?.[
        "application/json"
      ]?.schema,
    ).toEqual(responseJsonSchema)
    expect(generateMcpTools(responseApp)[0]?.outputSchema).toEqual(
      responseJsonSchema,
    )

    const res = await app.request("/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", age: 30 }),
    })
    expect(res.status).toBe(200)
  })
})
