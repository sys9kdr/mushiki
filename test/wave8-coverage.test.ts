import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { body } from "../middleware/body.ts"
import { withHeaders } from "../middleware/headers.ts"
import { logger } from "../middleware/logger.ts"
import { accepts } from "../middleware/accepts.ts"
import { generateMcpTools } from "../middleware/mcp.ts"
import { isResponseMeta } from "../middleware/openapi-shared.ts"
import { createTestClient } from "../middleware/testing.ts"

describe("wave 8 defensive branches", () => {
  test("accepts rejects non-array types", () => {
    expect(() => accepts("*/*", null as any)).toThrow(TypeError)
  })

  test("withHeaders validates lone UTF-16 surrogates", () => {
    expect(() => withHeaders(new Response("ok"), { "x-a": "\ud800" })).toThrow(TypeError)
    expect(() => withHeaders(new Response("ok"), { "x-a": "\udc00" })).toThrow(TypeError)
  })

  test("createTestClient validates option shapes", () => {
    const app = createApp().get("/", () => new Response("ok"))
    expect(() => createTestClient(app, {} as any, null as any)).toThrow(TypeError)
    expect(() => createTestClient(app, "bad" as any)).toThrow(TypeError)
  })

  test("logger validates write and child option types", () => {
    expect(() => logger({ write: 1 as any })).toThrow(TypeError)
    expect(() => logger({ child: "yes" as any })).toThrow(TypeError)
  })

  test("body custom parser handles an empty body and verify thenables", async () => {
    let parsed = 0
    const parserApp = createApp<{ body?: unknown }>()
      .use(body({ parsers: { "application/x-empty": () => { parsed++; return 1 } } }))
      .post("/", ({ state }) => Response.json({ body: state.body ?? null }))
    const empty = await parserApp.request("/", {
      method: "POST",
      headers: { "content-type": "application/x-empty" },
    })
    expect(await empty.json()).toEqual({ body: null })
    expect(parsed).toBe(0)

    const thenableVerify = createApp<{ body?: unknown }>()
      .use(body({ verify: () => ({ then: (resolve: (v: boolean) => void) => resolve(true) }) as any }))
      .post("/", ({ state }) => Response.json(state.body))
    const verified = await thenableVerify.request("/", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "7" },
      body: '{"a":1}',
    })
    expect(await verified.json()).toEqual({ a: 1 })
  })

  test("openapi-shared response meta ignores standard schemas", () => {
    const schema = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value: unknown) => ({ value }),
      },
    }
    expect(isResponseMeta(schema)).toBe(false)
    expect(isResponseMeta({ description: "ok" })).toBe(true)
  })

  test("MCP response metadata without schema is handled", () => {
    const app = createApp()
      .describe("/plain", { responses: { 200: { description: "ok" } } })
      .get("/plain", () => new Response("ok"))
    const tools = generateMcpTools(app)
    expect(tools.map((tool) => tool.name)).toEqual(["getPlain"])
  })

  test("body server-dispatched known-length uses the native byte path", async () => {
    const server = { requestIP: () => undefined } as unknown as Bun.Server<any>
    const run = async (bodyText: string, contentType: string, length: number) => {
      const req = new Request("http://localhost/echo", {
        method: "POST",
        headers: { "content-type": contentType, "content-length": String(length) },
        body: bodyText,
      })
      const ctx: any = { req, params: {}, state: {}, server }
      const result = await body()(ctx, () => new Response("ok"))
      return { result, ctx }
    }
    const ok = await run('{"a":1}', "application/json", 7)
    expect(ok.result.status).toBe(200)
    expect(ok.ctx.state.body).toEqual({ a: 1 })
    const bad = await run("[0x22, 0xF0]", "application/json", 2)
    expect(bad.result.status).toBe(400)
  })
})
