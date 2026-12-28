import { describe, expect, test } from "bun:test"
import { contentTypeEssence, isJsonEssence } from "./content-type.ts"

describe("content-type helpers", () => {
  test("contentTypeEssence extracts a trimmed, lowercased media type", () => {
    expect(contentTypeEssence(null)).toBe("")
    expect(contentTypeEssence(undefined)).toBe("")
    expect(contentTypeEssence("")).toBe("")
    expect(contentTypeEssence("   ")).toBe("")
    expect(contentTypeEssence("application/json")).toBe("application/json")
    expect(contentTypeEssence("Application/JSON; charset=utf-8")).toBe("application/json")
    expect(contentTypeEssence(" Text/Event-Stream ; charset=utf-8")).toBe("text/event-stream")
    expect(contentTypeEssence("multipart/form-data; boundary=abc; charset=UTF-8")).toBe(
      "multipart/form-data",
    )
    expect(contentTypeEssence("; charset=utf-8")).toBe("")
    expect(contentTypeEssence("application/vnd.api+json; profile=\"x;y\"")).toBe(
      "application/vnd.api+json",
    )
  })

  test("isJsonEssence recognizes application/json and +json suffixes", () => {
    expect(isJsonEssence("application/json")).toBe(true)
    expect(isJsonEssence("application/vnd.api+json")).toBe(true)
    expect(isJsonEssence("application/ld+json")).toBe(true)
    expect(isJsonEssence("application/json-seq")).toBe(false)
    expect(isJsonEssence("text/json")).toBe(false)
    expect(isJsonEssence("")).toBe(false)
    expect(isJsonEssence(null)).toBe(false)
    expect(isJsonEssence(undefined)).toBe(false)
  })
})
