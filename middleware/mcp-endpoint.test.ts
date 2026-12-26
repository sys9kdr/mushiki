import { describe, expect, test } from "bun:test"
import {
  HttpError,
  body,
  createApp,
  validate,
  type StandardSchemaV1,
} from "../index.ts"
import { createApp as createTinyApp } from "../tiny.ts"
import { sendJson } from "../test/helpers.ts"
import {
  createMcpHandler,
  mcpEndpoint,
  type McpEndpointOptions,
} from "./mcp-endpoint.ts"

const passSchema: StandardSchemaV1<unknown, unknown> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value }),
  },
}

const rejectSchema: StandardSchemaV1<unknown, unknown> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: () => ({ issues: [{ message: "invalid input", path: ["field"] }] }),
  },
}

const objectSchema = (properties: Record<string, unknown>, required?: string[]) => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
})

function rpc(
  app: ReturnType<typeof createApp>,
  method: string,
  params?: unknown,
  options: { id?: string | number | null; headers?: Record<string, string> } = {},
): Promise<Response> {
  const id = options.id === undefined ? 1 : options.id
  const message: Record<string, unknown> = { jsonrpc: "2.0", id, method }
  if (params !== undefined) message.params = params
  return sendJson(app, "/mcp", message, { headers: options.headers })
}

function postRaw(
  app: ReturnType<typeof createApp>,
  bodyText: string,
  options: { path?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  return app.request(options.path ?? "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...options.headers },
    body: bodyText,
  })
}

async function rpcJson<T = any>(response: Response): Promise<T> {
  return (await response.json()) as T
}

function buildToolApp() {
  return createApp()
    .describe("/users/:id", {
      summary: "Get user",
      operationId: "getUser",
      responses: {
        "200": {
          schema: objectSchema({ id: { type: "string" } }, ["id"]),
        },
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
        stateKey: "query",
        jsonSchema: objectSchema({ expand: { type: "boolean" } }),
      }),
      (ctx, next) => {
        ;(ctx.state as Record<string, unknown>).mw = "ran"
        return next(ctx)
      },
      (ctx) => {
        const url = new URL(ctx.req.url)
        return Response.json({
          id: ctx.params.id,
          expand: (ctx.state as { query?: { expand?: string } }).query?.expand ?? null,
          path: url.pathname,
          search: url.search,
          mw: (ctx.state as { mw?: string }).mw,
        })
      },
    )
    .describe("/items", {
      summary: "Create item",
      operationId: "createItem",
    })
    .post(
      "/items",
      body(),
      validate(passSchema, {
        source: "body",
        jsonSchema: objectSchema(
          { name: { type: "string" }, tags: { type: "array" } },
          ["name"],
        ),
      }),
      validate(passSchema, {
        source: "headers",
        stateKey: "headers",
        jsonSchema: objectSchema({ "x-api-key": { type: "string" } }, ["x-api-key"]),
      }),
      validate(passSchema, {
        source: "cookie",
        stateKey: "cookies",
        jsonSchema: objectSchema({ session: { type: "string" } }),
      }),
      (ctx) => {
        const state = ctx.state as {
          body?: unknown
          headers?: Record<string, string>
          cookies?: Record<string, string>
        }
        return Response.json({
          body: state.body,
          apiKey: state.headers?.["x-api-key"],
          session: state.cookies?.session,
          authorization: ctx.req.headers.get("authorization"),
          outerCookie: ctx.req.headers.get("cookie"),
          leaked: ctx.req.headers.get("x-not-forwarded"),
        })
      },
    )
    .describe("/fallback", { summary: "Fallback route" })
    .post("/fallback", body(), (ctx) => {
      return Response.json({ body: (ctx.state as { body?: unknown }).body })
    })
    .describe("/hidden", { hidden: true })
    .get("/hidden", () => Response.json({ hidden: true }))
}

describe("mcpEndpoint protocol", () => {
  test("initialize, ping, notifications, and JSON-RPC errors", async () => {
    const app = createApp().plugin(
      mcpEndpoint({
        name: "demo-server",
        version: "2.0.0",
        instructions: "Use the tools",
      }),
    )

    const init = await rpc(app, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    })
    expect(init.status).toBe(200)
    expect(init.headers.get("content-type")).toContain("application/json")
    const initBody = await rpcJson(init)
    expect(initBody.jsonrpc).toBe("2.0")
    expect(initBody.id).toBe(1)
    expect(initBody.result.protocolVersion).toBe("2024-11-05")
    expect(initBody.result.capabilities).toEqual({ tools: { listChanged: false } })
    expect(initBody.result.serverInfo).toEqual({ name: "demo-server", version: "2.0.0" })
    expect(initBody.result.instructions).toBe("Use the tools")

    const fallbackVersion = await rpcJson(
      await rpc(app, "initialize", { protocolVersion: "1999-01-01" }),
    )
    expect(fallbackVersion.result.protocolVersion).toBe("2025-06-18")

    const ping = await rpcJson(await rpc(app, "ping"))
    expect(ping).toEqual({ jsonrpc: "2.0", id: 1, result: {} })

    const notification = await sendJson(app, "/mcp", {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    })
    expect(notification.status).toBe(202)
    expect(await notification.text()).toBe("")

    const unknownNotification = await sendJson(app, "/mcp", {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1 },
    })
    expect(unknownNotification.status).toBe(202)

    const unknownMethod = await rpcJson(await rpc(app, "does/not/exist"))
    expect(unknownMethod.error.code).toBe(-32601)

    const malformed = await postRaw(app, "{not json")
    expect(malformed.status).toBe(400)
    expect(await rpcJson<any>(malformed)).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    })

    const invalidRequest = await postRaw(app, JSON.stringify({ jsonrpc: "2.0" }))
    expect(invalidRequest.status).toBe(400)
    expect((await rpcJson(invalidRequest)).error.code).toBe(-32600)

    const batch = await postRaw(app, "[]")
    expect(batch.status).toBe(400)
    expect((await rpcJson(batch)).error.code).toBe(-32600)

    const invalidParams = await rpcJson(
      await rpc(app, "tools/call", { name: "missing", arguments: [] }),
    )
    expect(invalidParams.error.code).toBe(-32602)

    const missingName = await rpcJson(await rpc(app, "tools/call", { arguments: {} }))
    expect(missingName.error.code).toBe(-32602)

    const unknownTool = await rpcJson(
      await rpc(app, "tools/call", { name: "nope", arguments: {} }),
    )
    expect(unknownTool.error.code).toBe(-32602)
    expect(unknownTool.error.message).toContain("Unknown tool")

    const getResponse = await app.request("/mcp")
    expect(getResponse.status).toBe(405)
    expect(getResponse.headers.get("allow")).toContain("POST")
  })

  test("tools/list mirrors generateMcpTools and excludes endpoint and hidden routes", async () => {
    const app = buildToolApp().plugin(mcpEndpoint())
    const listed = await rpcJson(await rpc(app, "tools/list"))
    const names = listed.result.tools.map((tool: any) => tool.name)
    expect(names).toEqual(["getUser", "createItem", "postFallback"])
    const getUser = listed.result.tools[0]
    expect(getUser.description).toBe("Get user")
    expect(getUser.inputSchema).toEqual({
      type: "object",
      properties: {
        id: { type: "string" },
        expand: { type: "boolean" },
      },
      required: ["id"],
    })
    expect(getUser.outputSchema).toEqual(
      objectSchema({ id: { type: "string" } }, ["id"]),
    )
    expect(names).not.toContain("postMcp")
    expect(names).not.toContain("getHidden")

    const included = await rpcJson(
      await rpc(createApp().plugin(mcpEndpoint({ includeHidden: true })), "tools/list"),
    )
    expect(included.result.tools).toEqual([])

    const appWithHidden = buildToolApp().plugin(
      mcpEndpoint({ includeHidden: true, namePrefix: "api_" }),
    )
    const hiddenList = await rpcJson(await rpc(appWithHidden, "tools/list"))
    const hiddenNames = hiddenList.result.tools.map((tool: any) => tool.name)
    expect(hiddenNames).toContain("api_getHidden")
    expect(hiddenNames).not.toContain("api_postMcp")

    const filteredApp = buildToolApp().plugin(
      mcpEndpoint({
        namePrefix: "x_",
        filter: (inspection, method) => method === "GET" && inspection.path !== "/hidden",
      }),
    )
    const filtered = await rpcJson(await rpc(filteredApp, "tools/list"))
    expect(filtered.result.tools.map((tool: any) => tool.name)).toEqual(["x_getUser"])
  })

  test("caches the compiled tool index until routes or metadata change", async () => {
    const app = createApp()
      .get("/a", () => Response.json({ a: true }))
      .plugin(mcpEndpoint())

    const first = await rpcJson(await rpc(app, "tools/list"))
    expect(first.result.tools.map((tool: any) => tool.name)).toEqual(["getA"])

    app.describe("/a", { operationId: "renamed", summary: "Renamed" })
    const second = await rpcJson(await rpc(app, "tools/list"))
    expect(second.result.tools.map((tool: any) => tool.name)).toEqual(["renamed"])

    const called = await rpcJson(
      await rpc(app, "tools/call", { name: "renamed", arguments: {} }),
    )
    expect(called.result.structuredContent).toEqual({ a: true })

    app
      .get(
        "/b",
        validate(passSchema, {
          source: "query",
          jsonSchema: objectSchema({ page: { type: "string" } }),
        }),
        () => Response.json({ b: true }),
      )
    const third = await rpcJson(await rpc(app, "tools/list"))
    const getB = third.result.tools.find((tool: any) => tool.name === "getB")
    expect(getB.inputSchema.properties).toEqual({ page: { type: "string" } })
    const calledB = await rpcJson(
      await rpc(app, "tools/call", {
        name: "getB",
        arguments: { page: "2" },
      }),
    )
    expect(calledB.result.structuredContent).toEqual({ b: true })
  })

  test("creates a manual handler for tiny-style apps with request()", async () => {
    const app = createTinyApp().get("/tiny", () => Response.json({ ok: true }))
    const handler = createMcpHandler({
      inspect: () => app.inspect(),
      request: (input, init) => {
        const req =
          input instanceof Request
            ? input
            : new Request(new URL(String(input), "http://localhost").toString(), init)
        const route = app.toBun().routes[new URL(req.url).pathname]
        if (!route?.GET) return Promise.resolve(new Response("Not Found", { status: 404 }))
        return Promise.resolve(route.GET(req))
      },
    })
    const response = await handler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "getTiny", arguments: {} },
        }),
      }),
    )
    const payload = await rpcJson(response)
    expect(payload.result.structuredContent).toEqual({ ok: true })
  })
})

describe("mcpEndpoint tools/call", () => {
  test("dispatches GET path/query args through app.request with middleware", async () => {
    const app = buildToolApp().plugin(mcpEndpoint())
    const response = await rpc(app, "tools/call", {
      name: "getUser",
      arguments: { id: "42", expand: "true" },
    })
    expect(response.status).toBe(200)
    const payload = await rpcJson(response)
    expect(payload.error).toBeUndefined()
    const result = payload.result
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toEqual({
      id: "42",
      expand: "true",
      path: "/users/42",
      search: "?expand=true",
      mw: "ran",
    })
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent)
  })

  test("splits flat args into body, headers, cookies and forwards only safe headers", async () => {
    const app = buildToolApp().plugin(mcpEndpoint())
    const response = await rpc(
      app,
      "tools/call",
      {
        name: "createItem",
        arguments: {
          name: "Ada",
          tags: ["a", "b"],
          "x-api-key": "secret",
          session: "s1",
        },
      },
      {
        headers: {
          authorization: "Bearer token",
          cookie: "outer=1",
          "x-not-forwarded": "nope",
          "content-type": "application/json",
        },
      },
    )
    const payload = await rpcJson(response)
    expect(payload.error).toBeUndefined()
    const result = payload.result
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toEqual({
      body: { name: "Ada", tags: ["a", "b"] },
      apiKey: "secret",
      session: "s1",
      authorization: "Bearer token",
      outerCookie: "outer=1; session=s1",
      leaked: null,
    })
  })

  test("supports nested fallback arguments when route metadata is absent", async () => {
    const app = createApp()
      .post("/echo", body(), (ctx) => {
        return Response.json({
          body: (ctx.state as { body?: unknown }).body,
          query: new URL(ctx.req.url).search,
          header: ctx.req.headers.get("x-token"),
        })
      })
      .get("/search", (ctx) => {
        return Response.json({ search: new URL(ctx.req.url).search })
      })
      .plugin(mcpEndpoint())

    const posted = await rpcJson(
      await rpc(app, "tools/call", {
        name: "postEcho",
        arguments: {
          body: { hello: "world" },
          query: { page: 2 },
          headers: { "x-token": "abc" },
        },
      }),
    )
    expect(posted.result.structuredContent).toEqual({
      body: { hello: "world" },
      query: "?page=2",
      header: "abc",
    })

    const flatPost = await rpcJson(
      await rpc(app, "tools/call", {
        name: "postEcho",
        arguments: { hello: "flat" },
      }),
    )
    expect(flatPost.result.structuredContent).toEqual({
      body: { hello: "flat" },
      query: "",
      header: null,
    })

    const search = await rpcJson(
      await rpc(app, "tools/call", {
        name: "getSearch",
        arguments: { q: "mcp", tags: ["a", "b"] },
      }),
    )
    expect(search.result.structuredContent).toEqual({
      search: "?q=mcp&tags=a&tags=b",
    })
  })

  test("maps validation, HttpError, and thrown errors to isError tool results", async () => {
    const app = createApp()
      .post(
        "/validated",
        body(),
        validate(rejectSchema, {
          source: "body",
          jsonSchema: objectSchema({ value: { type: "string" } }),
        }),
        () => Response.json({ ok: true }),
      )
      .get("/http-error", () => {
        throw new HttpError(403, "Forbidden resource", { code: "forbidden_resource" })
      })
      .get("/boom", () => {
        throw new Error("boom")
      })
      .plugin(mcpEndpoint())

    const validation = await rpcJson(
      await rpc(app, "tools/call", {
        name: "postValidated",
        arguments: { value: "x" },
      }),
    )
    expect(validation.result.isError).toBe(true)
    const validationBody = JSON.parse(validation.result.content[0].text)
    expect(validationBody.error.code).toBe("validation_failed")
    expect(validation.result.structuredContent).toBeUndefined()

    const forbidden = await rpcJson(
      await rpc(app, "tools/call", { name: "getHttpError", arguments: {} }),
    )
    expect(forbidden.result.isError).toBe(true)
    const forbiddenBody = JSON.parse(forbidden.result.content[0].text)
    expect(forbiddenBody.error.code).toBe("forbidden_resource")
    expect(forbiddenBody.error.message).toBe("Forbidden resource")

    const boom = await rpcJson(
      await rpc(app, "tools/call", { name: "getBoom", arguments: {} }),
    )
    expect(boom.result.isError).toBe(true)
    const boomBody = JSON.parse(boom.result.content[0].text)
    expect(boomBody.error.code).toBe("internal_error")
    expect(boomBody.error.message).toBe("boom")
  })

  test("returns non-JSON text responses as text content", async () => {
    const app = createApp()
      .get("/text", () => new Response("plain text", { status: 200 }))
      .get("/empty", () => new Response(null, { status: 204 }))
      .plugin(mcpEndpoint())

    const text = await rpcJson(
      await rpc(app, "tools/call", { name: "getText", arguments: {} }),
    )
    expect(text.result).toEqual({
      content: [{ type: "text", text: "plain text" }],
    })

    const empty = await rpcJson(
      await rpc(app, "tools/call", { name: "getEmpty", arguments: {} }),
    )
    expect(empty.result).toEqual({
      content: [{ type: "text", text: "" }],
    })
  })

  test("reports missing path params as invalid params", async () => {
    const app = buildToolApp().plugin(mcpEndpoint())
    const missing = await rpcJson(
      await rpc(app, "tools/call", { name: "getUser", arguments: {} }),
    )
    expect(missing.error.code).toBe(-32602)
    expect(missing.error.message).toContain("path parameter")
  })

  test("enforces maxBodyBytes and maxResponseBytes", async () => {
    const app = createApp()
      .get("/large", () => Response.json({ data: "x".repeat(200) }))
      .plugin(mcpEndpoint({ maxBodyBytes: 1024, maxResponseBytes: 64 }))

    const tooLargeRequest = await postRaw(
      app,
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(2000) }),
    )
    expect(tooLargeRequest.status).toBe(413)
    expect((await rpcJson(tooLargeRequest)).error.code).toBe(-32600)

    const tooLargeResponse = await rpcJson(
      await rpc(app, "tools/call", { name: "getLarge", arguments: {} }),
    )
    expect(tooLargeResponse.result.isError).toBe(true)
    const errorBody = JSON.parse(tooLargeResponse.result.content[0].text)
    expect(errorBody.error.code).toBe("response_too_large")
  })

  test("supports configurable header forwarding policies", async () => {
    const make = (options: McpEndpointOptions) =>
      createApp()
        .get("/headers", (ctx) =>
          Response.json({
            auth: ctx.req.headers.get("authorization"),
            custom: ctx.req.headers.get("x-custom"),
            cookie: ctx.req.headers.get("cookie"),
          }),
        )
        .plugin(mcpEndpoint(options))

    const all = make({ forwardHeaders: true })
    const allResult = await rpcJson(
      await rpc(
        all,
        "tools/call",
        { name: "getHeaders", arguments: {} },
        {
          headers: {
            authorization: "Bearer a",
            "x-custom": "c",
            cookie: "s=1",
          },
        },
      ),
    )
    expect(allResult.result.structuredContent).toEqual({
      auth: "Bearer a",
      custom: "c",
      cookie: "s=1",
    })

    const list = make({ forwardHeaders: ["x-custom"] })
    const listResult = await rpcJson(
      await rpc(
        list,
        "tools/call",
        { name: "getHeaders", arguments: {} },
        { headers: { authorization: "Bearer a", "x-custom": "c" } },
      ),
    )
    expect(listResult.result.structuredContent).toEqual({
      auth: null,
      custom: "c",
      cookie: null,
    })

    const none = make({ forwardHeaders: false })
    const noneResult = await rpcJson(
      await rpc(
        none,
        "tools/call",
        { name: "getHeaders", arguments: {} },
        { headers: { authorization: "Bearer a", "x-custom": "c" } },
      ),
    )
    expect(noneResult.result.structuredContent).toEqual({
      auth: null,
      custom: null,
      cookie: null,
    })

    const predicate = make({
      forwardHeaders: (name) => name === "x-custom",
    })
    const predicateResult = await rpcJson(
      await rpc(
        predicate,
        "tools/call",
        { name: "getHeaders", arguments: {} },
        { headers: { authorization: "Bearer a", "x-custom": "c" } },
      ),
    )
    expect(predicateResult.result.structuredContent).toEqual({
      auth: null,
      custom: "c",
      cookie: null,
    })
  })
})

describe("mcpEndpoint mounting and options", () => {
  test("plugin supports custom path and jsonPath and excludes both", async () => {
    const app = createApp()
      .get("/hello", () => Response.json({ ok: true }))
      .plugin(mcpEndpoint({ path: "/rpc", jsonPath: "/rpc.json" }))

    const listed = await rpcJson(
      await sendJson(app, "/rpc", { jsonrpc: "2.0", id: 1, method: "tools/list" }),
    )
    expect(listed.result.tools.map((tool: any) => tool.name)).toEqual(["getHello"])

    const viaJson = await rpcJson(
      await sendJson(app, "/rpc.json", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "getHello", arguments: {} },
      }),
    )
    expect(viaJson.result.structuredContent).toEqual({ ok: true })
    expect(await app.request("/mcp", { method: "POST" })).toHaveProperty("status", 404)
  })

  test("createMcpHandler mounts manually on routes and raw fetch handlers", async () => {
    const app = createApp()
      .post("/items", body(), (ctx) =>
        Response.json({ body: (ctx.state as { body?: unknown }).body }),
      )
    const handler = createMcpHandler(app, { path: "/manual", maxBodyBytes: 1024 })
    app.post("/manual", handler)
    app.describe("/manual", { hidden: true, mcp: { enabled: false } })

    const listed = await rpcJson(
      await sendJson(app, "/manual", { jsonrpc: "2.0", id: 1, method: "tools/list" }),
    )
    expect(listed.result.tools.map((tool: any) => tool.name)).toEqual(["postItems"])

    const raw = await handler(
      new Request("http://localhost/manual", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "postItems", arguments: { name: "raw" } },
        }),
      }),
    )
    expect(raw.status).toBe(200)
    const rawBody = await rpcJson(raw)
    expect(rawBody.result.structuredContent).toEqual({ body: { name: "raw" } })

    const get = await handler(new Request("http://localhost/manual"))
    expect(get.status).toBe(405)
    expect(get.headers.get("allow")).toBe("POST")
  })

  test("reads pre-parsed bodies when global body middleware runs first", async () => {
    const app = createApp()
      .use(body())
      .post("/echo", (ctx) =>
        Response.json({ body: (ctx.state as { body?: unknown }).body }),
      )
      .plugin(mcpEndpoint())

    const called = await rpcJson(
      await rpc(app, "tools/call", {
        name: "postEcho",
        arguments: { value: 1 },
      }),
    )
    expect(called.result.structuredContent).toEqual({ body: { value: 1 } })
  })

  test("validates options and app shape", () => {
    expect(() => mcpEndpoint({ path: "mcp" })).toThrow(TypeError)
    expect(() => mcpEndpoint({ jsonPath: "mcp" })).toThrow(TypeError)
    expect(() => mcpEndpoint({ maxBodyBytes: -1 })).toThrow(TypeError)
    expect(() => mcpEndpoint({ maxBodyBytes: Number.NaN })).toThrow(TypeError)
    expect(() => mcpEndpoint({ maxResponseBytes: -1 })).toThrow(TypeError)
    expect(() => mcpEndpoint({ includeHidden: "yes" as any })).toThrow(TypeError)
    expect(() => mcpEndpoint({ filter: "no" as any })).toThrow(TypeError)
    expect(() => mcpEndpoint({ forwardHeaders: [""] })).toThrow(TypeError)
    expect(() => mcpEndpoint({ forwardHeaders: 1 as any })).toThrow(TypeError)
    expect(() => mcpEndpoint({ name: "" })).toThrow(TypeError)
    expect(() => mcpEndpoint({ version: "" })).toThrow(TypeError)
    expect(() => mcpEndpoint({ serverInfo: "no" as any })).toThrow(TypeError)
    expect(() => mcpEndpoint({ serverInfo: { icons: "no" as any } })).toThrow(TypeError)
    expect(() => createMcpHandler(null as any)).toThrow(TypeError)
    expect(() => createMcpHandler({ inspect: () => [], request: 1 } as any)).toThrow(
      TypeError,
    )
  })
})
