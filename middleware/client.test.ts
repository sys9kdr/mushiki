import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { HttpError } from "./http-error.ts"
import { tempPath } from "../test/helpers.ts"
import {
  ClientError,
  createClient,
  defineClientRoutes,
  isClientError,
  parseArrayBuffer,
  parseBlob,
  parseJson,
  parseResponse,
  parseText,
  type ClientRoutes,
} from "./client.ts"

type Captured = {
  url: string
  init: RequestInit
  headers: Headers
}

function captureFetch(response: Response | (() => Response | Promise<Response>) = () => Response.json({ ok: true })) {
  const calls: Captured[] = []
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    calls.push({ url, init: init ?? {}, headers })
    return typeof response === "function" ? response() : response
  }
  return { calls, fetchImpl }
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = []
  for await (const item of iterable) items.push(item)
  return items
}

describe("mushiki/client", () => {
  test("replaces path params with URL-encoded values", async () => {
    const { calls, fetchImpl } = captureFetch(() => Response.json({ ok: true }))
    const client = createClient({ baseUrl: "https://api.test", fetch: fetchImpl })
    const res = await client.get("/users/:id/posts/:postId", {
      params: { id: "a b/c", postId: 42 },
    })
    expect(res.status).toBe(200)
    expect(calls[0]!.url).toBe("https://api.test/users/a%20b%2Fc/posts/42")
    expect(calls[0]!.init.method).toBe("GET")
  })

  test("supports optional path params and rejects missing/extra/dot params", async () => {
    const { calls, fetchImpl } = captureFetch()
    const client = createClient({ baseUrl: "https://api.test", fetch: fetchImpl })
    await client.get("/users/:id?", { params: {} })
    await client.get("/users/:id?", { params: { id: "7" } })
    await client.get("/a/:x?/b", { params: {} })
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.test/users",
      "https://api.test/users/7",
      "https://api.test/a/b",
    ])

    expect(() => (client as any).get("/users/:id")).toThrow(/missing path parameter "id"/)
    expect(() =>
      (client as any).get("/users/:id", { params: { id: "1", extra: "x" } }),
    ).toThrow(/unexpected path parameter "extra"/)
    expect(() =>
      client.get("/users/:id", { params: { id: ".." } }),
    ).toThrow(/cannot be "\." or "\.\."/)
    expect(() => client.get("/users/:id", { params: { id: {} as any } })).toThrow(
      /must be a string, number, or boolean/,
    )
    expect(() => client.get("users/:id", { params: { id: "1" } })).toThrow(
      /must start with "\/"/,
    )
    expect(() => client.get("/users?x=1")).toThrow(/query/)
  })

  test("serializes query objects, arrays, URLSearchParams, and strings", async () => {
    const { calls, fetchImpl } = captureFetch()
    const client = createClient({ baseUrl: "https://api.test", fetch: fetchImpl })
    await client.get("/search", {
      query: {
        q: "hello world",
        page: 2,
        active: true,
        tag: ["a", "b"],
        skip: undefined,
        empty: null,
        at: new Date("2026-01-02T03:04:05.000Z"),
      },
    })
    await client.get("/search", { query: new URLSearchParams({ x: "1", y: "2" }) })
    await client.get("/search", { query: "?raw=1" })
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.test/search?q=hello+world&page=2&active=true&tag=a&tag=b&at=2026-01-02T03%3A04%3A05.000Z",
      "https://api.test/search?x=1&y=2",
      "https://api.test/search?raw=1",
    ])
  })

  test("joins baseUrl paths without dropping the base path", async () => {
    const { calls, fetchImpl } = captureFetch()
    const withPath = createClient({
      baseUrl: "https://api.test/api/v1/",
      fetch: fetchImpl,
    })
    await withPath.get("/users/:id", { params: { id: "1" } })
    await withPath.get("/users", { query: { page: 1 } })

    const withQuery = createClient({
      baseUrl: "https://api.test/api?token=abc",
      fetch: fetchImpl,
    })
    await withQuery.get("/users", { query: { page: 2 } })

    const relative = createClient({ baseUrl: "/api", fetch: fetchImpl })
    await relative.get("/users")

    const noPath = createClient({ baseUrl: "https://api.test", fetch: fetchImpl })
    await noPath.get("/users")

    expect(calls.map((call) => call.url)).toEqual([
      "https://api.test/api/v1/users/1",
      "https://api.test/api/v1/users?page=1",
      "https://api.test/api/users?token=abc&page=2",
      "/api/users",
      "https://api.test/users",
    ])
  })

  test("merges default and per-request headers", async () => {
    const { calls, fetchImpl } = captureFetch()
    const client = createClient({
      baseUrl: "https://api.test",
      fetch: fetchImpl,
      headers: { "x-default": "1", "x-override": "old" },
    })
    await client.get("/headers", {
      headers: { "X-Override": "new", "x-count": 3 as any },
    })
    expect(calls[0]!.headers.get("x-default")).toBe("1")
    expect(calls[0]!.headers.get("x-override")).toBe("new")
    expect(calls[0]!.headers.get("x-count")).toBe("3")
  })

  test("replaces default headers for Headers and pair-array inputs", async () => {
    const { calls, fetchImpl } = captureFetch()
    const client = createClient({
      baseUrl: "https://api.test",
      fetch: fetchImpl,
      headers: { "x-default": "1", "x-override": "old", "x-multi": "old" },
    })
    await client.get("/array", {
      headers: [
        ["X-Override", "new"],
        ["x-multi", "a"],
        ["X-Multi", "b"],
      ],
    })
    await client.get("/headers", {
      headers: new Headers({ "X-Override": "from-headers" }),
    })
    expect(calls[0]!.headers.get("x-default")).toBe("1")
    expect(calls[0]!.headers.get("x-override")).toBe("new")
    expect(calls[0]!.headers.get("x-multi")).toBe("a, b")
    expect(calls[1]!.headers.get("x-default")).toBe("1")
    expect(calls[1]!.headers.get("x-override")).toBe("from-headers")
    expect(calls[1]!.headers.get("x-multi")).toBe("old")
  })

  test("prepares JSON, text, form, blob, and binary bodies with content-type defaults", async () => {
    const { calls, fetchImpl } = captureFetch()
    const client = createClient({ baseUrl: "https://api.test", fetch: fetchImpl })

    await client.post("/json", { body: { name: "alice" } })
    await client.post("/json-custom", {
      body: { name: "alice" },
      headers: { "content-type": "application/vnd.test+json" },
    })
    await client.post("/text", { body: "hello" })
    await client.post("/form", { body: new URLSearchParams({ a: "1", b: "2" }) })
    const form = new FormData()
    form.set("name", "alice")
    await client.post("/multipart", { body: form })
    const blob = new Blob(["blob"], { type: "text/csv" })
    await client.post("/blob", { body: blob })
    await client.post("/binary", { body: new Uint8Array([1, 2, 3]) })
    await client.put("/empty", {})

    expect(calls[0]!.init.body).toBe('{"name":"alice"}')
    expect(calls[0]!.headers.get("content-type")).toBe("application/json; charset=utf-8")
    expect(calls[1]!.headers.get("content-type")).toBe("application/vnd.test+json")
    expect(calls[2]!.init.body).toBe("hello")
    expect(calls[2]!.headers.get("content-type")).toBe("text/plain;charset=UTF-8")
    expect(calls[3]!.init.body).toBeInstanceOf(URLSearchParams)
    expect(calls[3]!.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded;charset=UTF-8",
    )
    expect(calls[4]!.init.body).toBe(form)
    expect(calls[4]!.headers.has("content-type")).toBe(false)
    expect(calls[5]!.init.body).toBe(blob)
    expect(calls[5]!.headers.get("content-type")).toBe("text/csv")
    expect(calls[6]!.init.body).toBeInstanceOf(Uint8Array)
    expect(calls[6]!.headers.get("content-type")).toBe("application/octet-stream")
    expect(calls[7]!.init.body).toBeUndefined()

    expect(() => client.get("/no-body", { body: { a: 1 } })).toThrow(
      /GET requests cannot have a body/,
    )
  })

  test("supports parse modes and typed response helpers", async () => {
    const response = () =>
      new Response(JSON.stringify({ id: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    const { fetchImpl } = captureFetch(response)
    const client = createClient({ baseUrl: "https://api.test", fetch: fetchImpl })

    const res = await client.get("/user")
    expect(res).toBeInstanceOf(Response)
    const body = await res.json<{ id: number }>()
    expect(body).toEqual({ id: 1 })

    const json = await client.get("/user", { parse: "json" })
    expect(json).toEqual({ id: 1 })

    const text = await client.get("/user", { parse: "text" })
    expect(text).toBe('{"id":1}')

    const raw = await client.get("/user", { parse: "raw" })
    expect(raw).toBeInstanceOf(Response)
    expect(await raw.json()).toEqual({ id: 1 })

    const { fetchImpl: binaryFetch } = captureFetch(
      () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    )
    const binaryClient = createClient({ baseUrl: "https://api.test", fetch: binaryFetch })
    const buffer = await binaryClient.get("/bytes", { parse: "arrayBuffer" })
    expect(new Uint8Array(buffer)).toEqual(new Uint8Array([1, 2, 3]))
    const blob = await binaryClient.get("/bytes", { parse: "blob" })
    expect(await blob.text()).toBe("\u0001\u0002\u0003")

    const direct = new Response('{"ok":true}', { headers: { "content-type": "application/json" } })
    expect(await parseResponse<{ ok: boolean }>(direct, "json")).toEqual({ ok: true })
    expect(await parseJson<number>(new Response("42"))).toBe(42)
    expect(await parseText(new Response("text"))).toBe("text")
    expect(await parseBlob(new Response("blob"))).toBeInstanceOf(Blob)
    expect(new Uint8Array(await parseArrayBuffer(new Response("ab")))).toEqual(
      new TextEncoder().encode("ab"),
    )
  })

  test("parses the unified error envelope into ClientError and supports throwOnError false", async () => {
    const { fetchImpl } = captureFetch(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: "validation_failed",
              message: "Validation failed",
              issues: [{ message: "Invalid name", path: ["name"] }],
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    )
    const client = createClient({ baseUrl: "https://api.test", fetch: fetchImpl })
    let caught: unknown
    try {
      await client.post("/users", { body: { name: "" } })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ClientError)
    expect(isClientError(caught)).toBe(true)
    const error = caught as ClientError
    expect(error.name).toBe("ClientError")
    expect(error.status).toBe(400)
    expect(error.code).toBe("validation_failed")
    expect(error.message).toBe("Validation failed")
    expect(error.issues).toEqual([{ message: "Invalid name", path: ["name"] }])
    expect(error.body).toEqual({
      error: {
        code: "validation_failed",
        message: "Validation failed",
        issues: [{ message: "Invalid name", path: ["name"] }],
      },
    })
    expect(error.response.status).toBe(400)

    const res = await client.post("/users", {
      body: { name: "" },
      throwOnError: false,
    })
    expect(res.status).toBe(400)
    expect((await res.json()) as any).toEqual(error.body)

    const noThrowClient = createClient({
      baseUrl: "https://api.test",
      fetch: fetchImpl,
      throwOnError: false,
    })
    expect((await noThrowClient.get("/users")).status).toBe(400)

    const { fetchImpl: textFetch } = captureFetch(
      () => new Response("Not here", { status: 404 }),
    )
    const textClient = createClient({ baseUrl: "https://api.test", fetch: textFetch })
    await expect(textClient.get("/missing")).rejects.toMatchObject({
      status: 404,
      code: "http_404",
      message: "Not here",
    })
  })

  test("passes request init options and uses call()", async () => {
    const { calls, fetchImpl } = captureFetch()
    const client = createClient({
      baseUrl: "https://api.test",
      fetch: fetchImpl,
      credentials: "include",
    })
    const controller = new AbortController()
    await client.call("get", "/items", {
      signal: controller.signal,
      credentials: "omit",
      redirect: "manual",
      cache: "no-store",
    })
    await client.call("POST", "/items", { body: { name: "x" } })
    expect(calls[0]!.init.signal).toBe(controller.signal)
    expect(calls[0]!.init.credentials).toBe("omit")
    expect(calls[0]!.init.redirect).toBe("manual")
    expect(calls[0]!.init.cache).toBe("no-store")
    expect(calls[1]!.init.method).toBe("POST")
    expect(() => (client as any).call("BREW", "/items")).toThrow(/client method must be one of/)
  })

  test("accepts routes maps in type position and runtime options overloads", async () => {
    const routes = defineClientRoutes({
      "/users/:id": { get: {} },
    })
    const { calls, fetchImpl } = captureFetch()
    const positional = createClient(routes, {
      baseUrl: "https://api.test",
      fetch: fetchImpl,
    })
    await positional.get("/users/:id", { params: { id: "1" } })
    const optionsForm = createClient({
      baseUrl: "https://api.test",
      fetch: fetchImpl,
      routes,
    })
    await optionsForm.get("/users/:id", { params: { id: "2" } })
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.test/users/1",
      "https://api.test/users/2",
    ])
    const empty = createClient({ baseUrl: "https://api.test", fetch: fetchImpl })
    await empty.get("/health")
    expect(calls[2]!.url).toBe("https://api.test/health")
  })

  test("brands defineClientRoutes maps for runtime discrimination", async () => {
    const input = { baseUrl: { get: {} } } as any
    const routes = defineClientRoutes(input)
    expect(routes).toBe(input)
    expect(Object.keys(routes)).toEqual(["baseUrl"])
    const symbols = Object.getOwnPropertySymbols(routes)
    expect(symbols.length).toBe(1)
    expect(Object.getOwnPropertyDescriptor(routes, symbols[0]!)?.enumerable).toBe(false)
    expect(defineClientRoutes(routes)).toBe(routes)
    expect(Object.getOwnPropertySymbols(routes).length).toBe(1)

    const { calls, fetchImpl } = captureFetch()
    const direct = createClient(routes)
    expect(typeof direct.get).toBe("function")
    const positional = createClient(routes, {
      baseUrl: "https://api.test",
      fetch: fetchImpl,
    })
    await positional.get("/health")
    expect(calls[0]!.url).toBe("https://api.test/health")
  })

  test("rejects invalid options and request option values", () => {
    expect(() => createClient(null as any)).toThrow(TypeError)
    expect(() => createClient({ baseUrl: 1 as any })).toThrow(/baseUrl must be a string/)
    expect(() => createClient({ fetch: 1 as any })).toThrow(/fetch must be a function/)
    expect(() => createClient({ throwOnError: "yes" as any })).toThrow(
      /throwOnError must be a boolean/,
    )
    const client = createClient({ baseUrl: "https://api.test" })
    expect(() => client.get("/x", null as any)).toThrow(/request options must be an object/)
    expect(() => client.get("/x", { query: 1 as any })).toThrow(/query must be an object/)
    expect(() => client.get("/x", { query: { bad: {} as any } })).toThrow(
      /unsupported query value/,
    )
  })

  test("rejects unknown option keys without breaking route-map fallbacks", async () => {
    expect(() => createClient({ baseURL: "https://api.test" } as any)).toThrow(
      /unknown client option "baseURL"/,
    )
    expect(() =>
      createClient({ baseUrl: "https://api.test", typo: true } as any),
    ).toThrow(/unknown client option "typo"/)
    const routes = { "/health": { get: {} } } as const
    expect(() =>
      createClient(routes, { baseUrl: "https://api.test", typo: true } as any),
    ).toThrow(/unknown client option "typo"/)
    expect(() =>
      createClient({ "/health": { get: {} }, baseUrl: "https://api.test" } as any),
    ).toThrow(/unknown client option "\/health"/)

    const plain = createClient(routes)
    expect(typeof plain.get).toBe("function")
    const empty = createClient({})
    expect(typeof empty.get).toBe("function")
    const { calls, fetchImpl } = captureFetch()
    const branded = createClient(
      defineClientRoutes({ baseURL: { get: {} } } as any),
      { baseUrl: "https://api.test", fetch: fetchImpl },
    )
    await branded.get("/health")
    expect(calls[0]!.url).toBe("https://api.test/health")
  })

  test("works end-to-end against an in-process app through a custom fetch", async () => {
    const app = createApp()
      .get("/users/:id", ({ params }) => Response.json({ id: params.id }))
      .post("/users", async ({ req }) => Response.json(await req.json(), { status: 201 }))
      .get("/fail", () => {
        throw new HttpError(403, "Forbidden", { code: "nope" })
      })
    const client = createClient({
      baseUrl: "http://localhost",
      fetch: (input, init) => app.request(input, init),
    })
    const res = await client.get("/users/:id", { params: { id: "abc" }, parse: "json" })
    expect(res).toEqual({ id: "abc" })
    const created = await client.post("/users", { body: { name: "alice" }, parse: "json" })
    expect(created).toEqual({ name: "alice" })
    await expect(client.get("/fail")).rejects.toMatchObject({
      status: 403,
      code: "nope",
      message: "Forbidden",
    })
  })

  test("validates overload shapes, paths, params, headers, and bodies", async () => {
    expect(() => createClient({} as any, null as any)).toThrow(/client options must be an object/)
    expect(() => createClient(null as any, {})).toThrow(/createClient routes must be an object/)
    expect(() => createClient([] as any, {})).toThrow(/createClient routes must be an object/)
    expect(() => createClient("routes" as any, {})).toThrow(/createClient routes must be an object/)
    const routesOnly = createClient({ "/health": { get: {} } } as any)
    expect(typeof routesOnly.get).toBe("function")
    const noOptions = createClient()
    expect(typeof noOptions.get).toBe("function")

    const { calls, fetchImpl } = captureFetch()
    const client = createClient({ baseUrl: "https://api.test", fetch: fetchImpl })
    expect(() => client.get("/hash#frag")).toThrow(/must not contain a hash/)
    expect(() => client.get("/x", { params: [] as any })).toThrow(/path params must be an object/)
    expect(() => client.get("/x", { headers: "bad" as any })).toThrow(
      /headers must be HeadersInit or an object/,
    )
    expect(() => client.post("/x", { body: (() => {}) as any })).toThrow(
      /body is not JSON-serializable/,
    )

    await client.patch("/items/:id", { params: { id: 1 }, headers: new Headers({ "x-h": "1" }) })
    await client.head("/items/:id", { params: { id: 2 } })
    await client.options("/items/:id", { params: { id: 3 } })
    await client.get("/headers", {
      headers: [
        ["x-pair", "1"],
        ["broken"],
      ] as any,
    })
    await client.get("/headers", {
      headers: { "x-list": ["a", null, undefined, "b"], "x-skip": null } as any,
    })
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("stream"))
        controller.close()
      },
    })
    await client.post("/stream", { body: stream })

    expect(calls[0]!.init.method).toBe("PATCH")
    expect(calls[0]!.url).toBe("https://api.test/items/1")
    expect(calls[0]!.headers.get("x-h")).toBe("1")
    expect(calls[1]!.init.method).toBe("HEAD")
    expect(calls[1]!.url).toBe("https://api.test/items/2")
    expect(calls[2]!.init.method).toBe("OPTIONS")
    expect(calls[2]!.url).toBe("https://api.test/items/3")
    expect(calls[3]!.headers.get("x-pair")).toBe("1")
    expect(calls[4]!.headers.get("x-list")).toBe("a, b")
    expect(calls[4]!.headers.has("x-skip")).toBe(false)
    expect(calls[5]!.init.body).toBe(stream)
  })

  test("supports URL credentials, JSON parse errors, consumed error bodies, and invalid modes", async () => {
    const { calls, fetchImpl } = captureFetch()
    const withCredentials = createClient({
      baseUrl: "https://user:secret@api.test/base",
      fetch: fetchImpl,
    })
    await withCredentials.get("/users")
    const userOnly = createClient({
      baseUrl: "https://user@api.test",
      fetch: fetchImpl,
    })
    await userOnly.get("/users")
    expect(calls.map((call) => call.url)).toEqual([
      "https://user:secret@api.test/base/users",
      "https://user@api.test/users",
    ])

    const invalidJsonClient = createClient({
      baseUrl: "https://api.test",
      fetch: async () => new Response("{not json", { status: 400 }),
    })
    await expect(invalidJsonClient.get("/broken")).rejects.toMatchObject({
      status: 400,
      code: "http_400",
      message: "{not json",
      body: "{not json",
    })

    const consumed = new Response("gone", { status: 500 })
    await consumed.text()
    const consumedClient = createClient({
      baseUrl: "https://api.test",
      fetch: async () => consumed,
    })
    await expect(consumedClient.get("/gone")).rejects.toMatchObject({
      status: 500,
      code: "http_500",
      message: "HTTP 500",
    })

    await expect(parseResponse(new Response("x"), "xml" as any)).rejects.toThrow(
      /unsupported client parse mode/,
    )
  })

  test("sse parses chunked events, multi-line data, line endings, comments, BOM, and malformed fields", async () => {
    const encoder = new TextEncoder()
    const accent = encoder.encode("é")
    const chunks = [
      encoder.encode("\uFEFF: comment\r\n"),
      encoder.encode("event: greeting\r"),
      encoder.encode("\ndata: h"),
      accent.slice(0, 1),
      accent.slice(1),
      encoder.encode("llo\r"),
      encoder.encode("\ndata: world\r\nid: 7\r\nretry: 1500\r\n\r\n"),
      encoder.encode("data: split é\r\n\r\n"),
      encoder.encode("data:no space\n\n"),
      encoder.encode("data:  two spaces\n\n"),
      encoder.encode("data\n\n"),
      encoder.encode("data: cr-line\r\r"),
      encoder.encode("retry: bad\nid: bad\0id\nunknown: x\n\n"),
      encoder.encode("data: final\n"),
    ]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
    const { calls, fetchImpl } = captureFetch(
      () => new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } }),
    )
    const client = createClient({ baseUrl: "https://api.test", fetch: fetchImpl })
    const events = await collect(client.sse("/events"))

    expect(events).toEqual([
      { data: "héllo\nworld", event: "greeting", id: "7", retry: 1500 },
      { data: "split é" },
      { data: "no space" },
      { data: " two spaces" },
      { data: "" },
      { data: "cr-line" },
    ])
    expect(calls.length).toBe(1)
    expect(calls[0]!.init.method).toBe("GET")
  })

  test("sse shares request building, sends Last-Event-ID, checks content type, and uses ClientError", async () => {
    const { calls, fetchImpl } = captureFetch(
      () =>
        new Response("data: ok\n\n", {
          headers: { "content-type": "text/event-stream" },
        }),
    )
    const controller = new AbortController()
    const client = createClient({
      baseUrl: "https://api.test/api",
      fetch: fetchImpl,
      headers: { "x-default": "1" },
      credentials: "omit",
    })
    const events = await collect(
      client.sse("/events/:id", {
        params: { id: "a b" },
        query: { since: 2 },
        headers: { "x-extra": "yes" },
        credentials: "include",
        signal: controller.signal,
        lastEventId: "evt-9",
      }),
    )
    expect(events).toEqual([{ data: "ok" }])
    expect(calls[0]!.url).toBe("https://api.test/api/events/a%20b?since=2")
    expect(calls[0]!.init.method).toBe("GET")
    expect(calls[0]!.headers.get("x-default")).toBe("1")
    expect(calls[0]!.headers.get("x-extra")).toBe("yes")
    expect(calls[0]!.headers.get("last-event-id")).toBe("evt-9")
    expect(calls[0]!.init.credentials).toBe("include")
    expect(calls[0]!.init.signal).toBe(controller.signal)

    expect(() => client.sse("/events", { lastEventId: 1 as any })).toThrow(
      /lastEventId must be a string/,
    )
    expect(() => client.sse("/events", { body: { a: 1 } })).toThrow(
      /GET requests cannot have a body/,
    )

    let wrongTypeCancelled = false
    const wrongBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"))
      },
      cancel() {
        wrongTypeCancelled = true
      },
    })
    const wrongClient = createClient({
      baseUrl: "https://api.test",
      fetch: async () => new Response(wrongBody, { headers: { "content-type": "text/plain" } }),
    })
    await expect(collect(wrongClient.sse("/events"))).rejects.toThrow(/text\/event-stream/)
    expect(wrongTypeCancelled).toBe(true)

    const errorClient = createClient({
      baseUrl: "https://api.test",
      fetch: async () =>
        new Response(
          JSON.stringify({ error: { code: "not_found", message: "Missing" } }),
          { status: 404, headers: { "content-type": "application/json" } },
        ),
    })
    await expect(collect(errorClient.sse("/missing"))).rejects.toMatchObject({
      status: 404,
      code: "not_found",
      message: "Missing",
    })
  })

  test("sse cancels the response body on iterator return and AbortSignal", async () => {
    let returnedCancelled = false
    const returnedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: one\n\ndata: two\n\n"))
      },
      cancel() {
        returnedCancelled = true
      },
    })
    const returnClient = createClient({
      baseUrl: "https://api.test",
      fetch: async () =>
        new Response(returnedBody, { headers: { "content-type": "text/event-stream" } }),
    })
    const returnIterator = returnClient.sse("/events")[Symbol.asyncIterator]()
    expect((await returnIterator.next()).value).toEqual({ data: "one" })
    await returnIterator.return!()
    expect(returnedCancelled).toBe(true)

    let abortCancelled = false
    const abortBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: one\n\n"))
      },
      cancel() {
        abortCancelled = true
      },
    })
    const abortController = new AbortController()
    const abortClient = createClient({
      baseUrl: "https://api.test",
      fetch: async () =>
        new Response(abortBody, { headers: { "content-type": "text/event-stream" } }),
    })
    const abortIterator = abortClient.sse("/events", {
      signal: abortController.signal,
    })[Symbol.asyncIterator]()
    expect((await abortIterator.next()).value).toEqual({ data: "one" })
    const pending = abortIterator.next()
    abortController.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(abortCancelled).toBe(true)
  })

  test("stream yields body chunks incrementally and cancels on return and abort", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
      cancel() {
        cancelled = true
      },
    })
    const { calls, fetchImpl } = captureFetch(
      () => new Response(body, { headers: { "content-type": "application/octet-stream" } }),
    )
    const client = createClient({ baseUrl: "https://api.test", fetch: fetchImpl })
    const iterator = client.stream("/bytes/:id", {
      params: { id: 1 },
      query: "?x=1",
    })[Symbol.asyncIterator]()
    const next = iterator.next()
    controller.enqueue(new Uint8Array([1, 2]))
    const first = await next
    expect(first.done).toBe(false)
    expect(first.value).toBeInstanceOf(Uint8Array)
    expect(Array.from(first.value!)).toEqual([1, 2])
    expect(calls[0]!.url).toBe("https://api.test/bytes/1?x=1")
    expect(calls[0]!.init.method).toBe("GET")
    await iterator.return!()
    expect(cancelled).toBe(true)

    const chunksBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([3]))
        c.enqueue(new Uint8Array([4, 5]))
        c.close()
      },
    })
    const chunksClient = createClient({
      baseUrl: "https://api.test",
      fetch: async () => new Response(chunksBody),
    })
    const chunks = await collect(chunksClient.stream("/bytes"))
    expect(chunks.map((chunk) => Array.from(chunk))).toEqual([[3], [4, 5]])

    let abortCancelled = false
    const abortBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([9]))
      },
      cancel() {
        abortCancelled = true
      },
    })
    const abortController = new AbortController()
    const abortClient = createClient({
      baseUrl: "https://api.test",
      fetch: async () => new Response(abortBody),
    })
    const abortIterator = abortClient.stream("/bytes", {
      signal: abortController.signal,
    })[Symbol.asyncIterator]()
    expect((await abortIterator.next()).value).toEqual(new Uint8Array([9]))
    const pending = abortIterator.next()
    abortController.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(abortCancelled).toBe(true)

    const emptyClient = createClient({
      baseUrl: "https://api.test",
      fetch: async () => new Response(null, { status: 204 }),
    })
    expect(await collect(emptyClient.stream("/empty"))).toEqual([])
  })

  test("client bundle is small and does not include the server runtime", async () => {
    const entry = tempPath("mushiki-client-bundle").concat(".ts")
    const clientPath = new URL("./client.ts", import.meta.url).pathname
    const indexPath = new URL("../index.ts", import.meta.url).pathname
    await Bun.write(
      entry,
      `import type { App } from ${JSON.stringify(indexPath)}
import { createClient } from ${JSON.stringify(clientPath)}
type Routes = { "/users/:id": { get: {} } }
export const client = createClient<Routes>({ baseUrl: "https://example.test" })
export type AppType = App
`,
    )
    try {
      const result = await Bun.build({
        entrypoints: [entry],
        target: "bun",
        minify: true,
      })
      expect(result.success).toBe(true)
      const output = await result.outputs[0]!.text()
      expect(output.length).toBeLessThan(9000)
      expect(output).not.toContain("mushiki.wsHandlers")
      expect(output).not.toContain("Bun.serve")
      expect(output).not.toContain("createApp")
      expect(output).not.toContain("route-meta")
      expect(output).toContain("createClient")
      expect(output).toContain("sse")
      expect(output).toContain("stream")
    } finally {
      Bun.spawnSync(["rm", "-f", entry])
    }
  })
})
