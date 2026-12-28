import { describe, expect, test } from "bun:test"
import { createApp, type ApiKeyUser, type AuthState, type BasicAuthUser, type Middleware } from "../index.ts"
import { apiKey, basicAuth } from "./auth.ts"
import { timingSafeEqualString } from "./auth.ts"

function basic(credentials: string): string {
  return `Basic ${btoa(credentials)}`
}

function makeCtx(headers: Record<string, string> = {}, state: Record<string, any> = {}): any {
  return {
    req: new Request("http://localhost/test", { headers }),
    params: {},
    state,
  }
}

const ok = () => new Response("ok")

describe("basicAuth", () => {
  test("accepts valid static credentials and sets typed state", async () => {
    const mw = basicAuth({ username: "alice", password: "s3cret" })
    const ctx = makeCtx({ authorization: basic("alice:s3cret") })
    let nextCalls = 0
    const res = await mw(ctx, async (c: any) => {
      nextCalls++
      expect(c.state.user).toEqual({ username: "alice" })
      return Response.json(c.state.user)
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ username: "alice" })
    expect(nextCalls).toBe(1)
    expect(ctx.state.user).toEqual({ username: "alice" })
  })

  test("missing, malformed, and wrong credentials return 401 without calling the handler", async () => {
    const mw = basicAuth({ username: "alice", password: "s3cret" })
    const headers: Array<Record<string, string>> = [
      {},
      { authorization: "Basic" },
      { authorization: "Basic " },
      { authorization: "Bearer abc" },
      { authorization: "Basic !!!" },
      { authorization: `Basic ${btoa("alice")}` },
      { authorization: basic("alice:wrong") },
      { authorization: basic("bob:s3cret") },
      { authorization: basic("bob:wrong") },
      { authorization: `Basic ${btoa("alice:s3cret")}, Basic ${btoa("alice:s3cret")}` },
      { authorization: `Basic ${"A".repeat(9000)}` },
      // Invalid UTF-8 byte sequence in the credential.
      { authorization: "Basic /w==" },
    ]
    for (const header of headers) {
      const ctx = makeCtx(header)
      let nextCalls = 0
      const res = await mw(ctx, async () => {
        nextCalls++
        return ok()
      })
      expect(res.status).toBe(401)
      expect(res.headers.get("WWW-Authenticate")).toBe('Basic realm="Restricted"')
      expect(res.headers.get("Cache-Control")).toBe("no-store")
      expect(await res.json()).toEqual({
        error: { code: "unauthorized", message: "Unauthorized" },
      })
      expect(nextCalls).toBe(0)
      expect(ctx.state.user).toBeUndefined()
    }
  })

  test("scheme is case-insensitive, allows multiple spaces, and passwords may contain colons", async () => {
    let seen: string | undefined
    const mw = basicAuth((username, password) => {
      seen = `${username}|${password}`
      return { id: 1 }
    })
    const ctx = makeCtx({ authorization: `bAsIc    ${btoa("alice:a:b:c")}` })
    const res = await mw(ctx, ok)
    expect(res.status).toBe(200)
    expect(seen).toBe("alice|a:b:c")
    expect(ctx.state.user).toEqual({ id: 1 })
  })

  test("supports unpadded base64 and UTF-8 credentials", async () => {
    const encoded = btoa(String.fromCharCode(...new TextEncoder().encode("üser:päss")))
      .replace(/=+$/, "")
    const mw = basicAuth({ username: "üser", password: "päss" })
    const ctx = makeCtx({ authorization: `Basic ${encoded}` })
    const res = await mw(ctx, ok)
    expect(res.status).toBe(200)
    expect(ctx.state.user).toEqual({ username: "üser" })
  })

  test("supports async and sync verify callbacks and rejects null/undefined", async () => {
    const asyncVerify = basicAuth(async (username, password) => {
      if (username === "alice" && password === "s3cret") return { id: 7, username }
      return null
    })
    expect(
      (await asyncVerify(makeCtx({ authorization: basic("alice:s3cret") }), ok)).status,
    ).toBe(200)
    expect(
      (await asyncVerify(makeCtx({ authorization: basic("alice:nope") }), ok)).status,
    ).toBe(401)

    const undefinedVerify = basicAuth(() => undefined)
    expect(
      (await undefinedVerify(makeCtx({ authorization: basic("a:b") }), ok)).status,
    ).toBe(401)

    let calls = 0
    const malformed = basicAuth(() => {
      calls++
      return { id: 1 }
    })
    expect((await malformed(makeCtx({ authorization: "Basic !!!" }), ok)).status).toBe(401)
    expect(calls).toBe(0)
  })

  test("propagates throws/rejections from verify", async () => {
    const syncThrow = basicAuth(() => {
      throw new Error("boom")
    })
    await expect(
      syncThrow(makeCtx({ authorization: basic("a:b") }), ok),
    ).rejects.toThrow("boom")

    const asyncThrow = basicAuth(async () => {
      throw new Error("async boom")
    })
    await expect(
      asyncThrow(makeCtx({ authorization: basic("a:b") }), ok),
    ).rejects.toThrow("async boom")
  })

  test("custom realm is escaped and custom unauthorized is honored", async () => {
    const mw = basicAuth(
      { username: "a", password: "b" },
      { realm: 'My "quoted" \\ realm' },
    )
    const res = await mw(makeCtx(), ok)
    expect(res.headers.get("WWW-Authenticate")).toBe(
      'Basic realm="My \\"quoted\\" \\\\ realm"',
    )

    const custom = basicAuth(
      { username: "a", password: "b" },
      {
        unauthorized: async () =>
          new Response("nope", { status: 401, headers: { "x-custom": "1" } }),
      },
    )
    const customRes = await custom(makeCtx(), ok)
    expect(customRes.headers.get("x-custom")).toBe("1")
    expect(await customRes.text()).toBe("nope")
  })

  test("snapshots static credentials at construction", async () => {
    const credentials = { username: "alice", password: "s3cret" }
    const mw = basicAuth(credentials)
    credentials.username = "bob"
    credentials.password = "changed"
    expect(
      (await mw(makeCtx({ authorization: basic("alice:s3cret") }), ok)).status,
    ).toBe(200)
    expect(
      (await mw(makeCtx({ authorization: basic("bob:changed") }), ok)).status,
    ).toBe(401)
  })

  test("validates options and credentials at construction", () => {
    expect(() => basicAuth(null as any)).toThrow()
    expect(() => basicAuth({ username: "", password: "x" })).toThrow()
    expect(() => basicAuth({ username: "a", password: "" })).toThrow()
    expect(() => basicAuth({ username: 1 as any, password: "x" })).toThrow()
    expect(() => basicAuth("nope" as any)).toThrow()
    expect(() => basicAuth(() => null, { realm: "bad\r\nrealm" })).toThrow()
    expect(() => basicAuth(() => null, null as any)).toThrow()
  })

  test("protects scoped routes only and does not leak state to public routes", async () => {
    const app = createApp<{ user?: BasicAuthUser }>()
      .use("/api", basicAuth({ username: "alice", password: "s3cret" }))
      .get("/api/me", ({ state }) => Response.json({ user: state.user ?? null }))
      .get("/public", ({ state }) => Response.json({ user: state.user ?? null }))

    const publicRes = await app.request("/public")
    expect(publicRes.status).toBe(200)
    expect(await publicRes.json()).toEqual({ user: null })

    const unauthorized = await app.request("/api/me")
    expect(unauthorized.status).toBe(401)

    const okRes = await app.request("/api/me", {
      headers: { authorization: basic("alice:s3cret") },
    })
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ user: { username: "alice" } })
  })

  test("timingSafeEqualString compares equal/unequal/unicode inputs", () => {
    expect(timingSafeEqualString("abc", "abc")).toBe(true)
    expect(timingSafeEqualString("abc", "abd")).toBe(false)
    expect(timingSafeEqualString("abc", "abcd")).toBe(false)
    expect(timingSafeEqualString("", "")).toBe(true)
    expect(timingSafeEqualString("päss", "päss")).toBe(true)
    expect(timingSafeEqualString("päss", "pass")).toBe(false)
  })
})

describe("apiKey", () => {
  test("accepts configured keys via the default x-api-key header", async () => {
    const mw = apiKey({ key: ["key-one", "key-two"] })
    for (const key of ["key-one", "key-two"]) {
      const ctx = makeCtx({ "x-api-key": key })
      let nextCalls = 0
      const res = await mw(ctx, async (c: any) => {
        nextCalls++
        expect(c.state.user).toEqual({ apiKey: true })
        return ok()
      })
      expect(res.status).toBe(200)
      expect(nextCalls).toBe(1)
      expect(ctx.state.user).toEqual({ apiKey: true })
    }
  })

  test("missing, invalid, duplicate, and oversized keys return 401 without leaking", async () => {
    const mw = apiKey({ key: "secret-key", maxLength: 32 })
    const cases: Array<Record<string, string>> = [
      {},
      { "x-api-key": "" },
      { "x-api-key": "wrong" },
      { "x-api-key": "secret key" },
      { "x-api-key": "a".repeat(33) },
      { "x-api-key": "secret-key, other" },
      { authorization: "Bearer secret-key" },
    ]
    for (const headers of cases) {
      const ctx = makeCtx(headers)
      let nextCalls = 0
      const res = await mw(ctx, async () => {
        nextCalls++
        return ok()
      })
      expect(res.status).toBe(401)
      expect(res.headers.get("WWW-Authenticate")).toBeNull()
      expect(res.headers.get("Cache-Control")).toBe("no-store")
      const body = await res.text()
      expect(JSON.parse(body)).toEqual({
        error: { code: "unauthorized", message: "Unauthorized" },
      })
      expect(body).not.toContain("secret-key")
      expect(nextCalls).toBe(0)
      expect(ctx.state.user).toBeUndefined()
    }
  })

  test("duplicate request headers are rejected as ambiguous", async () => {
    const mw = apiKey({ key: "secret-key" })
    const req = new Request("http://localhost/test")
    req.headers.append("x-api-key", "secret-key")
    req.headers.append("x-api-key", "secret-key")
    const res = await mw({ req, params: {}, state: {} } as any, ok)
    expect(res.status).toBe(401)
  })

  test("supports custom header, query extraction, precedence, and duplicate query rejection", async () => {
    const customHeader = apiKey({ key: "k", header: "X-API-Token" })
    expect(
      (await customHeader(makeCtx({ "x-api-token": "k" }), ok)).status,
    ).toBe(200)

    const query = apiKey({ key: "k", header: false, query: "api_key" })
    expect(
      (await query(makeCtx(), ok)).status,
    ).toBe(401)
    const queryCtx = makeCtx()
    queryCtx.req = new Request("http://localhost/test?api_key=k")
    expect((await query(queryCtx, ok)).status).toBe(200)

    const dupCtx = makeCtx()
    dupCtx.req = new Request("http://localhost/test?api_key=k&api_key=k")
    expect((await query(dupCtx, ok)).status).toBe(401)

    const both = apiKey({ key: "k", query: "api_key" })
    const headerWins = makeCtx({ "x-api-key": "k" })
    headerWins.req = new Request("http://localhost/test?api_key=bad", {
      headers: { "x-api-key": "k" },
    })
    expect((await both(headerWins, ok)).status).toBe(200)
    const badHeader = makeCtx()
    badHeader.req = new Request("http://localhost/test?api_key=k", {
      headers: { "x-api-key": "bad" },
    })
    expect((await both(badHeader, ok)).status).toBe(401)

    const noHeaderQuery = makeCtx()
    noHeaderQuery.req = new Request("http://localhost/test?api_key=k")
    expect((await both(noHeaderQuery, ok)).status).toBe(200)

    const nullHeaderQuery = apiKey({ key: "k", header: null, query: "api_key" })
    const nullCtx = makeCtx()
    nullCtx.req = new Request("http://localhost/test?api_key=k")
    expect((await nullHeaderQuery(nullCtx, ok)).status).toBe(200)
  })

  test("handles malformed request URLs in query extraction", async () => {
    const query = apiKey({ key: "k", header: false, query: "api_key" })
    const fakeReq = {
      headers: new Headers(),
      url: "not a url",
    } as unknown as Request
    const res = await query({ req: fakeReq, params: {}, state: {} } as any, ok)
    expect(res.status).toBe(401)
  })

  test("supports custom extract and verify callbacks", async () => {
    const extract = apiKey({
      key: "k",
      extract: (req) => req.headers.get("x-custom"),
    })
    expect((await extract(makeCtx({ "x-custom": "k" }), ok)).status).toBe(200)
    expect((await extract(makeCtx({ "x-custom": "" }), ok)).status).toBe(401)

    const nonString = apiKey({
      key: "k",
      extract: () => 123 as any,
    })
    expect((await nonString(makeCtx(), ok)).status).toBe(401)

    const verify = apiKey<{ id: string }>({
      verify: async (key, req) => {
        if (key === "good" && req.url.endsWith("/test")) return { id: "u1" }
        return null
      },
    })
    const ctx = makeCtx({ "x-api-key": "good" })
    const res = await verify(ctx, async (c: any) => Response.json(c.state.user))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: "u1" })
    expect((await verify(makeCtx({ "x-api-key": "bad" }), ok)).status).toBe(401)

    const syncSuccess = apiKey<{ id: number }>({ verify: () => ({ id: 9 }) })
    const syncCtx = makeCtx({ "x-api-key": "x" })
    const syncRes = await syncSuccess(syncCtx, async (c: any) => Response.json(c.state.user))
    expect(await syncRes.json()).toEqual({ id: 9 })

    const syncUndefined = apiKey({ verify: () => undefined })
    expect((await syncUndefined(makeCtx({ "x-api-key": "x" }), ok)).status).toBe(401)

    let calls = 0
    const missing = apiKey({
      verify: () => {
        calls++
        return { id: 1 }
      },
    })
    expect((await missing(makeCtx(), ok)).status).toBe(401)
    expect(calls).toBe(0)
  })

  test("propagates throws/rejections from verify and extract", async () => {
    const syncThrow = apiKey({
      verify: () => {
        throw new Error("verify boom")
      },
    })
    await expect(
      syncThrow(makeCtx({ "x-api-key": "k" }), ok),
    ).rejects.toThrow("verify boom")

    const asyncThrow = apiKey({
      verify: async () => {
        throw new Error("async boom")
      },
    })
    await expect(
      asyncThrow(makeCtx({ "x-api-key": "k" }), ok),
    ).rejects.toThrow("async boom")

    const extractThrow = apiKey({
      key: "k",
      extract: () => {
        throw new Error("extract boom")
      },
    })
    await expect(extractThrow(makeCtx(), ok)).rejects.toThrow("extract boom")
  })

  test("custom unauthorized response is honored", async () => {
    const mw = apiKey({
      key: "k",
      unauthorized: async () =>
        new Response("custom", { status: 401, headers: { "x-test": "yes" } }),
    })
    const res = await mw(makeCtx(), ok)
    expect(res.status).toBe(401)
    expect(res.headers.get("x-test")).toBe("yes")
    expect(await res.text()).toBe("custom")
  })

  test("snapshots options, extractor, and key lists at construction", async () => {
    const keys = ["key-one"]
    const options = {
      key: keys as string[] | undefined,
      verify: undefined as undefined | ((key: string) => { id: number } | null),
      header: "x-api-key",
    }
    const keyMw = apiKey(options as any)
    keys.push("key-two")
    options.header = "x-other"
    expect((await keyMw(makeCtx({ "x-api-key": "key-one" }), ok)).status).toBe(200)
    expect((await keyMw(makeCtx({ "x-api-key": "key-two" }), ok)).status).toBe(401)
    expect((await keyMw(makeCtx({ "x-other": "key-one" }), ok)).status).toBe(401)

    const verifyOptions = {
      verify: (key: string) => (key === "one" ? { id: 1 } : null),
    }
    const verifyMw = apiKey<{ id: number }>(verifyOptions as any)
    verifyOptions.verify = () => ({ id: 2 })
    const ctx = makeCtx({ "x-api-key": "one" })
    const res = await verifyMw(ctx, async (c: any) => Response.json(c.state.user))
    expect(await res.json()).toEqual({ id: 1 })
  })

  test("validates options at construction", () => {
    expect(() => apiKey(null as any)).toThrow()
    expect(() => apiKey({} as any)).toThrow()
    expect(() => apiKey({ key: "k", verify: () => null } as any)).toThrow()
    expect(() => apiKey({ verify: "nope" as any })).toThrow()
    expect(() => apiKey({ key: "" })).toThrow()
    expect(() => apiKey({ key: [] })).toThrow()
    expect(() => apiKey({ key: ["ok", ""] })).toThrow()
    expect(() => apiKey({ key: 123 as any })).toThrow()
    expect(() => apiKey({ key: "k", header: "bad header" })).toThrow()
    expect(() => apiKey({ key: "k", header: false, query: "" })).toThrow()
    expect(() => apiKey({ key: "k", header: false })).toThrow()
    expect(() => apiKey({ key: "k", extract: "nope" as any })).toThrow()
    expect(() => apiKey({ key: "k", maxLength: 0 })).toThrow()
    expect(() => apiKey({ key: "k", maxLength: 1.5 })).toThrow()
  })

  test("typed state widening works and scoped protection does not leak", async () => {
    const app = createApp<{ count: number; user?: ApiKeyUser }>({ count: 1 })
      .use("/api", apiKey({ key: "k" }))
      .get("/api/me", ({ state }) => {
        const user: ApiKeyUser | undefined = state.user
        return Response.json({ count: state.count, user })
      })
      .get("/public", ({ state }) => Response.json({ user: state.user ?? null }))

    const publicRes = await app.request("/public")
    expect(await publicRes.json()).toEqual({ user: null })

    const bad = await app.request("/api/me", { headers: { "x-api-key": "nope" } })
    expect(bad.status).toBe(401)

    const good = await app.request("/api/me", { headers: { "x-api-key": "k" } })
    expect(good.status).toBe(200)
    expect(await good.json()).toEqual({ count: 1, user: { apiKey: true } })

    const typed: Middleware<AuthState<{ id: string }>> = apiKey({
      verify: () => ({ id: "x" }),
    })
    expect(typeof typed).toBe("function")
  })
})
