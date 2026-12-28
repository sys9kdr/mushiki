/**
 * HTTP semantics and conformance suite.
 *
 * Covers status/header propagation, HEAD/OPTIONS, redirects, streaming, and
 * error envelopes through both `app.request()` and a real `Bun.serve()`
 * where wire behavior matters.
 */
import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { body } from "../middleware/body.ts"
import { compress } from "../middleware/compress.ts"
import { setCookie } from "../middleware/cookie.ts"
import { cors } from "../middleware/cors.ts"
import { health } from "../middleware/health.ts"
import { helmet } from "../middleware/helmet.ts"
import { logger } from "../middleware/logger.ts"
import { expectJson, expectStatus, expectText, setCookies, withServer } from "./helpers.ts"

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const enc = new TextEncoder()

function streamingApp() {
  return createApp()
    .use(helmet())
    .use(cors({ origin: "https://app.example", credentials: true }))
    .use(logger({ sink: () => {} }))
    .use(compress({ threshold: 16 }))
    .get("/ok", () => new Response("ok"))
    .get("/created", () => Response.json({ id: 1 }, { status: 201 }))
    .get("/no-content", () => new Response(null, { status: 204 }))
    .get("/not-modified", () => new Response(null, { status: 304, headers: { etag: '"v1"' } }))
    .get("/partial", () =>
      new Response("partial", {
        status: 206,
        headers: { "content-range": "bytes 0-6/7", "content-type": "text/plain" },
      }),
    )
    .get("/redirect", () => new Response(null, { status: 302, headers: { location: "/target" } }))
    .get("/redirect-303", () => Response.redirect("https://example.com/next", 303))
    .get("/redirect-307", () => new Response(null, { status: 307, headers: { location: "/target" } }))
    .get("/redirect-308", () => new Response(null, { status: 308, headers: { location: "/target" } }))
    .get("/redirect-cookie", () =>
      setCookie(Response.redirect("https://example.com/after", 302), "sid", "v", {
        path: "/",
        httpOnly: true,
      }),
    )
    .get("/cookies", () => {
      const res = new Response("cookies")
      setCookie(res, "a", "1", { path: "/" })
      setCookie(res, "b", "2", { path: "/" })
      return res
    })
    .get("/echo-headers", ({ req }) =>
      Response.json(
        {
          custom: req.headers.get("x-custom"),
          lower: req.headers.get("x-custom")?.toLowerCase(),
        },
        { headers: { "X-Response-Header": "yes" } },
      ),
    )
    .get("/stream", () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode("chunk-1;"))
            controller.enqueue(enc.encode("chunk-2;"))
            controller.enqueue(enc.encode("chunk-3"))
            controller.close()
          },
        }),
        { headers: { "content-type": "text/plain" } },
      ),
    )
    .get("/async-stream", () =>
      new Response(
        (async function* () {
          yield "a"
          yield "b"
          yield "c"
        })(),
        { headers: { "content-type": "text/plain" } },
      ),
    )
    .post("/echo", async ({ req }) =>
      Response.json({
        body: await req.text(),
        contentType: req.headers.get("content-type"),
      }),
    )
    .get("/boom", () => {
      throw new Error("kaboom-secret")
    })
    .options("/explicit", () => new Response("explicit-options", { status: 200, headers: { allow: "GET, OPTIONS" } }))
    .all("/any", ({ req }) => new Response(`any:${req.method}`))
}

describe("http conformance: status and headers", () => {
  test("status codes, bodies, and middleware headers propagate", async () => {
    const app = streamingApp()
    const ok = await app.request("/ok")
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe("ok")
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff")
    expect(ok.headers.get("x-frame-options")).toBe("SAMEORIGIN")

    const created = await app.request("/created")
    expect(created.status).toBe(201)
    expect(created.headers.get("content-type")).toContain("application/json")
    await expectJson(created, { id: 1 })

    const noContent = await app.request("/no-content")
    expect(noContent.status).toBe(204)
    expect(await noContent.text()).toBe("")

    const notModified = await app.request("/not-modified")
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get("etag")).toBe('"v1"')
    expect(await notModified.text()).toBe("")

    const partial = await app.request("/partial", {
      headers: { "accept-encoding": "gzip" },
    })
    expect(partial.status).toBe(206)
    expect(partial.headers.get("content-range")).toBe("bytes 0-6/7")
    expect(partial.headers.get("content-encoding")).toBeNull()
    expect(await partial.text()).toBe("partial")
  })

  test("header names are case-insensitive and repeated Set-Cookie headers survive middleware", async () => {
    const app = streamingApp()
    const echoed = await app.request("/echo-headers", {
      headers: { "X-Custom": "MiXeD" },
    })
    expect(await echoed.json()).toEqual({ custom: "MiXeD", lower: "mixed" })
    expect(echoed.headers.get("x-response-header")).toBe("yes")

    const cookies = await app.request("/cookies")
    expect(cookies.headers.get("x-content-type-options")).toBe("nosniff")
    expect(setCookies(cookies).map((c) => `${c.name}=${c.value}`)).toEqual(["a=1", "b=2"])
  })

  test("404 and 405 are plain-text and run the middleware chain", async () => {
    const app = streamingApp()
    const missing = await app.request("/missing")
    expectStatus(missing, 404)
    await expectText(missing, "Not Found")
    expect(missing.headers.get("x-content-type-options")).toBe("nosniff")

    const mismatch = await app.request("/ok", { method: "DELETE" })
    expectStatus(mismatch, 405)
    expect(mismatch.headers.get("allow")).toBe("GET, HEAD, OPTIONS")
    await expectText(mismatch, "Method Not Allowed")
    expect(mismatch.headers.get("x-content-type-options")).toBe("nosniff")
  })
})

describe("http conformance: HEAD", () => {
  test("auto HEAD mirrors GET status/headers with no body", async () => {
    const app = streamingApp()
    const get = await app.request("/ok")
    const head = await app.request("/ok", { method: "HEAD" })
    expectStatus(head, 200)
    expect(await head.text()).toBe("")
    expect(head.headers.get("x-content-type-options")).toBe(get.headers.get("x-content-type-options"))
    expect(head.headers.get("content-length")).toBe("2")

    const getCreated = await app.request("/created")
    const createdBody = await getCreated.text()
    const headCreated = await app.request("/created", { method: "HEAD" })
    expectStatus(headCreated, 201)
    expect(headCreated.headers.get("content-type")).toBe(getCreated.headers.get("content-type"))
    expect(await headCreated.text()).toBe("")
    expect(headCreated.headers.get("content-length")).toBe(String(createdBody.length))
  })

  test("HEAD of a live stream cancels the body and omits content-length", async () => {
    let cancelled = false
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined
    const app = createApp().get(
      "/live",
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controllerRef = controller
            },
            cancel() {
              cancelled = true
            },
          }),
          { status: 201, statusText: "Created", headers: { "x-live": "yes" } },
        ),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const result = await Promise.race([
      app.request("/live", { method: "HEAD" }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("HEAD of live stream hung")), 250)
      }),
    ])
    clearTimeout(timer)
    expect(result.status).toBe(201)
    expect(result.statusText).toBe("Created")
    expect(result.headers.get("x-live")).toBe("yes")
    expect(result.headers.get("content-length")).toBeNull()
    expect(await result.text()).toBe("")
    expect(cancelled).toBe(true)
    expect(controllerRef).toBeDefined()
  })

  test("HEAD runs route middleware and explicit HEAD overrides auto HEAD", async () => {
    let routeHits = 0
    const app = createApp()
      .use(async (ctx, next) => {
        const res = await next()
        if (ctx.req.method === "HEAD") res.headers.set("x-route-head", "1")
        return res
      })
      .get("/auto", () => {
        routeHits++
        return new Response("auto-body")
      })
      .head("/explicit", () => new Response(null, { status: 204, headers: { "x-explicit": "1" } }))
      .get("/explicit", () => new Response("get-body"))
    const auto = await app.request("/auto", { method: "HEAD" })
    expectStatus(auto, 200)
    expect(auto.headers.get("x-route-head")).toBe("1")
    expect(auto.headers.get("content-length")).toBe("9")
    expect(await auto.text()).toBe("")
    expect(routeHits).toBe(1)

    const explicit = await app.request("/explicit", { method: "HEAD" })
    expectStatus(explicit, 204)
    expect(explicit.headers.get("x-explicit")).toBe("1")
    expect(explicit.headers.get("x-route-head")).toBe("1")
    expect(await explicit.text()).toBe("")
  })

  test("HEAD redirects and errors strip bodies but preserve metadata", async () => {
    const app = streamingApp()
    const redirect = await app.request("/redirect", { method: "HEAD" })
    expectStatus(redirect, 302)
    expect(redirect.headers.get("location")).toBe("/target")
    expect(await redirect.text()).toBe("")

    const originalError = console.error
    console.error = () => {}
    try {
      const error = await app.request("/boom", { method: "HEAD" })
      expectStatus(error, 500)
      expect(error.headers.get("content-type")).toContain("application/json")
      expect(Number(error.headers.get("content-length"))).toBeGreaterThan(0)
      expect(await error.text()).toBe("")
    } finally {
      console.error = originalError
    }
  })
})

describe("http conformance: OPTIONS", () => {
  test("auto OPTIONS runs the path chain with a 404 terminal and explicit OPTIONS wins", async () => {
    let handlerHits = 0
    const app = createApp()
      .use(helmet())
      .use(cors({ origin: "https://app.example", methods: ["GET", "POST"] }))
      .get("/auto", () => {
        handlerHits++
        return new Response("auto")
      })
      .options("/explicit", () =>
        new Response(null, { status: 204, headers: { allow: "GET, OPTIONS" } }),
      )
      .get("/explicit", () => new Response("get"))

    const auto = await app.request("/auto", { method: "OPTIONS" })
    expectStatus(auto, 404)
    expect(auto.headers.get("x-content-type-options")).toBe("nosniff")
    expect(handlerHits).toBe(0)
    await expectText(auto, "Not Found")

    const preflight = await app.request("/auto", {
      method: "OPTIONS",
      headers: { origin: "https://app.example", "access-control-request-method": "POST" },
    })
    expectStatus(preflight, 204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://app.example")
    expect(preflight.headers.get("access-control-allow-methods")).toBe("GET,POST")

    const explicit = await app.request("/explicit", { method: "OPTIONS" })
    expectStatus(explicit, 204)
    expect(explicit.headers.get("allow")).toBe("GET, OPTIONS")
    await expectText(explicit, "")

    const unknown = await app.request("/missing", { method: "OPTIONS" })
    expectStatus(unknown, 404)
    await expectText(unknown, "Not Found")
  })

  test("all() registers OPTIONS and every other standard method", async () => {
    const app = streamingApp()
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      const res = await app.request("/any", { method })
      expect(res.status).toBe(200)
      if (method === "HEAD") {
        expect(await res.text()).toBe("")
      } else {
        expect(await res.text()).toBe(`any:${method}`)
      }
    }
  })
})

describe("http conformance: redirects", () => {
  test("redirect statuses and Location headers survive the middleware stack", async () => {
    const app = streamingApp()
    const cases: [string, number, string][] = [
      ["/redirect", 302, "/target"],
      ["/redirect-303", 303, "https://example.com/next"],
      ["/redirect-307", 307, "/target"],
      ["/redirect-308", 308, "/target"],
    ]
    for (const [path, status, location] of cases) {
      const res = await app.request(path)
      expect(res.status).toBe(status)
      expect(res.headers.get("location")).toBe(location)
      expect(res.headers.get("x-content-type-options")).toBe("nosniff")
      expect(res.headers.get("x-request-id")).toBeTruthy()
      expect(await res.text()).toBe("")
    }
  })

  test("setCookie works on immutable redirect responses", async () => {
    const app = streamingApp()
    const res = await app.request("/redirect-cookie")
    expectStatus(res, 302)
    expect(res.headers.get("location")).toBe("https://example.com/after")
    const cookie = setCookies(res).find((c) => c.name === "sid")
    expect(cookie?.value).toBe("v")
    expect(cookie?.attrs.path).toBe("/")
    expect(cookie?.attrs.httponly).toBe(true)
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
  })

  test("invalid redirect construction becomes a 500 error envelope", async () => {
    const originalError = console.error
    console.error = () => {}
    try {
      const app = createApp().get("/bad-redirect", () =>
        Response.redirect("https://example.com/", 999 as any),
      )
      const res = await app.request("/bad-redirect")
      expectStatus(res, 500)
      const body = (await res.json()) as { error: { code: string; message: string } }
      expect(body.error.code).toBe("internal_error")
      expect(typeof body.error.message).toBe("string")
    } finally {
      console.error = originalError
    }
  })
})

describe("http conformance: streaming", () => {
  test("ReadableStream and AsyncIterable bodies preserve order and encoding", async () => {
    const app = streamingApp()
    const stream = await app.request("/stream")
    expectStatus(stream, 200)
    expect(stream.headers.get("content-type")).toBe("text/plain")
    expect(await stream.text()).toBe("chunk-1;chunk-2;chunk-3")

    const asyncStream = await app.request("/async-stream")
    expectStatus(asyncStream, 200)
    expect(await asyncStream.text()).toBe("abc")

    const compressed = await app.request("/stream", {
      headers: { "accept-encoding": "gzip" },
    })
    expect(compressed.headers.get("content-encoding")).toBe("gzip")
    const vary = (compressed.headers.get("vary") ?? "").split(",").map((v) => v.trim().toLowerCase())
    expect(vary).toContain("accept-encoding")
    const decoded = new TextDecoder().decode(
      Bun.gunzipSync(new Uint8Array(await compressed.arrayBuffer())),
    )
    expect(decoded).toBe("chunk-1;chunk-2;chunk-3")
  })

  test("SSE flushes incrementally and is never compressed", async () => {
    const release = deferred()
    const firstEvent = "data: first\n\n"
    const app = createApp()
      .use(compress({ threshold: 1 }))
      .get("/sse", () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode(firstEvent))
          },
          async pull(controller) {
            await release.promise
            controller.enqueue(enc.encode("data: second\n\n"))
            controller.close()
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      })
    const res = await app.request("/sse", { headers: { "accept-encoding": "gzip" } })
    expectStatus(res, 200)
    expect(res.headers.get("content-encoding")).toBeNull()
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(new TextDecoder().decode(first.value)).toBe(firstEvent)
    release.resolve()
    let rest = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      rest += new TextDecoder().decode(value)
    }
    expect(rest).toBe("data: second\n\n")
  })

  test("a streaming handler that throws before returning still gets an error envelope", async () => {
    const originalError = console.error
    console.error = () => {}
    try {
      const app = createApp().get("/stream-boom", () => {
        throw new Error("stream setup failed")
      })
      const res = await app.request("/stream-boom")
      expectStatus(res, 500)
      const body = (await res.json()) as {
        error: { code: string; message: string; stack?: string }
      }
      expect(body.error.code).toBe("internal_error")
      expect(body.error.message).toBe("stream setup failed")
      expect(typeof body.error.stack).toBe("string")
    } finally {
      console.error = originalError
    }
  })
})

describe("http conformance: error envelopes", () => {
  test("default dev envelope includes message+stack; production hides details", async () => {
    const originalError = console.error
    const originalNodeEnv = process.env.NODE_ENV
    console.error = () => {}
    try {
      const app = streamingApp()
      const dev = await app.request("/boom")
      expectStatus(dev, 500)
      expect(dev.headers.get("content-type")).toContain("application/json")
      // Helmet covers errors via the finalize exit; logger still only wraps
      // the middleware chain and does not add its id to thrown responses.
      expect(dev.headers.get("x-content-type-options")).toBe("nosniff")
      expect(dev.headers.get("x-request-id")).toBeNull()
      const devBody = (await dev.json()) as {
        error: { code: string; message: string; stack?: string }
      }
      expect(devBody.error.code).toBe("internal_error")
      expect(devBody.error.message).toBe("kaboom-secret")
      expect(typeof devBody.error.stack).toBe("string")

      process.env.NODE_ENV = "production"
      const prod = await app.request("/boom")
      expectStatus(prod, 500)
      const prodBody = (await prod.json()) as Record<string, unknown>
      expect(prodBody).toEqual({
        error: { code: "internal_error", message: "Internal server error" },
      })
      expect(JSON.stringify(prodBody)).not.toContain("kaboom-secret")
    } finally {
      console.error = originalError
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = originalNodeEnv
    }
  })

  test("custom onError, throwing onError fallback, and fallback errors are normalized", async () => {
    const originalError = console.error
    console.error = () => {}
    try {
      const custom = createApp()
        .onError((error) => Response.json({ handled: (error as Error).message }, { status: 500 }))
        .get("/boom", () => {
          throw new Error("custom-boom")
        })
      expect(await (await custom.request("/boom")).json()).toEqual({ handled: "custom-boom" })

      const badHandler = createApp()
        .onError(() => {
          throw new Error("error-handler-boom")
        })
        .get("/boom", () => {
          throw new Error("original-boom")
        })
      const fallbackRes = await badHandler.request("/boom")
      expectStatus(fallbackRes, 500)
      const fallbackBody = (await fallbackRes.json()) as {
        error: { code: string; message: string }
      }
      expect(fallbackBody.error.code).toBe("internal_error")
      expect(fallbackBody.error.message).toBe("error-handler-boom")

      const notFoundBoom = createApp()
        .notFound(() => {
          throw new Error("not-found-boom")
        })
        .get("/", () => new Response("ok"))
      const nf = await notFoundBoom.request("/missing")
      expectStatus(nf, 500)
      const nfBody = (await nf.json()) as { error: { code: string; message: string } }
      expect(nfBody.error.code).toBe("internal_error")
      expect(nfBody.error.message).toBe("not-found-boom")
    } finally {
      console.error = originalError
    }
  })

  test("health reports 503 during shutdown without leaking readiness errors", async () => {
    const originalError = console.error
    console.error = () => {}
    try {
      const app = createApp()
      app.plugin(
        health({
          readiness: async () => {
            throw new Error("db-password-leak")
          },
        }),
      )
      const res = await app.request("/health")
      expectStatus(res, 503)
      expect(res.headers.get("cache-control")).toBe("no-store")
      const body = (await res.json()) as Record<string, unknown>
      expect(body).toEqual({ status: "unavailable" })
      expect(JSON.stringify(body)).not.toContain("db-password-leak")
    } finally {
      console.error = originalError
    }
  })

  test("body parser errors propagate through the error path without turning into 500", async () => {
    const app = createApp()
      .use(body({ limit: 4 }))
      .post("/echo", ({ state }) => Response.json(state.body))
    const res = await app.request("/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"too":"large"}',
    })
    expectStatus(res, 413)
    await expectJson(res, {
      error: { code: "payload_too_large", message: "Request body too large" },
    })
  })
})

describe("http conformance: real Bun.serve parity", () => {
  test("representative status/headers/stream/redirect/HEAD/OPTIONS cases match on the wire", async () => {
    const app = streamingApp()
    const cases: { path: string; init?: RequestInit; headers?: string[] }[] = [
      { path: "/ok" },
      { path: "/created" },
      { path: "/no-content" },
      { path: "/redirect", init: { redirect: "manual" } },
      { path: "/stream" },
      { path: "/ok", init: { method: "HEAD" } },
      { path: "/ok", init: { method: "OPTIONS" } },
      { path: "/explicit", init: { method: "OPTIONS" } },
      { path: "/echo", init: { method: "POST", body: "payload" } },
      {
        path: "/ok",
        headers: ["x-content-type-options", "x-frame-options"],
        init: { headers: { origin: "https://app.example" } },
      },
    ]
    await withServer(app, async (server) => {
      for (const c of cases) {
        const viaRequest = await app.request(c.path, c.init)
        const viaServer = await server.fetch(c.path, c.init)
        const [bodyA, bodyB] = await Promise.all([viaRequest.text(), viaServer.text()])
        expect(viaServer.status).toBe(viaRequest.status)
        expect(bodyB).toBe(bodyA)
        for (const header of c.headers ?? []) {
          expect(viaServer.headers.get(header)).toBe(viaRequest.headers.get(header))
        }
        if (c.path === "/redirect") {
          expect(viaServer.headers.get("location")).toBe(viaRequest.headers.get("location"))
        }
      }
    })
  })
})
