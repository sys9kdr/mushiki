import { describe, expect, test } from "bun:test"
import {
  accepts,
  createApp,
  defineMediaTypes,
  mediaType,
  parseAccept,
  type MediaType,
} from "../index.ts"
import { testContext } from "../test/helpers.ts"

const TYPES = ["application/json", "text/html"] as const

describe("accepts", () => {
  test("returns the first supported type when Accept is missing or empty", () => {
    expect(accepts(null, TYPES)).toBe("application/json")
    expect(accepts(undefined, TYPES)).toBe("application/json")
    expect(accepts("", TYPES)).toBe("application/json")
    expect(accepts("   ", TYPES)).toBe("application/json")
    expect(accepts(new Headers(), TYPES)).toBe("application/json")
    expect(accepts(new Request("http://test.local/"), TYPES)).toBe("application/json")
    expect(accepts(testContext(), TYPES)).toBe("application/json")
  })

  test("reads Accept from strings, Headers, Request, and Context", () => {
    expect(accepts("text/html", TYPES)).toBe("text/html")
    expect(accepts(new Headers({ accept: "text/html" }), TYPES)).toBe("text/html")
    expect(
      accepts(new Request("http://test.local/", { headers: { accept: "text/html" } }), TYPES),
    ).toBe("text/html")
    const ctx = testContext({
      req: new Request("http://test.local/", { headers: { accept: "text/html" } }),
    })
    expect(accepts(ctx, TYPES)).toBe("text/html")
  })

  test("handles wildcards and Accept: */*", () => {
    expect(accepts("*/*", TYPES)).toBe("application/json")
    expect(accepts("*", TYPES)).toBe("application/json")
    expect(
      accepts("text/*", ["application/json", "text/html", "text/plain"]),
    ).toBe("text/html")
    expect(accepts("image/*", TYPES)).toBe(false)
  })

  test("orders by quality value and uses server order for ties", () => {
    expect(accepts("application/json;q=0.5, text/html;q=0.9", TYPES)).toBe("text/html")
    expect(accepts("application/json;q=0.9, text/html;q=0.5", TYPES)).toBe("application/json")
    expect(accepts("application/json;q=0.5, text/html;q=0.5", TYPES)).toBe("application/json")
    expect(accepts("application/json;q=0.5, text/html;q=0.5", ["text/html", "application/json"])).toBe(
      "text/html",
    )
    expect(accepts("application/json;q=0, text/html;q=0.1", TYPES)).toBe("text/html")
    expect(accepts("application/json;q=0", TYPES)).toBe(false)
    expect(accepts("*/*;q=0", TYPES)).toBe(false)
    expect(accepts("application/json;q=0.8, application/json;q=0.5", TYPES)).toBe(
      "application/json",
    )
  })

  test("gives more specific ranges precedence over wildcards", () => {
    expect(
      accepts("text/*;q=0.9, text/html;q=0.5", ["text/html", "text/plain"]),
    ).toBe("text/plain")
    expect(accepts("text/html;q=0, */*;q=0.5", ["text/html"])).toBe(false)
    expect(accepts("text/html;q=0, */*;q=0.5", TYPES)).toBe("application/json")
    expect(
      accepts("text/*;q=0.5, text/html;q=0.5", ["text/plain", "text/html"]),
    ).toBe("text/html")
  })

  test("parses parameters and quoted values without blocking media matches", () => {
    expect(
      accepts("text/html;level=1;q=0.8, application/json;q=0.5", TYPES),
    ).toBe("text/html")
    expect(
      accepts('application/json;profile="a,b;c";q=0.9, text/html;q=0.5', TYPES),
    ).toBe("application/json")
    expect(accepts("Text/HTML; Q=0.7, application/json;q=0.6", TYPES)).toBe("text/html")
    expect(
      accepts("text/html;charset=utf-8", ["text/html;charset=utf-8", "application/json"]),
    ).toBe("text/html;charset=utf-8")
    expect(
      accepts('application/json;profile="a\\"b";q=0.9, text/html;q=0.5', TYPES),
    ).toBe("application/json")
    expect(parseAccept('text/html;note="a;b,c";q=0.4')).toEqual([
      { type: "text/html", q: 0.4, params: { note: "a;b,c" } },
    ])
  })

  test("ignores malformed ranges and malformed quality values", () => {
    expect(accepts("not-a-media-type", TYPES)).toBe(false)
    expect(accepts(";;;,,,", TYPES)).toBe(false)
    expect(accepts("*/json", TYPES)).toBe(false)
    expect(accepts("text/html;q=2, application/json;q=0.5", TYPES)).toBe(
      "application/json",
    )
    expect(accepts('text/html;q="bogus", */*;q=0.5', ["text/html"])).toBe("text/html")
    expect(accepts("broken, text/html;q=0.5", TYPES)).toBe("text/html")
  })

  test("parseAccept returns normalized entries and skips malformed input", () => {
    expect(parseAccept('Text/HTML; Level=1; q=0.5, */*;q=0, garbage')).toEqual([
      { type: "text/html", q: 0.5, params: { level: "1" } },
      { type: "*/*", q: 0, params: {} },
    ])
    expect(parseAccept("")).toEqual([])
  })

  test("validates supported types and sources", () => {
    expect(accepts("*/*", [])).toBe(false)
    expect(() => accepts("*/*", ["json"] as string[])).toThrow(TypeError)
    expect(() => accepts("*/*", [123 as any])).toThrow(TypeError)
    expect(() => accepts(123 as any, TYPES)).toThrow(TypeError)
  })

  test("mediaType and defineMediaTypes validate dynamic input and preserve values", () => {
    const dynamic = "text/html;charset=utf-8"
    expect(mediaType(dynamic)).toBe(dynamic)
    expect(mediaType("application/json")).toBe("application/json")
    expect(() => mediaType("json" as string)).toThrow(TypeError)
    expect(() => mediaType(123 as any)).toThrow(TypeError)
    const defined = ["application/json", "text/html"] as const
    expect(defineMediaTypes(defined)).toBe(defined)
    const dynamicTypes: string[] = ["application/json", "text/html"]
    expect(defineMediaTypes(dynamicTypes)).toBe(dynamicTypes)
    expect(() => defineMediaTypes(["json"] as string[])).toThrow(TypeError)
    expect(() => defineMediaTypes(123 as any)).toThrow(TypeError)
    const typed: readonly MediaType[] = defined
    expect(accepts("text/html", typed)).toBe("text/html")
    const fromDynamic = mediaType(dynamic)
    expect(accepts("text/html", [fromDynamic])).toBe(fromDynamic)
  })

  test("negotiates inside a route with ctx", async () => {
    const app = createApp().get("/data", (ctx) => {
      const type = accepts(ctx, TYPES)
      if (!type) return new Response("Not Acceptable", { status: 406 })
      return new Response(type === "application/json" ? "{}" : "<p>ok</p>", {
        headers: { "content-type": type },
      })
    })
    const html = await app.request("/data", {
      headers: { accept: "text/html;q=0.9, application/json;q=0.5" },
    })
    expect(html.headers.get("content-type")).toBe("text/html")
    expect(await html.text()).toBe("<p>ok</p>")
    const unacceptable = await app.request("/data", { headers: { accept: "image/png" } })
    expect(unacceptable.status).toBe(406)
  })
})
