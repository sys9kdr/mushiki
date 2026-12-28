// Extended property/oracle coverage for Accept negotiation (`accepts` /
// `parseAccept`) and `combine()` middleware semantics.
import { describe, expect, test } from "bun:test"
import { createApp, type Middleware } from "../index.ts"
import { accepts, parseAccept } from "../middleware/accepts.ts"
import { combine } from "../middleware/combine.ts"
import { helmet } from "../middleware/helmet.ts"
import { mulberry32, runMiddleware, testContext } from "./helpers.ts"

const TYPES = ["application/json", "text/html"] as const

describe("parseAccept edge cases", () => {
  const cases: Array<[string, ReturnType<typeof parseAccept>]> = [
    ["", []],
    ["  , ; , ", []],
    ["text/html", [{ type: "text/html", q: 1, params: {} }]],
    ["Text/HTML; Q=0.5", [{ type: "text/html", q: 0.5, params: {} }]],
    ["application/json;q=0", [{ type: "application/json", q: 0, params: {} }]],
    ["application/json;q=1.000", [{ type: "application/json", q: 1, params: {} }]],
    ["application/json;q=0.123", [{ type: "application/json", q: 0.123, params: {} }]],
    ["application/json;q=0.1234", []],
    ["application/json;q=1.1", []],
    ["application/json;q=.5", []],
    ["application/json;q=1.", [{ type: "application/json", q: 1, params: {} }]],
    ["application/json;q=-0.1", []],
    ["application/json;q=", []],
    ["application/json;q", [{ type: "application/json", q: 1, params: {} }]],
    ["text/html/extra", []],
    ["*/json", []],
    ["*", [{ type: "*/*", q: 1, params: {} }]],
    ["text/*", [{ type: "text/*", q: 1, params: {} }]],
    [
      "text/html;level=1;q=0.8",
      [{ type: "text/html", q: 0.8, params: { level: "1" } }],
    ],
    [
      'text/html;note="a\\"b";q=0.4',
      [{ type: "text/html", q: 0.4, params: { note: 'a"b' } }],
    ],
    [
      'text/html;note="unterminated;q=0.4',
      [{ type: "text/html", q: 1, params: {} }],
    ],
    ["application/json;q=0.5;q=0.8", [{ type: "application/json", q: 0.8, params: {} }]],
    ["application/json;q=0.5;q=bogus", []],
    [
      'text/html;charset="utf-8";q=0.9',
      [{ type: "text/html", q: 0.9, params: { charset: "utf-8" } }],
    ],
    ["text/html;=x;q=0.5", [{ type: "text/html", q: 0.5, params: {} }]],
    ["application/vnd.api+json", [{ type: "application/vnd.api+json", q: 1, params: {} }]],
    [
      "text/html;q=0.5, , application/json;q=0.6",
      [
        { type: "text/html", q: 0.5, params: {} },
        { type: "application/json", q: 0.6, params: {} },
      ],
    ],
  ]

  for (const [header, expected] of cases) {
    test(`parses ${JSON.stringify(header)}`, () => {
      expect(parseAccept(header)).toEqual(expected)
    })
  }
})

describe("accepts edge cases", () => {
  test("exact q=0 overrides a positive wildcard, regardless of order", () => {
    expect(accepts("text/html;q=0, */*;q=0.5", ["text/html"])).toBe(false)
    expect(accepts("*/*;q=0.5, text/html;q=0", ["text/html"])).toBe(false)
    expect(accepts("text/*;q=0, text/html;q=0.5", ["text/html", "text/plain"])).toBe(
      "text/html",
    )
    expect(accepts("text/*;q=0.5, text/html;q=0", ["text/html"])).toBe(false)
  })

  test("duplicate ranges use the best valid quality and invalid q drops the range", () => {
    expect(accepts("text/html;q=0.5, text/html;q=0.9", ["text/html"])).toBe("text/html")
    expect(accepts("text/html;q=0.9, text/html;q=0.5", ["text/html"])).toBe("text/html")
    expect(accepts("text/html;q=0.5, text/html;q=0", ["text/html"])).toBe("text/html")
    expect(accepts("text/html;q=0.5;q=bogus", ["text/html"])).toBe(false)
    expect(accepts("application/json;q=0.1234, text/html;q=0.5", TYPES)).toBe("text/html")
    expect(accepts("application/json;q=0.1234", TYPES)).toBe(false)
  })

  test("quality precision and server order break ties deterministically", () => {
    expect(
      accepts("application/json;q=0.123, text/html;q=0.123", TYPES),
    ).toBe("application/json")
    expect(
      accepts("application/json;q=0.123, text/html;q=0.123", ["text/html", "application/json"]),
    ).toBe("text/html")
    expect(accepts("application/json;q=0.000, text/html;q=0.001", TYPES)).toBe(
      "text/html",
    )
    expect(accepts("application/json;q=0.001, text/html;q=0.001", TYPES)).toBe(
      "application/json",
    )
  })

  test("media parameters are ignored for matching but preserved in the returned type", () => {
    expect(accepts("text/html;level=1", ["text/html"])).toBe("text/html")
    expect(
      accepts("text/html;level=1", ["text/html;level=2", "application/json"]),
    ).toBe("text/html;level=2")
    expect(
      accepts('application/json;profile="a,b;c"', ["application/json"]),
    ).toBe("application/json")
    expect(accepts("text/html;q=0, */*;q=0.5", ["text/html", "application/json"])).toBe(
      "application/json",
    )
  })

  test("empty, whitespace, and malformed-only headers follow the contract", () => {
    expect(accepts("", TYPES)).toBe("application/json")
    expect(accepts("   ", TYPES)).toBe("application/json")
    expect(accepts(",", TYPES)).toBe(false)
    expect(accepts(";;;,,,", TYPES)).toBe(false)
    expect(accepts("*/json", TYPES)).toBe(false)
    expect(accepts("text/html/extra", TYPES)).toBe(false)
  })

  test("randomized headers agree with an independent selection oracle", () => {
    const rng = mulberry32(0xacce97)
    const pool = [
      "application/json",
      "text/html",
      "text/plain",
      "application/xml",
      "application/vnd.api+json",
    ]
    const ranges = [
      "application/json",
      "text/html",
      "text/plain",
      "application/xml",
      "application/vnd.api+json",
      "text/*",
      "application/*",
      "*/*",
      "*",
      "garbage",
      "*/json",
    ]
    const suffixes = [
      "",
      ";q=0",
      ";q=0.5",
      ";q=0.9",
      ";q=1",
      ";q=0.123",
      ";q=0.1234",
      ";q=2",
      ";q=bogus",
      ";level=1",
      ';note="a,b;c"',
      ";q=0.5;q=0.8",
    ]
    const pick = <T,>(items: readonly T[]): T =>
      items[Math.floor(rng() * items.length)]!
    for (let i = 0; i < 120; i++) {
      const types: string[] = []
      const count = 1 + Math.floor(rng() * 4)
      while (types.length < count) {
        const candidate = pick(pool)
        if (!types.includes(candidate)) types.push(candidate)
      }
      const headerParts: string[] = []
      const rangeCount = Math.floor(rng() * 6)
      for (let j = 0; j < rangeCount; j++) {
        headerParts.push(`${pick(ranges)}${pick(suffixes)}`)
      }
      const header = headerParts.join(", ")
      const actual = accepts(header, types)
      const oracle = oracleAccepts(header, types)
      if (actual !== oracle) {
        throw new Error(
          `accepts mismatch for ${JSON.stringify(header)} over ${JSON.stringify(types)}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(oracle)}`,
        )
      }
      if (actual !== false) expect(types).toContain(actual)
    }
  })
})

function oracleAccepts(header: string, types: readonly string[]): string | false {
  if (header.trim() === "") return types[0] ?? false
  const entries = parseAccept(header)
  if (entries.length === 0) return false
  const candidates = types.map((type) => type.split(";")[0]!.trim().toLowerCase())
  let best = -1
  let bestQ = 0
  let bestSpec = 0
  for (let i = 0; i < candidates.length; i++) {
    const [candidateType, candidateSubtype] = candidates[i]!.split("/")
    let matchQ = 0
    let matchSpec = 0
    for (const entry of entries) {
      const [entryType, entrySubtype] = entry.type.split("/")
      if (entryType !== "*" && entryType !== candidateType) continue
      if (entrySubtype !== "*" && entrySubtype !== candidateSubtype) continue
      const spec = entry.type === "*/*" ? 1 : entry.type.endsWith("/*") ? 2 : 3
      if (spec > matchSpec || (spec === matchSpec && entry.q > matchQ)) {
        matchSpec = spec
        matchQ = entry.q
      }
    }
    if (matchSpec === 0 || matchQ <= 0) continue
    if (
      best === -1 ||
      matchQ > bestQ ||
      (matchQ === bestQ && matchSpec > bestSpec)
    ) {
      best = i
      bestQ = matchQ
      bestSpec = matchSpec
    }
  }
  return best === -1 ? false : types[best]!
}

describe("combine extended semantics", () => {
  test("single-next guard is enforced per middleware, not globally", async () => {
    const calls: string[] = []
    let handlerCalls = 0
    const combined = combine(
      (ctx, next) => {
        calls.push("first")
        return next(ctx)
      },
      (ctx, next) => {
        calls.push("second")
        next(ctx)
        return next(ctx)
      },
      () => {
        handlerCalls++
        return new Response("unreachable")
      },
    )
    await expect(runMiddleware(combined)).rejects.toThrow(
      "next() called multiple times in the same middleware",
    )
    expect(calls).toEqual(["first", "second"])
    // The first next() reaches the handler; the duplicate call is rejected.
    expect(handlerCalls).toBe(1)
  })

  test("replacement contexts inherit missing fields and keep explicit ones", async () => {
    let handlerCtx: any
    const app = createApp<{ a: number; b?: string }>()
      .use(
        combine((ctx, next) =>
          next({
            req: ctx.req,
            route: "/explicit",
            state: { a: 9, b: "custom" },
            params: { id: "override" },
          } as any),
        ),
      )
      .get("/", (ctx) => {
        handlerCtx = ctx
        return Response.json({
          state: ctx.state,
          params: ctx.params,
          route: ctx.route,
          hasSignal: ctx.signal instanceof AbortSignal,
        })
      })
    const res = await app.request("/")
    expect(await res.json()).toEqual({
      state: { a: 9, b: "custom" },
      params: { id: "override" },
      route: "/explicit",
      hasSignal: true,
    })
    expect(handlerCtx.signal).toBeInstanceOf(AbortSignal)
  })

  test("random replacement chains preserve state, params, and lazy fields", async () => {
    const rng = mulberry32(0xc0b1e)
    const pick = <T,>(items: readonly T[]): T =>
      items[Math.floor(rng() * items.length)]!
    for (let iteration = 0; iteration < 24; iteration++) {
      const length = 1 + Math.floor(rng() * 4)
      const choices: Array<"none" | "spread" | "minimal"> = Array.from(
        { length },
        () => pick(["none", "spread", "minimal"] as const),
      )
      let expectedRoute = "/initial"
      let handlerCtx: any
      const order: string[] = []
      const fns = choices.map((choice, index) => {
        return (ctx: any, next: any) => {
          order.push(`enter:${index}`)
          ctx.state.count++
          if (choice === "none") return next(ctx)
          const route = `/${choice}-${index}`
          expectedRoute = route
          if (choice === "spread") return next({ ...ctx, route })
          return next({ req: ctx.req, route })
        }
      })
      const combined = (combine as any)(
        ...fns,
        (ctx: any) => {
          order.push("handler")
          handlerCtx = ctx
          return new Response("ok")
        },
      ) as Middleware
      const { response } = await runMiddleware(combined, {
        req: new Request("http://test.local/"),
        params: { id: "42" },
        state: { count: 0 },
        clientIp: "10.0.0.1",
        route: "/initial",
      })
      expect(response.status).toBe(200)
      expect(order).toEqual([
        ...Array.from({ length }, (_, i) => `enter:${i}`),
        "handler",
      ])
      expect(handlerCtx.state).toEqual({ count: length })
      expect(handlerCtx.params).toEqual({ id: "42" })
      expect(handlerCtx.signal).toBeInstanceOf(AbortSignal)
      expect(handlerCtx.clientIp).toBe("10.0.0.1")
      expect(handlerCtx.route).toBe(expectedRoute)
      expect(handlerCtx.req).toBeInstanceOf(Request)
    }
  })

  test("nested combine propagates finalizer hooks to fallback and errors", async () => {
    const originalError = console.error
    console.error = () => {}
    try {
      const app = createApp()
        .use(
          combine(
            combine(
              helmet(),
              (ctx, next) => next(ctx),
            ),
            (ctx, next) => next(ctx),
          ),
        )
        .get("/ok", () => new Response("ok"))
        .get("/boom", () => {
          throw new Error("boom")
        })
        .onError(() => new Response("handled", { status: 500 }))
        .notFound(() => new Response("missing", { status: 404 }))

      const ok = await app.request("/ok")
      expect(ok.status).toBe(200)
      expect(ok.headers.get("x-content-type-options")).toBe("nosniff")
      expect(await ok.text()).toBe("ok")

      const missing = await app.request("/missing")
      expect(missing.status).toBe(404)
      expect(missing.headers.get("x-content-type-options")).toBe("nosniff")
      expect(missing.headers.get("content-security-policy")).toBeTruthy()
      expect(await missing.text()).toBe("missing")

      const boom = await app.request("/boom")
      expect(boom.status).toBe(500)
      expect(boom.headers.get("x-content-type-options")).toBe("nosniff")
      expect(boom.headers.get("content-security-policy")).toBeTruthy()
      expect(await boom.text()).toBe("handled")
    } finally {
      console.error = originalError
    }
  })

  test("combine middleware runs before a downstream terminal and without one throws", async () => {
    const ctx = testContext()
    const middlewareOnly = combine((innerCtx, next) => {
      innerCtx.state.touched = true
      return next(innerCtx)
    })
    expect(() => (middlewareOnly as any)(ctx)).toThrow(/terminal handler/)
    const response = await middlewareOnly(ctx, () => new Response("downstream"))
    expect(await response.text()).toBe("downstream")
    expect(ctx.state.touched).toBe(true)
  })
})
