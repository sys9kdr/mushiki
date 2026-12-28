import { describe, expect, test } from "bun:test"
import { type StandardSchemaV1 } from "../index.ts"
import { validate } from "./validate.ts"

type TestCtx = {
  req: Request
  params: Record<string, string>
  state: Record<string, any>
}

function makeCtx(url = "http://x/", state: Record<string, any> = {}): TestCtx {
  return { req: new Request(url), params: {}, state }
}

const okNext = async () => new Response("ok")

function makeSchema(validateFn: (value: unknown) => any): StandardSchemaV1 {
  return {
    "~standard": {
      version: 1,
      vendor: "oracle",
      validate: validateFn,
    },
  } as StandardSchemaV1
}

async function invoke(
  mw: any,
  ctx: TestCtx,
  next: any = okNext,
): Promise<Response> {
  return await mw(ctx, next)
}

describe("validate oracle", () => {
  test("throws TypeError when schema is null/undefined or lacks ~standard", () => {
    expect(() => validate({} as any)).toThrow(TypeError)
    expect(() => validate(null as any)).toThrow(TypeError)
    expect(() => validate(undefined as any)).toThrow(TypeError)
  })

  test("throws TypeError when ~standard version is not 1 or validate is not a function", () => {
    expect(() =>
      validate({
        "~standard": { version: 2, vendor: "x", validate: () => ({ value: 1 }) },
      } as any),
    ).toThrow(TypeError)

    expect(() =>
      validate({
        "~standard": { version: 1, vendor: "x", validate: 42 },
      } as any),
    ).toThrow(TypeError)

    expect(() =>
      validate({
        "~standard": { version: 1, vendor: "x" },
      } as any),
    ).toThrow(TypeError)
  })

  test("throws TypeError when options is null or not an object", () => {
    const schema = makeSchema(() => ({ value: null }))
    expect(() => validate(schema, null as any)).toThrow(TypeError)
    expect(() => validate(schema, "body" as any)).toThrow(TypeError)
    expect(() => validate(schema, 42 as any)).toThrow(TypeError)
    expect(() => validate(schema, (() => {}) as any)).toThrow(TypeError)
  })

  test("throws TypeError when source is invalid", () => {
    const schema = makeSchema(() => ({ value: null }))
    expect(() => validate(schema, { source: "form" as any })).toThrow(TypeError)
    expect(() => validate(schema, { source: "BODY" as any })).toThrow(TypeError)
    expect(() => validate(schema, { source: "" as any })).toThrow(TypeError)
  })

  test("throws TypeError when onError is provided but not a function", () => {
    const schema = makeSchema(() => ({ value: null }))
    expect(() => validate(schema, { onError: "nope" as any })).toThrow(TypeError)
    expect(() => validate(schema, { onError: 123 as any })).toThrow(TypeError)
    expect(() => validate(schema, { onError: null as any })).toThrow(TypeError)
  })

  test("throws TypeError when stateKey is empty, dangerous, or not a string", () => {
    const schema = makeSchema(() => ({ value: null }))
    for (const key of ["", "__proto__", "constructor", "prototype"]) {
      expect(() => validate(schema, { stateKey: key })).toThrow(TypeError)
    }
    expect(() => validate(schema, { stateKey: 123 as any })).toThrow(TypeError)
    expect(() => validate(schema, { stateKey: null as any })).toThrow(TypeError)
  })

  test("throws TypeError when schema validate returns null or a primitive", async () => {
    for (const bad of [null, undefined, "ok", 42, true]) {
      const mw = validate(makeSchema(() => bad))
      await expect(invoke(mw, makeCtx())).rejects.toThrow(TypeError)
    }
  })

  test("throws TypeError when schema validate returns non-array issues", async () => {
    for (const bad of ["x", {}, 42, true, null]) {
      const mw = validate(makeSchema(() => ({ issues: bad })))
      await expect(invoke(mw, makeCtx())).rejects.toThrow(TypeError)
    }
  })

  test("empty issues array is still a validation failure with 400 and skips next", async () => {
    let called = false
    const mw = validate(makeSchema(() => ({ issues: [] })))
    const res = await invoke(mw, makeCtx(), async () => {
      called = true
      return new Response("ok")
    })
    expect(res.status).toBe(400)
    expect(called).toBe(false)
    expect(await res.json()).toEqual({
      error: { code: "validation_failed", message: "Validation failed", issues: [] },
    })
  })

  test("explicit issues: undefined is treated as success", async () => {
    const mw = validate(
      makeSchema(() => ({ value: { a: 1 }, issues: undefined })),
    )
    const ctx = makeCtx()
    const res = await invoke(mw, ctx)
    expect(res.status).toBe(200)
    expect(ctx.state.body).toEqual({ a: 1 })
  })

  test("query single value is passed as a string", async () => {
    let seen: unknown
    const mw = validate(
      makeSchema((v) => {
        seen = v
        return { value: v }
      }),
      { source: "query" },
    )
    const ctx = makeCtx("http://x/?page=2")
    await invoke(mw, ctx)
    expect(seen).toEqual({ page: "2" })
    expect(ctx.state.body).toEqual({ page: "2" })
    expect(typeof (seen as any).page).toBe("string")
  })

  test("query duplicate keys become string[]", async () => {
    let seen: unknown
    const mw = validate(
      makeSchema((v) => {
        seen = v
        return { value: v }
      }),
      { source: "query" },
    )
    const ctx = makeCtx("http://x/?tag=a&tag=b")
    await invoke(mw, ctx)
    expect(seen).toEqual({ tag: ["a", "b"] })
    expect(ctx.state.body).toEqual({ tag: ["a", "b"] })
  })

  test("query three duplicate keys keep all values in order", async () => {
    const mw = validate(makeSchema((v) => ({ value: v })), {
      source: "query",
    })
    const ctx = makeCtx("http://x/?k=1&k=2&k=3")
    await invoke(mw, ctx)
    expect(ctx.state.body).toEqual({ k: ["1", "2", "3"] })
  })

  test("query __proto__ becomes an own property without prototype pollution", async () => {
    const mw = validate(makeSchema((v) => ({ value: v })), {
      source: "query",
    })
    const ctx = makeCtx("http://x/?__proto__=polluted")
    await invoke(mw, ctx)
    const q = ctx.state.body
    expect(Object.hasOwn(q, "__proto__")).toBe(true)
    expect(q["__proto__"]).toBe("polluted")
    expect(({} as any).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(q)).toBe(Object.prototype)
  })

  test("query duplicate __proto__ becomes string[] own property without pollution", async () => {
    const mw = validate(makeSchema((v) => ({ value: v })), {
      source: "query",
    })
    const ctx = makeCtx("http://x/?__proto__=a&__proto__=b")
    await invoke(mw, ctx)
    const q = ctx.state.body
    expect(Object.hasOwn(q, "__proto__")).toBe(true)
    expect(q["__proto__"]).toEqual(["a", "b"])
    expect(({} as any).a).toBeUndefined()
    expect(Object.getPrototypeOf(q)).toBe(Object.prototype)
  })

  test("query constructor becomes an own property without mutating the prototype", async () => {
    const mw = validate(makeSchema((v) => ({ value: v })), {
      source: "query",
    })
    const ctx = makeCtx("http://x/?constructor=polluted")
    await invoke(mw, ctx)
    const q = ctx.state.body
    expect(Object.hasOwn(q, "constructor")).toBe(true)
    expect(q.constructor).toBe("polluted")
    expect(Object.getPrototypeOf(q).constructor).toBe(Object)
  })

  test("query with no params passes an empty object", async () => {
    let seen: unknown
    const mw = validate(
      makeSchema((v) => {
        seen = v
        return { value: v }
      }),
      { source: "query" },
    )
    const ctx = makeCtx("http://x/")
    await invoke(mw, ctx)
    expect(seen).toEqual({})
  })

  test("query decodes empty, plus-encoded, and percent-encoded values", async () => {
    const mw = validate(makeSchema((v) => ({ value: v })), {
      source: "query",
    })
    const ctx = makeCtx("http://x/?a=&a=x+y&b=%C3%A9")
    await invoke(mw, ctx)
    expect(ctx.state.body).toEqual({ a: ["", "x y"], b: "é" })
  })

  test("custom stateKey writes the validated value to that key", async () => {
    const mw = validate(makeSchema(() => ({ value: { ok: true } })), {
      stateKey: "validated",
    })
    const ctx = makeCtx()
    const res = await invoke(mw, ctx)
    expect(res.status).toBe(200)
    expect(ctx.state.validated).toEqual({ ok: true })
    expect("body" in ctx.state).toBe(false)
  })

  test("query with custom stateKey does not overwrite existing body", async () => {
    const mw = validate(
      makeSchema((v) => ({ value: { page: (v as any).page } })),
      { source: "query", stateKey: "query" },
    )
    const ctx = makeCtx("http://x/?page=2", { body: { original: true } })
    await invoke(mw, ctx)
    expect(ctx.state.body).toEqual({ original: true })
    expect(ctx.state.query).toEqual({ page: "2" })
  })

  test("success writes the transformed value, not the original input", async () => {
    let received: unknown
    const input = { raw: "  hi  " }
    const mw = validate(
      makeSchema((v) => {
        received = v
        return { value: { trimmed: "hi" } }
      }),
    )
    const ctx = makeCtx("http://x/", { body: input })
    await invoke(mw, ctx)
    expect(received).toBe(input)
    expect(ctx.state.body).toEqual({ trimmed: "hi" })
    expect(ctx.state.body).not.toBe(input)
  })

  test("validation failure does not call next and leaves state untouched", async () => {
    let called = false
    const mw = validate(makeSchema(() => ({ issues: [{ message: "bad" }] })))
    const ctx = makeCtx("http://x/", { body: { keep: true } })
    const res = await invoke(mw, ctx, async () => {
      called = true
      return new Response("ok")
    })
    expect(res.status).toBe(400)
    expect(called).toBe(false)
    expect(ctx.state.body).toEqual({ keep: true })
  })

  test("custom onError receives the issues array and skips next", async () => {
    const issues = [{ message: "nope" }]
    let received: unknown
    let nextCalled = false
    const mw = validate(makeSchema(() => ({ issues })), {
      onError: (i) => {
        received = i
        return new Response("custom", { status: 422 })
      },
    })
    const res = await invoke(mw, makeCtx(), async () => {
      nextCalled = true
      return new Response("ok")
    })
    expect(received).toBe(issues)
    expect(res.status).toBe(422)
    expect(await res.text()).toBe("custom")
    expect(nextCalled).toBe(false)
  })

  test("async schema validate success is awaited", async () => {
    const mw = validate(
      makeSchema(async () => {
        await new Promise((r) => setTimeout(r, 10))
        return { value: { async: true } }
      }),
    )
    const ctx = makeCtx()
    const res = await invoke(mw, ctx)
    expect(res.status).toBe(200)
    expect(ctx.state.body).toEqual({ async: true })
  })

  test("async schema validate failure returns 400 with issues", async () => {
    const mw = validate(
      makeSchema(async () => {
        await new Promise((r) => setTimeout(r, 10))
        return { issues: [{ message: "async fail" }] }
      }),
    )
    const res = await invoke(mw, makeCtx())
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: {
        code: "validation_failed",
        message: "Validation failed",
        issues: [{ message: "async fail" }],
      },
    })
  })

  test("async onError is awaited and its Response is returned", async () => {
    const mw = validate(makeSchema(() => ({ issues: [{ message: "x" }] })), {
      onError: async (issues) => {
        await new Promise((r) => setTimeout(r, 10))
        return Response.json({ handled: issues.length }, { status: 409 })
      },
    })
    const res = await invoke(mw, makeCtx())
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ handled: 1 })
  })

  test("onError returning a non-Response throws TypeError", async () => {
    for (const ret of [undefined, null, { status: 400 }, "error", 400]) {
      const mw = validate(makeSchema(() => ({ issues: [{ message: "x" }] })), {
        onError: () => ret as any,
      })
      await expect(invoke(mw, makeCtx())).rejects.toThrow(TypeError)
    }
  })

  test("async onError resolving to a non-Response throws TypeError", async () => {
    const mw = validate(makeSchema(() => ({ issues: [{ message: "x" }] })), {
      onError: async () => ({ not: "a response" }) as any,
    })
    await expect(invoke(mw, makeCtx())).rejects.toThrow(TypeError)
  })

  test("custom onError is invoked with an empty issues array", async () => {
    let received: unknown
    const mw = validate(makeSchema(() => ({ issues: [] })), {
      onError: (issues) => {
        received = issues
        return new Response("empty", { status: 400 })
      },
    })
    const res = await invoke(mw, makeCtx())
    expect(received).toEqual([])
    expect(res.status).toBe(400)
    expect(await res.text()).toBe("empty")
  })

  test("success with value undefined still writes the key and calls next", async () => {
    let called = false
    const mw = validate(makeSchema(() => ({ value: undefined })))
    const ctx = makeCtx("http://x/", { body: "old" })
    const res = await invoke(mw, ctx, async () => {
      called = true
      return new Response("ok")
    })
    expect(called).toBe(true)
    expect(res.status).toBe(200)
    expect(Object.hasOwn(ctx.state, "body")).toBe(true)
    expect(ctx.state.body).toBeUndefined()
  })
})
