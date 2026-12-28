import { describe, expect, test } from "bun:test"
import { createApp, type Middleware, type StandardSchemaV1 } from "../index.ts"
import { generateMcpTools } from "./mcp.ts"
import { generateOpenApi } from "./openapi.ts"
import { validateResponse } from "./validate-response.ts"
import { withJsonSchema } from "./validate.ts"
import { getResponseValidationMeta } from "./route-meta.ts"
import { testContext } from "../test/helpers.ts"

function schema<T = unknown>(
  validate: (value: unknown) => { value: T } | { issues: any[] } | Promise<{ value: T } | { issues: any[] }>,
  types?: { input: unknown; output: T },
): StandardSchemaV1<unknown, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: validate as any,
      ...(types ? { types } : {}),
    },
  }
}

const userSchema = schema<{ name: string }>((value) => {
  const record = value as { name?: unknown } | null
  if (record === null || typeof record !== "object" || typeof record.name !== "string") {
    return { issues: [{ message: "Invalid user", path: ["name"] }] }
  }
  return { value: { name: record.name } }
})

function customThenable<T>(value: T): Promise<T> {
  return {
    then(onFulfilled?: ((value: T) => unknown) | null) {
      return Promise.resolve(onFulfilled ? onFulfilled(value) : value)
    },
  } as unknown as Promise<T>
}

async function invoke(
  middleware: Middleware,
  response: Response,
  init: { url?: string; method?: string } = {},
): Promise<Response> {
  const ctx = testContext({
    req: new Request(init.url ?? "http://test.local/", { method: init.method }),
  })
  return await middleware(ctx, () => response)
}

describe("validateResponse", () => {
  test("validates a JSON response and passes it through", async () => {
    const app = createApp().get(
      "/user",
      validateResponse(userSchema),
      () => Response.json({ name: "alice" }),
    )
    const res = await app.request("/user")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: "alice" })
  })

  test("returns a 500 envelope for an invalid response", async () => {
    const app = createApp().get(
      "/user",
      validateResponse(userSchema),
      () => Response.json({ name: 123 }),
    )
    const res = await app.request("/user")
    expect(res.status).toBe(500)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({
      error: {
        code: "response_validation_failed",
        message: "Response validation failed",
        issues: [{ message: "Invalid user", path: ["name"] }],
      },
    })
  })

  test("rebuilds the response with transformed output and updates headers", async () => {
    const trimSchema = schema<{ name: string }>((value) => ({
      value: { name: (value as { name: string }).name.trim() },
    }))
    const res = await invoke(
      validateResponse(trimSchema),
      Response.json(
        { name: "  alice  " },
        { headers: { "content-length": "17", etag: '"old"' } },
      ),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: "alice" })
    expect(res.headers.get("content-length")).toBe(String(new TextEncoder().encode('{"name":"alice"}').byteLength))
    expect(res.headers.get("etag")).toBeNull()
    expect(res.headers.get("content-type")).toContain("application/json")
  })

  test("keeps an existing ETag when the output bytes are unchanged", async () => {
    const identity = schema<{ name: string }>((value) => ({ value: value as { name: string } }))
    const res = await invoke(
      validateResponse(identity),
      Response.json({ name: "alice" }, { headers: { etag: '"same"' } }),
    )
    expect(res.headers.get("etag")).toBe('"same"')
    expect(await res.json()).toEqual({ name: "alice" })
  })

  test("single schema validates 200 only; status map supports exact, class, and default", async () => {
    const single = createApp().get(
      "/created",
      validateResponse(userSchema),
      () => Response.json({ name: 1 }, { status: 201 }),
    )
    expect((await single.request("/created")).status).toBe(201)

    const map = createApp()
      .get(
        "/exact",
        validateResponse({
          201: userSchema,
          "2xx": userSchema,
          default: userSchema,
        }),
        () => Response.json({ name: "created" }, { status: 201 }),
      )
      .get(
        "/class",
        validateResponse({ "2xx": userSchema, default: userSchema }),
        () => Response.json({ name: "ok" }, { status: 202 }),
      )
      .get(
        "/default",
        validateResponse({ default: userSchema }),
        () => Response.json({ name: "error" }, { status: 400 }),
      )
    expect(await (await map.request("/exact")).json()).toEqual({ name: "created" })
    expect(await (await map.request("/class")).json()).toEqual({ name: "ok" })
    expect(await (await map.request("/default")).json()).toEqual({ name: "error" })

    const exactWins = createApp().get(
      "/exact",
      validateResponse({ 200: userSchema, "2xx": schema(() => ({ issues: [{ message: "class" }] })) }),
      () => Response.json({ name: "ok" }),
    )
    expect((await exactWins.request("/exact")).status).toBe(200)
  })

  test("status map keys are case-insensitive", async () => {
    const app = createApp()
      .get(
        "/class",
        validateResponse({ "2XX": userSchema }),
        () => Response.json({ name: "created" }, { status: 201 }),
      )
      .get(
        "/client-error",
        validateResponse({ "4xx": userSchema }),
        () => Response.json({ name: "bad" }, { status: 404 }),
      )
      .get(
        "/default",
        validateResponse({ DEFAULT: userSchema }),
        () => Response.json({ name: "fallback" }, { status: 400 }),
      )
    expect(await (await app.request("/class")).json()).toEqual({ name: "created" })
    expect(await (await app.request("/client-error")).json()).toEqual({ name: "bad" })
    expect(await (await app.request("/default")).json()).toEqual({ name: "fallback" })
  })

  test("text and missing content-type responses decode as text in auto mode", async () => {
    const stringSchema = schema<string>((value) => {
      if (typeof value !== "string" || value.length === 0) {
        return { issues: [{ message: "Expected text" }] }
      }
      return { value: value.toUpperCase() }
    })
    const textApp = createApp().get(
      "/text",
      validateResponse(stringSchema),
      () => new Response("hello", { headers: { "content-type": "text/plain" } }),
    )
    expect(await (await textApp.request("/text")).text()).toBe("HELLO")

    const bareApp = createApp().get(
      "/bare",
      validateResponse(stringSchema),
      () => new Response("hello"),
    )
    expect(await (await bareApp.request("/bare")).text()).toBe("HELLO")

    const bad = createApp().get(
      "/bad",
      validateResponse(stringSchema),
      () => new Response("", { headers: { "content-type": "text/plain" } }),
    )
    expect((await bad.request("/bad")).status).toBe(500)
  })

  test("parse option forces JSON or text regardless of content type", async () => {
    const jsonWithoutType = createApp().get(
      "/json",
      validateResponse(userSchema, { parse: "json" }),
      () => new Response('{"name":"alice"}'),
    )
    expect(await (await jsonWithoutType.request("/json")).json()).toEqual({ name: "alice" })

    const textJson = createApp().get(
      "/text",
      validateResponse(
        schema<string>((value) => ({ value: `wrapped:${String(value)}` })),
        { parse: "text" },
      ),
      () => Response.json({ name: "alice" }),
    )
    expect(await (await textJson.request("/text")).text()).toBe('wrapped:{"name":"alice"}')
  })

  test("auto mode passes binary responses through untouched", async () => {
    const bytes = new Uint8Array([1, 2, 3])
    const res = await invoke(
      validateResponse(userSchema),
      new Response(bytes, { headers: { "content-type": "application/octet-stream" } }),
    )
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
  })

  test("invalid JSON and invalid UTF-8 become validation failures", async () => {
    const badJson = createApp().get(
      "/bad-json",
      validateResponse(userSchema),
      () => new Response("{nope", { headers: { "content-type": "application/json" } }),
    )
    const jsonRes = await badJson.request("/bad-json")
    expect(jsonRes.status).toBe(500)
    expect(((await jsonRes.json()) as any).error.issues).toEqual([
      { message: "Response body is not valid JSON" },
    ])

    const badUtf8 = createApp().get(
      "/bad-utf8",
      validateResponse(userSchema),
      () => new Response(new Uint8Array([0xff, 0xfe]), { headers: { "content-type": "application/json" } }),
    )
    const utf8Res = await badUtf8.request("/bad-utf8")
    expect(utf8Res.status).toBe(500)
    expect(((await utf8Res.json()) as any).error.issues).toEqual([
      { message: "Response body is not valid UTF-8" },
    ])
  })

  test("serialization failures become validation failures", async () => {
    const big = schema<unknown>(() => ({ value: { n: 1n } }))
    const res = await invoke(validateResponse(big), Response.json({ n: 1 }))
    expect(res.status).toBe(500)
    expect(((await res.json()) as any).error.issues).toEqual([
      { message: "Failed to serialize response body" },
    ])
  })

  test("async schema validation and transformation are awaited", async () => {
    const asyncSchema = schema<{ name: string }>(async (value) => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      const name = (value as { name?: unknown })?.name
      if (typeof name !== "string") return { issues: [{ message: "Expected name" }] }
      return { value: { name: name.toUpperCase() } }
    })
    const res = await invoke(validateResponse(asyncSchema), Response.json({ name: "alice" }))
    expect(await res.json()).toEqual({ name: "ALICE" })

    const failing = await invoke(
      validateResponse(asyncSchema),
      Response.json({ name: 1 }),
    )
    expect(failing.status).toBe(500)
  })

  test("custom onError handles sync and async responses and validates its return", async () => {
    const failingSchema = schema(() => ({ issues: [{ message: "bad", path: ["x"], input: "secret" }] }))
    let seenIssues: unknown
    let seenStatus: number | undefined
    const syncApp = createApp().get(
      "/sync",
      validateResponse(failingSchema, {
        onError: (issues, _ctx, _res, status) => {
          seenIssues = issues
          seenStatus = status
          return Response.json({ custom: true }, { status: 502 })
        },
      }),
      () => Response.json({ ok: true }),
    )
    const syncRes = await syncApp.request("/sync")
    expect(syncRes.status).toBe(502)
    expect(await syncRes.json()).toEqual({ custom: true })
    expect(seenIssues).toEqual([{ message: "bad", path: ["x"], input: "secret" }])
    expect(seenStatus).toBe(200)

    const asyncRes = await invoke(
      validateResponse(failingSchema, {
        onError: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5))
          return new Response("async", { status: 503 })
        },
      }),
      Response.json({ ok: true }),
    )
    expect(asyncRes.status).toBe(503)
    expect(await asyncRes.text()).toBe("async")

    for (const bad of [undefined, null, { status: 500 }, "nope"]) {
      await expect(
        invoke(
          validateResponse(failingSchema, { onError: () => bad as any }),
          Response.json({ ok: true }),
        ),
      ).rejects.toThrow(TypeError)
      await expect(
        invoke(
          validateResponse(failingSchema, { onError: async () => bad as any }),
          Response.json({ ok: true }),
        ),
      ).rejects.toThrow(TypeError)
    }
  })

  test("default failure projects issues with the same bounds as request validation", async () => {
    const many = Array.from({ length: 120 }, (_, index) => ({
      message: `issue ${index}`,
      path: ["field", index],
      input: "secret",
    }))
    const res = await invoke(
      validateResponse(schema(() => ({ issues: many }))),
      Response.json({}),
    )
    const body = (await res.json()) as any
    expect(body.error.issues).toHaveLength(50)
    expect(body.error.issues[0]).toEqual({ message: "issue 0", path: ["field", 0] })
  })

  test("schema validate result shape errors throw TypeError", async () => {
    for (const bad of [null, undefined, "ok", 42]) {
      await expect(
        invoke(
          validateResponse(schema(() => bad as any)),
          Response.json({}),
        ),
      ).rejects.toThrow(TypeError)
    }
    await expect(
      invoke(
        validateResponse(schema(() => ({ issues: "nope" }) as any)),
        Response.json({}),
      ),
    ).rejects.toThrow(TypeError)
  })

  test("schema validate throws propagate to the app error handler", async () => {
    const app = createApp().get(
      "/boom",
      validateResponse(schema(() => {
        throw new Error("schema boom")
      })),
      () => Response.json({}),
    )
    const res = await app.request("/boom")
    expect(res.status).toBe(500)
    expect(await res.text()).toContain("schema boom")
  })

  test("bodyless, HEAD, range, encoded, and SSE responses pass through", async () => {
    const failing = validateResponse(schema(() => ({ issues: [{ message: "should not run" }] })))
    for (const response of [
      new Response(null, { status: 204 }),
      new Response(null, { status: 205 }),
      new Response(null, { status: 304 }),
      new Response("x", { status: 206, headers: { "content-range": "bytes 0-0/1" } }),
      new Response("x", { headers: { "content-range": "bytes 0-0/1" } }),
      new Response("x", { headers: { "content-encoding": "gzip" } }),
      new Response("data: x\n\n", { headers: { "content-type": "text/event-stream" } }),
    ]) {
      const res = await invoke(failing, response)
      expect(res).toBe(response)
    }
    const head = await invoke(failing, Response.json({ ok: true }), { method: "HEAD" })
    expect(head.status).toBe(200)
  })

  test("streaming responses pass through with their bytes intact", async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await new Promise((resolve) => setTimeout(resolve, 5))
        controller.enqueue(encoder.encode("part-1"))
        controller.enqueue(encoder.encode("part-2"))
        controller.close()
      },
    })
    const res = await invoke(
      validateResponse(userSchema),
      new Response(stream, { headers: { "content-type": "application/json" } }),
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("part-1part-2")
  })

  test("maxSize rejects oversized known-length and streamed bodies", async () => {
    const known = await invoke(
      validateResponse(userSchema, { maxSize: 5 }),
      Response.json({ name: "alice" }, { headers: { "content-length": "16" } }),
    )
    expect(known.status).toBe(500)
    expect(((await known.json()) as any).error.issues).toEqual([
      { message: "Response body exceeds maxSize" },
    ])

    const streamed = await invoke(
      validateResponse(userSchema, { maxSize: 5 }),
      Response.json({ name: "alice" }),
    )
    expect(streamed.status).toBe(500)
    expect(((await streamed.json()) as any).error.issues).toEqual([
      { message: "Response body exceeds maxSize" },
    ])

    const unlimited = await invoke(
      validateResponse(userSchema, { maxSize: Infinity }),
      Response.json({ name: "alice" }),
    )
    expect(await unlimited.json()).toEqual({ name: "alice" })
  })

  test("empty JSON and text bodies are validated as undefined and empty string", async () => {
    let jsonInput: unknown = "unset"
    const jsonSchema = schema((value) => {
      jsonInput = value
      return value === undefined ? { value: undefined } : { issues: [{ message: "Expected undefined" }] }
    })
    const jsonRes = await invoke(
      validateResponse(jsonSchema),
      new Response(null, { headers: { "content-type": "application/json" } }),
    )
    expect(jsonRes.status).toBe(200)
    expect(jsonInput).toBeUndefined()

    let textInput: unknown = "unset"
    const textSchema = schema((value) => {
      textInput = value
      return value === "" ? { value: "replaced" } : { issues: [{ message: "Expected empty" }] }
    })
    const textRes = await invoke(validateResponse(textSchema), new Response(null))
    expect(await textRes.text()).toBe("replaced")
    expect(textInput).toBe("")
  })

  test("validates responses that already have content-length and preserves statusText", async () => {
    const res = await invoke(
      validateResponse(userSchema),
      new Response(JSON.stringify({ name: "alice" }), {
        status: 200,
        statusText: "Fine",
        headers: { "content-type": "application/json", "content-length": "16" },
      }),
    )
    expect(res.statusText).toBe("Fine")
    expect(res.headers.get("content-length")).toBe("16")
    expect(await res.json()).toEqual({ name: "alice" })
  })

  test("construction validates schema, map keys, and options", () => {
    expect(() => validateResponse(null as any)).toThrow(TypeError)
    expect(() => validateResponse({} as any)).toThrow(TypeError)
    expect(() => validateResponse([] as any)).toThrow(TypeError)
    expect(() => validateResponse({ "~standard": { version: 2, vendor: "x", validate: () => ({ value: 1 }) } } as any)).toThrow(TypeError)
    expect(() => validateResponse({ 200: {} } as any)).toThrow(TypeError)
    expect(() => validateResponse({ abc: userSchema } as any)).toThrow(TypeError)
    expect(() => validateResponse({ "2xx": userSchema, "2XX": userSchema } as any)).toThrow(TypeError)
    expect(() => validateResponse(userSchema, null as any)).toThrow(TypeError)
    expect(() => validateResponse(userSchema, [] as any)).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { maxSize: -1 })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { maxSize: Number.NaN })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { maxSize: "5" as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { parse: "xml" as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { onError: "nope" as any })).toThrow(TypeError)
  })

  test("construction validates jsonSchema metadata without affecting runtime validation", async () => {
    expect(() => validateResponse(userSchema, { jsonSchema: null as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchema: [] as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchema: "nope" as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchema: 1 as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchema: true })).not.toThrow()
    expect(() => validateResponse(userSchema, { jsonSchema: { type: "object" } })).not.toThrow()
    expect(() =>
      validateResponse(userSchema, { jsonSchema: { "200": null as any } }),
    ).toThrow(TypeError)
    expect(() =>
      validateResponse(
        { "2xx": userSchema },
        { jsonSchema: { "2xx": { type: "object" }, "2XX": { type: "object" } } },
      ),
    ).toThrow(TypeError)
    expect(() =>
      validateResponse({ "2xx": userSchema }, { jsonSchema: { "6xx": {} } }),
    ).toThrow(TypeError)
    expect(() =>
      validateResponse({ "2xx": userSchema }, { jsonSchema: { "404": {} } }),
    ).toThrow(TypeError)

    const app = createApp().get(
      "/json-schema-only",
      validateResponse(userSchema, {
        jsonSchema: { type: "object", properties: { name: { type: "string" } } },
      }),
      () => Response.json({ name: "alice" }),
    )
    const res = await app.request("/json-schema-only")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: "alice" })
  })

  test("jsonSchemaByStatus explicitly normalizes status maps and boolean schemas", () => {
    const objectSchema = { type: "object", properties: { name: { type: "string" } } }
    const middleware = validateResponse(
      { "2xx": userSchema, "4xx": userSchema, default: userSchema },
      {
        jsonSchemaByStatus: {
          "2XX": objectSchema,
          "4XX": true,
          default: false,
        },
      },
    )
    const meta = getResponseValidationMeta(middleware)!
    expect(meta.jsonSchema).toEqual({
      "2xx": objectSchema,
      "4xx": true,
      default: false,
    })

    const upperDefault = validateResponse(
      { default: userSchema },
      { jsonSchemaByStatus: { DEFAULT: { type: "object" } } },
    )
    expect(getResponseValidationMeta(upperDefault)?.jsonSchema).toEqual({
      default: { type: "object" },
    })

    const exactBoolean = validateResponse(
      { 200: userSchema, 201: userSchema },
      { jsonSchemaByStatus: { 200: true, 201: false } },
    )
    expect(getResponseValidationMeta(exactBoolean)?.jsonSchema).toEqual({
      "200": true,
      "201": false,
    })
  })

  test("jsonSchemaByStatus overrides attached metadata while preserving other statuses", () => {
    const attached = withJsonSchema(userSchema, { type: "string" })
    const middleware = validateResponse(
      { 200: attached, 201: attached },
      { jsonSchemaByStatus: { 200: { type: "object" } } },
    )
    expect(getResponseValidationMeta(middleware)?.jsonSchema).toEqual({
      "200": { type: "object" },
      "201": { type: "string" },
    })
  })

  test("legacy jsonSchema heuristic keeps single schemas with default metadata", () => {
    const schemaWithDefault = { type: "string", default: "fallback" }
    const middleware = validateResponse(
      { 200: userSchema, "4xx": userSchema },
      { jsonSchema: schemaWithDefault },
    )
    expect(getResponseValidationMeta(middleware)?.jsonSchema).toEqual({
      "200": schemaWithDefault,
      "4xx": schemaWithDefault,
    })

    const legacyMap = validateResponse(
      { "2xx": userSchema },
      { jsonSchema: { "2XX": true } },
    )
    expect(getResponseValidationMeta(legacyMap)?.jsonSchema).toEqual({ "2xx": true })
  })

  test("construction validates jsonSchemaByStatus maps strictly", () => {
    expect(() => validateResponse(userSchema, { jsonSchemaByStatus: null as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchemaByStatus: [] as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchemaByStatus: true as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchemaByStatus: "nope" as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchemaByStatus: {} })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchemaByStatus: { abc: true } as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchemaByStatus: { "6xx": true } as any })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchemaByStatus: { 200: null as any } })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchemaByStatus: { 200: [] as any } })).toThrow(TypeError)
    expect(() => validateResponse(userSchema, { jsonSchemaByStatus: { 404: true } })).toThrow(TypeError)
    expect(() =>
      validateResponse(
        { "2xx": userSchema },
        { jsonSchemaByStatus: { "2xx": true, "2XX": false } },
      ),
    ).toThrow(TypeError)
    expect(() =>
      validateResponse(userSchema, {
        jsonSchema: true,
        jsonSchemaByStatus: { 200: true },
      }),
    ).toThrow(TypeError)
  })

  test("string status keys, mixed-case selectors, and explicit undefined values", async () => {
    const stringKeys = validateResponse({
      "200": userSchema,
      "2xX": userSchema,
      dEfAuLt: userSchema,
    })
    expect(getResponseValidationMeta(stringKeys)?.responses).toEqual({
      "200": userSchema,
      "2xx": userSchema,
      default: userSchema,
    })
    const stringKeyRes = await invoke(
      validateResponse({ "200": userSchema }),
      Response.json({ name: "alice" }),
    )
    expect(await stringKeyRes.json()).toEqual({ name: "alice" })

    const withUndefined = validateResponse({
      200: userSchema,
      201: undefined,
      "2XX": undefined,
    })
    expect(Object.keys(getResponseValidationMeta(withUndefined)?.responses ?? {})).toEqual([
      "200",
    ])
    expect(() => validateResponse({ 200: undefined })).toThrow(TypeError)

    const jsonWithUndefined = validateResponse(
      { 200: userSchema, "4xx": userSchema },
      {
        jsonSchemaByStatus: {
          200: { type: "object" },
          "4XX": undefined,
        },
      },
    )
    expect(getResponseValidationMeta(jsonWithUndefined)?.jsonSchema).toEqual({
      "200": { type: "object" },
    })
    expect(() =>
      validateResponse(userSchema, {
        jsonSchemaByStatus: { 200: undefined },
      }),
    ).toThrow(TypeError)
    expect(() =>
      validateResponse(userSchema, {
        jsonSchemaByStatus: { 200: undefined, 201: undefined },
      }),
    ).toThrow(TypeError)

    const legacyWithUndefined = validateResponse(
      { 200: userSchema, 201: userSchema },
      { jsonSchema: { 200: { type: "string" }, 201: undefined } },
    )
    expect(getResponseValidationMeta(legacyWithUndefined)?.jsonSchema).toEqual({
      "200": { type: "string" },
    })
    expect(() =>
      validateResponse(userSchema, { jsonSchema: { 200: undefined } }),
    ).toThrow(TypeError)

    const defaultOnly = validateResponse(
      { 200: userSchema, "4xx": userSchema },
      { jsonSchema: { default: "fallback" } },
    )
    expect(getResponseValidationMeta(defaultOnly)?.jsonSchema).toEqual({
      "200": { default: "fallback" },
      "4xx": { default: "fallback" },
    })
  })

  test("thenable schema results, middleware results, and onError responses resolve", async () => {
    const thenableSchema = schema<{ name: string }>(() =>
      customThenable({ value: { name: "alice" } }),
    )
    const validated = await invoke(
      validateResponse(thenableSchema),
      Response.json({ name: "ignored" }),
    )
    expect(await validated.json()).toEqual({ name: "alice" })

    const middleware = validateResponse(userSchema)
    const ctx = testContext({
      req: new Request("http://test.local/"),
    })
    const fromThenableNext = await middleware(ctx, (() =>
      customThenable(Response.json({ name: "bob" }))) as any)
    expect(await fromThenableNext.json()).toEqual({ name: "bob" })

    const failingSchema = schema(() =>
      customThenable({ issues: [{ message: "bad" }] }),
    )
    const customError = await invoke(
      validateResponse(failingSchema, {
        onError: () =>
          customThenable(new Response("custom", { status: 503 })),
      }),
      Response.json({ name: "alice" }),
    )
    expect(customError.status).toBe(503)
    expect(await customError.text()).toBe("custom")
  })

  test("jsonSchemaByStatus metadata flows to OpenAPI and MCP output", () => {
    const schemaJson = { type: "object", properties: { name: { type: "string" } } }
    const app = createApp().get(
      "/user",
      validateResponse(
        { 200: userSchema, "4xx": userSchema },
        { jsonSchemaByStatus: { 200: schemaJson, "4XX": true } },
      ),
      () => Response.json({ name: "alice" }),
    )
    const doc = generateOpenApi(app)
    expect(doc.paths["/user"]!.get!.responses["200"]).toMatchObject({
      content: { "application/json": { schema: schemaJson } },
    })
    expect(doc.paths["/user"]!.get!.responses["4XX"]).toMatchObject({
      content: { "application/json": { schema: true } },
    })
    const tools = generateMcpTools(app)
    expect(tools[0]!.outputSchema).toEqual(schemaJson)
  })
})
