import { describe, expect, test } from "bun:test"
import { isJsonSchema } from "./json-schema.ts"
import { isJsonSchema as publicIsJsonSchema } from "./validate.ts"

describe("isJsonSchema", () => {
  test("accepts booleans and non-array objects", () => {
    expect(isJsonSchema(true)).toBe(true)
    expect(isJsonSchema(false)).toBe(true)
    expect(isJsonSchema({ type: "object" })).toBe(true)
    expect(isJsonSchema(Object.create(null))).toBe(true)
  })

  test("rejects null, arrays, and primitives", () => {
    expect(isJsonSchema(null)).toBe(false)
    expect(isJsonSchema(undefined)).toBe(false)
    expect(isJsonSchema([])).toBe(false)
    expect(isJsonSchema([{ type: "string" }])).toBe(false)
    expect(isJsonSchema("object")).toBe(false)
    expect(isJsonSchema(1)).toBe(false)
    expect(isJsonSchema(() => {})).toBe(false)
  })

  test("validate subpath re-exports the shared helper", () => {
    expect(publicIsJsonSchema).toBe(isJsonSchema)
  })
})
