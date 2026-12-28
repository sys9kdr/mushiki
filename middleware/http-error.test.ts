import { describe, expect, test } from "bun:test"
import { createApp, type StandardSchemaV1 } from "../index.ts"
import { authenticate } from "./auth.ts"
import { body } from "./body.ts"
import { csrf } from "./csrf.ts"
import { health } from "./health.ts"
import { errorResponse, HttpError, isHttpError } from "./http-error.ts"
import { ipRestriction } from "./ip-restriction.ts"
import { createOverloadGuard } from "./overload.ts"
import { proxy } from "./proxy.ts"
import { memoryStore, rateLimit } from "./rate-limit.ts"
import { timeout } from "./timeout.ts"
import { validate } from "./validate.ts"
import { sendJson, testContext } from "../test/helpers.ts"

async function withNodeEnv<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const original = process.env.NODE_ENV
  if (value === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = value
  try {
    return await fn()
  } finally {
    if (original === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = original
  }
}

async function withoutConsoleError<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error
  console.error = () => {}
  try {
    return await fn()
  } finally {
    console.error = original
  }
}

describe("HttpError", () => {
  test("is thrown from a handler and rendered as the unified envelope", async () => {
    const app = createApp().get("/missing", () => {
      throw new HttpError(404, "User not found")
    })
    const res = await app.request("/missing")
    expect(res.status).toBe(404)
    expect(res.headers.get("content-type")).toContain("application/json")
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({
      error: { code: "not_found", message: "User not found" },
    })
  })

  test("propagates from deep synchronous and asynchronous service code", async () => {
    function loadSync() {
      throw new HttpError(400, "bad input", { code: "invalid_input" })
    }
    async function loadAsync() {
      await Promise.resolve()
      throw new HttpError(409, "already exists")
    }
    const app = createApp()
      .get("/sync", () => {
        loadSync()
        return new Response("unreachable")
      })
      .get("/async", async () => {
        await loadAsync()
        return new Response("unreachable")
      })

    const sync = await app.request("/sync")
    expect(sync.status).toBe(400)
    expect(await sync.json()).toEqual({
      error: { code: "invalid_input", message: "bad input" },
    })

    const asyncRes = await app.request("/async")
    expect(asyncRes.status).toBe(409)
    expect(await asyncRes.json()).toEqual({
      error: { code: "conflict", message: "already exists" },
    })
  })

  test("supports the options-object constructor form, default message, and cause", () => {
    const cause = new Error("underlying")
    const error = new HttpError(418, {
      code: "teapot",
      headers: { "x-reason": "short and stout" },
      cause,
    })
    expect(error).toBeInstanceOf(Error)
    expect(error).toBeInstanceOf(HttpError)
    expect(isHttpError(error)).toBe(true)
    expect(isHttpError(new Error("no"))).toBe(false)
    expect(error.name).toBe("HttpError")
    expect(error.status).toBe(418)
    expect(error.code).toBe("teapot")
    expect(error.message).toBe("I'm a Teapot")
    expect(error.cause).toBe(cause)
    expect(error.headers.get("x-reason")).toBe("short and stout")
  })

  test("rejects invalid statuses at construction instead of emitting them", () => {
    for (const status of [0, 99, 200, 204, 302, 399, 600, 999, 400.5, NaN, Infinity]) {
      expect(() => new HttpError(status, "bad")).toThrow(RangeError)
    }
    for (const status of [400, 404, 500, 599]) {
      expect(new HttpError(status).status).toBe(status)
    }
  })

  test("rejects invalid options and codes", () => {
    expect(() => new HttpError(400, "x", null as any)).toThrow(TypeError)
    expect(() => new HttpError(400, 123 as any)).toThrow(TypeError)
    expect(() => new HttpError(400, "x", { code: "" })).toThrow(TypeError)
    expect(() => new HttpError(400, "x", { code: 1 as any })).toThrow(TypeError)
  })

  test("preserves custom headers such as Retry-After and Cache-Control", async () => {
    const app = createApp().get("/limited", () => {
      throw new HttpError(429, "Slow down", {
        code: "rate_limited",
        headers: { "Retry-After": "30", "X-Custom": "yes", "Cache-Control": "private" },
      })
    })
    const res = await app.request("/limited")
    expect(res.status).toBe(429)
    expect(res.headers.get("retry-after")).toBe("30")
    expect(res.headers.get("x-custom")).toBe("yes")
    expect(res.headers.get("cache-control")).toBe("private")
    expect(await res.json()).toEqual({
      error: { code: "rate_limited", message: "Slow down" },
    })
  })

  test("subclasses render through the default handler without logging", async () => {
    class TeapotError extends HttpError {
      constructor() {
        super(418, { code: "custom_teapot", headers: { "x-pot": "1" } })
      }
    }
    const calls: unknown[] = []
    const original = console.error
    console.error = (...args: unknown[]) => calls.push(args)
    try {
      const app = createApp().get("/tea", () => {
        throw new TeapotError()
      })
      const res = await app.request("/tea")
      expect(res.status).toBe(418)
      expect(res.headers.get("x-pot")).toBe("1")
      expect(await res.json()).toEqual({
        error: { code: "custom_teapot", message: "I'm a Teapot" },
      })
      expect(calls).toEqual([])
    } finally {
      console.error = original
    }
  })

  test("does not log expected HttpErrors as unhandled failures", async () => {
    const calls: unknown[] = []
    const original = console.error
    console.error = (...args: unknown[]) => calls.push(args)
    try {
      const app = createApp().get("/expected", () => {
        throw new HttpError(422, "Unprocessable")
      })
      const res = await app.request("/expected")
      expect(res.status).toBe(422)
      expect(calls).toEqual([])
    } finally {
      console.error = original
    }
  })

  test("development unknown errors keep message+stack; production hides both", async () => {
    const app = createApp().get("/boom", () => {
      throw new Error("secret-internal-detail")
    })
    await withoutConsoleError(async () => {
      await withNodeEnv("development", async () => {
        const dev = await app.request("/boom")
        expect(dev.status).toBe(500)
        expect(await dev.json()).toMatchObject({
          error: {
            code: "internal_error",
            message: "secret-internal-detail",
            stack: expect.stringContaining("Error: secret-internal-detail"),
          },
        })
      })

      await withNodeEnv("production", async () => {
        const prod = await app.request("/boom")
        expect(prod.status).toBe(500)
        expect(prod.headers.get("content-type")).toContain("application/json")
        const text = await prod.text()
        expect(JSON.parse(text)).toEqual({
          error: { code: "internal_error", message: "Internal server error" },
        })
        expect(text).not.toContain("secret-internal-detail")
        expect(text).not.toContain("stack")
      })
    })
  })

  test("HttpError remains explicit in production", async () => {
    const app = createApp().get("/nope", () => {
      throw new HttpError(403, "Not allowed", {
        headers: { "WWW-Authenticate": "Bearer" },
      })
    })
    await withNodeEnv("production", async () => {
      const res = await app.request("/nope")
      expect(res.status).toBe(403)
      expect(res.headers.get("www-authenticate")).toBe("Bearer")
      expect(await res.json()).toEqual({
        error: { code: "forbidden", message: "Not allowed" },
      })
    })
  })

  test("escapes HTML/script text in JSON instead of reflecting it as HTML", async () => {
    const payload = `</script><script>alert("x")</script> & <img src=x onerror=1>`
    const app = createApp().get("/xss", () => {
      throw new HttpError(400, payload)
    })
    const res = await app.request("/xss")
    expect(res.status).toBe(400)
    expect(res.headers.get("content-type")).toContain("application/json")
    const text = await res.text()
    expect(text).not.toContain("<script>")
    expect(text).not.toContain("<img")
    expect(text).toContain("\\u003cscript\\u003e")
    expect(JSON.parse(text)).toEqual({
      error: { code: "bad_request", message: payload },
    })
  })

  test("unknown error messages escape HTML-significant JSON characters in development", async () => {
    const payload = `</script>\u2028&>`
    const app = createApp().get("/boom", () => {
      throw new Error(payload)
    })
    await withoutConsoleError(async () => {
      await withNodeEnv("development", async () => {
        const res = await app.request("/boom")
        expect(res.status).toBe(500)
        expect(res.headers.get("content-type")).toContain("application/json")
        const text = await res.text()
        expect(text).not.toContain("</script>")
        expect(text).not.toContain("\u2028")
        expect(text).toContain("\\u003c/script\\u003e")
        expect(JSON.parse(text)).toMatchObject({
          error: {
            code: "internal_error",
            message: payload,
            stack: expect.stringContaining("Error:"),
          },
        })
      })
    })
  })

  test("custom onError still wins and throwing/rejecting/non-Response fallbacks are unified 500s", async () => {
    const custom = createApp()
      .onError((error) => Response.json({ handled: (error as Error).message }, { status: 503 }))
      .get("/boom", () => {
        throw new Error("custom-boom")
      })
    const customRes = await custom.request("/boom")
    expect(customRes.status).toBe(503)
    expect(await customRes.json()).toEqual({ handled: "custom-boom" })

    await withoutConsoleError(async () => {
      const throwing = createApp()
        .onError(() => {
          throw new Error("onError-boom")
        })
        .get("/boom", () => {
          throw new Error("original")
        })
      const throwingRes = await throwing.request("/boom")
      expect(throwingRes.status).toBe(500)
      expect(await throwingRes.json()).toMatchObject({
        error: { code: "internal_error", message: "onError-boom" },
      })

      const rejecting = createApp()
        .onError(async () => {
          throw new Error("async-onError-boom")
        })
        .get("/boom", () => {
          throw new Error("original")
        })
      const rejectingRes = await rejecting.request("/boom")
      expect(rejectingRes.status).toBe(500)
      expect(await rejectingRes.json()).toMatchObject({
        error: { code: "internal_error", message: "async-onError-boom" },
      })

      const nonResponse = createApp()
        .onError(() => "nope" as unknown as Response)
        .get("/boom", () => {
          throw new Error("original")
        })
      const nonResponseRes = await nonResponse.request("/boom")
      expect(nonResponseRes.status).toBe(500)
      expect(await nonResponseRes.json()).toMatchObject({
        error: { code: "internal_error", message: expect.stringContaining("must return a Response") },
      })
    })
  })

  test("custom onError throwing an HttpError keeps that status and envelope", async () => {
    const app = createApp()
      .onError(() => {
        throw new HttpError(401, "Re-authenticate", { headers: { "WWW-Authenticate": "Bearer" } })
      })
      .get("/boom", () => {
        throw new Error("original")
      })
    const res = await app.request("/boom")
    expect(res.status).toBe(401)
    expect(res.headers.get("www-authenticate")).toBe("Bearer")
    expect(await res.json()).toEqual({
      error: { code: "unauthorized", message: "Re-authenticate" },
    })
  })

  test("non-Response handler return is still a unified 500", async () => {
    const app = createApp().get("/undef", () => undefined as unknown as Response)
    await withoutConsoleError(async () => {
      const res = await app.request("/undef")
      expect(res.status).toBe(500)
      expect(await res.json()).toMatchObject({
        error: {
          code: "internal_error",
          message: expect.stringContaining("must return a Response"),
        },
      })
    })
  })

  test("successful responses are not wrapped in the error envelope", async () => {
    const app = createApp()
      .get("/ok", () => Response.json({ ok: true }))
      .get("/created", () => new Response("created", { status: 201 }))
      .get("/empty", () => new Response(null, { status: 204 }))
    const ok = await app.request("/ok")
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true })
    const created = await app.request("/created")
    expect(created.status).toBe(201)
    expect(await created.text()).toBe("created")
    expect((await app.request("/empty")).status).toBe(204)
  })

  test("all status table defaults derive exact messages and codes", async () => {
    const expected: Array<[number, string, string]> = [
      [400, "Bad Request", "bad_request"],
      [401, "Unauthorized", "unauthorized"],
      [402, "Payment Required", "payment_required"],
      [403, "Forbidden", "forbidden"],
      [404, "Not Found", "not_found"],
      [405, "Method Not Allowed", "method_not_allowed"],
      [406, "Not Acceptable", "not_acceptable"],
      [407, "Proxy Authentication Required", "proxy_authentication_required"],
      [408, "Request Timeout", "request_timeout"],
      [409, "Conflict", "conflict"],
      [410, "Gone", "gone"],
      [411, "Length Required", "length_required"],
      [412, "Precondition Failed", "precondition_failed"],
      [413, "Payload Too Large", "payload_too_large"],
      [414, "URI Too Long", "uri_too_long"],
      [415, "Unsupported Media Type", "unsupported_media_type"],
      [416, "Range Not Satisfiable", "range_not_satisfiable"],
      [417, "Expectation Failed", "expectation_failed"],
      [418, "I'm a Teapot", "im_a_teapot"],
      [421, "Misdirected Request", "misdirected_request"],
      [422, "Unprocessable Content", "unprocessable_content"],
      [423, "Locked", "locked"],
      [424, "Failed Dependency", "failed_dependency"],
      [425, "Too Early", "too_early"],
      [426, "Upgrade Required", "upgrade_required"],
      [428, "Precondition Required", "precondition_required"],
      [429, "Too Many Requests", "too_many_requests"],
      [431, "Request Header Fields Too Large", "request_header_fields_too_large"],
      [451, "Unavailable For Legal Reasons", "unavailable_for_legal_reasons"],
      [499, "Client Closed Request", "client_closed_request"],
      [500, "Internal Server Error", "internal_error"],
      [501, "Not Implemented", "not_implemented"],
      [502, "Bad Gateway", "bad_gateway"],
      [503, "Service Unavailable", "service_unavailable"],
      [504, "Gateway Timeout", "gateway_timeout"],
      [505, "HTTP Version Not Supported", "http_version_not_supported"],
      [507, "Insufficient Storage", "insufficient_storage"],
      [508, "Loop Detected", "loop_detected"],
      [511, "Network Authentication Required", "network_authentication_required"],
    ]
    for (const [status, message, code] of expected) {
      const error = new HttpError(status)
      expect(error.message).toBe(message)
      expect(error.code).toBe(code)
      const res = errorResponse(status)
      expect(res.status).toBe(status)
      expect(await res.json()).toEqual({ error: { code, message } })
    }
    for (const status of [420, 430, 506, 599]) {
      const error = new HttpError(status)
      expect(error.message).toBe(`HTTP ${status}`)
      expect(error.code).toBe(`http_${status}`)
      expect(await errorResponse(status).json()).toEqual({
        error: { code: `http_${status}`, message: `HTTP ${status}` },
      })
    }
  })

  test("custom codes override defaults without polluting cached default envelopes", async () => {
    const custom = new HttpError(400, { code: "invalid_input" })
    expect(custom.message).toBe("Bad Request")
    expect(custom.code).toBe("invalid_input")

    const customCodeDefaultMessage = await errorResponse(400, "Bad Request", {
      code: "custom_bad_request",
    })
    expect(await customCodeDefaultMessage.json()).toEqual({
      error: { code: "custom_bad_request", message: "Bad Request" },
    })

    const customMessage = await errorResponse(404, "Missing record")
    expect(await customMessage.json()).toEqual({
      error: { code: "not_found", message: "Missing record" },
    })

    const cachedDefault = await errorResponse(400)
    expect(await cachedDefault.json()).toEqual({
      error: { code: "bad_request", message: "Bad Request" },
    })
    expect(() => errorResponse(400, "Bad Request", { code: "" })).toThrow(TypeError)
  })

  test("errorResponse helper builds the same envelope and validates status", async () => {
    const res = errorResponse(400, "Nope", {
      code: "custom_code",
      headers: { "x-helper": "1" },
      issues: [{ message: "bad" }],
    })
    expect(res.status).toBe(400)
    expect(res.headers.get("x-helper")).toBe("1")
    expect(await res.json()).toEqual({
      error: {
        code: "custom_code",
        message: "Nope",
        issues: [{ message: "bad" }],
      },
    })
    expect(() => errorResponse(200, "not an error")).toThrow(RangeError)
  })
})

describe("built-in middleware error envelopes", () => {
  test("auth 401/403 include envelope and preserve security headers", async () => {
    const auth = createApp()
      .use(authenticate(async () => null))
      .get("/", () => new Response("ok"))
    const unauth = await auth.request("/")
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get("www-authenticate")).toBe("Bearer")
    expect(unauth.headers.get("content-type")).toContain("application/json")
    expect(await unauth.json()).toEqual({
      error: { code: "unauthorized", message: "Unauthorized" },
    })

    const forbidden = createApp()
      .use(ipRestriction({ allowList: ["10.0.0.0/8"] }))
      .get("/", () => new Response("ok"))
    const denied = await forbidden.request("/")
    expect(denied.status).toBe(403)
    expect(await denied.json()).toEqual({
      error: { code: "forbidden", message: "Forbidden" },
    })
  })

  test("body 400/413/415 use the envelope", async () => {
    const app = createApp()
      .use(body({ limit: 8 }))
      .post("/", () => new Response("ok"))

    const invalid = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{:",
    })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({
      error: { code: "bad_request", message: "Invalid request body" },
    })

    const tooLarge = await app.request("/", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "0123456789",
    })
    expect(tooLarge.status).toBe(413)
    expect(tooLarge.headers.get("content-type")).toContain("application/json")
    expect(await tooLarge.json()).toEqual({
      error: { code: "payload_too_large", message: "Request body too large" },
    })

    const encoding = await app.request("/", {
      method: "POST",
      headers: { "content-type": "text/plain", "content-encoding": "zstd" },
      body: "x",
    })
    expect(encoding.status).toBe(415)
    expect(await encoding.json()).toEqual({
      error: {
        code: "unsupported_media_type",
        message: "Unsupported Content-Encoding",
      },
    })
  })

  test("csrf 403, rate-limit 429, and validate 400 use the envelope", async () => {
    const csrfRes = await createApp()
      .use(csrf())
      .post("/submit", () => new Response("ok"))
      .request("/submit", { method: "POST" })
    expect(csrfRes.status).toBe(403)
    expect(csrfRes.headers.get("content-type")).toContain("application/json")
    expect(await csrfRes.json()).toEqual({
      error: { code: "forbidden", message: "Forbidden" },
    })

    const limited = await createApp()
      .use(rateLimit({ limit: 0, windowMs: 60_000, store: memoryStore() }))
      .get("/", () => new Response("ok"))
      .request("/")
    expect(limited.status).toBe(429)
    expect(limited.headers.get("retry-after")).not.toBeNull()
    expect(limited.headers.get("x-ratelimit-limit")).toBe("0")
    expect(await limited.json()).toEqual({
      error: { code: "too_many_requests", message: "Too Many Requests" },
    })

    const schema: StandardSchemaV1 = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: () => ({ issues: [{ message: "bad name" }] }),
      },
    }
    const validation = await sendJson(
      createApp()
        .use(body())
        .post("/users", validate(schema), () => new Response("ok")),
      "/users",
      { name: 1 },
    )
    expect(validation.status).toBe(400)
    expect(validation.headers.get("content-type")).toContain("application/json")
    expect(await validation.json()).toEqual({
      error: {
        code: "validation_failed",
        message: "Validation failed",
        issues: [{ message: "bad name" }],
      },
    })
  })

  test("timeout 408, overload 503, and proxy 502 use the envelope", async () => {
    const timedOut = await createApp()
      .use(timeout(0))
      .get("/slow", () => new Promise<Response>(() => {}))
      .request("/slow")
    expect(timedOut.status).toBe(408)
    expect(await timedOut.json()).toEqual({
      error: { code: "request_timeout", message: "Request Timeout" },
    })

    const guard = createOverloadGuard({ maxConcurrent: 1, retryAfterSeconds: 4 })
    const gate = Promise.withResolvers<void>()
    const overloadedApp = createApp()
      .use(guard.middleware)
      .get("/slow", async () => {
        await gate.promise
        return new Response("ok")
      })
    const first = overloadedApp.request("/slow")
    while (guard.stats().active !== 1) await Bun.sleep(1)
    const shed = await overloadedApp.request("/slow")
    expect(shed.status).toBe(503)
    expect(shed.headers.get("retry-after")).toBe("4")
    expect(shed.headers.get("cache-control")).toBe("no-store")
    expect(await shed.json()).toEqual({
      error: { code: "service_unavailable", message: "Service Unavailable" },
    })
    gate.resolve()
    expect((await first).status).toBe(200)

    const upstream = await proxy(testContext(), "http://127.0.0.1:1/unreachable", {
      fetch: (() => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch,
    })
    expect(upstream.status).toBe(502)
    expect(await upstream.json()).toEqual({
      error: { code: "bad_gateway", message: "Bad Gateway" },
    })
  })

  test("health readiness keeps its documented status payload without leaking errors", async () => {
    const app = createApp()
    app.plugin(
      health({
        readiness: () => {
          throw new Error("db-secret")
        },
      }),
    )
    const res = await app.request("/health")
    expect(res.status).toBe(503)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({ status: "unavailable" })
  })
})
