import { describe, expect, test } from "bun:test"
import { isThenable } from "./thenable.ts"

describe("isThenable", () => {
  test("recognizes object and function thenables", () => {
    expect(isThenable(Promise.resolve(new Response("ok")))).toBe(true)
    expect(isThenable({ then() {} })).toBe(true)
    const fn = Object.assign(() => {}, { then() {} })
    expect(isThenable(fn)).toBe(true)
  })

  test("rejects primitives, null, and objects without a callable then", () => {
    for (const value of [null, undefined, 0, "x", true, Symbol("x"), {}, { then: 1 }, []]) {
      expect(isThenable(value)).toBe(false)
    }
  })
})
