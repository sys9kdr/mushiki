import { describe, expect, test } from "bun:test"
import { createApp, type Middleware, type StandardSchemaV1 } from "../index.ts"
import { definePlugin } from "./plugin.ts"
import { validateResponse } from "./validate-response.ts"
import { validate } from "./validate.ts"
import {
  appInspectionRevision,
  defineRequestBodyMeta,
  defineResponseMeta,
  getMiddlewareMeta,
  getResponseValidationMeta,
  getRouteMeta,
  getRouteMetaMap,
  getValidationMeta,
  inspectRoutes,
  markResponseValidationMeta,
  markValidationMeta,
  mergeOperationMeta,
  mergeRouteMeta,
  resolveOperationMeta,
  setMiddlewareMeta,
  setRouteMeta,
  type BrandedRouteRequestBodyMeta,
  type BrandedRouteResponseMeta,
  type RouteRequestBodyMeta,
  type RouteResponseMeta,
} from "./route-meta.ts"
import {
  inspectionRevision,
  isRequestBodyMeta,
  isResponseMeta,
  isStandardSchema as isOpenApiStandardSchema,
  schemaProperties,
} from "./openapi-shared.ts"
import { isStandardSchema as isValidateStandardSchema } from "./validate.ts"

const bodySchema: StandardSchemaV1<unknown, { name: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value: value as { name: string } }),
  },
}

const querySchema: StandardSchemaV1<unknown, { page: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value: value as { page: string } }),
  },
}

describe("route metadata", () => {
  test("inspect preserves registration order and collects scoped and route validations", () => {
    const app = createApp()
      .use(validate(querySchema, { source: "query", stateKey: "query", jsonSchema: { type: "object" } }))
      .use("/api", validate(bodySchema, { source: "body", jsonSchema: { type: "object" } }))
      .use("/other", validate(bodySchema))
      .use("/files/sub", validate(bodySchema))
      .get("/health", () => new Response("ok"))
      .post(
        "/api/users/:id",
        validate(bodySchema, {
          source: "params",
          jsonSchema: { type: "object", properties: { id: { type: "string" } } },
          responseSchema: { type: "object", properties: { ok: { type: "boolean" } } },
        }),
        () => new Response("created"),
      )
      .get("/files/*", () => new Response("file"))

    const routes = app.inspect()
    expect(routes.map((route) => route.path)).toEqual([
      "/health",
      "/api/users/:id",
      "/files/*",
    ])
    expect(routes[0]!.methods).toEqual(["GET"])
    expect(routes[0]!.meta).toEqual({})
    expect(routes[0]!.diagnostics).toEqual([])
    expect(routes[0]!.validations.map((v) => v.source)).toEqual(["query"])
    expect(routes[0]!.validations[0]!.origin).toBe("global")
    expect(routes[0]!.validations[0]!.stateKey).toBe("query")
    expect(routes[0]!.middlewares[0]!.name).toBe("validateMiddleware")

    const users = routes[1]!
    expect(users.methods).toEqual(["POST"])
    expect(users.validations.map((v) => v.source)).toEqual([
      "query",
      "body",
      "params",
    ])
    expect(users.validations[1]!.origin).toBe("scoped")
    expect(users.validations[1]!.scope).toBe("/api")
    expect(users.validations[2]!.origin).toBe("route")
    expect(users.validations[2]!.jsonSchema).toEqual({
      type: "object",
      properties: { id: { type: "string" } },
    })
    expect(users.validations[2]!.responseSchema).toEqual({
      type: "object",
      properties: { ok: { type: "boolean" } },
    })
    expect(users.middlewares).toHaveLength(3)
    expect(users.middlewares[1]!.scope).toBe("/api")
    expect(users.middlewares[2]!.validation?.source).toBe("params")

    const files = routes[2]!
    expect(files.validations.map((v) => v.source)).toEqual(["query", "body"])
    expect(files.validations[1]!.origin).toBe("scoped")
    expect(files.validations[1]!.scope).toBe("/files/sub")
  })

  test("describe and routeMeta merge metadata before and after registration", () => {
    const app = createApp()
      .describe("/users/:id", {
        summary: "Get user",
        tags: ["users"],
        responses: { "200": { description: "OK" } },
        extensions: { "x-a": 1 },
      })
      .get("/users/:id", () => new Response("ok"))
      .routeMeta("/users/:id", {
        description: "Returns one user",
        operationId: "getUser",
        tags: ["users", "v1"],
        responses: { "404": { description: "Missing" } },
        extensions: { "x-b": 2 },
        operations: {
          POST: { summary: "Update user", tags: ["write"] },
          PUT: { summary: "Replace user" },
        },
      })
      .routeMeta("/users/:id", {
        operations: {
          POST: { description: "Updates a user", extensions: { "x-c": 3 } },
        },
      })

    const [route] = app.inspect()
    expect(route!.meta.summary).toBe("Get user")
    expect(route!.meta.description).toBe("Returns one user")
    expect(route!.meta.operationId).toBe("getUser")
    expect(route!.meta.tags).toEqual(["users", "v1"])
    expect(route!.meta.responses).toEqual({
      "200": { description: "OK" },
      "404": { description: "Missing" },
    })
    expect(route!.meta.extensions).toEqual({ "x-a": 1, "x-b": 2 })
    expect(route!.meta.operations?.POST?.summary).toBe("Update user")
    expect(route!.meta.operations?.POST?.description).toBe("Updates a user")
    expect(route!.meta.operations?.POST?.extensions).toEqual({ "x-c": 3 })
    expect(resolveOperationMeta(route!.meta, "GET")?.operationId).toBe("getUser")
    expect(resolveOperationMeta(route!.meta, "POST")?.summary).toBe("Update user")
    expect(resolveOperationMeta(undefined, "GET")).toBeUndefined()
  })

  test("describe response status-class keys are case-insensitive and canonicalized", () => {
    const app = createApp()
      .describe("/users", {
        responses: {
          "2xx": { description: "lower class" },
          "4XX": { description: "upper class" },
          DEFAULT: { description: "upper default" },
          "200": { description: "exact" },
        },
        operations: {
          GET: { responses: { "3xx": { description: "redirect lower" } } },
        },
      })
      .routeMeta("/users", {
        responses: {
          "2XX": { description: "patched class" },
          "5xx": { description: "server lower" },
          default: { description: "lower default" },
        },
        operations: {
          GET: { responses: { "3XX": { description: "redirect patched" } } },
        },
      })
      .get("/users", () => new Response("ok"))

    const [route] = app.inspect()
    expect(route!.meta.responses).toEqual({
      "200": { description: "exact" },
      "2XX": { description: "patched class" },
      "4XX": { description: "upper class" },
      "5XX": { description: "server lower" },
      default: { description: "lower default" },
    })
    expect(route!.meta.operations?.GET?.responses).toEqual({
      "3XX": { description: "redirect patched" },
    })
    expect(resolveOperationMeta(route!.meta, "GET")?.responses).toEqual({
      "200": { description: "exact" },
      "2XX": { description: "patched class" },
      "3XX": { description: "redirect patched" },
      "4XX": { description: "upper class" },
      "5XX": { description: "server lower" },
      default: { description: "lower default" },
    })

    const [sameCall] = createApp()
      .describe("/same", {
        responses: {
          "2xx": { description: "first" },
          "2XX": { description: "second" },
        },
      })
      .get("/same", () => new Response("ok"))
      .inspect()
    expect(sameCall!.meta.responses).toEqual({ "2XX": { description: "second" } })

    const merged = mergeRouteMeta(
      { responses: { "2xx": { description: "base" } } },
      { responses: { "2XX": { description: "patch" } } },
    )
    expect(merged.responses).toEqual({ "2XX": { description: "patch" } })
  })

  test("inspect reports duplicate, ambiguous, and duplicate operationId diagnostics", () => {
    const app = createApp()
      .get("/users/:id", () => new Response("a"))
      .get("/users/:id", () => new Response("b"))
      .post("/users/:id", () => new Response("c"))
      .get("/users/:name", () => new Response("d"))
      .describe("/users/:id", { operationId: "shared" })
      .describe("/users/:name", { operationId: "shared" })

    const routes = app.inspect()
    const duplicates = routes.filter((route) =>
      route.diagnostics.some((d) => d.code === "duplicate_route"),
    )
    expect(duplicates).toHaveLength(2)
    expect(duplicates[0]!.diagnostics[0]!.methods).toEqual(["GET"])

    const ambiguous = routes.filter((route) =>
      route.diagnostics.some((d) => d.code === "ambiguous_route"),
    )
    expect(ambiguous.length).toBeGreaterThanOrEqual(2)
    expect(
      ambiguous.every((route) =>
        route.diagnostics.some(
          (d) => d.code === "ambiguous_route" && d.relatedPath !== route.path,
        ),
      ),
    ).toBe(true)

    const operationIdDiagnostics = routes.flatMap((route) =>
      route.diagnostics.filter((d) => d.code === "duplicate_operation_id"),
    )
    expect(operationIdDiagnostics.length).toBeGreaterThanOrEqual(2)
    expect(operationIdDiagnostics[0]!.message).toContain("shared")
  })

  test("duplicate operationId within the same route registration is reported once per route", () => {
    const app = createApp()
      .describe("/multi", {
        operationId: "same",
        operations: { POST: { operationId: "same" } },
      })
      .all("/multi", () => new Response("ok"))

    const [route] = app.inspect()
    const diagnostics = route!.diagnostics.filter(
      (d) => d.code === "duplicate_operation_id",
    )
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]!.methods).toEqual(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
  })

  test("routesMeta aliases inspect", () => {
    const app = createApp().describe("/a", { summary: "A" }).get("/a", () => new Response("a"))
    expect(app.routesMeta()).toEqual(app.inspect())
  })

  test("stored route metadata is canonicalized, frozen, and cloned defensively", () => {
    const app = {}
    const tags = ["a"]
    const responses: Record<string, { description: string }> = {
      "2xx": { description: "ok" },
    }
    const extensions: Record<string, unknown> = { "x-a": 1 }
    setRouteMeta(app, "/x", {
      tags,
      responses,
      extensions,
      operations: {
        GET: {
          tags: ["g"],
          responses: { "3xx": { description: "redirect" } },
          extensions: { "x-g": true },
        },
      },
    })
    tags.push("b")
    responses["4xx"] = { description: "added later" }
    extensions["x-b"] = 2

    const stored = getRouteMetaMap(app)!.get("/x")!
    expect(stored.tags).toEqual(["a"])
    expect(stored.responses).toEqual({ "2XX": { description: "ok" } })
    expect(stored.extensions).toEqual({ "x-a": 1 })
    expect(stored.operations?.GET?.responses).toEqual({
      "3XX": { description: "redirect" },
    })
    expect(Object.isFrozen(stored)).toBe(true)
    expect(Object.isFrozen(stored.tags)).toBe(true)
    expect(Object.isFrozen(stored.responses)).toBe(true)
    expect(Object.isFrozen(stored.extensions)).toBe(true)
    expect(Object.isFrozen(stored.operations)).toBe(true)
    expect(Object.isFrozen(stored.operations?.GET)).toBe(true)
    expect(Object.isFrozen(stored.operations?.GET?.tags)).toBe(true)

    const clone = getRouteMeta(app, "/x")!
    expect(Object.isFrozen(clone)).toBe(false)
    expect(Object.isFrozen(clone.tags)).toBe(false)
    expect(Object.isFrozen(clone.operations)).toBe(false)
    ;(clone.tags as string[]).push("mutated")
    clone.summary = "changed"
    expect(getRouteMeta(app, "/x")!.tags).toEqual(["a"])
    expect(getRouteMeta(app, "/x")!.summary).toBeUndefined()
  })

  test("stored metadata is deeply frozen immediately on set and preserves schema references", () => {
    const app = {}
    const responseSchema = {
      type: "object",
      properties: { id: { type: "string" } },
    }
    const bodySchema = {
      type: "object",
      properties: { name: { type: "string" } },
    }
    const mcpSchema = {
      type: "object",
      properties: { query: { type: "string" } },
    }
    const headerSchema = { type: "string" }
    const standardSchema: StandardSchemaV1<unknown, { ok: boolean }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => ({ value: value as { ok: boolean } }),
      },
    }

    setRouteMeta(app, "/seed", { summary: "seed" })
    const map = getRouteMetaMap(app)!
    setRouteMeta(app, "/x", {
      tags: ["users"],
      responses: {
        "200": {
          description: "ok",
          schema: responseSchema,
          headers: {
            "x-id": { description: "id", schema: headerSchema },
          },
        },
        "201": { schema: standardSchema },
      },
      requestBody: {
        description: "body",
        required: true,
        schema: bodySchema,
      },
      mcp: {
        name: "tool",
        description: "tool description",
        inputSchema: mcpSchema,
        enabled: true,
      },
      security: [{ type: ["read"] }],
      externalDocs: { url: "https://docs.test", description: "docs" },
      extensions: {
        "x-nested": {
          type: "object",
          responses: { "2xx": { description: "keep" } },
          list: [{ value: 1 }],
        },
      },
      operations: {
        GET: {
          summary: "get",
          responses: { "2xx": { description: "operation ok" } },
          requestBody: { description: "operation body", schema: bodySchema },
          extensions: { "x-op": { nested: { flag: true } } },
          mcp: { name: "op-tool" },
          security: [{ bearer: ["read"] }],
          externalDocs: { url: "https://op.test" },
        },
      },
    })

    // The map reference obtained before the second set sees frozen values
    // without another getRouteMetaMap() call.
    const stored = map.get("/x")!
    expect(Object.isFrozen(stored)).toBe(true)
    expect(Object.isFrozen(stored.tags)).toBe(true)
    expect(Object.isFrozen(stored.responses)).toBe(true)
    const response = stored.responses!["200"] as RouteResponseMeta
    expect(Object.isFrozen(response)).toBe(true)
    expect(Object.isFrozen(response.headers)).toBe(true)
    expect(Object.isFrozen(response.headers!["x-id"])).toBe(true)
    expect(Object.isFrozen(stored.requestBody)).toBe(true)
    expect(Object.isFrozen(stored.mcp)).toBe(true)
    expect(Object.isFrozen(stored.security)).toBe(true)
    expect(Object.isFrozen(stored.security![0])).toBe(true)
    expect(Object.isFrozen(stored.security![0]!["type"])).toBe(true)
    expect(Object.isFrozen(stored.externalDocs)).toBe(true)
    expect(Object.isFrozen(stored.extensions)).toBe(true)
    const extension = stored.extensions!["x-nested"] as {
      type: string
      responses: Record<string, { description: string }>
      list: Array<{ value: number }>
    }
    expect(extension.type).toBe("object")
    expect(Object.isFrozen(extension)).toBe(true)
    expect(Object.isFrozen(extension.responses)).toBe(true)
    expect(Object.isFrozen(extension.responses["2xx"])).toBe(true)
    expect(Object.isFrozen(extension.list)).toBe(true)
    expect(Object.isFrozen(extension.list[0])).toBe(true)
    expect(Object.keys(extension.responses)).toEqual(["2xx"])

    const operation = stored.operations!.GET!
    expect(Object.isFrozen(stored.operations)).toBe(true)
    expect(Object.isFrozen(operation)).toBe(true)
    expect(Object.isFrozen(operation.responses)).toBe(true)
    expect(Object.isFrozen(operation.responses!["2XX"])).toBe(true)
    expect(Object.isFrozen(operation.requestBody)).toBe(true)
    expect(Object.isFrozen(operation.extensions)).toBe(true)
    expect(
      Object.isFrozen(
        (operation.extensions!["x-op"] as { nested: { flag: boolean } }).nested,
      ),
    ).toBe(true)
    expect(Object.isFrozen(operation.mcp)).toBe(true)
    expect(Object.isFrozen(operation.security)).toBe(true)
    expect(Object.isFrozen(operation.security![0])).toBe(true)
    expect(Object.isFrozen(operation.security![0]!["bearer"])).toBe(true)
    expect(Object.isFrozen(operation.externalDocs)).toBe(true)
    expect(Object.keys(operation.responses!)).toEqual(["2XX"])

    // Schemas keep their identity and are not frozen.
    expect(response.schema).toBe(responseSchema)
    expect(response.headers!["x-id"]!.schema).toBe(headerSchema)
    expect((stored.responses!["201"] as RouteResponseMeta).schema).toBe(standardSchema)
    expect((stored.requestBody as RouteRequestBodyMeta).schema).toBe(bodySchema)
    expect(stored.mcp!.inputSchema).toBe(mcpSchema)
    expect(Object.isFrozen(responseSchema)).toBe(false)
    expect(Object.isFrozen(bodySchema)).toBe(false)
    expect(Object.isFrozen(mcpSchema)).toBe(false)
    expect(Object.isFrozen(headerSchema)).toBe(false)
  })

  test("getRouteMeta deep clones nested metadata without exposing stored state", () => {
    const app = {}
    const responseSchema = {
      type: "object",
      properties: { id: { type: "string" } },
    }
    const bodySchema = {
      type: "object",
      properties: { name: { type: "string" } },
    }
    const mcpSchema = {
      type: "object",
      properties: { query: { type: "string" } },
    }
    const input = {
      responses: {
        "200": {
          description: "ok",
          schema: responseSchema,
          headers: { "x-id": { description: "id" } },
        },
      },
      requestBody: {
        description: "body",
        schema: bodySchema,
      },
      mcp: { name: "tool", description: "tool description", inputSchema: mcpSchema },
      security: [{ bearer: ["read"] }],
      externalDocs: { url: "https://docs.test", description: "docs" },
      extensions: { "x-nested": { list: [{ value: 1 }] } },
      operations: {
        GET: {
          responses: { "2xx": { description: "operation ok" } },
          requestBody: { description: "operation body" },
          extensions: { "x-op": { nested: { flag: true } } },
          mcp: { name: "op-tool" },
          security: [{ bearer: ["read"] }],
          externalDocs: { url: "https://op.test" },
        },
      },
    }
    setRouteMeta(app, "/x", input)

    // Mutating the original input nested objects after set is not observed.
    input.responses["200"].description = "changed input"
    input.responses["200"].headers["x-id"].description = "changed header"
    input.requestBody.description = "changed body"
    input.mcp.name = "changed tool"
    input.security[0]!.bearer.push("write")
    input.externalDocs.url = "https://changed.test"
    input.extensions["x-nested"].list.push({ value: 2 })
    input.operations.GET.responses["2xx"].description = "changed op"

    const clone = getRouteMeta(app, "/x")!
    expect(Object.isFrozen(clone)).toBe(false)
    expect(Object.isFrozen(clone.responses)).toBe(false)
    expect(Object.isFrozen(clone.responses!["200"])).toBe(false)
    expect(Object.isFrozen(clone.requestBody)).toBe(false)
    expect(Object.isFrozen(clone.mcp)).toBe(false)
    expect(Object.isFrozen(clone.security)).toBe(false)
    expect(Object.isFrozen(clone.externalDocs)).toBe(false)
    expect(Object.isFrozen(clone.extensions)).toBe(false)
    expect(Object.isFrozen(clone.operations)).toBe(false)
    expect(Object.isFrozen(clone.operations!.GET)).toBe(false)

    const cloneResponse = clone.responses!["200"] as RouteResponseMeta
    cloneResponse.description = "mutated"
    cloneResponse.headers!["x-id"]!.description = "mutated header"
    ;(clone.requestBody as RouteRequestBodyMeta).description = "mutated body"
    clone.mcp!.description = "mutated tool"
    ;(clone.security![0]!["bearer"] as string[]).push("admin")
    clone.externalDocs!.url = "https://mutated.test"
    const extension = clone.extensions!["x-nested"] as {
      list: Array<{ value: number }>
    }
    extension.list[0]!.value = 99
    extension.list.push({ value: 3 })
    const cloneOperation = clone.operations!.GET!
    ;(cloneOperation.responses!["2XX"] as RouteResponseMeta).description = "mutated op"
    ;(cloneOperation.requestBody as RouteRequestBodyMeta).description = "mutated op body"
    ;(cloneOperation.extensions!["x-op"] as { nested: { flag: boolean } }).nested.flag =
      false
    cloneOperation.mcp!.name = "mutated op tool"
    ;(cloneOperation.security![0]!["bearer"] as string[]).push("write")
    cloneOperation.externalDocs!.url = "https://mutated-op.test"

    const stored = getRouteMetaMap(app)!.get("/x")!
    expect((stored.responses!["200"] as RouteResponseMeta).description).toBe("ok")
    expect(
      (stored.responses!["200"] as RouteResponseMeta).headers!["x-id"]!.description,
    ).toBe("id")
    expect((stored.requestBody as RouteRequestBodyMeta).description).toBe("body")
    expect(stored.mcp!.name).toBe("tool")
    expect(stored.mcp!.description).toBe("tool description")
    expect(stored.security).toEqual([{ bearer: ["read"] }])
    expect(stored.externalDocs).toEqual({
      url: "https://docs.test",
      description: "docs",
    })
    expect(stored.extensions).toEqual({ "x-nested": { list: [{ value: 1 }] } })
    const storedOperation = stored.operations!.GET!
    expect(storedOperation.responses).toEqual({
      "2XX": { description: "operation ok" },
    })
    expect((storedOperation.requestBody as RouteRequestBodyMeta).description).toBe(
      "operation body",
    )
    expect(storedOperation.extensions).toEqual({
      "x-op": { nested: { flag: true } },
    })
    expect(storedOperation.mcp!.name).toBe("op-tool")
    expect(storedOperation.security).toEqual([{ bearer: ["read"] }])
    expect(storedOperation.externalDocs).toEqual({ url: "https://op.test" })

    const fresh = getRouteMeta(app, "/x")!
    expect(fresh.responses!["200"]).toEqual({
      description: "ok",
      schema: responseSchema,
      headers: { "x-id": { description: "id" } },
    })
    expect((fresh.responses!["200"] as RouteResponseMeta).schema).toBe(responseSchema)
    expect((fresh.requestBody as RouteRequestBodyMeta).schema).toBe(bodySchema)
    expect(fresh.mcp!.inputSchema).toBe(mcpSchema)
    expect(fresh.operations!.GET!.responses).toEqual({
      "2XX": { description: "operation ok" },
    })
  })

  test("registry helpers validate input and clone returned metadata", () => {
    const app = {}
    setRouteMeta(app, "/x", { summary: "X", tags: ["a"] })
    setRouteMeta(app, "/x", { description: "Desc" })
    const meta = getRouteMeta(app, "/x")!
    expect(meta).toEqual({ summary: "X", description: "Desc", tags: ["a"] })
    ;(meta.tags as string[]).push("mutated")
    expect(getRouteMeta(app, "/x")!.tags).toEqual(["a"])
    expect(getRouteMetaMap(app)?.get("/x")?.summary).toBe("X")
    expect(getRouteMeta(app, "/missing")).toBeUndefined()
    expect(getRouteMetaMap({})).toBeUndefined()

    expect(() => setRouteMeta(app, "bad", {})).toThrow(TypeError)
    expect(() => setRouteMeta(app, "/bad", null as any)).toThrow(TypeError)
    expect(() => setRouteMeta(app, "/bad", [] as any)).toThrow(TypeError)
  })

  test("merge helpers merge responses, extensions, operations, and tags", () => {
    const merged = mergeRouteMeta(
      {
        tags: ["a"],
        responses: { "200": { description: "OK" } },
        extensions: { "x-a": 1 },
        operations: { GET: { summary: "get", tags: ["old"], responses: { "200": {} } } },
      },
      {
        tags: ["b"],
        responses: { "404": { description: "No" } },
        extensions: { "x-b": 2 },
        operations: {
          GET: { description: "get desc", tags: ["new"], extensions: { "x-c": 3 } },
          POST: { summary: "post" },
        },
      },
    )
    expect(merged.tags).toEqual(["b"])
    expect(merged.responses).toEqual({
      "200": { description: "OK" },
      "404": { description: "No" },
    })
    expect(merged.extensions).toEqual({ "x-a": 1, "x-b": 2 })
    expect(merged.operations?.GET?.summary).toBe("get")
    expect(merged.operations?.GET?.description).toBe("get desc")
    expect(merged.operations?.GET?.tags).toEqual(["new"])
    expect(merged.operations?.GET?.extensions).toEqual({ "x-c": 3 })
    expect(merged.operations?.POST?.summary).toBe("post")

    expect(mergeRouteMeta(undefined, { summary: "new", tags: ["t"] })).toEqual({
      summary: "new",
      tags: ["t"],
    })
    const op = mergeOperationMeta(
      { summary: "a", responses: { "200": {} }, extensions: { "x-a": 1 } },
      { description: "b", responses: { "400": {} }, extensions: { "x-b": 2 }, tags: ["t"] },
    )
    expect(op.summary).toBe("a")
    expect(op.description).toBe("b")
    expect(op.responses).toEqual({ "200": {}, "400": {} })
    expect(op.extensions).toEqual({ "x-a": 1, "x-b": 2 })
    expect(op.tags).toEqual(["t"])
    expect(mergeOperationMeta(undefined, { summary: "only" })).toEqual({ summary: "only" })
  })

  test("middleware metadata helpers attach and read validation metadata", () => {
    const plain: Middleware = (_ctx, next) => next()
    expect(getMiddlewareMeta(plain)).toBeUndefined()
    expect(getMiddlewareMeta(null)).toBeUndefined()
    expect(getValidationMeta(plain)).toBeUndefined()
    expect(getMiddlewareMeta(setMiddlewareMeta(plain, { kind: "custom" }))?.kind).toBe("custom")

    const marked = markValidationMeta(plain, {
      source: "body",
      stateKey: "body",
      schema: bodySchema,
    })
    expect(marked).toBe(plain)
    expect(getMiddlewareMeta(plain)?.kind).toBe("validate")
    expect(getValidationMeta(plain)?.source).toBe("body")
  })

  test("validateResponse metadata is attached and collected by inspect", () => {
    const responseSchema: StandardSchemaV1<unknown, { ok: boolean }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => ({ value: value as { ok: boolean } }),
      },
    }
    const single = validateResponse(responseSchema, { parse: "text", maxSize: 2048 })
    expect(getMiddlewareMeta(single)?.kind).toBe("validateResponse")
    expect(getResponseValidationMeta(single)).toEqual({
      responses: { "200": responseSchema },
      parse: "text",
      maxSize: 2048,
    })
    expect(getResponseValidationMeta(validate(bodySchema))).toBeUndefined()
    expect(getResponseValidationMeta(null)).toBeUndefined()

    const mapped = validateResponse(
      { 201: bodySchema, "4xx": responseSchema, default: bodySchema },
      { parse: "json" },
    )
    expect(getResponseValidationMeta(mapped)?.responses).toEqual({
      "201": bodySchema,
      "4xx": responseSchema,
      default: bodySchema,
    })
    expect(getResponseValidationMeta(mapped)?.maxSize).toBe(1024 * 1024)

    const plain: Middleware = (_ctx, next) => next()
    markResponseValidationMeta(plain, {
      responses: { "200": responseSchema },
      parse: "auto",
      maxSize: 16,
    })
    expect(getResponseValidationMeta(plain)?.responses["200"]).toBe(responseSchema)

    const app = createApp()
      .use(validateResponse(responseSchema, { parse: "text", maxSize: 2048 }))
      .use("/api", validateResponse({ 200: bodySchema }, { parse: "json" }))
      .get("/health", () => new Response("ok"))
      .get(
        "/api/users",
        validateResponse({ 201: bodySchema, "4xx": responseSchema, default: bodySchema }),
        () => new Response("ok"),
      )

    const routes = app.inspect()
    const health = routes[0]!
    expect(health.responseValidations).toEqual([
      {
        responses: { "200": responseSchema },
        parse: "text",
        maxSize: 2048,
        origin: "global",
      },
    ])
    expect(health.middlewares[0]!.responseValidation?.parse).toBe("text")

    const users = routes[1]!
    expect(users.responseValidations.map((v) => v.origin)).toEqual([
      "global",
      "scoped",
      "route",
    ])
    expect(users.responseValidations[1]!.scope).toBe("/api")
    expect(users.responseValidations[2]!.responses).toEqual({
      "201": bodySchema,
      "4xx": responseSchema,
      default: bodySchema,
    })
    expect(users.responseValidations[2]!.parse).toBe("auto")
    expect(users.middlewares[2]!.responseValidation?.responses).toEqual({
      "201": bodySchema,
      "4xx": responseSchema,
      default: bodySchema,
    })
    // Response validation metadata is not mixed into request validations.
    expect(users.validations).toEqual([])
  })

  test("validateResponse jsonSchema metadata is attached, normalized, and collected by inspect", () => {
    const responseSchema: StandardSchemaV1<unknown, { ok: boolean }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => ({ value: value as { ok: boolean } }),
      },
    }
    const singleJson = { type: "object", properties: { ok: { type: "boolean" } } }
    const single = validateResponse(responseSchema, { jsonSchema: singleJson })
    expect(getResponseValidationMeta(single)?.jsonSchema).toEqual({ "200": singleJson })
    expect(getResponseValidationMeta(validateResponse(responseSchema))?.jsonSchema).toBeUndefined()

    const mapped = validateResponse(
      { "2xx": responseSchema, "4xx": bodySchema, default: bodySchema },
      {
        jsonSchema: {
          "2XX": singleJson,
          "4XX": { type: "object" },
          DEFAULT: { type: "string" },
        } as any,
      },
    )
    expect(getResponseValidationMeta(mapped)?.jsonSchema).toEqual({
      "2xx": singleJson,
      "4xx": { type: "object" },
      default: { type: "string" },
    })

    const singleForMap = validateResponse(
      { 201: bodySchema, 200: responseSchema },
      { jsonSchema: true },
    )
    expect(getResponseValidationMeta(singleForMap)?.jsonSchema).toEqual({
      "201": true,
      "200": true,
    })

    const app = createApp()
      .get(
        "/single",
        validateResponse(responseSchema, { jsonSchema: singleJson }),
        () => new Response("ok"),
      )
      .get(
        "/mapped",
        mapped,
        () => new Response("ok"),
      )
    const routes = app.inspect()
    expect(routes[0]!.responseValidations[0]!.jsonSchema).toEqual({ "200": singleJson })
    expect(routes[1]!.responseValidations[0]!.jsonSchema).toEqual({
      "2xx": singleJson,
      "4xx": { type: "object" },
      default: { type: "string" },
    })
    // Returned metadata is cloned rather than sharing the internal map.
    const cloned = routes[0]!.responseValidations[0]!.jsonSchema!
    ;(cloned as Record<string, unknown>)["200"] = { type: "string" }
    expect(getResponseValidationMeta(single)?.jsonSchema).toEqual({ "200": singleJson })
  })

  test("inspectRoutes accepts direct route descriptors and preserves scope matching rules", () => {
    const app = {}
    const validateMiddleware = validate(bodySchema, { source: "body" })
    const custom = ((_ctx: unknown, next: any) => next()) as Middleware
    setMiddlewareMeta(custom, { kind: "custom" })
    const routes = inspectRoutes({
      app,
      routes: [
        { path: "/a/:id", methods: ["GET"], middlewares: [custom] },
        { path: "/", methods: ["GET"], middlewares: [] },
      ],
      middlewares: [
        { fn: validateMiddleware },
        { scope: "/", fn: validateMiddleware },
        { scope: "/a", fn: validateMiddleware },
        { scope: "/a/:tenant", fn: validateMiddleware },
        { scope: "/b", fn: validateMiddleware },
        { scope: "/x/*", fn: validateMiddleware },
      ],
    })
    expect(routes[0]!.validations).toHaveLength(4)
    expect(routes[0]!.middlewares.some((m) => m.origin === "route")).toBe(true)
    expect(routes[1]!.validations).toHaveLength(2)
    expect(routes[1]!.validations.every((v) => v.origin !== "scoped" || v.scope === "/")).toBe(true)
  })

  test("walkMeta ignores inherited keys and safely preserves own __proto__ keys", () => {
    const app = {}
    const inherited = Object.create({
      inherited: "nope",
      type: "string",
      summary: "from prototype",
    })
    inherited.description = "own"
    setRouteMeta(app, "/inherited", inherited)
    const clone = getRouteMeta(app, "/inherited")!
    expect(clone.description).toBe("own")
    expect(Object.hasOwn(clone, "inherited")).toBe(false)
    expect(Object.hasOwn(clone, "summary")).toBe(false)
    expect(clone.summary).toBeUndefined()

    const parsed = JSON.parse(
      '{"summary":"safe","extensions":{"x-safe":{"__proto__":{"polluted":true},"own":1}},"responses":{"__proto__":{"description":"weird"},"2xx":{"description":"ok"}}}',
    )
    setRouteMeta(app, "/proto", parsed)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    const stored = getRouteMetaMap(app)!.get("/proto")!
    const extension = stored.extensions!["x-safe"] as Record<string, unknown>
    expect(Object.getPrototypeOf(extension)).toBe(Object.prototype)
    expect(Object.hasOwn(extension, "__proto__")).toBe(true)
    expect(extension["__proto__"]).toEqual({ polluted: true })
    expect(extension.own).toBe(1)
    const responses = stored.responses as Record<string, unknown>
    expect(Object.getPrototypeOf(responses)).toBe(Object.prototype)
    expect(Object.hasOwn(responses, "__proto__")).toBe(true)
    expect(responses["2XX"]).toEqual({ description: "ok" })

    const mutable = getRouteMeta(app, "/proto")!
    const mutableExtension = mutable.extensions!["x-safe"] as Record<string, unknown>
    expect(Object.hasOwn(mutableExtension, "__proto__")).toBe(true)
    expect(Object.getPrototypeOf(mutableExtension)).toBe(Object.prototype)

    const standardProto = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value: unknown) => ({ value }),
      },
    }
    const inheritedStandard = Object.create(standardProto)
    setRouteMeta(app, "/inherited-standard", {
      responses: { "200": { schema: inheritedStandard } },
    })
    const storedStandard = getRouteMetaMap(app)!.get("/inherited-standard")!
    expect((storedStandard.responses!["200"] as RouteResponseMeta).schema).toBe(
      inheritedStandard,
    )
  })

  test("app inspection revision token is cheap and matches inspect()", () => {
    const app = createApp().get("/a", () => new Response("a"))
    const inspectedRevision = () => inspectionRevision(app.inspect())!
    expect(app.inspectRevision()).toBe(inspectedRevision())
    expect(inspectionRevision(app)).toBe(app.inspectRevision())
    expect(appInspectionRevision(app)).toBe(app.inspectRevision())
    expect(appInspectionRevision({})).toBeUndefined()

    const initial = app.inspectRevision()
    app.describe("/a", { summary: "A" })
    const described = app.inspectRevision()
    expect(described).not.toBe(initial)
    expect(described).toBe(inspectedRevision())

    app.use(validate(bodySchema, { source: "body" }))
    const middleware = app.inspectRevision()
    expect(middleware).not.toBe(described)
    expect(middleware).toBe(inspectedRevision())

    app.get("/b", () => new Response("b"))
    const route = app.inspectRevision()
    expect(route).not.toBe(middleware)
    expect(route).toBe(inspectedRevision())
  })

  test("plugin rollback restores metadata and bumps the inspection revision", () => {
    const app = createApp()
      .get("/x", () => new Response("x"))
      .describe("/x", { summary: "original" })
    const beforeMap = new Map(getRouteMetaMap(app)!)
    const beforeRevision = app.inspectRevision()
    const failing = definePlugin({
      id: "metadata-rollback",
      fn: (pluginApp) => {
        pluginApp.describe("/x", { summary: "changed" })
        pluginApp.describe("/new", { summary: "new" })
        throw new Error("metadata-boom")
      },
    })
    expect(() => app.plugin(failing)).toThrow("metadata-boom")
    expect(getRouteMetaMap(app)).toEqual(beforeMap)
    expect(getRouteMeta(app, "/new")).toBeUndefined()
    const afterRevision = app.inspectRevision()
    expect(afterRevision).not.toBe(beforeRevision)
    expect(inspectionRevision(app.inspect())).toBe(afterRevision)

    const fresh = createApp().get("/fresh", () => new Response("fresh"))
    expect(getRouteMetaMap(fresh)).toBeUndefined()
    expect(() =>
      fresh.plugin(
        definePlugin({
          id: "fresh-metadata-rollback",
          fn: (pluginApp) => {
            pluginApp.describe("/fresh", { summary: "temp" })
            throw new Error("fresh-metadata-boom")
          },
        }),
      ),
    ).toThrow("fresh-metadata-boom")
    expect(getRouteMetaMap(fresh)).toBeUndefined()
  })

  test("schemaProperties safely preserves own __proto__ property names", () => {
    const raw = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string"},"ok":{"type":"boolean"}}}',
    )
    const extracted = schemaProperties(raw)
    expect(Object.getPrototypeOf(extracted.properties)).toBe(Object.prototype)
    expect(Object.hasOwn(extracted.properties, "__proto__")).toBe(true)
    expect(extracted.properties["__proto__"]).toEqual({ type: "string" })
    expect(extracted.properties.ok).toEqual({ type: "boolean" })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  test("validate rejects invalid documentation schemas without changing runtime behavior", async () => {
    expect(() => validate(bodySchema, { jsonSchema: null as any })).toThrow(TypeError)
    expect(() => validate(bodySchema, { jsonSchema: [] as any })).toThrow(TypeError)
    expect(() => validate(bodySchema, { jsonSchema: true })).not.toThrow()
    expect(() => validate(bodySchema, { responseSchema: null as any })).toThrow(TypeError)
    expect(() => validate(bodySchema, { responseSchema: [] as any })).toThrow(TypeError)
    expect(() => validate(bodySchema, { responseSchema: { type: "object" } })).not.toThrow()

    const app = createApp().post(
      "/echo",
      validate(bodySchema, {
        jsonSchema: { type: "object" },
        responseSchema: bodySchema,
      }),
      () => new Response("ok"),
    )
    const res = await app.request("/echo", { method: "POST" })
    expect(res.status).toBe(200)
  })

  test("define metadata helpers brand objects and preserve schema identity through copy/freeze", () => {
    const ROUTE_META_BRAND = Symbol.for("mushiki.b")
    const hasBrand = (value: unknown, brand: number) =>
      value !== null &&
      typeof value === "object" &&
      Object.hasOwn(value, ROUTE_META_BRAND) &&
      (value as Record<PropertyKey, unknown>)[ROUTE_META_BRAND] === brand
    const responseSchema = { type: "object", properties: { id: { type: "string" } } }
    const responseInput: RouteResponseMeta = { description: "Created", schema: responseSchema }
    const response = defineResponseMeta(responseInput)
    expect(Object.is(response, responseInput)).toBe(true)
    expect(hasBrand(response, 1)).toBe(true)
    expect(hasBrand(response, 2)).toBe(false)
    expect(Object.keys(response)).toEqual(["description", "schema"])
    const responseSymbols = Object.getOwnPropertySymbols(response)
    expect(responseSymbols).toHaveLength(1)
    expect(
      Object.getOwnPropertyDescriptor(response, responseSymbols[0]!)?.enumerable,
    ).toBe(false)
    expect(response.schema).toBe(responseSchema)
    expect(Object.isFrozen(response)).toBe(false)
    expect(Object.isFrozen(responseSchema)).toBe(false)

    const bodySchema = { type: "object" }
    const bodyInput: RouteRequestBodyMeta = {
      description: "Body",
      required: false,
      schema: bodySchema,
    }
    const body = defineRequestBodyMeta(bodyInput)
    expect(Object.is(body, bodyInput)).toBe(true)
    expect(hasBrand(body, 2)).toBe(true)
    expect(hasBrand(body, 1)).toBe(false)
    expect(body.schema).toBe(bodySchema)
    expect(Object.isFrozen(body)).toBe(false)
    expect(Object.isFrozen(bodySchema)).toBe(false)

    const app = createApp()
      .describe("/branded", {
        responses: { "200": response },
        requestBody: body,
      })
      .post("/branded", () => new Response("ok"))
    const stored = getRouteMetaMap(app)!.get("/branded")!
    const storedResponse = stored.responses!["200"] as RouteResponseMeta
    const storedBody = stored.requestBody as RouteRequestBodyMeta
    expect(hasBrand(storedResponse, 1)).toBe(true)
    expect(hasBrand(storedBody, 2)).toBe(true)
    expect(Object.isFrozen(storedResponse)).toBe(true)
    expect(Object.isFrozen(storedBody)).toBe(true)
    expect((storedResponse as BrandedRouteResponseMeta).schema).toBe(responseSchema)
    expect((storedBody as BrandedRouteRequestBodyMeta).schema).toBe(bodySchema)
    expect(Object.isFrozen(responseSchema)).toBe(false)
    expect(Object.isFrozen(bodySchema)).toBe(false)

    const fresh = getRouteMeta(app, "/branded")!
    expect(hasBrand(fresh.responses!["200"], 1)).toBe(true)
    expect(hasBrand(fresh.requestBody, 2)).toBe(true)
    expect(Object.isFrozen(fresh.responses!["200"])).toBe(false)
    expect(Object.isFrozen(fresh.requestBody)).toBe(false)

    const merged = mergeRouteMeta(
      {
        responses: {
          "200": defineResponseMeta({ description: "Old", schema: responseSchema }),
        },
      },
      { summary: "Merged" },
    )
    expect(hasBrand(merged.responses!["200"], 1)).toBe(true)
    expect((merged.responses!["200"] as BrandedRouteResponseMeta).schema).toBe(
      responseSchema,
    )

    const frozen = Object.freeze({ description: "Frozen" })
    const brandedFrozen = defineResponseMeta(frozen)
    expect(brandedFrozen).not.toBe(frozen)
    expect(hasBrand(brandedFrozen, 1)).toBe(true)
    expect(hasBrand(frozen, 1)).toBe(false)
    expect(Object.isFrozen(brandedFrozen)).toBe(false)

    expect(defineResponseMeta(response)).toBe(response)
    expect(defineRequestBodyMeta(body)).toBe(body)

    expect(() => defineResponseMeta(null as any)).toThrow(TypeError)
    expect(() => defineResponseMeta([] as any)).toThrow(TypeError)
    expect(() => defineRequestBodyMeta("bad" as any)).toThrow(TypeError)
    expect(() => defineRequestBodyMeta([] as any)).toThrow(TypeError)
  })

  test("branded metadata wins over legacy key-shape heuristics", () => {
    const ambiguousResponse = defineResponseMeta({
      description: "Branded response",
      type: "string",
    } as RouteResponseMeta)
    const ambiguousBody = defineRequestBodyMeta({
      description: "Branded body",
      type: "object",
    } as RouteRequestBodyMeta)

    expect(isResponseMeta(ambiguousResponse)).toBe(true)
    expect(isResponseMeta({ description: "Branded response", type: "string" })).toBe(false)
    expect(isRequestBodyMeta(ambiguousBody)).toBe(true)
    expect(isRequestBodyMeta({ description: "Branded body", type: "object" })).toBe(false)
    expect(isResponseMeta({ description: "Plain response" })).toBe(true)
    expect(isRequestBodyMeta({ required: false })).toBe(true)
    expect(isRequestBodyMeta({ type: "string" })).toBe(false)
  })

  test("validate and OpenAPI metadata share the Standard Schema V1 guard", () => {
    const version2 = {
      "~standard": {
        version: 2,
        vendor: "test",
        validate: (value: unknown) => ({ value }),
      },
    }
    const missingVersion = {
      "~standard": {
        vendor: "test",
        validate: (value: unknown) => ({ value }),
      },
    }
    const badValidate = {
      "~standard": { version: 1, vendor: "test", validate: 42 },
    }

    for (const value of [
      bodySchema,
      version2,
      missingVersion,
      badValidate,
      null,
      undefined,
      true,
      "schema",
      {},
    ]) {
      expect(isOpenApiStandardSchema(value)).toBe(isValidateStandardSchema(value))
    }
    expect(isOpenApiStandardSchema(bodySchema)).toBe(true)
    expect(isOpenApiStandardSchema(version2)).toBe(false)
    expect(isOpenApiStandardSchema(missingVersion)).toBe(false)
    expect(isOpenApiStandardSchema(badValidate)).toBe(false)
    expect(isResponseMeta(bodySchema)).toBe(false)
    expect(isRequestBodyMeta(bodySchema)).toBe(false)
    expect(isResponseMeta(version2)).toBe(false)
    expect(isRequestBodyMeta(version2)).toBe(false)
  })
})
