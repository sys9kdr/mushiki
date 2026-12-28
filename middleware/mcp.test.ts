import { describe, expect, test } from "bun:test"
import { createApp, type StandardSchemaV1 } from "../index.ts"
import { defineRequestBodyMeta, defineResponseMeta } from "./route-meta.ts"
import { validateResponse } from "./validate-response.ts"
import { validate, withJsonSchema } from "./validate.ts"
import { generateMcpTools } from "./mcp.ts"

const schema: StandardSchemaV1<unknown, unknown> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value }),
  },
}

describe("generateMcpTools", () => {
  test("generates tools from route metadata and validation schemas", () => {
    const app = createApp()
      .describe("/users/:id", {
        summary: "Get user",
        description: "Fetch one user",
        operationId: "getUser",
        tags: ["users"],
      })
      .get(
        "/users/:id",
        validate(schema, {
          source: "params",
          jsonSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        }),
        validate(schema, {
          source: "query",
          stateKey: "query",
          jsonSchema: {
            type: "object",
            properties: { expand: { type: "boolean" } },
            required: ["expand"],
          },
        }),
        () => new Response("ok"),
      )
      .describe("/users", {
        summary: "Create user",
        operationId: "create-user",
      })
      .post(
        "/users",
        validate(schema, {
          source: "body",
          jsonSchema: {
            type: "object",
            properties: {
              name: { type: "string" },
              age: { type: "integer" },
            },
            required: ["name"],
          },
        }),
        validate(schema, {
          source: "headers",
          jsonSchema: {
            type: "object",
            properties: { "x-api-key": { type: "string" } },
            required: ["x-api-key"],
          },
        }),
        validate(schema, {
          source: "cookie",
          jsonSchema: {
            type: "object",
            properties: { session: { type: "string" } },
          },
        }),
        () => new Response("created"),
      )

    const tools = generateMcpTools(app)
    expect(tools).toHaveLength(2)
    expect(tools[0]).toEqual({
      name: "getUser",
      description: "Fetch one user",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          expand: { type: "boolean" },
        },
        required: ["id", "expand"],
      },
    })
    expect(tools[1]).toEqual({
      name: "create-user",
      description: "Create user",
      inputSchema: {
        type: "object",
        properties: {
          "x-api-key": { type: "string" },
          session: { type: "string" },
          name: { type: "string" },
          age: { type: "integer" },
        },
        required: ["x-api-key", "name"],
      },
    })
  })

  test("falls back for non-object bodies and missing schemas, and supports overrides", () => {
    const app = createApp()
      .describe("/raw", {
        summary: "Raw body",
        requestBody: { type: "string" },
        mcp: {
          name: "custom_tool",
          description: "Custom description",
          inputSchema: {
            type: "object",
            properties: { value: { type: "string" } },
            required: ["value"],
          },
        },
      })
      .post("/raw", validate(schema, { source: "body" }), () => new Response("ok"))
      .describe("/fallback", {
        mcp: { enabled: false },
      })
      .get("/fallback", () => new Response("ok"))
      .describe("/hidden", { hidden: true })
      .get("/hidden", () => new Response("ok"))
      .get(
        "/query-fallback",
        validate(schema, { source: "query" }),
        validate(schema, { source: "body" }),
        () => new Response("ok"),
      )
      .get("/wildcard/*", () => new Response("ok"))
      .get("/plain", () => new Response("ok"))

    const tools = generateMcpTools(app)
    expect(tools.map((tool) => tool.name)).toEqual([
      "custom_tool",
      "getQueryFallback",
      "getWildcardWildcard",
      "getPlain",
    ])
    expect(tools[0]).toEqual({
      name: "custom_tool",
      description: "Custom description",
      inputSchema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
      },
    })
    expect(tools[1]!.inputSchema).toEqual({
      type: "object",
      properties: {
        query: { type: "object" },
        body: { type: "object" },
      },
      required: ["body"],
    })
    expect(tools[2]!.inputSchema).toEqual({
      type: "object",
      properties: { wildcard: { type: "string" } },
      required: ["wildcard"],
    })
    expect(tools[3]!.description).toBe("GET /plain")
    expect(tools[3]!.inputSchema).toEqual({ type: "object" })

    const included = generateMcpTools(app, { includeHidden: true })
    expect(included.map((tool) => tool.name)).toContain("getHidden")
  })

  test("applies prefixes, sanitizes names, deduplicates, and filters tools", () => {
    const app = createApp()
      .describe("/a", { operationId: "same name!" })
      .get("/a", () => new Response("a"))
      .describe("/b", { operationId: "same name!" })
      .get("/b", () => new Response("b"))
      .describe("/c", { operationId: "1starts-with-digit" })
      .get("/c", () => new Response("c"))
      .describe("/d", { operationId: "!!!", mcp: { name: "" } })
      .get("/d", () => new Response("d"))
      .get("/e", () => new Response("e"))

    const tools = generateMcpTools(app, { namePrefix: "api_" })
    expect(tools.map((tool) => tool.name)).toEqual([
      "api_same_name",
      "api_same_name_2",
      "api__1starts-with-digit",
      "api_tool",
      "api_getE",
    ])

    const filtered = generateMcpTools(app, {
      filter: (inspection, method) => method === "GET" && inspection.path !== "/b",
    })
    expect(filtered.some((tool) => tool.name.startsWith("same_name"))).toBe(true)
    expect(filtered).toHaveLength(4)
  })

  test("normalizes boolean input schemas", () => {
    const app = createApp()
      .describe("/bool", { mcp: { inputSchema: true } })
      .get("/bool", () => new Response("ok"))
      .describe("/bool-body", { requestBody: true })
      .post("/bool-body", () => new Response("ok"))
    expect(generateMcpTools(app)[0]!.inputSchema).toEqual({ type: "object" })
    expect(generateMcpTools(app)[1]!.inputSchema).toEqual({
      type: "object",
      properties: { body: true },
      required: ["body"],
    })
  })

  test("derives outputSchema from response metadata with explicit precedence", () => {
    const explicitSchema = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    }
    const fallbackSchema = {
      type: "object",
      properties: { ok: { type: "boolean" } },
    }
    const app = createApp()
      .describe("/single", { responses: { "200": { schema: explicitSchema } } })
      .get("/single", validateResponse(schema), () => new Response("ok"))
      .get("/derived", validateResponse(schema), () => new Response("ok"))
      .describe("/explicit-desc", { responses: { "200": { description: "Only description" } } })
      .get("/explicit-desc", validateResponse(schema), () => new Response("ok"))
      .get(
        "/fallback",
        validate(schema, { responseSchema: fallbackSchema }),
        () => new Response("ok"),
      )
      .get("/plain", () => new Response("ok"))
      .get("/class", validateResponse({ "2xx": schema }), () => new Response("ok"))

    const tools = generateMcpTools(app)
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    expect(byName.get("getSingle")!.outputSchema).toEqual(explicitSchema)
    expect(byName.get("getDerived")!.outputSchema).toEqual({})
    expect(byName.get("getExplicitDesc")!.outputSchema).toEqual({})
    expect(byName.get("getFallback")!.outputSchema).toEqual(fallbackSchema)
    expect(byName.get("getPlain")!.outputSchema).toBeUndefined()
    expect(byName.get("getClass")!.outputSchema).toEqual({})
  })

  test("uses case-insensitive response status keys and validateResponse jsonSchema metadata", () => {
    const explicitJson = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    }
    const derivedJson = {
      type: "object",
      properties: { ok: { type: "boolean" } },
    }
    const classJson = { type: "array", items: { type: "number" } }
    const app = createApp()
      .describe("/explicit-class", { responses: { "2xx": { schema: explicitJson } } })
      .get("/explicit-class", () => new Response("ok"))
      .describe("/patched", { responses: { "2xx": { schema: { type: "string" } } } })
      .describe("/patched", { responses: { "2XX": { schema: explicitJson } } })
      .get("/patched", () => new Response("ok"))
      .get(
        "/derived-single",
        validateResponse(schema, { jsonSchema: derivedJson }),
        () => new Response("ok"),
      )
      .get(
        "/derived-class",
        validateResponse(
          { "2xx": schema, "4xx": schema },
          { jsonSchema: { "2XX": classJson } },
        ),
        () => new Response("ok"),
      )
      .describe("/desc-only", { responses: { "200": { description: "Only description" } } })
      .get(
        "/desc-only",
        validateResponse(schema, { jsonSchema: derivedJson }),
        () => new Response("ok"),
      )
      .describe("/explicit-wins", { responses: { "200": { schema: explicitJson } } })
      .get(
        "/explicit-wins",
        validateResponse(schema, { jsonSchema: derivedJson }),
        () => new Response("ok"),
      )

    const byName = new Map(
      generateMcpTools(app).map((tool) => [tool.name, tool]),
    )
    expect(byName.get("getExplicitClass")!.outputSchema).toEqual(explicitJson)
    expect(byName.get("getPatched")!.outputSchema).toEqual(explicitJson)
    expect(byName.get("getDerivedSingle")!.outputSchema).toEqual(derivedJson)
    expect(byName.get("getDerivedClass")!.outputSchema).toEqual(classJson)
    expect(byName.get("getDescOnly")!.outputSchema).toEqual(derivedJson)
    expect(byName.get("getExplicitWins")!.outputSchema).toEqual(explicitJson)
  })

  test("treats optional route params as optional input properties", () => {
    const app = createApp()
      .get(
        "/users/:id?",
        validate(schema, {
          source: "params",
          jsonSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        }),
        validate(schema, {
          source: "query",
          stateKey: "query",
          jsonSchema: {
            type: "object",
            properties: { page: { type: "integer" } },
            required: ["page"],
          },
        }),
        () => new Response("ok"),
      )
      .get("/teams/:teamId/members/:memberId?", () => new Response("ok"))

    const tools = generateMcpTools(app)
    expect(tools[0]!.inputSchema).toEqual({
      type: "object",
      properties: {
        id: { type: "string" },
        page: { type: "integer" },
      },
      required: ["page"],
    })
    expect(tools[1]!.inputSchema).toEqual({
      type: "object",
      properties: {
        teamId: { type: "string" },
        memberId: { type: "string" },
      },
      required: ["teamId"],
    })
  })

  test("uses attached withJsonSchema metadata for inputs and outputs", () => {
    const queryJson = {
      type: "object",
      properties: { page: { type: "integer" } },
      required: ["page"],
    }
    const bodyJson = {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    }
    const responseJson = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    }
    const explicitJson = { type: "string" }
    const app = createApp()
      .post(
        "/attached",
        validate(withJsonSchema(schema, queryJson), {
          source: "query",
          stateKey: "query",
        }),
        validate(withJsonSchema(schema, bodyJson), { source: "body" }),
        validateResponse(withJsonSchema(schema, responseJson)),
        () => new Response("ok"),
      )
      .get(
        "/explicit-wins",
        validate(withJsonSchema(schema, bodyJson), {
          source: "query",
          stateKey: "query",
          jsonSchema: explicitJson,
        }),
        () => new Response("ok"),
      )
      .describe("/meta", {
        requestBody: { schema: withJsonSchema(schema, bodyJson) },
        responses: { "200": { schema: withJsonSchema(schema, responseJson) } },
      })
      .post("/meta", () => new Response("ok"))

    const byName = new Map(generateMcpTools(app).map((tool) => [tool.name, tool]))
    const attached = byName.get("postAttached")!
    expect(attached.inputSchema).toEqual({
      type: "object",
      properties: {
        page: { type: "integer" },
        name: { type: "string" },
      },
      required: ["page", "name"],
    })
    expect(attached.outputSchema).toEqual(responseJson)
    expect(byName.get("getExplicitWins")!.inputSchema).toEqual({
      type: "object",
      properties: { query: explicitJson },
    })
    const meta = byName.get("postMeta")!
    expect(meta.inputSchema).toEqual({
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    })
    expect(meta.outputSchema).toEqual(responseJson)
  })

  test("request body metadata overrides inferred body schema", () => {
    const app = createApp()
      .describe("/body-meta", {
        requestBody: {
          required: false,
          schema: {
            type: "object",
            properties: { custom: { type: "number" } },
            required: ["custom"],
          },
        },
      })
      .post(
        "/body-meta",
        validate(schema, {
          source: "body",
          jsonSchema: {
            type: "object",
            properties: { inferred: { type: "string" } },
          },
        }),
        () => new Response("ok"),
      )
    expect(generateMcpTools(app)[0]!.inputSchema).toEqual({
      type: "object",
      properties: { custom: { type: "number" } },
      required: ["custom"],
    })
  })

  test("branded metadata is recognized in MCP input and output generation", () => {
    const explicitResponse = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    }
    const app = createApp()
      .describe("/branded-body", {
        requestBody: defineRequestBodyMeta({
          description: "Branded body",
          required: false,
          schema: {
            type: "object",
            properties: { branded: { type: "number" } },
            required: ["branded"],
          },
        }),
      })
      .post(
        "/branded-body",
        validate(schema, {
          source: "body",
          jsonSchema: {
            type: "object",
            properties: { inferred: { type: "string" } },
          },
        }),
        () => new Response("ok"),
      )
      .describe("/plain-body", {
        requestBody: { description: "Plain body", type: "object" },
      })
      .post("/plain-body", () => new Response("ok"))
      .describe("/branded-response", {
        responses: { "200": defineResponseMeta({ schema: explicitResponse }) },
      })
      .get("/branded-response", () => new Response("ok"))

    const byName = new Map(
      generateMcpTools(app).map((tool) => [tool.name, tool]),
    )
    expect(byName.get("postBrandedBody")!.inputSchema).toEqual({
      type: "object",
      properties: { branded: { type: "number" } },
      required: ["branded"],
    })
    expect(byName.get("postPlainBody")!.inputSchema).toEqual({
      type: "object",
      properties: {
        body: { description: "Plain body", type: "object" },
      },
      required: ["body"],
    })
    expect(byName.get("getBrandedResponse")!.outputSchema).toEqual(explicitResponse)
  })
})
