import { describe, expect, test } from "bun:test"
import { createApp, type Middleware, type StandardSchemaV1 } from "../index.ts"
import { body } from "../middleware/body.ts"
import { generateLlmsTxt } from "../middleware/llms.ts"
import { createMcpHandler, mcpEndpoint } from "../middleware/mcp-endpoint.ts"
import { generateMcpTools } from "../middleware/mcp.ts"
import { openApiDocs } from "../middleware/openapi-docs.ts"
import { generateOpenApi } from "../middleware/openapi.ts"
import { getRouteMeta, getRouteMetaMap, markValidationMeta, setRouteMeta } from "../middleware/route-meta.ts"
import { validateResponse } from "../middleware/validate-response.ts"
import { validate } from "../middleware/validate.ts"
import { createClient, defineClientRoutes } from "../middleware/client.ts"
import {
  EMPTY_INITIAL_STATE,
  makeContext,
  resolveInitialState,
} from "../middleware/core.ts"
import { markSingleNext } from "../middleware/internal.ts"
import {
  applyPathPrefix,
  indexValidations,
  inspectionRevision,
  pathParamNames,
  pathTemplate,
  schemaProperties,
} from "../middleware/openapi-shared.ts"
import { inspectRoutes } from "../middleware/route-meta.ts"
import { CookieJar, createTestClient, testClient } from "../middleware/testing.ts"
import { send } from "./helpers.ts"

const passSchema: StandardSchemaV1<unknown, unknown> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value }),
  },
}

function objectSchema(
  properties: Record<string, unknown>,
  required?: string[],
): Record<string, unknown> {
  return {
    type: "object",
    properties,
    ...(required ? { required } : {}),
  }
}

function rpc(
  app: { request(input: string | Request, init?: RequestInit): Promise<Response> },
  method: string,
  params?: unknown,
  headers: Record<string, string> = {},
  path = "/mcp",
): Promise<Response> {
  const message: Record<string, unknown> = { jsonrpc: "2.0", id: 1, method }
  if (params !== undefined) message.params = params
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(message),
  })
}

async function rpcJson<T = any>(response: Response): Promise<T> {
  return (await response.json()) as T
}

function revisionOf(inspections: unknown): string {
  const revision = inspectionRevision(inspections)
  expect(typeof revision).toBe("string")
  return revision!
}

describe("route metadata cache and clone regression", () => {
  test("getRouteMetaMap is live and frozen while getRouteMeta clones stay mutable", () => {
    const app = {}
    setRouteMeta(app, "/x", {
      summary: "first",
      tags: ["a"],
      responses: { "2xx": { description: "ok" } },
      extensions: { "x-a": 1 },
      operations: {
        GET: { summary: "get", tags: ["g"] },
      },
    })

    const map = getRouteMetaMap(app)!
    expect(getRouteMetaMap(app)).toBe(map)
    const first = map.get("/x")!
    expect(first.summary).toBe("first")
    expect(first.responses).toEqual({ "2XX": { description: "ok" } })
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.tags)).toBe(true)
    expect(Object.isFrozen(first.responses)).toBe(true)
    expect(Object.isFrozen(first.operations)).toBe(true)
    expect(Object.isFrozen(first.operations?.GET)).toBe(true)

    setRouteMeta(app, "/x", {
      description: "second",
      operations: { GET: { description: "get desc" } },
    })
    expect(map.get("/x")).not.toBe(first)
    expect(first.summary).toBe("first")
    expect(map.get("/x")!.summary).toBe("first")
    expect(map.get("/x")!.description).toBe("second")
    expect(map.get("/x")!.operations?.GET?.summary).toBe("get")
    expect(map.get("/x")!.operations?.GET?.description).toBe("get desc")
    getRouteMetaMap(app)
    expect(Object.isFrozen(map.get("/x"))).toBe(true)

    const clone = getRouteMeta(app, "/x")!
    expect(Object.isFrozen(clone)).toBe(false)
    expect(Object.isFrozen(clone.tags)).toBe(false)
    expect(Object.isFrozen(clone.operations)).toBe(false)
    expect(Object.isFrozen(clone.operations?.GET)).toBe(false)
    ;(clone.tags as string[]).push("mutated")
    clone.summary = "changed"
    clone.responses = { "500": { description: "added" } }
    ;(clone.operations!.GET as { summary?: string }).summary = "changed get"
    expect(getRouteMeta(app, "/x")!.tags).toEqual(["a"])
    expect(getRouteMeta(app, "/x")!.summary).toBe("first")
    expect(getRouteMeta(app, "/x")!.responses).toEqual({
      "2XX": { description: "ok" },
    })
    expect(getRouteMeta(app, "/x")!.operations?.GET?.summary).toBe("get")
  })

  test("inspection revision tokens invalidate on route, metadata, and middleware changes", () => {
    const app = {}
    const routes: Array<{
      path: string
      methods: Array<"GET" | "POST">
      middlewares: Middleware<any>[]
    }> = [{ path: "/a", methods: ["GET"], middlewares: [] }]
    const middlewares: Array<{ fn: Middleware<any> }> = []
    const base = inspectRoutes({ app, routes, middlewares })
    const baseRevision = revisionOf(base)
    expect(revisionOf(inspectRoutes({ app, routes, middlewares }))).toBe(baseRevision)

    setRouteMeta(app, "/a", { summary: "A" })
    const withMeta = inspectRoutes({ app, routes, middlewares })
    const metaRevisionToken = revisionOf(withMeta)
    expect(metaRevisionToken).not.toBe(baseRevision)
    expect(withMeta[0]!.meta.summary).toBe("A")

    routes.push({ path: "/b", methods: ["POST"], middlewares: [] })
    const withRoute = inspectRoutes({ app, routes, middlewares })
    const routeRevisionToken = revisionOf(withRoute)
    expect(routeRevisionToken).not.toBe(metaRevisionToken)
    expect(withRoute.map((route) => route.path)).toEqual(["/a", "/b"])

    const queryMiddleware = validate(passSchema, {
      source: "query",
      jsonSchema: objectSchema({ page: { type: "string" } }),
    })
    middlewares.push({ fn: queryMiddleware })
    const withMiddleware = inspectRoutes({ app, routes, middlewares })
    const middlewareRevisionToken = revisionOf(withMiddleware)
    expect(middlewareRevisionToken).not.toBe(routeRevisionToken)
    expect(withMiddleware[0]!.validations).toHaveLength(1)
    expect(withMiddleware[0]!.validations[0]!.jsonSchema).toEqual(
      objectSchema({ page: { type: "string" } }),
    )

    markValidationMeta(queryMiddleware, {
      source: "query",
      stateKey: "query",
      schema: passSchema,
      jsonSchema: objectSchema({ limit: { type: "string" } }),
    })
    const withMarked = inspectRoutes({ app, routes, middlewares })
    const markedRevisionToken = revisionOf(withMarked)
    expect(markedRevisionToken).not.toBe(middlewareRevisionToken)
    expect(withMarked[0]!.validations[0]!.jsonSchema).toEqual(
      objectSchema({ limit: { type: "string" } }),
    )
    expect(revisionOf(inspectRoutes({ app, routes, middlewares }))).toBe(
      markedRevisionToken,
    )

    const liveApp = createApp().get("/one", () => new Response("one"))
    const liveInitial = revisionOf(liveApp.inspect())
    expect(revisionOf(liveApp.inspect())).toBe(liveInitial)
    liveApp.describe("/one", { summary: "One" })
    const liveMeta = revisionOf(liveApp.inspect())
    expect(liveMeta).not.toBe(liveInitial)
    liveApp.use(
      validate(passSchema, {
        source: "headers",
        jsonSchema: objectSchema({ "x-key": { type: "string" } }),
      }),
    )
    const liveMiddleware = revisionOf(liveApp.inspect())
    expect(liveMiddleware).not.toBe(liveMeta)
    liveApp.get("/two", () => new Response("two"))
    expect(revisionOf(liveApp.inspect())).not.toBe(liveMiddleware)
  })
})

describe("openapi-shared cache and indexing regression", () => {
  test("schemaProperties caches by schema identity with defensive extraction", () => {
    const schema = {
      type: "object",
      properties: {
        a: { type: "string" },
        ignored: 7,
        b: { type: "number" },
      },
      required: ["a", "a", 9, "b"],
    }
    const first = schemaProperties(schema)
    const second = schemaProperties(schema)
    expect(second).toBe(first)
    expect(first.properties).toEqual({
      a: { type: "string" },
      b: { type: "number" },
    })
    expect(first.required).toEqual(["a", "b"])

    const other = schemaProperties({
      type: "object",
      properties: { c: { type: "boolean" } },
    })
    expect(other).not.toBe(first)
    expect(other.properties).toEqual({ c: { type: "boolean" } })
    expect(other.required).toEqual([])
    expect(schemaProperties(true)).toEqual({ properties: {}, required: [] })
    expect(
      schemaProperties({
        type: "object",
        properties: [] as unknown as Record<string, unknown>,
        required: "a" as unknown as string[],
      }),
    ).toEqual({ properties: {}, required: [] })
  })

  test("indexValidations preserves order and duplicates for every source", () => {
    const make = (source: any, key: string) => ({
      source,
      stateKey: key,
      schema: passSchema,
      jsonSchema: objectSchema({ [key]: { type: "string" } }),
    })
    const validations = [
      make("params", "id"),
      make("query", "page"),
      make("query", "limit"),
      make("headers", "x-a"),
      make("headers", "x-b"),
      make("cookie", "session"),
      make("body", "name"),
      make("body", "age"),
    ]
    const buckets = indexValidations(validations as any)
    expect(buckets.params.map((entry: any) => entry.stateKey)).toEqual(["id"])
    expect(buckets.query.map((entry: any) => entry.stateKey)).toEqual([
      "page",
      "limit",
    ])
    expect(buckets.headers.map((entry: any) => entry.stateKey)).toEqual([
      "x-a",
      "x-b",
    ])
    expect(buckets.cookie.map((entry: any) => entry.stateKey)).toEqual(["session"])
    expect(buckets.body.map((entry: any) => entry.stateKey)).toEqual(["name", "age"])
  })

  test("path helpers and inspectionRevision edge cases stay stable", () => {
    expect(pathTemplate("/users/:id/files/*")).toBe(
      "/users/{id}/files/{wildcard}",
    )
    expect(pathTemplate("/static/path")).toBe("/static/path")
    expect(pathParamNames("/:id/:id/*")).toEqual(["id", "wildcard"])
    expect(pathParamNames("/static")).toEqual([])
    expect(applyPathPrefix("/api/", "/users")).toBe("/api/users")
    expect(applyPathPrefix("/api", "users")).toBe("/api/users")
    expect(applyPathPrefix("/", "/users")).toBe("/users")
    expect(applyPathPrefix(undefined, "/users")).toBe("/users")
    expect(inspectionRevision([])).toBeUndefined()
    expect(inspectionRevision({})).toBeUndefined()
  })

  test("generateOpenApi hoists route metadata across multiple methods and prefixes", () => {
    const responseJson = {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
    }
    const app = createApp()
      .describe("/items/:id", {
        operations: {
          GET: { summary: "Get item" },
          POST: { summary: "Update item" },
        },
        responses: { "200": { description: "Item" } },
      })
      .on(
        ["GET", "POST"],
        "/items/:id",
        validate(passSchema, {
          source: "params",
          jsonSchema: objectSchema({ id: { type: "string" } }, ["id"]),
        }),
        validate(passSchema, {
          source: "query",
          jsonSchema: objectSchema({ page: { type: "string" } }, ["page"]),
        }),
        validate(passSchema, {
          source: "query",
          jsonSchema: objectSchema({ limit: { type: "string" } }),
        }),
        validateResponse(passSchema, { jsonSchema: responseJson }),
        () => Response.json({ ok: true }),
      )

    const doc = generateOpenApi(app, { pathPrefix: "/api/" })
    const pathItem = doc.paths["/api/items/{id}"]!
    expect(pathItem.get).toBeDefined()
    expect(pathItem.post).toBeDefined()
    for (const method of ["get", "post"] as const) {
      const operation = pathItem[method]!
      expect(operation.operationId).toBe(
        method === "get" ? "getItemsById" : "postItemsById",
      )
      expect(operation.summary).toBe(
        method === "get" ? "Get item" : "Update item",
      )
      expect(operation.parameters).toEqual([
        {
          name: "id",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
        {
          name: "page",
          in: "query",
          required: true,
          schema: { type: "string" },
        },
        {
          name: "limit",
          in: "query",
          schema: { type: "string" },
        },
      ])
      expect(operation.responses["200"]).toEqual({
        description: "Item",
        content: { "application/json": { schema: responseJson } },
      })
    }

    const tools = generateMcpTools(app, { namePrefix: "api_" })
    expect(tools.map((tool) => tool.name)).toEqual([
      "api_getItemsById",
      "api_postItemsById",
    ])
    for (const tool of tools) {
      expect(tool.inputSchema).toEqual({
        type: "object",
        properties: {
          id: { type: "string" },
          page: { type: "string" },
          limit: { type: "string" },
        },
        required: ["id", "page"],
      })
    }
  })
})

describe("openApiDocs cache and options regression", () => {
  test("validates options once and snapshots mutable option inputs", async () => {
    const options: any = {
      path: "/docs",
      jsonPath: "/openapi.json",
      title: "Initial Docs",
      ui: "minimal",
      headers: { "x-one": "1" },
      info: { title: "Initial API", version: "1.0.0" },
      servers: [{ url: "https://one.test" }],
      tags: [{ name: "one" }],
      externalDocs: { url: "https://docs.one.test" },
    }
    const plugin = openApiDocs(options)
    options.path = "/other"
    options.jsonPath = "/other.json"
    options.title = "Changed Docs"
    options.ui = "swagger"
    options.headers["x-two"] = "2"
    options.info.title = "Changed API"
    options.servers.push({ url: "https://two.test" })
    options.tags.push({ name: "two" })
    options.externalDocs.url = "https://docs.two.test"

    const app = createApp().get("/items", () => Response.json([])).plugin(plugin)
    const docs = await send(app, "/docs")
    expect(docs.status).toBe(200)
    expect(docs.headers.get("x-one")).toBe("1")
    expect(docs.headers.get("x-two")).toBeNull()
    const html = await docs.text()
    expect(html).toContain("<title>Initial Docs</title>")
    expect(html).not.toContain("Changed Docs")
    expect(html).not.toContain("swagger-ui")
    expect((await send(app, "/other")).status).toBe(404)
    expect((await send(app, "/other.json")).status).toBe(404)

    const json = (await (await send(app, "/openapi.json")).json()) as any
    expect(json.info.title).toBe("Initial API")
    expect(json.servers).toEqual([{ url: "https://one.test" }])
    expect(json.tags).toEqual([{ name: "one" }])
    expect(json.externalDocs).toEqual({ url: "https://docs.one.test" })
    expect(json.paths["/items"]).toBeDefined()
  })

  test("reuses cached documents until route, metadata, or middleware metadata changes", async () => {
    const documents: any[] = []
    const app = createApp()
      .get("/a", () => Response.json({ a: true }))
      .plugin(
        openApiDocs({
          render: (context) => {
            documents.push(context.document)
            return "<main>rendered</main>"
          },
        }),
      )

    expect(await (await send(app, "/docs")).text()).toBe("<main>rendered</main>")
    expect(await (await send(app, "/docs")).text()).toBe("<main>rendered</main>")
    expect(documents).toHaveLength(2)
    expect(documents[1]).toBe(documents[0])

    app.describe("/a", { summary: "Updated A" })
    await send(app, "/docs")
    expect(documents).toHaveLength(3)
    expect(documents[2]).not.toBe(documents[0])
    expect(documents[2].paths["/a"].get.summary).toBe("Updated A")

    app.get("/b", () => Response.json({ b: true }))
    await send(app, "/docs")
    expect(documents).toHaveLength(4)
    expect(documents[3]).not.toBe(documents[2])
    expect(documents[3].paths["/b"]).toBeDefined()

    const queryMiddleware = validate(passSchema, {
      source: "query",
      jsonSchema: objectSchema({ page: { type: "string" } }),
    })
    const cachedApp = createApp()
      .use(queryMiddleware)
      .get("/items", () => Response.json([]))
      .plugin(openApiDocs())
    const first = (await (await send(cachedApp, "/openapi.json")).json()) as any
    expect(first.paths["/items"].get.parameters).toEqual([
      { name: "page", in: "query", schema: { type: "string" } },
    ])

    markValidationMeta(queryMiddleware, {
      source: "query",
      stateKey: "query",
      schema: passSchema,
      jsonSchema: objectSchema({ limit: { type: "string" } }),
    })
    const second = (await (await send(cachedApp, "/openapi.json")).json()) as any
    expect(second.paths["/items"].get.parameters).toEqual([
      { name: "limit", in: "query", schema: { type: "string" } },
    ])
  })

  test("keeps prefixed docs routes hidden and excludes them from generated output", async () => {
    const app = createApp({ basePath: "/api" })
      .describe("/items", { summary: "List items" })
      .get("/items", () => Response.json([]))
      .plugin(openApiDocs({ path: "/reference", jsonPath: "/spec.json" }))

    const inspections = app.inspect()
    const reference = inspections.find((route) => route.path === "/api/reference")
    const spec = inspections.find((route) => route.path === "/api/spec.json")
    expect(reference?.meta.hidden).toBe(true)
    expect(spec?.meta.hidden).toBe(true)

    const doc = generateOpenApi(app)
    expect(doc.paths["/api/items"]).toBeDefined()
    expect(doc.paths["/api/reference"]).toBeUndefined()
    expect(doc.paths["/api/spec.json"]).toBeUndefined()
    const includedDoc = generateOpenApi(app, { includeHidden: true })
    expect(includedDoc.paths["/api/reference"]).toBeDefined()
    expect(includedDoc.paths["/api/spec.json"]).toBeDefined()

    const tools = generateMcpTools(app)
    expect(tools.some((tool) => tool.description.includes("/api/reference"))).toBe(
      false,
    )
    expect(tools.some((tool) => tool.description.includes("/api/spec.json"))).toBe(
      false,
    )
    const includedTools = generateMcpTools(app, { includeHidden: true })
    expect(
      includedTools.some((tool) => tool.description.includes("/api/reference")),
    ).toBe(true)
    expect(
      includedTools.some((tool) => tool.description.includes("/api/spec.json")),
    ).toBe(true)

    expect(generateLlmsTxt(app)).not.toContain("/api/reference")
    expect(generateLlmsTxt(app)).not.toContain("/api/spec.json")
    const includedLlms = generateLlmsTxt(app, { includeHidden: true })
    expect(includedLlms).toContain("/api/reference")
    expect(includedLlms).toContain("/api/spec.json")

    const json = (await (await send(app, "/api/spec.json")).json()) as any
    expect(json.paths["/api/items"]).toBeDefined()
    expect(json.paths["/api/reference"]).toBeUndefined()
    expect(await (await send(app, "/api/reference")).text()).toContain("/api/items")

    const collision = createApp().get("/docs", () => new Response("existing"))
    expect(() => collision.plugin(openApiDocs())).toThrow(/collides/)
    expect(collision.inspect().map((route) => route.path)).toEqual(["/docs"])
  })
})

describe("MCP endpoint cache and policy regression", () => {
  test("reuses the compiled tool index until routes or metadata change", async () => {
    let filterCalls = 0
    const app = createApp()
      .get("/a", () => Response.json({ a: true }))
      .plugin(
        mcpEndpoint({
          filter: () => {
            filterCalls += 1
            return true
          },
        }),
      )

    const first = await rpcJson(await rpc(app, "tools/list"))
    expect(first.result.tools.map((tool: any) => tool.name)).toEqual(["getA"])
    const afterFirst = filterCalls
    expect(afterFirst).toBeGreaterThan(0)

    const second = await rpcJson(await rpc(app, "tools/list"))
    expect(second.result.tools).toEqual(first.result.tools)
    expect(filterCalls).toBe(afterFirst)

    const called = await rpcJson(
      await rpc(app, "tools/call", { name: "getA", arguments: {} }),
    )
    expect(called.result.structuredContent).toEqual({ a: true })
    expect(filterCalls).toBe(afterFirst)

    app.describe("/a", { operationId: "renamed" })
    const third = await rpcJson(await rpc(app, "tools/list"))
    expect(third.result.tools.map((tool: any) => tool.name)).toEqual(["renamed"])
    const afterDescribe = filterCalls
    expect(afterDescribe).toBeGreaterThan(afterFirst)

    const renamed = await rpcJson(
      await rpc(app, "tools/call", { name: "renamed", arguments: {} }),
    )
    expect(renamed.result.structuredContent).toEqual({ a: true })
    expect(filterCalls).toBe(afterDescribe)
  })

  test("invalidates compiled tool entries when middleware metadata changes", async () => {
    const queryMiddleware = validate(passSchema, {
      source: "query",
      stateKey: "query",
      jsonSchema: objectSchema({ page: { type: "string" } }),
    })
    const bodyMiddleware = validate(passSchema, {
      source: "body",
      stateKey: "body",
      jsonSchema: objectSchema({ name: { type: "string" } }, ["name"]),
    })
    const app = createApp()
      .post(
        "/items",
        body(),
        bodyMiddleware,
        queryMiddleware,
        (ctx) =>
          Response.json({
            body: (ctx.state as { body?: unknown }).body,
            search: new URL(ctx.req.url).search,
          }),
      )
      .plugin(mcpEndpoint())

    const firstList = await rpcJson(await rpc(app, "tools/list"))
    const firstTool = firstList.result.tools.find(
      (tool: any) => tool.name === "postItems",
    )
    expect(firstTool.inputSchema).toEqual({
      type: "object",
      properties: {
        page: { type: "string" },
        name: { type: "string" },
      },
      required: ["name"],
    })
    const firstCall = await rpcJson(
      await rpc(
        app,
        "tools/call",
        { name: "postItems", arguments: { name: "Ada", page: "2" } },
      ),
    )
    expect(firstCall.result.structuredContent).toEqual({
      body: { name: "Ada" },
      search: "?page=2",
    })

    markValidationMeta(queryMiddleware, {
      source: "query",
      stateKey: "query",
      schema: passSchema,
      jsonSchema: objectSchema({ limit: { type: "string" } }),
    })

    const secondList = await rpcJson(await rpc(app, "tools/list"))
    const secondTool = secondList.result.tools.find(
      (tool: any) => tool.name === "postItems",
    )
    expect(secondTool.inputSchema).toEqual({
      type: "object",
      properties: {
        limit: { type: "string" },
        name: { type: "string" },
      },
      required: ["name"],
    })
    const secondCall = await rpcJson(
      await rpc(
        app,
        "tools/call",
        { name: "postItems", arguments: { name: "Ada", limit: "5" } },
      ),
    )
    expect(secondCall.result.structuredContent).toEqual({
      body: { name: "Ada" },
      search: "?limit=5",
    })
  })

  test("compiles readonly and predicate forwardHeaders policies with never-forward guards", async () => {
    const make = (forwardHeaders: any) =>
      createApp()
        .get("/headers", (ctx) =>
          Response.json({
            auth: ctx.req.headers.get("authorization"),
            cookie: ctx.req.headers.get("cookie"),
            custom: ctx.req.headers.get("x-custom"),
            contentType: ctx.req.headers.get("content-type"),
            connection: ctx.req.headers.get("connection"),
            session: ctx.req.headers.get("mcp-session-id"),
            protocol: ctx.req.headers.get("mcp-protocol-version"),
          }),
        )
        .plugin(mcpEndpoint({ forwardHeaders }))

    const headers = {
      authorization: "Bearer a",
      cookie: "outer=1",
      "x-custom": "c",
      "mcp-session-id": "session-1",
      "mcp-protocol-version": "2025-06-18",
      connection: "keep-alive",
    }
    const frozen = Object.freeze([
      "X-Custom",
      "Cookie",
      "Authorization",
      "Content-Type",
      "Connection",
      "Mcp-Session-Id",
      "Mcp-Protocol-Version",
    ]) as readonly string[]
    const listApp = make(frozen)
    const listResult = await rpcJson(
      await rpc(
        listApp,
        "tools/call",
        { name: "getHeaders", arguments: {} },
        headers,
      ),
    )
    expect(listResult.result.structuredContent).toEqual({
      auth: "Bearer a",
      cookie: "outer=1",
      custom: "c",
      contentType: null,
      connection: null,
      session: null,
      protocol: null,
    })

    const names = ["X-Custom"]
    const snapshotApp = make(names)
    names.push("Authorization")
    const snapshotResult = await rpcJson(
      await rpc(
        snapshotApp,
        "tools/call",
        { name: "getHeaders", arguments: {} },
        headers,
      ),
    )
    expect(snapshotResult.result.structuredContent).toMatchObject({
      auth: null,
      custom: "c",
      contentType: null,
      session: null,
    })

    const seen: Array<[string, string]> = []
    const predicateApp = make((name: string, value: string) => {
      seen.push([name, value])
      return true
    })
    const predicateResult = await rpcJson(
      await rpc(
        predicateApp,
        "tools/call",
        { name: "getHeaders", arguments: {} },
        { ...headers, "x-extra": "extra" },
      ),
    )
    expect(predicateResult.result.structuredContent).toMatchObject({
      auth: "Bearer a",
      cookie: "outer=1",
      custom: "c",
      contentType: null,
      connection: null,
      session: null,
      protocol: null,
    })
    expect(seen.some(([name, value]) => name === "x-custom" && value === "c")).toBe(
      true,
    )
    expect(
      seen.some(([name, value]) => name === "x-extra" && value === "extra"),
    ).toBe(true)

    const noneResult = await rpcJson(
      await rpc(
        make([]),
        "tools/call",
        { name: "getHeaders", arguments: {} },
        headers,
      ),
    )
    expect(noneResult.result.structuredContent).toEqual({
      auth: null,
      cookie: null,
      custom: null,
      contentType: null,
      connection: null,
      session: null,
      protocol: null,
    })
  })

  test("tools/list matches generateMcpTools and tool calls preserve outputs and errors", async () => {
    const app = createApp()
      .describe("/users/:id", {
        operationId: "getUser",
        responses: {
          "200": { schema: objectSchema({ id: { type: "string" } }, ["id"]) },
        },
      })
      .get(
        "/users/:id",
        validate(passSchema, {
          source: "params",
          jsonSchema: objectSchema({ id: { type: "string" } }, ["id"]),
        }),
        validate(passSchema, {
          source: "query",
          jsonSchema: objectSchema({ expand: { type: "boolean" } }),
        }),
        ({ params }) => Response.json({ id: params.id }),
      )
      .get("/files/*", (ctx) =>
        Response.json({ path: new URL(ctx.req.url).pathname }),
      )
      .describe("/hidden", { hidden: true })
      .get("/hidden", () => Response.json({ hidden: true }))
      .describe("/disabled", { mcp: { enabled: false } })
      .get("/disabled", () => Response.json({ disabled: true }))
      .plugin(mcpEndpoint({ namePrefix: "api_" }))

    const listed = await rpcJson(await rpc(app, "tools/list"))
    expect(listed.result.tools).toEqual(
      generateMcpTools(app, { namePrefix: "api_" }),
    )
    expect(listed.result.tools.map((tool: any) => tool.name)).toEqual([
      "api_getUser",
      "api_getFilesWildcard",
    ])

    const user = await rpcJson(
      await rpc(
        app,
        "tools/call",
        { name: "api_getUser", arguments: { id: "a b", expand: true } },
      ),
    )
    expect(user.result.structuredContent).toEqual({ id: "a b" })

    const wildcard = await rpcJson(
      await rpc(
        app,
        "tools/call",
        { name: "api_getFilesWildcard", arguments: { wildcard: "a/b c" } },
      ),
    )
    expect(wildcard.result.structuredContent).toEqual({
      path: "/files/a/b%20c",
    })

    const missingPath = await rpcJson(
      await rpc(app, "tools/call", { name: "api_getUser", arguments: {} }),
    )
    expect(missingPath.error.code).toBe(-32602)
    expect(missingPath.error.message).toContain("path parameter")

    const badArguments = await rpcJson(
      await rpc(
        app,
        "tools/call",
        { name: "api_getUser", arguments: ["not", "object"] },
      ),
    )
    expect(badArguments.error.code).toBe(-32602)
    expect(badArguments.error.message).toContain("arguments must be an object")

    const hidden = await rpcJson(
      await rpc(app, "tools/call", { name: "api_getHidden", arguments: {} }),
    )
    expect(hidden.error.code).toBe(-32602)
    const disabled = await rpcJson(
      await rpc(app, "tools/call", { name: "api_getDisabled", arguments: {} }),
    )
    expect(disabled.error.code).toBe(-32602)

    const includedApp = createApp()
      .get("/hidden", () => Response.json({ hidden: true }))
      .describe("/hidden", { hidden: true })
      .describe("/disabled", { mcp: { enabled: false } })
      .get("/disabled", () => Response.json({ disabled: true }))
      .plugin(mcpEndpoint({ includeHidden: true }))
    const included = await rpcJson(await rpc(includedApp, "tools/list"))
    const includedNames = included.result.tools.map((tool: any) => tool.name)
    expect(includedNames).toContain("getHidden")
    expect(includedNames).not.toContain("getDisabled")
    expect(includedNames).not.toContain("postMcp")

    const manual = createApp()
      .get("/manual-route", () => Response.json({ manual: true }))
      .plugin(mcpEndpoint({ path: "/manual", jsonPath: "/manual.json" }))
    const manualHandler = createMcpHandler(manual, { path: "/manual" })
    const manualResponse = await manualHandler(
      new Request("http://localhost/manual", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    )
    expect((await rpcJson(manualResponse)).result.tools.map((tool: any) => tool.name)).toEqual([
      "getManualRoute",
    ])
    const manualList = await rpcJson(
      await rpc(
        manual,
        "tools/list",
        undefined,
        {},
        "/manual",
      ),
    )
    expect(manualList.result.tools.map((tool: any) => tool.name)).toEqual([
      "getManualRoute",
    ])
    const manualJsonList = await rpcJson(
      await rpc(manual, "tools/list", undefined, {}, "/manual.json"),
    )
    expect(manualJsonList.result.tools.map((tool: any) => tool.name)).toEqual([
      "getManualRoute",
    ])
  })
})

describe("client and testing cache regression", () => {
  test("pre-parses baseUrl and snapshots default headers per client", async () => {
    const calls: Array<{ url: string; headers: Headers; init: RequestInit }> = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        headers: new Headers(init?.headers),
        init: init ?? {},
      })
      return Response.json({ ok: true })
    }
    const defaultHeaders = new Headers({ "x-default": "1" })
    const client = createClient({
      baseUrl: "  https://user:pass@api.test:8443/api/v1/?token=base#frag  ",
      fetch: fetchImpl,
      headers: defaultHeaders,
      credentials: "include",
    })
    defaultHeaders.set("x-default", "mutated")
    defaultHeaders.set("x-added", "late")

    await client.get("/users/:id", {
      params: { id: "a b" },
      query: { q: 1 },
    })
    await client.get("/users/:id", {
      params: { id: 2 },
      query: "?raw=1",
      credentials: "omit",
      headers: { "x-request": "r" },
    })

    const plainHeaders: Record<string, string> = { "x-plain": "1" }
    const relative = createClient({
      baseUrl: "/api/?x=1#h",
      fetch: fetchImpl,
      headers: plainHeaders,
    })
    plainHeaders["x-plain"] = "mutated"
    plainHeaders["x-extra"] = "late"
    await relative.post("/items", {
      body: { a: 1 },
      query: { y: 2 },
      headers: { "x-request": "2" },
    })

    const emptyBase = createClient({ baseUrl: "   ", fetch: fetchImpl })
    await emptyBase.get("/")

    const rootBase = createClient({
      baseUrl: "https://api.test/",
      fetch: fetchImpl,
    })
    await rootBase.get("/")

    expect(calls.map((call) => call.url)).toEqual([
      "https://user:pass@api.test:8443/api/v1/users/a%20b?token=base&q=1#frag",
      "https://user:pass@api.test:8443/api/v1/users/2?token=base&raw=1#frag",
      "/api/items?x=1&y=2#h",
      "/",
      "https://api.test/",
    ])
    expect(calls[0]!.headers.get("x-default")).toBe("1")
    expect(calls[0]!.headers.has("x-added")).toBe(false)
    expect(calls[0]!.init.credentials).toBe("include")
    expect(calls[1]!.headers.get("x-default")).toBe("1")
    expect(calls[1]!.headers.get("x-request")).toBe("r")
    expect(calls[1]!.init.credentials).toBe("omit")
    expect(calls[2]!.headers.get("x-plain")).toBe("1")
    expect(calls[2]!.headers.has("x-extra")).toBe(false)
    expect(calls[2]!.headers.get("x-request")).toBe("2")
    expect(calls[2]!.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    )
    expect(calls[2]!.init.body).toBe('{"a":1}')
  })

  test("uses the route-map brand before heuristics and supports plain route maps", async () => {
    const branded = defineClientRoutes({
      baseUrl: { get: {} },
      cookies: { get: {} },
      "/users/:id": { get: {} },
    })
    const app = createApp().get("/users/:id", ({ params }) =>
      Response.json({ id: params.id }),
    )

    const brandedTestClient = createTestClient(app, branded)
    expect(
      await brandedTestClient.get("/users/:id", {
        params: { id: "1" },
        parse: "json",
      }),
    ).toEqual({ id: "1" })

    const plainMap = { "/users/:id": { get: {} } }
    const plainTestClient = createTestClient(app, plainMap as any)
    expect(
      await (plainTestClient as any).get("/users/:id", {
        params: { id: "2" },
        parse: "json",
      }),
    ).toEqual({ id: "2" })
    const plainAlias = testClient(app, plainMap as any)
    expect(
      await (plainAlias as any).get("/users/:id", {
        params: { id: "3" },
        parse: "json",
      }),
    ).toEqual({ id: "3" })

    const plainClient = createClient(plainMap as any)
    expect(typeof plainClient.get).toBe("function")
    expect(() => createClient({ baseUrl: { get: {} } } as any)).toThrow(
      /baseUrl must be a string/,
    )
  })

  test("prefers custom getSetCookie methods and falls back for fake headers", () => {
    const jar = new CookieJar()
    const custom = {
      headers: {
        getSetCookie: () => ["custom=1; Path=/", "second=2; Path=/"],
        get: (name: string) =>
          name === "set-cookie" ? "fallback=bad; Path=/" : null,
      },
    }
    jar.addFromResponse(custom as any, "http://example.com/")
    expect(jar.get("custom")).toBe("1")
    expect(jar.get("second")).toBe("2")
    expect(jar.get("fallback")).toBeUndefined()

    const emptyCustom = {
      headers: {
        getSetCookie: () => [],
        get: (name: string) =>
          name === "set-cookie" ? "fallback=bad; Path=/" : null,
      },
    }
    jar.addFromResponse(emptyCustom as any, "http://example.com/")
    expect(jar.get("fallback")).toBeUndefined()

    const fallback = {
      headers: {
        getSetCookie: undefined,
        get: (name: string) =>
          name === "set-cookie"
            ? "dated=1; Expires=Wed, 21 Oct 2035 07:28:00 GMT; Path=/, other=2; Path=/"
            : null,
      },
    }
    jar.addFromResponse(fallback as any, "http://example.com/")
    expect(jar.get("dated")).toBe("1")
    expect(jar.get("other")).toBe("2")
  })
})

describe("core initial state, mounts, and single-next cache regression", () => {
  test("initial state marker preserves lazy implicit state and fresh explicit copies", async () => {
    const implicit = resolveInitialState()
    expect(implicit).toBe(EMPTY_INITIAL_STATE)
    expect(resolveInitialState<Record<string, unknown>>(undefined)).toBe(EMPTY_INITIAL_STATE)

    const explicitEmpty = resolveInitialState({} as Record<string, unknown>)
    expect(explicitEmpty).not.toBe(EMPTY_INITIAL_STATE)
    const firstEmpty = explicitEmpty()
    const secondEmpty = explicitEmpty()
    expect(firstEmpty).not.toBe(secondEmpty)
    expect(firstEmpty).toEqual({})

    const flat = resolveInitialState({ count: 0, label: "x" })
    const flatFirst = flat()
    const flatSecond = flat()
    expect(flatFirst).not.toBe(flatSecond)
    expect(flatFirst).toEqual({ count: 0, label: "x" })
    ;(flatFirst as { count: number }).count = 4
    expect(flat().count).toBe(0)

    const nested = resolveInitialState({
      nested: { n: 1 },
      list: [1],
    })
    const nestedFirst = nested()
    const nestedSecond = nested()
    expect(nestedFirst).not.toBe(nestedSecond)
    expect(nestedFirst.nested).not.toBe(nestedSecond.nested)
    expect(nestedFirst.list).not.toBe(nestedSecond.list)

    const factory = () => ({ n: 1 })
    expect(resolveInitialState(factory)).toBe(factory)
    expect(() =>
      resolveInitialState({ nested: { fn: () => {} } } as any),
    ).toThrow(/structured-cloneable/)

    const lazyCtx = makeContext(
      new Request("http://localhost/lazy"),
      undefined,
      resolveInitialState(),
      false,
      undefined,
    )
    expect(Object.getOwnPropertySymbols(lazyCtx).length).toBe(0)
    expect(lazyCtx.state).toEqual({})
    expect(Object.getOwnPropertySymbols(lazyCtx).length).toBe(1)

    const explicitCtx = makeContext(
      new Request("http://localhost/explicit"),
      undefined,
      resolveInitialState({} as Record<string, unknown>),
      false,
      undefined,
    )
    expect(Object.getOwnPropertySymbols(explicitCtx).length).toBe(1)

    let symbolsBefore = -1
    let symbolsAfter = -1
    const app = createApp().get("/lazy", (ctx) => {
      symbolsBefore = Object.getOwnPropertySymbols(ctx).length
      void ctx.state
      symbolsAfter = Object.getOwnPropertySymbols(ctx).length
      return new Response("ok")
    })
    expect(await (await app.request("/lazy")).text()).toBe("ok")
    expect(symbolsAfter).toBe(symbolsBefore + 1)
  })

  test("mount root and prefix specializations preserve path, query, hash, method, and body", async () => {
    const seen: Array<Record<string, unknown>> = []
    const handler = async (req: Request) => {
      const url = new URL(req.url)
      seen.push({
        path: url.pathname,
        search: url.search,
        hash: url.hash,
        method: req.method,
        header: req.headers.get("x-mount"),
        body:
          req.method === "GET" || req.method === "HEAD" ? null : await req.text(),
      })
      return new Response("ok")
    }
    const app = createApp().mount("/", handler).mount("/api", handler)

    await app.request("/api/?x=1#frag", {
      method: "POST",
      headers: { "x-mount": "trailing", "content-type": "text/plain" },
      body: "trailing-body",
    })
    await app.request("/api/a/b%20c?y=2", {
      headers: { "x-mount": "nested" },
    })
    await app.request("/api", {
      method: "HEAD",
      headers: { "x-mount": "exact" },
    })
    await app.request("/root/path?z=3#top", {
      method: "GET",
      headers: { "x-mount": "root" },
    })

    expect(seen).toEqual([
      {
        path: "/",
        search: "?x=1",
        hash: "#frag",
        method: "POST",
        header: "trailing",
        body: "trailing-body",
      },
      {
        path: "/a/b%20c",
        search: "?y=2",
        hash: "",
        method: "GET",
        header: "nested",
        body: null,
      },
      {
        path: "/",
        search: "",
        hash: "",
        method: "HEAD",
        header: "exact",
        body: null,
      },
      {
        path: "/root/path",
        search: "?z=3",
        hash: "#top",
        method: "GET",
        header: "root",
        body: null,
      },
    ])
  })

  test("repeated toBun snapshots reuse route expansions and invalidate app.request plans", async () => {
    const app = createApp({ trailingSlash: "redirect" })
      .get("/items/:id?", ({ params }) => new Response(params.id ?? "none"))
      .post("/items", () => new Response("created"))

    const first = app.toBun()
    const firstPaths = Object.keys(first.routes).sort()
    expect(firstPaths).toEqual([
      "/items",
      "/items/",
      "/items/:id",
      "/items/:id/",
    ])
    const second = app.toBun()
    expect(Object.keys(second.routes).sort()).toEqual(firstPaths)
    for (const path of firstPaths) {
      expect(Object.keys(second.routes[path]!).sort()).toEqual(
        Object.keys(first.routes[path]!).sort(),
      )
    }
    expect(await (await app.request("/items/42/")).status).toBe(308)
    expect((await app.request("/items/42/")).headers.get("location")).toBe(
      "/items/42",
    )

    app.get("/late", () => new Response("late"))
    expect(first.routes["/late"]).toBeUndefined()
    const third = app.toBun()
    expect(third.routes["/late"]).toBeDefined()
    expect(third.routes["/late/"]).toBeDefined()
    expect(await (await app.request("/late")).text()).toBe("late")
    const redirect = await app.request("/late/")
    expect(redirect.status).toBe(308)
    expect(redirect.headers.get("location")).toBe("/late")

    const ignored = createApp({ trailingSlash: "ignore" })
      .get("/opt/:a?/:b?", ({ params }) =>
        Response.json({ a: params.a ?? null, b: params.b ?? null }),
      )
    const ignoredFirst = ignored.toBun()
    const ignoredSecond = ignored.toBun()
    expect(Object.keys(ignoredSecond.routes).sort()).toEqual(
      Object.keys(ignoredFirst.routes).sort(),
    )
    expect(await (await ignored.request("/opt/x/")).json()).toEqual({
      a: "x",
      b: null,
    })
    expect(await (await ignored.request("/opt/x")).json()).toEqual({
      a: "x",
      b: null,
    })
  })

  test("post-registration single-next marking bypasses stale scoped marker cache", async () => {
    let double = false
    let downstream = 0
    const middleware: Middleware = (ctx, next) => {
      const first = next(ctx)
      if (!double) return first
      return Promise.resolve(first).then(() => next(ctx))
    }
    const app = createApp()
      .use("/api", middleware)
      .get("/:tenant/x", () => {
        downstream += 1
        return new Response("ok")
      })

    const before = app.toBun()
    expect(before.routes["/:tenant/x"]).toBeDefined()
    double = true
    markSingleNext(middleware)

    const response = await app.request("/api/x")
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("ok")
    expect(downstream).toBe(2)
  })

  test("createApp options form keeps initialState separate from state values", async () => {
    const optionsApp = createApp<{ count: number }>({
      initialState: { count: 5 },
    })
    optionsApp.get("/", (ctx) => Response.json({ count: ctx.state.count }))
    expect(await (await optionsApp.request("/")).json()).toEqual({ count: 5 })

    const explicitEmpty = createApp<{ hits?: number }>({
      initialState: {},
    })
    const seen: object[] = []
    explicitEmpty.get("/", (ctx) => {
      seen.push(ctx.state)
      const had = ctx.state.hits ?? null
      ctx.state.hits = 1
      return Response.json({ had })
    })
    expect(await (await explicitEmpty.request("/")).json()).toEqual({ had: null })
    expect(await (await explicitEmpty.request("/")).json()).toEqual({ had: null })
    expect(seen[0]).not.toBe(seen[1])

    const twoArg = createApp<{ initialState: string }>(
      { initialState: "state" },
      { trailingSlash: "ignore" },
    )
    twoArg.get("/x", (ctx) => new Response(ctx.state.initialState))
    expect(await (await twoArg.request("/x/")).text()).toBe("state")
  })
})
