// Oracle tests for middleware/cors.ts, generated with ds4
// (deepseek-v4p1-flash-1214-ultrafast) in two waves, verified by
// execution against the implementation, then pruned for
// duplicates/low value. See ../RESULT.md if present.
import { describe, expect, test } from "bun:test"
import { cors } from "../index.ts"

// ---- oracle wave gen1 ----
{

type CtxOptions = {
  method?: string
  origin?: string
  acrm?: string
  acrh?: string
}

function makeCtx(options: CtxOptions = {}) {
  const headers = new Headers()
  if (options.origin !== undefined) headers.set("origin", options.origin)
  if (options.acrm !== undefined) {
    headers.set("access-control-request-method", options.acrm)
  }
  if (options.acrh !== undefined) {
    headers.set("access-control-request-headers", options.acrh)
  }
  return {
    req: { method: options.method ?? "GET", headers },
    params: {},
    state: {},
  } as any
}

async function invoke(
  mw: ReturnType<typeof cors>,
  ctx: any,
  nextResponse: Response = new Response("ok"),
) {
  let nextCalls = 0
  const next = () => {
    nextCalls += 1
    return nextResponse
  }
  const res = await mw(ctx, next as any)
  return { res: res as Response, nextCalls }
}

describe("cors boundaries and spec compliance", () => {
  test("throws TypeError when maxAge is negative", () => {
    expect(() => cors({ maxAge: -1 })).toThrow(TypeError)
  })

  test("throws TypeError when maxAge is non-finite", () => {
    for (const value of [NaN, Infinity, -Infinity]) {
      expect(() => cors({ maxAge: value })).toThrow(TypeError)
    }
  })


  test("throws TypeError when credentials true with default wildcard origin", () => {
    expect(() => cors({ credentials: true })).toThrow(TypeError)
  })

  test("throws TypeError when credentials true with explicit '*' origin", () => {
    expect(() => cors({ credentials: true, origin: "*" })).toThrow(TypeError)
  })

  test("throws TypeError when credentials true with array containing '*'", () => {
    expect(() =>
      cors({ credentials: true, origin: ["https://ok.example", "*"] }),
    ).toThrow(TypeError)
  })

  test("wildcard origin denies request Origin containing comma", async () => {
    const mw = cors()
    const ctx = makeCtx({
      origin: "https://a.example, https://b.example",
    })
    const { res } = await invoke(mw, ctx)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
    expect(res.headers.get("vary")).toBeNull()
  })


  test("wildcard origin adds no Vary header on normal response", async () => {
    const mw = cors()
    const ctx = makeCtx({ origin: "https://a.example" })
    const { res } = await invoke(mw, ctx)
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(res.headers.get("vary")).toBeNull()
  })

  test("wildcard preflight has default methods and only request-headers Vary", async () => {
    const mw = cors()
    const ctx = makeCtx({
      method: "OPTIONS",
      origin: "https://a.example",
      acrm: "POST",
    })
    const { res, nextCalls } = await invoke(mw, ctx)
    expect(nextCalls).toBe(0)
    expect(res.status).toBe(204)
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(res.headers.get("access-control-allow-methods")).toBe(
      "GET,HEAD,PUT,PATCH,POST,DELETE",
    )
    expect(res.headers.get("access-control-allow-headers")).toBeNull()
    expect(res.headers.get("vary")).toBe("Access-Control-Request-Headers")
  })



  test("anchored regex rejects suffix domain", async () => {
    const mw = cors({ origin: /^https:\/\/ok\.example$/ })
    const ctx = makeCtx({ origin: "https://ok.example.evil.test" })
    const { res } = await invoke(mw, ctx)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
  })

  test("regex with g and y flags does not alternate across requests", async () => {
    const mw = cors({ origin: /^https:\/\/ok\.example$/gy })
    const first = await invoke(
      mw,
      makeCtx({ origin: "https://ok.example" }),
    )
    const second = await invoke(
      mw,
      makeCtx({ origin: "https://ok.example" }),
    )
    expect(first.res.headers.get("access-control-allow-origin")).toBe(
      "https://ok.example",
    )
    expect(second.res.headers.get("access-control-allow-origin")).toBe(
      "https://ok.example",
    )
  })


  test("array wildcard returns '*' and adds Vary Origin", async () => {
    const mw = cors({ origin: ["*"] })
    const ctx = makeCtx({ origin: "https://any.example" })
    const { res } = await invoke(mw, ctx)
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(res.headers.get("vary")).toBe("Origin")
  })

  test("allowlist without Origin header denies and varies on Origin", async () => {
    const mw = cors({ origin: "https://ok.example" })
    const ctx = makeCtx()
    const { res } = await invoke(mw, ctx)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
    expect(res.headers.get("vary")).toBe("Origin")
  })

  test("origin true reflects opaque null when credentials are off", async () => {
    const mw = cors({ origin: true })
    const ctx = makeCtx({ origin: "null" })
    const { res } = await invoke(mw, ctx)
    expect(res.headers.get("access-control-allow-origin")).toBe("null")
  })

  test("origin true denies opaque null when credentials are on", async () => {
    const mw = cors({ origin: true, credentials: true })
    const ctx = makeCtx({ origin: "null" })
    const { res } = await invoke(mw, ctx)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
    expect(res.headers.get("access-control-allow-credentials")).toBeNull()
    expect(res.headers.get("vary")).toBe("Origin")
  })

  test("credentials false deletes handler-set credentials header", async () => {
    const mw = cors()
    const response = new Response("ok", {
      headers: { "access-control-allow-credentials": "true" },
    })
    const ctx = makeCtx({ origin: "https://a.example" })
    const { res } = await invoke(mw, ctx, response)
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(res.headers.get("access-control-allow-credentials")).toBeNull()
  })



  test("origin function receives undefined when no Origin header", async () => {
    let seen: string | undefined = "sentinel"
    const mw = cors({
      origin: (origin) => {
        seen = origin
        return "*"
      },
    })
    const ctx = makeCtx()
    const { res } = await invoke(mw, ctx)
    expect(seen).toBeUndefined()
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(res.headers.get("vary")).toBe("Origin")
  })

  test("origin function returning '*' is denied with credentials", async () => {
    const mw = cors({
      credentials: true,
      origin: () => "*",
    })
    const ctx = makeCtx({ origin: "https://a.example" })
    const { res } = await invoke(mw, ctx)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
    expect(res.headers.get("access-control-allow-credentials")).toBeNull()
    expect(res.headers.get("vary")).toBe("Origin")
  })


  test("OPTIONS with request-method but no Origin reaches handler", async () => {
    const mw = cors()
    const ctx = makeCtx({ method: "OPTIONS", acrm: "POST" })
    const { res, nextCalls } = await invoke(mw, ctx)
    expect(nextCalls).toBe(1)
    expect(res.status).toBe(200)
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
  })

  test("OPTIONS with Origin but no request-method reaches handler", async () => {
    const mw = cors()
    const ctx = makeCtx({
      method: "OPTIONS",
      origin: "https://a.example",
    })
    const { res, nextCalls } = await invoke(mw, ctx)
    expect(nextCalls).toBe(1)
    expect(res.status).toBe(200)
  })

  test("preflight with empty allowedHeaders omits Allow-Headers and Vary", async () => {
    const mw = cors({ allowedHeaders: [] })
    const ctx = makeCtx({
      method: "OPTIONS",
      origin: "https://a.example",
      acrm: "POST",
      acrh: "x-foo",
    })
    const { res } = await invoke(mw, ctx)
    expect(res.status).toBe(204)
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(res.headers.get("access-control-allow-headers")).toBeNull()
    expect(res.headers.get("vary")).toBeNull()
  })

  test("preflight maxAge 1.9 floors to 1", async () => {
    const mw = cors({ maxAge: 1.9 })
    const ctx = makeCtx({
      method: "OPTIONS",
      origin: "https://a.example",
      acrm: "GET",
    })
    const { res } = await invoke(mw, ctx)
    expect(res.headers.get("access-control-max-age")).toBe("1")
  })


  test("preflight with credentials sets Allow-Credentials for allowed origin", async () => {
    const mw = cors({
      credentials: true,
      origin: "https://ok.example",
    })
    const ctx = makeCtx({
      method: "OPTIONS",
      origin: "https://ok.example",
      acrm: "POST",
    })
    const { res } = await invoke(mw, ctx)
    expect(res.status).toBe(204)
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://ok.example",
    )
    expect(res.headers.get("access-control-allow-credentials")).toBe("true")
  })

  test("dynamic origin appends to existing Vary preserving value", async () => {
    const mw = cors({ origin: "https://ok.example" })
    const response = new Response("ok", {
      headers: { vary: "Accept-Encoding" },
    })
    const ctx = makeCtx({ origin: "https://ok.example" })
    const { res } = await invoke(mw, ctx, response)
    expect(res.headers.get("vary")).toBe("Accept-Encoding, Origin")
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://ok.example",
    )
  })

  test("Vary dedupes case-insensitively", async () => {
    const mw = cors({ origin: "https://ok.example" })
    const response = new Response("ok", {
      headers: { vary: "accept-encoding, ORIGIN" },
    })
    const ctx = makeCtx({ origin: "https://ok.example" })
    const { res } = await invoke(mw, ctx, response)
    expect(res.headers.get("vary")).toBe("accept-encoding, ORIGIN")
  })
})

}

// ---- oracle wave gen2 ----
{

function makeCtx(
  method = "GET",
  headers: Headers | Record<string, string> = {},
): any {
  return {
    req: {
      method,
      headers: headers instanceof Headers ? headers : new Headers(headers),
    },
    params: {},
    state: {},
  }
}

async function run(
  mw: any,
  ctx: any,
  response: Response | (() => Response) = new Response("ok"),
) {
  let called = 0
  const next = () => {
    called++
    return typeof response === "function" ? response() : response
  }
  const res = await mw(ctx, next)
  return { res, called }
}

describe("cors adversarial and failure paths", () => {








  test("origin function returning null strips downstream CORS headers", async () => {
    const mw = cors({ origin: () => null, credentials: true })
    const downstream = new Response("ok", {
      headers: {
        "access-control-allow-origin": "https://evil.example",
        "access-control-allow-credentials": "true",
        "access-control-expose-headers": "x-secret",
      },
    })
    const { res } = await run(
      mw,
      makeCtx("GET", { origin: "https://app.example" }),
      downstream,
    )
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
    expect(res.headers.get("access-control-allow-credentials")).toBeNull()
    expect(res.headers.get("access-control-expose-headers")).toBeNull()
  })


  test("origin function throwing rejects the normal request promise", async () => {
    const mw = cors({
      origin: () => {
        throw new Error("boom")
      },
    })
    const ctx = makeCtx("GET", { origin: "https://app.example" })
    await expect(
      mw(ctx, () => new Response()) as Promise<Response>,
    ).rejects.toThrow("boom")
  })

  test("origin callback is not invoked for hostile whitespace origin", async () => {
    let calls = 0
    const mw = cors({
      origin: () => {
        calls++
        return "https://ok.example"
      },
    })
    const { res } = await run(
      mw,
      makeCtx("GET", { origin: "https://ok.example https://evil.example" }),
    )
    expect(calls).toBe(0)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
  })

  test("duplicate Origin headers joined by Headers are denied and stripped downstream", async () => {
    const headers = new Headers()
    headers.append("origin", "https://a.example")
    headers.append("origin", "https://b.example")
    const mw = cors({ origin: true })
    const downstream = new Response("ok", {
      headers: { "access-control-allow-origin": "https://evil.example" },
    })
    const { res } = await run(mw, makeCtx("GET", headers), downstream)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
  })



  test("string allowlist does not treat * as a wildcard", async () => {
    const mw = cors({ origin: "https://*.example.com" })
    const { res } = await run(
      mw,
      makeCtx("GET", { origin: "https://a.example.com" }),
    )
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
  })



  test("origin * does not add Vary Origin and preserves existing Vary", async () => {
    const mw = cors()
    const downstream = new Response("ok", {
      headers: { vary: "Accept-Encoding" },
    })
    const { res } = await run(
      mw,
      makeCtx("GET", { origin: "https://app.example" }),
      downstream,
    )
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(res.headers.get("vary")).toBe("Accept-Encoding")
  })



  test("dynamic origin respects existing Vary * without adding Origin", async () => {
    const mw = cors({ origin: true })
    const downstream = new Response("ok", {
      headers: { vary: "*" },
    })
    const { res } = await run(
      mw,
      makeCtx("GET", { origin: "https://app.example" }),
      downstream,
    )
    expect(res.headers.get("vary")).toBe("*")
  })

  test("allowed origin overwrites downstream ACAO and removes downstream credentials", async () => {
    const mw = cors({ origin: "https://ok.example" })
    const downstream = new Response("ok", {
      headers: {
        "access-control-allow-origin": "https://evil.example",
        "access-control-allow-credentials": "true",
      },
    })
    const { res } = await run(
      mw,
      makeCtx("GET", { origin: "https://ok.example" }),
      downstream,
    )
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://ok.example",
    )
    expect(res.headers.get("access-control-allow-credentials")).toBeNull()
  })

  test("allowed origin with no exposedHeaders leaves downstream Expose-Headers intact", async () => {
    const mw = cors()
    const downstream = new Response("ok", {
      headers: { "access-control-expose-headers": "x-secret" },
    })
    const { res } = await run(mw, makeCtx("GET"), downstream)
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(res.headers.get("access-control-expose-headers")).toBe("x-secret")
  })

  test("denied allowlist origin strips downstream ACAO, credentials, and expose headers", async () => {
    const mw = cors({ origin: "https://ok.example" })
    const downstream = new Response("ok", {
      headers: {
        "access-control-allow-origin": "https://ok.example",
        "access-control-allow-credentials": "true",
        "access-control-expose-headers": "x-secret",
      },
    })
    const { res } = await run(
      mw,
      makeCtx("GET", { origin: "https://evil.example" }),
      downstream,
    )
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
    expect(res.headers.get("access-control-allow-credentials")).toBeNull()
    expect(res.headers.get("access-control-expose-headers")).toBeNull()
  })

  test("denied preflight returns 204 without allow headers and varies on both Origin and request headers", async () => {
    const mw = cors({ origin: "https://ok.example", maxAge: 600 })
    const ctx = makeCtx("OPTIONS", {
      origin: "https://evil.example",
      "access-control-request-method": "POST",
    })
    const { res, called } = await run(mw, ctx)
    expect(called).toBe(0)
    expect(res.status).toBe(204)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
    expect(res.headers.get("access-control-allow-methods")).toBeNull()
    expect(res.headers.get("access-control-allow-headers")).toBeNull()
    expect(res.headers.get("access-control-max-age")).toBeNull()
    const vary = res.headers
      .get("vary")
      ?.split(",")
      .map((part: string) => part.trim().toLowerCase())
    expect(vary).toContain("origin")
    expect(vary).toContain("access-control-request-headers")
  })



  test("preflight reflects request headers and adds Vary ACRH even when none requested", async () => {
    const mw = cors()
    const ctx = makeCtx("OPTIONS", {
      origin: "https://app.example",
      "access-control-request-method": "POST",
    })
    const { res } = await run(mw, ctx)
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(res.headers.get("access-control-allow-methods")).toContain("POST")
    expect(res.headers.get("access-control-allow-headers")).toBeNull()
    expect(res.headers.get("vary")).toBe("Access-Control-Request-Headers")
  })



  test("preflight maxAge 0 is emitted", async () => {
    const mw = cors({ maxAge: 0 })
    const ctx = makeCtx("OPTIONS", {
      origin: "https://app.example",
      "access-control-request-method": "GET",
    })
    const { res } = await run(mw, ctx)
    expect(res.headers.get("access-control-max-age")).toBe("0")
  })


  test("next rejection propagates through the middleware", async () => {
    const mw = cors({ origin: true })
    const ctx = makeCtx("GET", { origin: "https://app.example" })
    await expect(
      mw(ctx, () => Promise.reject(new Error("downstream"))) as Promise<Response>,
    ).rejects.toThrow("downstream")
  })

})

}
