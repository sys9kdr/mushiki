import { describe, expect, test } from "bun:test"
import { appendVary, assertFunction, assertNever } from "./internal.ts"

describe("appendVary", () => {
  test("sets Vary when absent and appends missing tokens", () => {
    const headers = new Headers()
    appendVary(headers, "Accept-Encoding")
    expect(headers.get("vary")).toBe("Accept-Encoding")
    appendVary(headers, "Origin")
    expect(headers.get("vary")).toBe("Accept-Encoding, Origin")
  })

  test("dedupes case-insensitively and respects wildcard", () => {
    const headers = new Headers({ vary: "Accept-Encoding, Origin" })
    appendVary(headers, "origin")
    expect(headers.get("vary")).toBe("Accept-Encoding, Origin")
    appendVary(headers, "Accept-Encoding")
    expect(headers.get("vary")).toBe("Accept-Encoding, Origin")
    const wildcard = new Headers({ vary: "*" })
    appendVary(wildcard, "Origin")
    expect(wildcard.get("vary")).toBe("*")
  })
})

describe("assertFunction", () => {
  test("accepts functions and rejects other values with a descriptive error", () => {
    expect(() => assertFunction(() => {}, "handler")).not.toThrow()
    expect(() => assertFunction("nope", "handler")).toThrow(
      "handler must be a function (got string)",
    )
    expect(() => assertFunction(undefined, "callback")).toThrow(
      "callback must be a function (got undefined)",
    )
  })
})

describe("assertNever", () => {
  test("throws with the default or supplied context", () => {
    expect(() => assertNever("oops" as never)).toThrow("unexpected value: oops")
    expect(() => assertNever("x" as never, "bad variant")).toThrow(
      "bad variant: x",
    )
  })
})
