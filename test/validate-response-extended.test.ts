// Extended validateResponse coverage: normalized case-insensitive status keys
// and JSON Schema metadata attached to middleware/route inspection.
import { describe, expect, test } from "bun:test"
import { createApp, type StandardSchemaV1 } from "../index.ts"
import { validateResponse } from "../middleware/validate-response.ts"
import { getResponseValidationMeta } from "../middleware/route-meta.ts"

function schema<T = unknown>(
  validate: (value: unknown) => { value: T } | { issues: any[] },
): StandardSchemaV1<unknown, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: validate as any,
    },
  }
}

const nameSchema = schema<{ name: string }>((value) => {
  const record = value as { name?: unknown } | null
  if (record === null || typeof record !== "object" || typeof record.name !== "string") {
    return { issues: [{ message: "Invalid name", path: ["name"] }] }
  }
  return { value: { name: record.name } }
})

const rejectSchema = schema<never>(() => ({ issues: [{ message: "rejected" }] }))

describe("validateResponse metadata and status canonicalization", () => {
  test("case-insensitive status and jsonSchema maps normalize to lowercase keys", () => {
    const middleware = validateResponse(
      { "2XX": nameSchema, "4XX": rejectSchema, DEFAULT: nameSchema } as any,
      {
        jsonSchema: {
          "2XX": { type: "object" },
          "4XX": true,
          DEFAULT: false,
        } as any,
      },
    )
    const meta = getResponseValidationMeta(middleware)!
    expect(meta.responses).toEqual({
      "2xx": nameSchema,
      "4xx": rejectSchema,
      default: nameSchema,
    })
    expect(meta.jsonSchema).toEqual({
      "2xx": { type: "object" },
      "4xx": true,
      default: false,
    })
    expect(meta.parse).toBe("auto")
    expect(meta.maxSize).toBe(1024 * 1024)
  })

  test("boolean and single-schema jsonSchema options map every runtime status", () => {
    const trueMap = validateResponse(
      { 200: nameSchema, "4XX": rejectSchema },
      { jsonSchema: true },
    )
    expect(getResponseValidationMeta(trueMap)?.jsonSchema).toEqual({
      "200": true,
      "4xx": true,
    })

    const falseMap = validateResponse(
      { 200: nameSchema, "4xx": rejectSchema },
      { jsonSchema: false },
    )
    expect(getResponseValidationMeta(falseMap)?.jsonSchema).toEqual({
      "200": false,
      "4xx": false,
    })

    const singleSchema = validateResponse(nameSchema, {
      jsonSchema: { type: "object", properties: { name: { type: "string" } } },
    })
    expect(getResponseValidationMeta(singleSchema)?.responses).toEqual({
      "200": nameSchema,
    })
    expect(getResponseValidationMeta(singleSchema)?.jsonSchema).toEqual({
      "200": { type: "object", properties: { name: { type: "string" } } },
    })

    const mappedSingle = validateResponse(
      { 200: nameSchema, "4xx": rejectSchema },
      { jsonSchema: { type: "object" } },
    )
    expect(getResponseValidationMeta(mappedSingle)?.jsonSchema).toEqual({
      "200": { type: "object" },
      "4xx": { type: "object" },
    })
  })

  test("metadata copies jsonSchema maps instead of aliasing caller input", () => {
    const original = { type: "object" }
    const source: Record<string, unknown> = { "2XX": original }
    const middleware = validateResponse(
      { "2XX": nameSchema },
      { jsonSchema: source as any },
    )
    source["4XX"] = true
    source["2XX"] = { type: "string" }
    const meta = getResponseValidationMeta(middleware)!
    expect(meta.jsonSchema).toEqual({ "2xx": { type: "object" } })
    expect(meta.jsonSchema?.["2xx"]).toBe(original)
  })

  test("inspect exposes normalized global, scoped, and route response metadata", () => {
    const app = createApp()
      .use(validateResponse(nameSchema, { jsonSchema: { type: "object" } }))
      .use(
        "/api",
        validateResponse(
          { "2XX": nameSchema },
          { jsonSchema: { "2XX": { type: "array" } } },
        ),
      )
      .get(
        "/api/items",
        validateResponse(
          { "4XX": rejectSchema },
          { jsonSchema: { "4XX": true }, parse: "text" },
        ),
        () => Response.json({ name: "ok" }),
      )

    const route = app.inspect().find((entry) => entry.path === "/api/items")!
    expect(route.responseValidations).toHaveLength(3)
    expect(route.responseValidations[0]).toMatchObject({
      origin: "global",
      responses: { "200": nameSchema },
      jsonSchema: { "200": { type: "object" } },
    })
    expect(route.responseValidations[1]).toMatchObject({
      origin: "scoped",
      scope: "/api",
      responses: { "2xx": nameSchema },
      jsonSchema: { "2xx": { type: "array" } },
    })
    expect(route.responseValidations[2]).toMatchObject({
      origin: "route",
      parse: "text",
      responses: { "4xx": rejectSchema },
      jsonSchema: { "4xx": true },
    })
    expect(route.middlewares[0]!.responseValidation?.jsonSchema).toEqual({
      "200": { type: "object" },
    })
    expect(route.middlewares[1]!.responseValidation?.jsonSchema).toEqual({
      "2xx": { type: "array" },
    })
    expect(route.middlewares[2]!.responseValidation?.jsonSchema).toEqual({
      "4xx": true,
    })
  })

  test("runtime validation uses canonical keys while jsonSchema stays metadata", async () => {
    const app = createApp()
      .get(
        "/ok",
        validateResponse(
          { "2XX": nameSchema },
          { jsonSchema: { "2XX": { type: "string" } } },
        ),
        () => Response.json({ name: "ok" }),
      )
      .get(
        "/bad",
        validateResponse(
          { "2XX": nameSchema },
          { jsonSchema: { "2XX": { type: "object" } } },
        ),
        () => Response.json({ name: 123 }),
      )
      .get(
        "/exact",
        validateResponse(
          { 201: nameSchema, "2XX": rejectSchema },
          { jsonSchema: { 201: { type: "object" }, "2XX": true } },
        ),
        () => Response.json({ name: "created" }, { status: 201 }),
      )
      .get(
        "/default",
        validateResponse(
          { DEFAULT: nameSchema } as any,
          { jsonSchema: { DEFAULT: { type: "object" } } as any },
        ),
        () => Response.json({ name: "fallback" }, { status: 400 }),
      )

    const ok = await app.request("/ok")
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ name: "ok" })

    const bad = await app.request("/bad")
    expect(bad.status).toBe(500)
    expect(await bad.json()).toEqual({
      error: {
        code: "response_validation_failed",
        message: "Response validation failed",
        issues: [{ message: "Invalid name", path: ["name"] }],
      },
    })

    const exact = await app.request("/exact")
    expect(exact.status).toBe(201)
    expect(await exact.json()).toEqual({ name: "created" })

    const fallback = await app.request("/default")
    expect(fallback.status).toBe(400)
    expect(await fallback.json()).toEqual({ name: "fallback" })
  })
})
