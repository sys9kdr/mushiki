import { describe, expect, test } from "bun:test"
import { createApp, type StandardSchemaV1 } from "../index.ts"
import { defineRequestBodyMeta, defineResponseMeta } from "./route-meta.ts"
import { validateResponse } from "./validate-response.ts"
import { validate, withJsonSchema } from "./validate.ts"
import { generateOpenApi } from "./openapi.ts"
import { generateLlmsTxt as openapiLlmsTxt } from "./openapi.ts"
import { generateLlmsTxt } from "./llms.ts"

const schema: StandardSchemaV1<unknown, unknown> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value }),
  },
}

const userBodySchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    age: { type: "integer" },
  },
  required: ["name"],
}

describe("generateOpenApi", () => {
  test("generates paths, parameters, request bodies, responses, and metadata", () => {
    const app = createApp()
      .use(
        "/users/:id",
        validate(schema, {
          source: "cookie",
          jsonSchema: {
            type: "object",
            properties: { session: { type: "string" } },
          },
        }),
      )
      .describe("/users/:id", {
        summary: "Get user",
        description: "Fetch one user",
        tags: ["users"],
        operationId: "getUser",
        deprecated: true,
        security: [{ bearerAuth: [] }],
        externalDocs: { url: "https://example.com/users" },
        extensions: { "x-rate-limit": 100, ignored: "not an extension" },
        responses: {
          "200": {
            description: "The user",
            contentType: "application/json",
            headers: { "x-request-id": { description: "Request id" } },
            schema: { type: "object", properties: { id: { type: "string" } } },
          },
          "404": { description: "Not found" },
        },
      })
      .get(
        "/users/:id",
        validate(schema, {
          source: "params",
          jsonSchema: {
            type: "object",
            properties: { id: { type: "string", pattern: "^[0-9]+$" } },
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
        validate(schema, {
          source: "headers",
          jsonSchema: {
            type: "object",
            properties: { "X-Trace": { type: "string" } },
            required: ["X-Trace"],
          },
        }),
        () => new Response("ok"),
      )
      .post(
        "/users",
        validate(schema, { source: "body", jsonSchema: userBodySchema }),
        () => new Response("created"),
      )

    const doc = generateOpenApi(app, {
      info: {
        title: "Users API",
        version: "2.0.0",
        description: "User service",
        summary: "Users",
        termsOfService: "https://example.com/terms",
        contact: { name: "API team" },
        license: { name: "MIT" },
      },
      servers: [{ url: "https://api.example.com" }],
      tags: [{ name: "users", description: "Users" }],
      externalDocs: { url: "https://example.com/docs" },
    })

    expect(doc.openapi).toBe("3.1.0")
    expect(doc.info).toEqual({
      title: "Users API",
      version: "2.0.0",
      description: "User service",
      summary: "Users",
      termsOfService: "https://example.com/terms",
      contact: { name: "API team" },
      license: { name: "MIT" },
    })
    expect(doc.servers).toEqual([{ url: "https://api.example.com" }])
    expect(doc.tags).toEqual([{ name: "users", description: "Users" }])
    expect(doc.externalDocs).toEqual({ url: "https://example.com/docs" })

    const get = doc.paths["/users/{id}"]!.get!
    expect(get.operationId).toBe("getUser")
    expect(get.summary).toBe("Get user")
    expect(get.description).toBe("Fetch one user")
    expect(get.tags).toEqual(["users"])
    expect(get.deprecated).toBe(true)
    expect(get.security).toEqual([{ bearerAuth: [] }])
    expect(get.externalDocs).toEqual({ url: "https://example.com/users" })
    expect(get["x-rate-limit"]).toBe(100)
    expect((get as Record<string, unknown>).ignored).toBeUndefined()
    expect(get.parameters).toEqual([
      {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "string", pattern: "^[0-9]+$" },
      },
      {
        name: "expand",
        in: "query",
        required: true,
        schema: { type: "boolean" },
      },
      {
        name: "x-trace",
        in: "header",
        required: true,
        schema: { type: "string" },
      },
      {
        name: "session",
        in: "cookie",
        schema: { type: "string" },
      },
    ])
    expect(get.responses["200"]).toEqual({
      description: "The user",
      content: {
        "application/json": {
          schema: { type: "object", properties: { id: { type: "string" } } },
        },
      },
      headers: { "x-request-id": { description: "Request id" } },
    })
    expect(get.responses["404"]).toEqual({ description: "Not found" })
    expect(get.responses["400"]!.description).toBe("Validation failed")

    const post = doc.paths["/users"]!.post!
    expect(post.operationId).toBe("postUsers")
    expect(post.requestBody).toEqual({
      required: true,
      content: {
        "application/json": { schema: userBodySchema },
      },
    })
    expect(post.responses["200"]).toEqual({ description: "OK" })
    expect(post.responses["400"]!.description).toBe("Validation failed")
  })

  test("falls back to generic schemas when Standard Schema has no JSON Schema", () => {
    const app = createApp()
      .get(
        "/search/:term",
        validate(schema, { source: "query" }),
        validate(schema, { source: "headers" }),
        validate(schema, { source: "cookie" }),
        () => new Response("ok"),
      )
      .post(
        "/items",
        validate(schema, { source: "body" }),
        validate(schema, { source: "body", responseSchema: schema }),
        () => new Response("ok"),
      )

    const doc = generateOpenApi(app)
    expect(doc.info).toEqual({ title: "API", version: "1.0.0" })
    const get = doc.paths["/search/{term}"]!.get!
    expect(get.parameters).toEqual([
      { name: "term", in: "path", required: true, schema: { type: "string" } },
      {
        name: "query",
        in: "query",
        schema: { type: "object" },
        style: "deepObject",
        explode: true,
      },
      { name: "headers", in: "header", schema: { type: "object" } },
      { name: "cookie", in: "cookie", schema: { type: "object" } },
    ])
    const post = doc.paths["/items"]!.post!
    expect(post.requestBody).toEqual({
      required: true,
      content: { "application/json": { schema: { type: "object" } } },
    })
    expect(post.responses["200"]).toEqual({
      description: "OK",
      content: { "application/json": { schema: {} } },
    })
  })

  test("supports requestBody and response overrides, per-method metadata, and hidden routes", () => {
    const app = createApp()
      .describe("/items", {
        summary: "Items",
        responses: {
          "201": { schema: { type: "array", items: { type: "string" } } },
          "400": { description: "Already documented" },
        },
        requestBody: {
          description: "Custom body",
          required: false,
          contentType: "application/vnd.api+json",
          schema: { type: "object", properties: { data: { type: "string" } } },
        },
        operations: {
          POST: { operationId: "createItem", summary: "Create item" },
          DELETE: { hidden: true, operationId: "deleteItem" },
        },
      })
      .post("/items", validate(schema), () => new Response("ok"))
      .delete("/items", () => new Response("ok"))
      .describe("/hidden", { hidden: true })
      .get("/hidden", () => new Response("ok"))
      .describe("/raw-body", { requestBody: { type: "string" } })
      .put("/raw-body", () => new Response("ok"))
      .describe("/ok-schema", {
        responses: { "200": { description: "Wrapped" } },
      })
      .get(
        "/ok-schema",
        validate(schema, { responseSchema: { type: "object", properties: { ok: { type: "boolean" } } } }),
        () => new Response("ok"),
      )
      .describe("/error-only", {
        responses: { "422": { description: "Invalid" } },
      })
      .get(
        "/error-only",
        validate(schema, { responseSchema: schema }),
        () => new Response("ok"),
      )
      .describe("/std-response", {
        responses: {
          "200": { schema },
          "201": { type: "string", description: "Raw schema" },
        },
      })
      .get("/std-response", () => new Response("ok"))
      .describe("/desc-only", {
        responses: {
          "200": { description: "Only a description" },
          "204": { type: "null" },
        },
        requestBody: { description: "Description-only body" },
      })
      .get("/desc-only", () => new Response("ok"))

    const doc = generateOpenApi(app)
    const post = doc.paths["/items"]!.post!
    expect(post.operationId).toBe("createItem")
    expect(post.summary).toBe("Create item")
    expect(post.requestBody).toEqual({
      description: "Custom body",
      required: false,
      content: {
        "application/vnd.api+json": {
          schema: { type: "object", properties: { data: { type: "string" } } },
        },
      },
    })
    expect(post.responses["201"]).toEqual({
      description: "OK",
      content: {
        "application/json": {
          schema: { type: "array", items: { type: "string" } },
        },
      },
    })
    expect(post.responses["400"]).toEqual({ description: "Already documented" })
    expect(post.responses["200"]).toBeUndefined()
    expect(doc.paths["/items"]!.delete).toBeUndefined()
    expect(doc.paths["/hidden"]).toBeUndefined()

    const included = generateOpenApi(app, { includeHidden: true })
    expect(included.paths["/hidden"]!.get!.operationId).toBe("getHidden")
    expect(included.paths["/items"]!.delete!.operationId).toBe("deleteItem")

    const rawBody = doc.paths["/raw-body"]!.put!
    expect(rawBody.requestBody).toEqual({
      required: true,
      content: { "application/json": { schema: { type: "string" } } },
    })
    expect(doc.paths["/ok-schema"]!.get!.responses["200"]).toEqual({
      description: "Wrapped",
      content: {
        "application/json": {
          schema: { type: "object", properties: { ok: { type: "boolean" } } },
        },
      },
    })
    expect(doc.paths["/error-only"]!.get!.responses["422"]).toEqual({
      description: "Invalid",
    })
    expect(doc.paths["/error-only"]!.get!.responses["200"]).toEqual({
      description: "OK",
      content: { "application/json": { schema: {} } },
    })
    expect(doc.paths["/std-response"]!.get!.responses["200"]).toEqual({
      description: "OK",
      content: { "application/json": { schema: {} } },
    })
    expect(doc.paths["/std-response"]!.get!.responses["201"]).toEqual({
      description: "Raw schema",
      content: { "application/json": { schema: { type: "string", description: "Raw schema" } } },
    })
    expect(doc.paths["/desc-only"]!.get!.responses["200"]).toEqual({
      description: "Only a description",
    })
    expect(doc.paths["/desc-only"]!.get!.responses["204"]).toEqual({
      description: "OK",
      content: { "application/json": { schema: { type: "null" } } },
    })
    expect(doc.paths["/desc-only"]!.get!.requestBody).toEqual({
      description: "Description-only body",
      required: true,
      content: { "application/json": { schema: { type: "object" } } },
    })
  })

  test("derives operation ids, prefixes paths, and handles wildcard routes", () => {
    const app = createApp()
      .get("/", () => new Response("root"))
      .get("/files/*", () => new Response("file"))
      .get("/a/:id/items", () => new Response("items"))

    const doc = generateOpenApi(app, { pathPrefix: "/api/" })
    expect(doc.paths["/api/"]!.get!.operationId).toBe("getRoot")
    const wildcard = doc.paths["/api/files/{wildcard}"]!.get!
    expect(wildcard.operationId).toBe("getFilesWildcard")
    expect(wildcard.parameters).toEqual([
      { name: "wildcard", in: "path", required: true, schema: { type: "string" } },
    ])
    expect(doc.paths["/api/a/{id}/items"]!.get!.operationId).toBe("getAByIdItems")

    const noPrefix = generateOpenApi(app, { pathPrefix: "/" })
    expect(noPrefix.paths["/"]!.get).toBeDefined()
  })

  test("derives responses from validateResponse metadata with explicit precedence", () => {
    const explicitUserSchema = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    }
    const fallbackSchema = {
      type: "object",
      properties: { ok: { type: "boolean" } },
    }
    const app = createApp()
      .get("/single", validateResponse(schema), () => new Response("ok"))
      .get(
        "/map",
        validateResponse(
          { 201: schema, "2xx": schema, "4xx": schema, default: schema },
          { parse: "text" },
        ),
        () => new Response("ok"),
      )
      .describe("/explicit", {
        responses: {
          "200": { description: "Explicit user", schema: explicitUserSchema },
          "404": { description: "Missing" },
        },
      })
      .get("/explicit", validateResponse(schema), () => new Response("ok"))
      .describe("/desc-only", { responses: { "200": { description: "Wrapped" } } })
      .get("/desc-only", validateResponse(schema), () => new Response("ok"))
      .get(
        "/validate-fallback",
        validate(schema, { responseSchema: fallbackSchema }),
        () => new Response("ok"),
      )
      .get(
        "/precedence",
        validate(schema, { responseSchema: { type: "string" } }),
        validateResponse(schema),
        () => new Response("ok"),
      )
      .get(
        "/merged",
        validateResponse({ 200: schema }),
        validateResponse({ 200: schema, 201: schema }),
        () => new Response("ok"),
      )

    const doc = generateOpenApi(app)

    const single = doc.paths["/single"]!.get!
    expect(single.responses["200"]).toEqual({
      description: "OK",
      content: { "application/json": { schema: {} } },
    })
    expect(single.responses["400"]).toBeUndefined()

    const map = doc.paths["/map"]!.get!
    expect(map.responses["201"]).toEqual({
      description: "OK",
      content: { "text/plain": { schema: {} } },
    })
    expect(map.responses["2XX"]).toEqual({
      description: "OK",
      content: { "text/plain": { schema: {} } },
    })
    expect(map.responses["4XX"]).toEqual({
      description: "Client error",
      content: { "text/plain": { schema: {} } },
    })
    expect(map.responses["default"]).toEqual({
      description: "Default response",
      content: { "text/plain": { schema: {} } },
    })

    const explicit = doc.paths["/explicit"]!.get!
    expect(explicit.responses["200"]).toEqual({
      description: "Explicit user",
      content: { "application/json": { schema: explicitUserSchema } },
    })
    expect(explicit.responses["404"]).toEqual({ description: "Missing" })

    expect(doc.paths["/desc-only"]!.get!.responses["200"]).toEqual({
      description: "Wrapped",
      content: { "application/json": { schema: {} } },
    })
    expect(doc.paths["/validate-fallback"]!.get!.responses["200"]).toEqual({
      description: "OK",
      content: { "application/json": { schema: fallbackSchema } },
    })
    expect(doc.paths["/validate-fallback"]!.get!.responses["400"]!.description).toBe(
      "Validation failed",
    )
    expect(doc.paths["/precedence"]!.get!.responses["200"]).toEqual({
      description: "OK",
      content: { "application/json": { schema: {} } },
    })
    const merged = doc.paths["/merged"]!.get!
    expect(merged.responses["200"]).toBeDefined()
    expect(merged.responses["201"]).toBeDefined()
  })

  test("normalizes describe response status-class keys case-insensitively", () => {
    const app = createApp()
      .describe("/items", {
        responses: {
          "2xx": { description: "lower class", schema: { type: "string" } },
          "4XX": { description: "upper class" },
          DEFAULT: { description: "fallback" },
        },
        operations: {
          POST: { responses: { "3xx": { description: "redirect" } } },
        },
      })
      .routeMeta("/items", {
        responses: {
          "2XX": { description: "patched class", schema: { type: "number" } },
        },
      })
      .get("/items", () => new Response("ok"))
      .post("/items", () => new Response("ok"))

    const doc = generateOpenApi(app)
    const get = doc.paths["/items"]!.get!
    expect(get.responses["2XX"]).toEqual({
      description: "patched class",
      content: { "application/json": { schema: { type: "number" } } },
    })
    expect(get.responses["2xx"]).toBeUndefined()
    expect(get.responses["4XX"]).toEqual({ description: "upper class" })
    expect(get.responses["default"]).toEqual({ description: "fallback" })
    expect(get.responses["DEFAULT"]).toBeUndefined()
    expect(doc.paths["/items"]!.post!.responses["3XX"]).toEqual({
      description: "redirect",
    })
  })

  test("uses validateResponse jsonSchema metadata for OpenAPI responses", () => {
    const singleJson = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    }
    const classJson = { type: "array", items: { type: "string" } }
    const errorJson = { type: "object", properties: { error: { type: "string" } } }
    const app = createApp()
      .get(
        "/single",
        validateResponse(schema, { jsonSchema: singleJson }),
        () => new Response("ok"),
      )
      .get(
        "/map",
        validateResponse(
          { "2xx": schema, "4xx": schema, default: schema },
          {
            parse: "text",
            jsonSchema: { "2XX": classJson, "4xx": errorJson, default: true },
          },
        ),
        () => new Response("ok"),
      )
      .describe("/explicit", { responses: { "200": { description: "Wrapped" } } })
      .get(
        "/explicit",
        validateResponse(schema, { jsonSchema: singleJson }),
        () => new Response("ok"),
      )
      .get(
        "/partial",
        validateResponse(
          { 200: schema, 201: schema },
          { jsonSchema: { 200: singleJson } },
        ),
        () => new Response("ok"),
      )

    const doc = generateOpenApi(app)
    expect(doc.paths["/single"]!.get!.responses["200"]).toEqual({
      description: "OK",
      content: { "application/json": { schema: singleJson } },
    })

    const map = doc.paths["/map"]!.get!
    expect(map.responses["2XX"]).toEqual({
      description: "OK",
      content: { "text/plain": { schema: classJson } },
    })
    expect(map.responses["4XX"]).toEqual({
      description: "Client error",
      content: { "text/plain": { schema: errorJson } },
    })
    expect(map.responses["default"]).toEqual({
      description: "Default response",
      content: { "text/plain": { schema: true } },
    })

    expect(doc.paths["/explicit"]!.get!.responses["200"]).toEqual({
      description: "Wrapped",
      content: { "application/json": { schema: singleJson } },
    })

    const partial = doc.paths["/partial"]!.get!
    expect(partial.responses["200"]!.content).toEqual({
      "application/json": { schema: singleJson },
    })
    expect(partial.responses["201"]!.content).toEqual({
      "application/json": { schema: {} },
    })
  })

  test("strips optional markers from OpenAPI paths and marks optional path params", () => {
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
        () => new Response("ok"),
      )
      .get("/teams/:teamId/members/:memberId?", () => new Response("ok"))

    const doc = generateOpenApi(app)
    const optional = doc.paths["/users/{id}"]?.get
    expect(doc.paths["/users/{id?}"]).toBeUndefined()
    expect(optional?.operationId).toBe("getUsersById")
    expect(optional?.parameters).toEqual([
      {
        name: "id",
        in: "path",
        required: false,
        schema: { type: "string" },
      },
    ])

    const middle = doc.paths["/teams/{teamId}/members/{memberId}"]?.get
    expect(middle?.parameters).toEqual([
      {
        name: "teamId",
        in: "path",
        required: true,
        schema: { type: "string" },
      },
      {
        name: "memberId",
        in: "path",
        required: false,
        schema: { type: "string" },
      },
    ])
  })

  test("uses JSON Schema attached with withJsonSchema before falling back", () => {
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
    const attachedQuery = withJsonSchema(schema, queryJson)
    const attachedBody = withJsonSchema(schema, bodyJson)
    const attachedResponse = withJsonSchema(schema, responseJson)
    const app = createApp()
      .get(
        "/attached",
        validate(attachedQuery, { source: "query", stateKey: "query" }),
        validate(attachedBody, { source: "body" }),
        validateResponse(attachedResponse),
        () => new Response("ok"),
      )
      .get(
        "/attached-response-option",
        validate(schema, { responseSchema: attachedResponse }),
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

    const doc = generateOpenApi(app)
    const attached = doc.paths["/attached"]!.get!
    expect(attached.parameters).toEqual([
      { name: "page", in: "query", required: true, schema: { type: "integer" } },
    ])
    expect(attached.requestBody).toEqual({
      required: true,
      content: { "application/json": { schema: bodyJson } },
    })
    expect(attached.responses["200"]).toEqual({
      description: "OK",
      content: { "application/json": { schema: responseJson } },
    })

    expect(
      doc.paths["/attached-response-option"]!.get!.responses["200"]!.content,
    ).toEqual({ "application/json": { schema: responseJson } })
    expect(doc.paths["/explicit-wins"]!.get!.parameters).toEqual([
      { name: "query", in: "query", schema: explicitJson, style: "deepObject", explode: true },
    ])
    expect(doc.paths["/meta"]!.post!.requestBody).toEqual({
      required: true,
      content: { "application/json": { schema: bodyJson } },
    })
    expect(doc.paths["/meta"]!.post!.responses["200"]).toEqual({
      description: "OK",
      content: { "application/json": { schema: responseJson } },
    })
  })

  test("branded response and request-body metadata take precedence over schema heuristics", () => {
    const brandedResponse = defineResponseMeta({
      description: "Branded",
      schema: { type: "object" },
    })
    const ambiguousResponse = defineResponseMeta({
      description: "Branded only",
      type: "string",
    } as any)
    const plainAmbiguousResponse = { description: "Plain only", type: "string" }
    const brandedBody = defineRequestBodyMeta({
      description: "Branded body",
      schema: { type: "object" },
    })
    const ambiguousBody = defineRequestBodyMeta({
      description: "Branded body only",
      type: "object",
    } as any)
    const plainAmbiguousBody = { description: "Plain body only", type: "object" }

    const app = createApp()
      .describe("/branded", {
        responses: {
          "200": brandedResponse,
          "201": ambiguousResponse,
          "202": plainAmbiguousResponse,
        },
        requestBody: brandedBody,
      })
      .post("/branded", () => new Response("ok"))
      .describe("/ambiguous-body", { requestBody: ambiguousBody })
      .post("/ambiguous-body", () => new Response("ok"))
      .describe("/plain-body", { requestBody: plainAmbiguousBody })
      .post("/plain-body", () => new Response("ok"))

    const doc = generateOpenApi(app)
    const post = doc.paths["/branded"]!.post!
    expect(post.responses["200"]).toEqual({
      description: "Branded",
      content: { "application/json": { schema: { type: "object" } } },
    })
    expect(post.responses["201"]).toEqual({ description: "Branded only" })
    expect(post.responses["202"]).toEqual({
      description: "Plain only",
      content: {
        "application/json": {
          schema: { description: "Plain only", type: "string" },
        },
      },
    })
    expect(post.requestBody).toEqual({
      description: "Branded body",
      required: true,
      content: { "application/json": { schema: { type: "object" } } },
    })
    expect(doc.paths["/ambiguous-body"]!.post!.requestBody).toEqual({
      description: "Branded body only",
      required: true,
      content: { "application/json": { schema: { type: "object" } } },
    })
    expect(doc.paths["/plain-body"]!.post!.requestBody).toEqual({
      required: true,
      content: {
        "application/json": {
          schema: { description: "Plain body only", type: "object" },
        },
      },
    })
  })

  test("llms.txt helpers are available from both subpaths", () => {
    const app = createApp()
      .describe("/users", { summary: "List users", tags: ["users"] })
      .get("/users", () => new Response("ok"))
      .describe("/secret", { hidden: true, summary: "Secret" })
      .get("/secret", () => new Response("ok"))
      .describe("/private", { summary: "Private" })
      .get("/private", () => new Response("ok"))

    const text = generateLlmsTxt(app, {
      title: "Users API",
      description: "User service",
      baseUrl: "https://api.example.com/",
      openapiUrl: "/openapi.json",
      mcpUrl: "/mcp",
      includeHidden: true,
    })
    expect(text).toBe(
      [
        "# Users API",
        "",
        "> User service",
        "",
        "## Docs",
        "- [OpenAPI](/openapi.json)",
        "- [MCP](/mcp)",
        "",
        "## Endpoints",
        "- `GET https://api.example.com/users`: List users (users)",
        "- `GET https://api.example.com/secret`: Secret",
        "- `GET https://api.example.com/private`: Private",
        "",
      ].join("\n"),
    )
    expect(openapiLlmsTxt(app)).toBe(generateLlmsTxt(app))
    expect(generateLlmsTxt(app, { info: { title: "Info API", description: "From info" } })).toContain(
      "# Info API\n\n> From info",
    )
  })
})
