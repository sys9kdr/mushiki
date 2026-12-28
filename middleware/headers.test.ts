import { describe, expect, test } from "bun:test"
import { withHeaders } from "./headers.ts"
import { validateHeaderPatch } from "./headers.ts"

function immutableResponse(options: {
  status?: number
  statusText?: string
  body?: string | null
  headers?: [string, string][]
} = {}): { response: Response; source: { headers: unknown } } {
  const entries = options.headers ?? []
  const headers = {
    getSetCookie() {
      return entries.filter(([name]) => name.toLowerCase() === "set-cookie").map(([, value]) => value)
    },
    *[Symbol.iterator]() {
      for (const entry of entries) yield entry
    },
    has() {
      return false
    },
    get() {
      return null
    },
    set() {
      throw new Error("immutable")
    },
    append() {
      throw new Error("immutable")
    },
    delete() {
      throw new Error("immutable")
    },
  }
  const response = {
    headers,
    body: options.body === undefined ? "hello" : options.body,
    status: options.status ?? 201,
    statusText: options.statusText ?? "Created",
  } as unknown as Response
  return { response, source: { headers } }
}

describe("withHeaders", () => {
  test("patches a mutable response in place and preserves body/status/statusText", async () => {
    const response = new Response("body", {
      status: 201,
      statusText: "Created",
      headers: { "x-old": "1", "x-keep": "yes" },
    })
    const out = withHeaders(response, { "x-new": "2", "x-old": "replaced" })
    expect(out).toBe(response)
    expect(out.status).toBe(201)
    expect(out.statusText).toBe("Created")
    expect(out.headers.get("x-new")).toBe("2")
    expect(out.headers.get("x-old")).toBe("replaced")
    expect(out.headers.get("x-keep")).toBe("yes")
    expect(await out.text()).toBe("body")
  })

  test("rebuilds immutable responses without cloning or teeing the body", async () => {
    const { response } = immutableResponse({
      headers: [
        ["x-test", "1"],
        ["set-cookie", "a=1; Path=/"],
        ["set-cookie", "b=2; Path=/"],
      ],
    })
    const out = withHeaders(response, { "x-added": "yes", "x-test": "2" })
    expect(out).toBeInstanceOf(Response)
    expect(out).not.toBe(response)
    expect(out.status).toBe(201)
    expect(out.statusText).toBe("Created")
    expect(out.headers.get("x-test")).toBe("2")
    expect(out.headers.get("x-added")).toBe("yes")
    expect(out.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"])
    expect(await out.text()).toBe("hello")
  })

  test("accepts object, Headers, and pair-array patches; null/undefined delete", () => {
    const res = new Response("ok", { headers: { "x-a": "1", "x-b": "2", "x-c": "3" } })

    withHeaders(res, [["x-array", "yes"]])
    expect(res.headers.get("x-array")).toBe("yes")

    withHeaders(res, new Headers({ "x-headers": "yes" }))
    expect(res.headers.get("x-headers")).toBe("yes")

    withHeaders(res, { "x-a": null, "x-b": undefined, "x-c": [] })
    expect(res.headers.has("x-a")).toBe(false)
    expect(res.headers.has("x-b")).toBe(false)
    expect(res.headers.has("x-c")).toBe(false)

    withHeaders(res, { "x-multi": ["one", "two"] })
    expect(res.headers.get("x-multi")).toBe("one, two")
  })

  test("preserves existing multiple Set-Cookie headers and appends patch cookies", () => {
    const res = new Response("ok", {
      headers: [
        ["set-cookie", "a=1; Path=/"],
        ["set-cookie", "b=2; Path=/"],
      ],
    })
    withHeaders(res, { "x-added": "yes" })
    expect(res.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"])

    withHeaders(res, [["set-cookie", "c=3; Path=/"], ["set-cookie", "d=4; Path=/"]])
    expect(res.headers.getSetCookie()).toEqual([
      "a=1; Path=/",
      "b=2; Path=/",
      "c=3; Path=/",
      "d=4; Path=/",
    ])

    withHeaders(res, { "set-cookie": ["e=5", "f=6"] })
    expect(res.headers.getSetCookie()).toEqual([
      "a=1; Path=/",
      "b=2; Path=/",
      "c=3; Path=/",
      "d=4; Path=/",
      "e=5",
      "f=6",
    ])
  })

  test("204 and 304 responses do not gain body-forbidden headers", async () => {
    for (const status of [204, 304]) {
      const res = new Response(null, { status, headers: { "x-keep": "1" } })
      const out = withHeaders(res, {
        "content-type": "text/plain",
        "content-length": "5",
        "content-encoding": "gzip",
        "transfer-encoding": "chunked",
        "content-range": "bytes 0-4/5",
        "content-md5": "deadbeef",
        digest: "sha-256=:abc:",
        "x-added": "yes",
        "set-cookie": "sid=1",
      })
      expect(out.status).toBe(status)
      expect(out.body).toBeNull()
      expect(out.headers.get("x-keep")).toBe("1")
      expect(out.headers.get("x-added")).toBe("yes")
      expect(out.headers.get("set-cookie")).toBe("sid=1")
      for (const name of [
        "content-type",
        "content-length",
        "content-encoding",
        "transfer-encoding",
        "content-range",
        "content-md5",
        "digest",
      ]) {
        expect(out.headers.get(name)).toBeNull()
      }
      expect(await out.text()).toBe("")
    }
  })

  test("204/304 immutable rebuild also skips body headers and keeps status", async () => {
    const { response } = immutableResponse({
      status: 304,
      statusText: "Not Modified",
      body: null,
      headers: [["etag", '"v1"']],
    })
    const out = withHeaders(response, {
      "content-type": "text/plain",
      "x-added": "yes",
    })
    expect(out.status).toBe(304)
    expect(out.headers.get("etag")).toBe('"v1"')
    expect(out.headers.get("x-added")).toBe("yes")
    expect(out.headers.get("content-type")).toBeNull()
    expect(out.body).toBeNull()
  })

  test("rejects malformed patches before mutating the response", () => {
    const res = new Response("ok", { headers: { "x-a": "1" } })
    expect(() => withHeaders(res, null as any)).toThrow(TypeError)
    expect(() => withHeaders(res, 123 as any)).toThrow(TypeError)
    expect(() => withHeaders(res, { "bad header": "1" })).toThrow(TypeError)
    expect(() => withHeaders(res, { "x-a": "bad\r\nvalue" })).toThrow(TypeError)
    expect(() => withHeaders(res, { "x-a": 1 as any })).toThrow(TypeError)
    expect(() => withHeaders(res, { "x-a": [1] as any })).toThrow(/values must be strings/)
    expect(() => withHeaders(res, [["x-a"]] as any)).toThrow(TypeError)
    expect(() => withHeaders(res, [["x-a", 1]] as any)).toThrow(TypeError)
    expect(res.headers.get("x-a")).toBe("1")
    expect(() => validateHeaderPatch({ "x-ok": "1" })).not.toThrow()
    expect(() => validateHeaderPatch({ "bad header": "1" })).toThrow(TypeError)
  })

  test("single-header fast path validates without allocating a Headers instance", () => {
    const OriginalHeaders = globalThis.Headers
    let allocations = 0
    class CountingHeaders extends OriginalHeaders {
      constructor(init?: ConstructorParameters<typeof Headers>[0]) {
        super(init)
        allocations++
      }
    }
    ;(globalThis as any).Headers = CountingHeaders
    try {
      const res = new Response("ok", { headers: { "x-old": "1" } })
      const out = withHeaders(res, { "x-new": "2" })
      expect(out).toBe(res)
      expect(out.headers.get("x-new")).toBe("2")
      expect(allocations).toBe(0)
    } finally {
      ;(globalThis as any).Headers = OriginalHeaders
    }
  })

  test("validates header names and values like Headers without mutating on error", () => {
    const res = new Response("ok", { headers: { "x-keep": "1" } })
    for (const patch of [
      { "": "v" },
      { "bad header": "v" },
      { "x-a": "a\rb" },
      { "x-a": "a\nb" },
      { "x-a": "a\0b" },
      { "x-a": "a\uD800b" },
    ]) {
      expect(() => withHeaders(res, patch as any)).toThrow(TypeError)
    }
    expect(res.headers.get("x-keep")).toBe("1")
    expect(res.headers.has("x-a")).toBe(false)

    expect(() => withHeaders(res, { "x-trimmed": " \r\nvalue\r\n " })).not.toThrow()
    expect(res.headers.get("x-trimmed")).toBe("value")
    expect(() => withHeaders(res, { "x-empty": "\r\n" })).not.toThrow()
    expect(res.headers.get("x-empty")).toBe("")
  })

  test("immutable single-header Set-Cookie fast path preserves and appends cookies", () => {
    const { response } = immutableResponse({
      headers: [
        ["x-keep", "1"],
        ["set-cookie", "a=1; Path=/"],
      ],
    })
    const out = withHeaders(response, { "set-cookie": "b=2; Path=/" })
    expect(out).not.toBe(response)
    expect(out.headers.get("x-keep")).toBe("1")
    expect(out.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"])
  })

  test("case-insensitive delete overrides an earlier patch entry and preserves error responses", () => {
    const res = new Response("ok", { headers: { "X-A": "1" } })
    withHeaders(res, { "X-A": "1", "x-a": null })
    expect(res.headers.has("x-a")).toBe(false)

    const { response } = immutableResponse({ status: 0, statusText: "", body: null })
    const out = withHeaders(response, { "x-added": "yes" })
    expect(out).toBe(response)
  })
})
