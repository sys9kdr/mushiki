import { describe, expect, test } from "bun:test"
import { createApp, type StandardSchemaV1 } from "../index.ts"
import { body } from "./body.ts"
import { validateRequest } from "./validate-request.ts"
import { withJsonSchema } from "./validate.ts"
import {
  getMiddlewareMeta,
  getResponseValidationMeta,
  getValidationMeta,
} from "./route-meta.ts"
import { generateOpenApi } from "./openapi.ts"
import { generateMcpTools } from "./mcp.ts"

function objectSchema(
  fields: Record<string, (v: unknown) => boolean>,
): StandardSchemaV1<unknown, Record<string, unknown>> {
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

const pageSchema: StandardSchemaV1<unknown, { page: number }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => {
      const page = (value as Record<string, unknown> | null)?.page
      if (typeof page !== "string" || !/^\d+$/.test(page)) {
        return { issues: [{ message: "Invalid page", path: ["page"] }] }
      }
      return { value: { page: Number(page) } }
    },
    types: { input: {} as unknown, output: {} as { page: number } },
  },
}

const headerSchema = objectSchema({
  "x-api-key": (v) => typeof v === "string" && v.length > 0,
})

const cookieSchema = objectSchema({
  session: (v) => typeof v === "string" && v.length > 0,
})

describe("validateRequest", () => {
  test("parses body and validates multiple sources into intuitive state keys", async () => {
    const app = createApp().post(
      "/users/:id",
      validateRequest({
        params: paramSchema,
        query: pageSchema,
        headers: headerSchema,
        cookie: cookieSchema,
        body: userSchema,
      }),
      ({ state }) =>
        Response.json({
          id: state.params?.id,
          page: state.query?.page,
          apiKey: state.headers?.["x-api-key"],
          session: state.cookies?.session,
          body: state.body,
        }),
    )
    const res = await app.request(
      "/users/42?page=3",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": "secret",
          cookie: "session=ok",
        },
        body: JSON.stringify({ name: "alice", age: 30 }),
      },
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: 42,
      page: 3,
      apiKey: "secret",
      session: "ok",
      body: { name: "alice", age: 30 },
    })
  })

  test("query validation writes state.query without overwriting state.body", async () => {
    const app = createApp().post(
      "/items",
      validateRequest({ query: pageSchema, body: userSchema }),
      ({ state }) => Response.json({ query: state.query, body: state.body }),
    )
    const res = await app.request("/items?page=2", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", age: 30 }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      query: { page: 2 },
      body: { name: "alice", age: 30 },
    })
  })

  test("returns validation_failed for invalid sources and supports custom onError", async () => {
    let called = false
    const app = createApp().post(
      "/users",
      validateRequest({
        query: pageSchema,
        body: userSchema,
      }),
      () => {
        called = true
        return new Response("ok")
      },
    )
    const badQuery = await app.request("/users?page=abc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", age: 30 }),
    })
    expect(badQuery.status).toBe(400)
    expect(called).toBe(false)
    expect(await badQuery.json()).toEqual({
      error: {
        code: "validation_failed",
        message: "Validation failed",
        issues: [{ message: "Invalid page", path: ["page"] }],
      },
    })

    const badBody = await app.request("/users?page=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "", age: 30 }),
    })
    expect(badBody.status).toBe(400)
    expect(called).toBe(false)

    const custom = createApp().post(
      "/users",
      validateRequest({
        body: userSchema,
        onError: (issues) => Response.json({ issues }, { status: 422 }),
      }),
      () => new Response("ok"),
    )
    const res = await custom.request("/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "", age: 30 }),
    })
    expect(res.status).toBe(422)
  })

  test("preserves body parsing limits, verify, raw, and malformed JSON behavior", async () => {
    const limited = createApp().post(
      "/limited",
      validateRequest({ body: userSchema, limit: 10 }),
      () => new Response("ok"),
    )
    const tooLarge = await limited.request("/limited", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", age: 30 }),
    })
    expect(tooLarge.status).toBe(413)

    let verified = 0
    const verifiedApp = createApp().post(
      "/verified",
      validateRequest({
        body: userSchema,
        verify: () => { verified++; return true },
      }),
      () => new Response("ok"),
    )
    const verifiedRes = await verifiedApp.request("/verified", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", age: 30 }),
    })
    expect(verifiedRes.status).toBe(200)
    expect(verified).toBe(1)

    const rejected = createApp().post(
      "/rejected",
      validateRequest({ body: userSchema, verify: () => false }),
      () => new Response("ok"),
    )
    const rejectedRes = await rejected.request("/rejected", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", age: 30 }),
    })
    expect(rejectedRes.status).toBe(400)

    const rawApp = createApp().post(
      "/raw",
      validateRequest({ body: userSchema, raw: true }),
      ({ state }) =>
        Response.json({
          body: state.body,
          raw: new TextDecoder().decode(state.rawBody),
        }),
    )
    const rawRes = await rawApp.request("/raw", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", age: 30 }),
    })
    expect(rawRes.status).toBe(200)
    expect(await rawRes.json()).toEqual({
      body: { name: "alice", age: 30 },
      raw: JSON.stringify({ name: "alice", age: 30 }),
    })

    const rawFalseApp = createApp().post(
      "/raw-false",
      validateRequest({ body: userSchema, raw: false }),
      ({ state }) =>
        Response.json({
          hasRaw: Object.hasOwn(state, "rawBody"),
          raw: (state as { rawBody?: Uint8Array }).rawBody ?? null,
        }),
    )
    const rawFalseRes = await rawFalseApp.request("/raw-false", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", age: 30 }),
    })
    expect(rawFalseRes.status).toBe(200)
    expect(await rawFalseRes.json()).toEqual({ hasRaw: false, raw: null })

    const malformed = await limited.request("/limited", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    })
    expect(malformed.status).toBe(400)
  })

  test("reuses an existing body() cache without re-reading the request", async () => {
    const app = createApp()
      .use(body())
      .post(
        "/cached",
        validateRequest({ body: userSchema }),
        ({ state }) => Response.json(state.body),
      )
    const res = await app.request("/cached", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", age: 30 }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: "alice", age: 30 })
  })

  test("collects every source validation and response metadata for inspect/OpenAPI/MCP", () => {
    const paramJson = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    }
    const bodyJson = {
      type: "object",
      properties: { name: { type: "string" }, age: { type: "number" } },
      required: ["name", "age"],
    }
    const queryJson = {
      type: "object",
      properties: { page: { type: "string" } },
      required: ["page"],
    }
    const responseJson = {
      type: "object",
      properties: { id: { type: "number" } },
      required: ["id"],
    }
    const errorJson = {
      type: "object",
      properties: { message: { type: "string" } },
    }
    const app = createApp().post(
      "/items/:id",
      validateRequest({
        params: withJsonSchema(paramSchema, paramJson),
        query: withJsonSchema(pageSchema, queryJson),
        body: withJsonSchema(userSchema, bodyJson),
        response: {
          200: withJsonSchema(paramSchema, responseJson),
          400: withJsonSchema(userSchema, errorJson),
        },
      }),
      () => Response.json({ id: 1 }),
    )

    const route = app.inspect()[0]!
    expect(route.validations.map((validation) => validation.source)).toEqual([
      "params",
      "query",
      "body",
    ])
    expect(route.validations.map((validation) => validation.stateKey)).toEqual([
      "params",
      "query",
      "body",
    ])
    expect(route.validations[0]?.jsonSchema).toEqual(paramJson)
    expect(route.validations[2]?.jsonSchema).toEqual(bodyJson)
    expect(route.middlewares[0]?.validations).toHaveLength(3)
    expect(route.middlewares[0]?.validation?.source).toBe("params")
    expect(route.responseValidations).toHaveLength(1)
    expect(route.responseValidations[0]?.jsonSchema).toEqual({
      "200": responseJson,
      "400": errorJson,
    })

    const middleware = validateRequest({
      params: paramSchema,
      body: userSchema,
      response: { 200: paramSchema },
    })
    expect(getMiddlewareMeta(middleware)?.validations).toHaveLength(2)
    expect(
      getMiddlewareMeta(middleware)?.validations?.map((v) => v.source),
    ).toEqual(["params", "body"])
    expect(getValidationMeta(middleware)?.source).toBe("params")
    expect(getResponseValidationMeta(middleware)?.responses).toEqual({
      "200": paramSchema,
    })

    const document = generateOpenApi(app)
    const operation = document.paths["/items/{id}"]!.post!
    expect(
      operation.parameters?.find((parameter) => parameter.name === "id")?.schema,
    ).toEqual({ type: "string" })
    expect(
      operation.parameters?.find((parameter) => parameter.name === "page")?.schema,
    ).toEqual({ type: "string" })
    expect(operation.requestBody?.content["application/json"]?.schema).toEqual(
      bodyJson,
    )
    expect(
      operation.responses["200"]?.content?.["application/json"]?.schema,
    ).toEqual(responseJson)
    expect(
      operation.responses["400"]?.content?.["application/json"]?.schema,
    ).toEqual(errorJson)

    const tool = generateMcpTools(app)[0]!
    expect(tool.inputSchema.properties?.id).toEqual({ type: "string" })
    expect(tool.inputSchema.properties?.page).toEqual({ type: "string" })
    expect(tool.inputSchema.properties?.name).toEqual({ type: "string" })
    expect(tool.inputSchema.properties?.age).toEqual({ type: "number" })
    expect(tool.inputSchema.required).toContain("id")
    expect(tool.outputSchema).toEqual(responseJson)
  })

  test("single response metadata supports Standard Schema and JSON Schema", () => {
    const responseJson = {
      type: "object",
      properties: { name: { type: "string" } },
    }
    const responseSchema = objectSchema({ name: (v) => typeof v === "string" })
    const app = createApp()
      .post(
        "/schema-response",
        validateRequest({ body: userSchema, response: responseSchema }),
        () => Response.json({ name: "alice" }),
      )
      .post(
        "/attached-response",
        validateRequest({
          body: userSchema,
          response: withJsonSchema(responseSchema, responseJson),
        }),
        () => Response.json({ name: "alice" }),
      )
      .post(
        "/json-response",
        validateRequest({ body: userSchema, response: responseJson }),
        () => Response.json({ name: "alice" }),
      )


    const route = app.inspect().find((entry) => entry.path === "/schema-response")!
    expect(route.responseValidations[0]?.responses).toEqual({
      "200": responseSchema,
    })

    const document = generateOpenApi(app)
    expect(
      document.paths["/attached-response"]!.post!.responses["200"]?.content?.[
        "application/json"
      ]?.schema,
    ).toEqual(responseJson)
    expect(
      document.paths["/json-response"]!.post!.responses["200"]?.content?.[
        "application/json"
      ]?.schema,
    ).toEqual(responseJson)
    expect(
      generateMcpTools(app).find((tool) => tool.name === "postAttachedResponse")
        ?.outputSchema,
    ).toEqual(responseJson)
  })

  test("single JSON Schema with top-level default keyword stays a single schema", () => {
    const responseJson = { type: "string", default: "x" }
    const middleware = validateRequest({ response: responseJson })
    const meta = getResponseValidationMeta(middleware)!
    expect(meta.jsonSchema).toEqual({ "200": responseJson })
    expect(Object.keys(meta.responses)).toEqual(["200"])
    const placeholder = meta.responses["200"]!
    expect(placeholder).not.toBe(responseJson)
    expect(placeholder["~standard"].version).toBe(1)
    expect(typeof placeholder["~standard"].validate).toBe("function")
    expect(() => placeholder["~standard"].validate("x")).not.toThrow()
    expect(() => validateRequest({ response: { default: "fallback" } })).not.toThrow()

    const app = createApp().get(
      "/json-default",
      middleware,
      () => new Response("x", { headers: { "content-type": "text/plain" } }),
    )
    const document = generateOpenApi(app)
    expect(
      document.paths["/json-default"]!.get!.responses["200"]?.content?.[
        "application/json"
      ]?.schema,
    ).toEqual(responseJson)
    expect(generateMcpTools(app)[0]?.outputSchema).toEqual(responseJson)
  })

  test("validates limit, raw, verify, and onError eagerly even without body", () => {
    for (const limit of [-1, Number.NaN, "5" as any]) {
      expect(() => validateRequest({ limit })).toThrow(TypeError)
      expect(() => validateRequest({ query: pageSchema, limit })).toThrow(TypeError)
    }
    expect(() => validateRequest({ raw: "yes" as any })).toThrow(TypeError)
    expect(() => validateRequest({ verify: "nope" as any })).toThrow(TypeError)
    expect(() => validateRequest({ onError: "nope" as any })).toThrow(TypeError)
    expect(() => validateRequest({ limit: 10, raw: true, verify: () => true })).not.toThrow()
  })

  test("response-only middleware attaches response metadata through existing paths", () => {
    const responseSchema = objectSchema({ name: (v) => typeof v === "string" })
    const responseJson = {
      type: "object",
      properties: { name: { type: "string" } },
    }
    const app = createApp()
      .get(
        "/schema-only",
        validateRequest({ response: responseSchema }),
        () => Response.json({ name: "alice" }),
      )
      .get(
        "/json-only",
        validateRequest({ response: responseJson }),
        () => Response.json({ name: "alice" }),
      )
    const inspections = app.inspect()
    expect(inspections[0]?.validations).toEqual([])
    expect(inspections[0]?.responseValidations[0]?.responses).toEqual({
      "200": responseSchema,
    })
    expect(inspections[1]?.responseValidations[0]?.jsonSchema).toEqual({
      "200": responseJson,
    })
    const document = generateOpenApi(app)
    expect(
      document.paths["/schema-only"]!.get!.responses["200"]?.content?.[
        "application/json"
      ]?.schema,
    ).toEqual({})
    expect(
      document.paths["/json-only"]!.get!.responses["200"]?.content?.[
        "application/json"
      ]?.schema,
    ).toEqual(responseJson)
    expect(
      generateMcpTools(app).find((tool) => tool.name === "getJsonOnly")
        ?.outputSchema,
    ).toEqual(responseJson)
  })

  test("response maps ignore explicit undefined values", () => {
    const middleware = validateRequest({
      response: { 200: userSchema, 201: undefined },
    })
    expect(getResponseValidationMeta(middleware)?.responses).toEqual({
      "200": userSchema,
    })
    expect(() =>
      validateRequest({ response: { 200: undefined } }),
    ).toThrow(TypeError)
  })

  test("empty options passes through and exposes metadata helpers", async () => {
    const middleware = validateRequest({})
    const app = createApp().get("/empty", middleware, () => new Response("ok"))
    const res = await app.request("/empty")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("ok")
    const [route] = app.inspect()
    expect(route!.validations).toEqual([])
    expect(route!.responseValidations).toEqual([])
  })

  test("construction validates options, schemas, and metadata shapes", () => {
    expect(() => validateRequest(null as any)).toThrow(TypeError)
    expect(() => validateRequest([] as any)).toThrow(TypeError)
    expect(() => validateRequest({ params: null as any })).toThrow(TypeError)
    expect(() => validateRequest({ query: { "~standard": { version: 2 } } as any })).toThrow(
      TypeError,
    )
    expect(() => validateRequest({ headers: "nope" as any })).toThrow(TypeError)
    expect(() => validateRequest({ cookie: 1 as any })).toThrow(TypeError)
    expect(() => validateRequest({ body: "nope" as any })).toThrow(TypeError)
    expect(() => validateRequest({ body: { schema: "nope" } as any })).toThrow(
      TypeError,
    )
    expect(() => validateRequest({ body: userSchema, onError: "nope" as any })).toThrow(
      TypeError,
    )
    expect(() => validateRequest({ response: 123 as any })).toThrow(TypeError)
    expect(() =>
      validateRequest({ response: { abc: userSchema } as any }),
    ).toThrow(TypeError)
    expect(() =>
      validateRequest({
        response: { "2xx": userSchema, "2XX": userSchema } as any,
      }),
    ).toThrow(TypeError)
    expect(() =>
      validateRequest({ response: { 200: null as any } as any }),
    ).toThrow(TypeError)

    expect(() => validateRequest({ body: userSchema, limit: -1 })).toThrow(TypeError)
    expect(() => validateRequest({ body: userSchema, raw: "yes" as any })).toThrow(
      TypeError,
    )
    expect(() =>
      validateRequest({ body: userSchema, verify: "nope" as any }),
    ).toThrow(TypeError)
    expect(() => validateRequest({ response: true })).not.toThrow()
  })


})
