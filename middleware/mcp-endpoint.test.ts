import { describe, expect, test } from "bun:test"
import { createApp, type StandardSchemaV1 } from "../index.ts"
import { body } from "./body.ts"
import { HttpError } from "./http-error.ts"
import { validate } from "./validate.ts"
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

  test("creates a manual handler for minimal structural apps with request()", async () => {
    const app = createApp().get("/manual", () => Response.json({ ok: true }))
    const routes = app.toBun().routes
    const handler = createMcpHandler({
      inspect: () => app.inspect(),
      request: (input, init) => {
        const req =
          input instanceof Request
            ? input
            : new Request(new URL(String(input), "http://localhost").toString(), init)
        const route = routes[new URL(req.url).pathname]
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
          params: { name: "getManual", arguments: {} },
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
      .plugin(mcpEndpoint({ forwardHeaders: true }))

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

describe("mcpEndpoint security hardening", () => {
  test("rejects empty, dot, and traversal path values and never dispatches to other routes", async () => {
    const hits: string[] = []
    const app = createApp()
      .describe("/", { hidden: true })
      .get("/", () => {
        hits.push("root")
        return Response.json({ secret: "root" })
      })
      .describe("/admin", { hidden: true })
      .get("/admin", () => {
        hits.push("admin")
        return Response.json({ secret: "admin" })
      })
      .describe("/users/:id", { operationId: "getUser" })
      .get("/users/:id", (ctx) =>
        Response.json({ id: ctx.params.id, path: new URL(ctx.req.url).pathname }),
      )
      .describe("/files/*", { operationId: "getFile" })
      .get("/files/*", (ctx) =>
        Response.json({ path: new URL(ctx.req.url).pathname }),
      )
      .plugin(mcpEndpoint())

    for (const value of ["", ".", ".."]) {
      const payload = await rpcJson(
        await rpc(app, "tools/call", { name: "getUser", arguments: { id: value } }),
      )
      expect(payload.error.code).toBe(-32602)
    }
    for (const value of ["", ".", "..", "../admin", "a/../b", "a/./b", "/a", "a/", "a//b"]) {
      const payload = await rpcJson(
        await rpc(app, "tools/call", {
          name: "getFile",
          arguments: { wildcard: value },
        }),
      )
      expect(payload.error.code).toBe(-32602)
    }
    expect(hits).toEqual([])

    const ok = await rpcJson(
      await rpc(app, "tools/call", {
        name: "getFile",
        arguments: { wildcard: "docs/read me.txt" },
      }),
    )
    expect(ok.result.structuredContent).toEqual({
      path: "/files/docs/read%20me.txt",
    })
  })

  test("supports optional route parameters with id instead of id? and omits missing segments", async () => {
    const app = createApp()
      .describe("/users/:id?", { operationId: "getOptionalUser" })
      .get(
        "/users/:id?",
        validate(passSchema, {
          source: "params",
          jsonSchema: objectSchema({ id: { type: "string" } }),
        }),
        (ctx) => {
          const url = new URL(ctx.req.url)
          return Response.json({
            id: ctx.params.id ?? null,
            path: url.pathname,
          })
        },
      )
      .plugin(mcpEndpoint())

    const listed = await rpcJson(await rpc(app, "tools/list"))
    const tool = listed.result.tools[0]
    expect(tool.name).toBe("getOptionalUser")
    expect(tool.inputSchema.properties).toEqual({ id: { type: "string" } })
    expect(tool.inputSchema.required ?? []).not.toContain("id")
    expect(tool.inputSchema.properties["id?"]).toBeUndefined()

    const withId = await rpcJson(
      await rpc(app, "tools/call", {
        name: "getOptionalUser",
        arguments: { id: "42" },
      }),
    )
    expect(withId.result.structuredContent).toEqual({ id: "42", path: "/users/42" })

    const omitted = await rpcJson(
      await rpc(app, "tools/call", { name: "getOptionalUser", arguments: {} }),
    )
    expect(omitted.result.structuredContent).toEqual({ id: null, path: "/users" })

    const nested = await rpcJson(
      await rpc(app, "tools/call", {
        name: "getOptionalUser",
        arguments: { params: { id: "7" } },
      }),
    )
    expect(nested.result.structuredContent).toEqual({ id: "7", path: "/users/7" })

    for (const value of ["", ".", ".."]) {
      const invalid = await rpcJson(
        await rpc(app, "tools/call", {
          name: "getOptionalUser",
          arguments: { id: value },
        }),
      )
      expect(invalid.error.code).toBe(-32602)
    }
  })

  test("applies forbidden-header denylist to declared and nested argument headers", async () => {
    const makeDeclared = (forwardHeaders: boolean) =>
      createApp()
        .post(
          "/declared-headers",
          validate(passSchema, {
            source: "headers",
            jsonSchema: objectSchema({
              "x-api-key": { type: "string" },
              host: { type: "string" },
              "x-forwarded-host": { type: "string" },
              forwarded: { type: "string" },
              connection: { type: "string" },
            }),
          }),
          (ctx) =>
            Response.json({
              apiKey: ctx.req.headers.get("x-api-key"),
              host: ctx.req.headers.get("host"),
              forwardedHost: ctx.req.headers.get("x-forwarded-host"),
              forwarded: ctx.req.headers.get("forwarded"),
              connection: ctx.req.headers.get("connection"),
            }),
        )
        .plugin(mcpEndpoint({ forwardHeaders }))

    for (const forwardHeaders of [false, true]) {
      const app = makeDeclared(forwardHeaders)
      const allowed = await rpcJson(
        await rpc(
          app,
          "tools/call",
          {
            name: "postDeclaredHeaders",
            arguments: { "x-api-key": "ok" },
          },
          {
            headers: {
              host: "outer.test",
              "x-forwarded-host": "outer.test",
              forwarded: "for=outer",
              connection: "close",
            },
          },
        ),
      )
      expect(allowed.result.structuredContent).toEqual({
        apiKey: "ok",
        host: null,
        forwardedHost: null,
        forwarded: null,
        connection: null,
      })
      for (const args of [
        { host: "evil.test" },
        { "x-forwarded-host": "evil.test" },
        { forwarded: "for=evil" },
        { connection: "close" },
      ]) {
        const blocked = await rpcJson(
          await rpc(app, "tools/call", {
            name: "postDeclaredHeaders",
            arguments: args,
          }),
        )
        expect(blocked.error.code).toBe(-32602)
      }
    }

    const makeNestedDeclared = (forwardHeaders: boolean) =>
      createApp()
        .post(
          "/nested-declared",
          validate(passSchema, { source: "headers" }),
          (ctx) =>
            Response.json({
              safe: ctx.req.headers.get("x-safe"),
              host: ctx.req.headers.get("host"),
              forwardedHost: ctx.req.headers.get("x-forwarded-host"),
              forwarded: ctx.req.headers.get("forwarded"),
            }),
        )
        .plugin(mcpEndpoint({ forwardHeaders }))

    for (const forwardHeaders of [false, true]) {
      const app = makeNestedDeclared(forwardHeaders)
      const allowed = await rpcJson(
        await rpc(app, "tools/call", {
          name: "postNestedDeclared",
          arguments: { headers: { "x-safe": "yes" } },
        }),
      )
      expect(allowed.result.structuredContent).toEqual({
        safe: "yes",
        host: null,
        forwardedHost: null,
        forwarded: null,
      })
      for (const headers of [
        { host: "evil.test" },
        { "x-forwarded-host": "evil.test" },
        { forwarded: "for=evil" },
      ]) {
        const blocked = await rpcJson(
          await rpc(app, "tools/call", {
            name: "postNestedDeclared",
            arguments: { headers },
          }),
        )
        expect(blocked.error.code).toBe(-32602)
      }
    }

    const makeFallback = (options: McpEndpointOptions) =>
      createApp()
        .post("/nested-fallback", (ctx) =>
          Response.json({
            safe: ctx.req.headers.get("x-safe"),
            host: ctx.req.headers.get("host"),
            forwardedHost: ctx.req.headers.get("x-forwarded-host"),
          }),
        )
        .plugin(mcpEndpoint(options))

    const fallbackNone = makeFallback({ forwardHeaders: false })
    const blockedFallback = await rpcJson(
      await rpc(fallbackNone, "tools/call", {
        name: "postNestedFallback",
        arguments: { headers: { "x-safe": "yes" } },
      }),
    )
    expect(blockedFallback.error.code).toBe(-32602)

    const fallbackAll = makeFallback({ forwardHeaders: true })
    const allowedFallback = await rpcJson(
      await rpc(fallbackAll, "tools/call", {
        name: "postNestedFallback",
        arguments: { headers: { "x-safe": "yes" } },
      }),
    )
    expect(allowedFallback.result.structuredContent).toEqual({
      safe: "yes",
      host: null,
      forwardedHost: null,
    })
    for (const headers of [
      { host: "evil.test" },
      { "x-forwarded-host": "evil.test" },
    ]) {
      const blocked = await rpcJson(
        await rpc(fallbackAll, "tools/call", {
          name: "postNestedFallback",
          arguments: { headers },
        }),
      )
      expect(blocked.error.code).toBe(-32602)
    }

    const fallbackList = makeFallback({ forwardHeaders: ["x-safe"] })
    const allowedList = await rpcJson(
      await rpc(fallbackList, "tools/call", {
        name: "postNestedFallback",
        arguments: { headers: { "x-safe": "listed" } },
      }),
    )
    expect(allowedList.result.structuredContent.safe).toBe("listed")
    const blockedList = await rpcJson(
      await rpc(fallbackList, "tools/call", {
        name: "postNestedFallback",
        arguments: { headers: { "x-other": "nope" } },
      }),
    )
    expect(blockedList.error.code).toBe(-32602)
  })

  test("never forwards x-forwarded-* or forwarded outer headers under any policy", async () => {
    const make = (forwardHeaders: McpEndpointOptions["forwardHeaders"]) =>
      createApp()
        .get("/echo", (ctx) =>
          Response.json({
            forwardedHost: ctx.req.headers.get("x-forwarded-host"),
            forwardedFor: ctx.req.headers.get("x-forwarded-for"),
            forwarded: ctx.req.headers.get("forwarded"),
            safe: ctx.req.headers.get("x-safe"),
          }),
        )
        .plugin(mcpEndpoint({ forwardHeaders }))

    const outer = {
      "x-forwarded-host": "evil.test",
      "x-forwarded-for": "203.0.113.1",
      forwarded: "for=203.0.113.1",
      "x-safe": "ok",
    }
    for (const forwardHeaders of [
      true,
      ["x-forwarded-host", "x-forwarded-for", "forwarded", "x-safe"],
      () => true,
    ] as const) {
      const payload = await rpcJson(
        await rpc(make(forwardHeaders), "tools/call", {
          name: "getEcho",
          arguments: {},
        }, { headers: outer }),
      )
      expect(payload.result.structuredContent).toEqual({
        forwardedHost: null,
        forwardedFor: null,
        forwarded: null,
        safe: forwardHeaders === true || Array.isArray(forwardHeaders) || typeof forwardHeaders === "function" ? "ok" : null,
      })
    }
  })

  test("validates cookie names and encodes cookie values", async () => {
    const app = createApp()
      .post(
        "/nested-cookies",
        validate(passSchema, { source: "cookie" }),
        (ctx) => Response.json({ cookie: ctx.req.headers.get("cookie") }),
      )
      .post(
        "/flat-cookies",
        validate(passSchema, {
          source: "cookie",
          jsonSchema: objectSchema({ session: { type: "string" } }),
        }),
        (ctx) => Response.json({ cookie: ctx.req.headers.get("cookie") }),
      )
      .post(
        "/bad-cookie-name",
        validate(passSchema, {
          source: "cookie",
          jsonSchema: objectSchema({ "bad;name": { type: "string" } }),
        }),
        (ctx) => Response.json({ cookie: ctx.req.headers.get("cookie") }),
      )
      .plugin(mcpEndpoint())

    const nested = await rpcJson(
      await rpc(app, "tools/call", {
        name: "postNestedCookies",
        arguments: { cookies: { session: "a;b=c" } },
      }),
    )
    expect(nested.result.structuredContent.cookie).toBe("session=a%3Bb%3Dc")

    for (const cookies of [{ "bad;name": "x" }, { "a=b": "x" }, { "a b": "x" }]) {
      const invalid = await rpcJson(
        await rpc(app, "tools/call", {
          name: "postNestedCookies",
          arguments: { cookies },
        }),
      )
      expect(invalid.error.code).toBe(-32602)
    }

    const flat = await rpcJson(
      await rpc(app, "tools/call", {
        name: "postFlatCookies",
        arguments: { session: "a;b=c" },
      }),
    )
    expect(flat.result.structuredContent.cookie).toBe("session=a%3Bb%3Dc")

    const badName = await rpcJson(
      await rpc(app, "tools/call", {
        name: "postBadCookieName",
        arguments: { "bad;name": "x" },
      }),
    )
    expect(badName.error.code).toBe(-32602)
  })

  test("returns 405 with Allow: POST for every non-POST method while keeping endpoint metadata hidden", async () => {
    const app = createApp()
      .get("/ping", () => Response.json({ ok: true }))
      .plugin(mcpEndpoint())

    for (const method of ["GET", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const response = await app.request("/mcp", { method })
      expect(response.status).toBe(405)
      expect(response.headers.get("allow")).toBe("POST")
      const payload = (await response.json()) as any
      expect(payload.error.code).toBe(-32600)
    }
    const head = await app.request("/mcp", { method: "HEAD" })
    expect(head.status).toBe(405)
    expect(head.headers.get("allow")).toBe("POST")
    expect(await head.text()).toBe("")

    const inspection = app.inspect().find((route) => route.path === "/mcp")
    expect(inspection?.meta.hidden).toBe(true)
    expect(inspection?.meta.mcp?.enabled).toBe(false)

    const listed = await rpcJson(await rpc(app, "tools/list"))
    expect(listed.result.tools.map((tool: any) => tool.name)).toEqual(["getPing"])
  })

  test("rejects endpoint path collisions before registering any endpoint route", () => {
    const exact = createApp().post("/mcp", () => new Response("protected"))
    expect(() => exact.plugin(mcpEndpoint())).toThrow(/collides/)
    expect(exact.inspect().map((route) => route.path)).toEqual(["/mcp"])

    const getCollision = createApp().get("/mcp", () => new Response("protected"))
    expect(() => getCollision.plugin(mcpEndpoint())).toThrow(/collides/)

    const slashAlias = createApp({ trailingSlash: "ignore" }).post(
      "/mcp/",
      () => new Response("protected"),
    )
    expect(() => slashAlias.plugin(mcpEndpoint())).toThrow(/collides/)

    const optionalAlias = createApp().post(
      "/mcp/:id?",
      () => new Response("protected"),
    )
    expect(() => optionalAlias.plugin(mcpEndpoint())).toThrow(/collides/)

    const paramOverlap = createApp().post("/:slug", () => new Response("protected"))
    expect(() => paramOverlap.plugin(mcpEndpoint())).toThrow(/collides/)

    const atomic = createApp().post("/mcp.json", () => new Response("protected"))
    expect(() => atomic.plugin(mcpEndpoint({ jsonPath: "/mcp.json" }))).toThrow(
      /collides/,
    )
    expect(atomic.inspect().map((route) => route.path)).toEqual(["/mcp.json"])

    const groupedCollision = createApp()
    groupedCollision.group("/api", (group) => {
      group.post("/mcp", () => new Response("protected"))
      expect(() => group.plugin(mcpEndpoint())).toThrow(/collides/)
    })
  })

  test("supports plugin registration under group prefixes and excludes the prefixed endpoint", async () => {
    const app = createApp()
      .get("/hello", () => Response.json({ ok: true }))
    app.group("/api", (group) => {
      group.plugin(mcpEndpoint({ includeHidden: true }))
    })
    const listed = await rpcJson(
      await sendJson(app, "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }),
    )
    expect(listed.result.tools.map((tool: any) => tool.name)).toEqual(["getHello"])
  })

  test("counts UTF-8 bytes without allocating and handles chunked response limits", async () => {
    const bodyText = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      pad: "😀".repeat(10),
    })
    const byteLength = new TextEncoder().encode(bodyText).byteLength
    expect(byteLength).toBeGreaterThan(bodyText.length)

    const tooSmall = createApp().plugin(
      mcpEndpoint({ maxBodyBytes: bodyText.length + 1 }),
    )
    const rejected = await postRaw(tooSmall, bodyText)
    expect(rejected.status).toBe(413)

    const exact = createApp().plugin(mcpEndpoint({ maxBodyBytes: byteLength }))
    const accepted = await postRaw(exact, bodyText)
    expect(accepted.status).toBe(200)
    expect((await rpcJson(accepted)).result).toEqual({})

    const encoder = new TextEncoder()
    const chunked = createApp()
      .get("/chunks", () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode("hello"))
              controller.enqueue(encoder.encode(" world"))
              controller.close()
            },
          }),
        ),
      )
      .get("/chunked-big", () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(6))
              controller.enqueue(new Uint8Array(6))
              controller.close()
            },
          }),
        ),
      )
      .plugin(mcpEndpoint({ maxResponseBytes: 11 }))
    const chunks = await rpcJson(
      await rpc(chunked, "tools/call", { name: "getChunks", arguments: {} }),
    )
    expect(chunks.result.content[0].text).toBe("hello world")

    const big = await rpcJson(
      await rpc(chunked, "tools/call", {
        name: "getChunkedBig",
        arguments: {},
      }),
    )
    expect(big.result.isError).toBe(true)
    expect(JSON.parse(big.result.content[0].text).error.code).toBe(
      "response_too_large",
    )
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
