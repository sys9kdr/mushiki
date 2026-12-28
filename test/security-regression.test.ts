/**
 * Focused regression tests for the wave 8 security/correctness boundaries.
 *
 * These complement the broader middleware suites by pinning the exact
 * guards removed by the security mutation anchors in scripts/mutation.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createApp, type CacheEntry, type CacheStore, type LogEntry, type SessionStore, type StandardSchemaV1 } from "../index.ts"
import { body } from "../middleware/body.ts"
import { cache, memoryCacheStore } from "../middleware/cache.ts"
import { csrf, csrfToken } from "../middleware/csrf.ts"
import { etag } from "../middleware/etag.ts"
import { file } from "../middleware/file.ts"
import { logger } from "../middleware/logger.ts"
import { mcpEndpoint } from "../middleware/mcp-endpoint.ts"
import { observe } from "../middleware/observe.ts"
import { proxy } from "../middleware/proxy.ts"
import { stream, textStream } from "../middleware/response.ts"
import { memorySessionStore, session } from "../middleware/session.ts"
import { serveStatic } from "../middleware/static.ts"
import { validate } from "../middleware/validate.ts"
import {
  canonicalRoot,
  isInsideRoot,
  realpathFile,
  sameStatIdentity,
  verifyDirIdentities,
  captureDirIdentities,
} from "../middleware/file-shared.ts"
import { assertResponse, isWebSocketUpgrade } from "../middleware/core.ts"
import { parseMultipart } from "../middleware/multipart.ts"
import { runMiddleware, tempPath } from "./helpers.ts"

const ENCODER = new TextEncoder()
const SECRET = "security-regression-secret-with-enough-entropy-0123456789"

const base = tempPath("mushiki-security-regression")
const root = `${base}/root`
const siblingRoot = `${base}/root-evil`
const outside = `${base}/outside`
const rootLink = `${base}/root-link`

beforeAll(async () => {
  Bun.spawnSync(["mkdir", "-p", `${root}/sub`, `${root}/sub2`, siblingRoot, outside])
  await Bun.write(`${root}/hello.txt`, "inside-data")
  await Bun.write(`${root}/sub/target-a.txt`, "aaaa")
  await Bun.write(`${root}/sub/target-b.txt`, "bbbb")
  Bun.spawnSync(["touch", "-r", `${root}/sub/target-a.txt`, `${root}/sub/target-b.txt`])
  await Bun.write(`${siblingRoot}/secret.txt`, "sibling-secret")
  await Bun.write(`${outside}/secret.txt`, "outside-secret")
  Bun.spawnSync(["ln", "-s", `${siblingRoot}/secret.txt`, `${root}/escape.txt`])
  Bun.spawnSync(["ln", "-s", `${outside}/secret.txt`, `${root}/escape-outside.txt`])
  Bun.spawnSync(["ln", "-s", outside, `${root}/escape-dir`])
  Bun.spawnSync(["ln", "-s", root, rootLink])
})

afterAll(() => {
  Bun.spawnSync(["rm", "-rf", base])
})

describe("security regression: static and file containment", () => {
  test("containment helpers reject sibling prefixes and identity changes", () => {
    expect(isInsideRoot("/base/root", "/base/root")).toBe(true)
    expect(isInsideRoot("/base/root/file.txt", "/base/root")).toBe(true)
    expect(isInsideRoot("/base/root-evil/file.txt", "/base/root")).toBe(false)
    expect(isInsideRoot("/base/roo/file.txt", "/base/root")).toBe(false)
    expect(isInsideRoot("/anything", "/")).toBe(true)
    expect(isInsideRoot("relative", "/")).toBe(false)

    expect(realpathFile(`${root}/hello.txt`)).toBe(`${canonicalRoot(root)}/hello.txt`)
    expect(realpathFile("bad\0path")).toBeNull()

    const identity = { dev: 1, ino: 2, ctimeMs: 3, size: 4, mtimeMs: 5 }
    expect(sameStatIdentity(identity, { ...identity })).toBe(true)
    for (const key of ["dev", "ino", "ctimeMs", "size", "mtimeMs"] as const) {
      expect(sameStatIdentity(identity, { ...identity, [key]: identity[key] + 1 })).toBe(false)
    }
  })

  test("serveStatic and file reject root-sibling and outside symlink escapes", async () => {
    const staticApp = createApp()
      .use(serveStatic({ root, prefix: "/static" }))
      .get("/static/*", () => new Response("fallback"))
    for (const path of [
      "/static/escape.txt",
      "/static/escape-outside.txt",
      "/static/escape-dir/secret.txt",
      "/static/../root-evil/secret.txt",
      "/static/%2e%2e/root-evil/secret.txt",
    ]) {
      const res = await staticApp.request(path)
      expect([400, 403, 404]).toContain(res.status)
      const text = await res.text()
      expect(text).not.toContain("sibling-secret")
      expect(text).not.toContain("outside-secret")
    }

    for (const input of ["escape.txt", "escape-outside.txt", "escape-dir/secret.txt"]) {
      const fileApp = createApp().all("/f", file(input, { root }))
      const res = await fileApp.request("/f")
      expect(res.status).toBe(404)
      const text = await res.text()
      expect(text).not.toContain("sibling-secret")
      expect(text).not.toContain("outside-secret")
    }
  })

  test("a root passed as a symlink is canonicalized before containment", async () => {
    const staticApp = createApp().use(serveStatic({ root: rootLink, prefix: "/static" }))
    const staticRes = await staticApp.request("/static/hello.txt")
    expect(staticRes.status).toBe(200)
    expect(await staticRes.text()).toBe("inside-data")

    const fileApp = createApp().all("/f", file("hello.txt", { root: rootLink }))
    const fileRes = await fileApp.request("/f")
    expect(fileRes.status).toBe(200)
    expect(await fileRes.text()).toBe("inside-data")
  })

  test("warm cache detects symlink retarget and regular-file replacement", async () => {
    // The symlink lives in sub2 while the canonical target lives in sub, so
    // ancestor directory identities do not change when the symlink retargets.
    Bun.spawnSync(["ln", "-s", "../sub/target-a.txt", `${root}/sub2/link.txt`])
    const staticLinkApp = createApp().use(serveStatic({ root, prefix: "/static" }))
    expect(await (await staticLinkApp.request("/static/sub2/link.txt")).text()).toBe("aaaa")
    expect(await (await staticLinkApp.request("/static/sub2/link.txt")).text()).toBe("aaaa")
    Bun.spawnSync(["ln", "-sf", "../sub/target-b.txt", `${root}/sub2/link.txt`])
    expect(await (await staticLinkApp.request("/static/sub2/link.txt")).text()).toBe("bbbb")

    const fileLinkApp = createApp().all("/f", file("sub2/link.txt", { root }))
    Bun.spawnSync(["ln", "-sf", "../sub/target-a.txt", `${root}/sub2/link.txt`])
    expect(await (await fileLinkApp.request("/f")).text()).toBe("aaaa")
    expect(await (await fileLinkApp.request("/f")).text()).toBe("aaaa")
    Bun.spawnSync(["ln", "-sf", "../sub/target-b.txt", `${root}/sub2/link.txt`])
    expect(await (await fileLinkApp.request("/f")).text()).toBe("bbbb")

    const insidePath = `${root}/swap-regular.txt`
    const outsidePath = `${outside}/swap-regular.txt`
    await Bun.write(insidePath, "inside-data")
    await Bun.write(outsidePath, "escape-data")
    Bun.spawnSync(["touch", "-r", insidePath, outsidePath])
    const staticSwapApp = createApp().use(serveStatic({ root, prefix: "/static" }))
    expect(await (await staticSwapApp.request("/static/swap-regular.txt")).text()).toBe(
      "inside-data",
    )
    expect(await (await staticSwapApp.request("/static/swap-regular.txt")).text()).toBe(
      "inside-data",
    )
    Bun.spawnSync(["rm", insidePath])
    Bun.spawnSync(["ln", "-s", outsidePath, insidePath])
    const escaped = await staticSwapApp.request("/static/swap-regular.txt")
    expect([403, 404]).toContain(escaped.status)
    expect(await escaped.text()).not.toContain("escape-data")

    const fileInside = `${root}/file-swap-regular.txt`
    const fileOutside = `${outside}/file-swap-regular.txt`
    await Bun.write(fileInside, "inside-data")
    await Bun.write(fileOutside, "escape-data")
    Bun.spawnSync(["touch", "-r", fileInside, fileOutside])
    const fileSwapApp = createApp().all("/f", file("file-swap-regular.txt", { root }))
    expect(await (await fileSwapApp.request("/f")).text()).toBe("inside-data")
    Bun.spawnSync(["rm", fileInside])
    Bun.spawnSync(["ln", "-s", fileOutside, fileInside])
    const fileEscaped = await fileSwapApp.request("/f")
    expect(fileEscaped.status).toBe(404)
    expect(await fileEscaped.text()).not.toContain("escape-data")
  })

  test("warm cache detects ancestor directory swaps for static and file", async () => {
    const staticDir = `${root}/anc-static`
    const staticOutside = `${outside}/anc-static-out`
    Bun.spawnSync(["mkdir", "-p", staticDir, staticOutside])
    await Bun.write(`${staticDir}/target.txt`, "anc-inside")
    await Bun.write(`${staticOutside}/target.txt`, "anc-escape")
    Bun.spawnSync(["touch", "-r", `${staticDir}/target.txt`, `${staticOutside}/target.txt`])
    const staticApp = createApp().use(serveStatic({ root, prefix: "/static" }))
    expect(await (await staticApp.request("/static/anc-static/target.txt")).text()).toBe(
      "anc-inside",
    )
    expect(await (await staticApp.request("/static/anc-static/target.txt")).text()).toBe(
      "anc-inside",
    )
    Bun.spawnSync(["mv", staticDir, `${outside}/anc-static-moved`])
    Bun.spawnSync(["ln", "-s", `${outside}/anc-static-moved`, staticDir])
    const staticEscaped = await staticApp.request("/static/anc-static/target.txt")
    expect([403, 404]).toContain(staticEscaped.status)
    expect(await staticEscaped.text()).not.toContain("anc-escape")

    const fileDir = `${root}/anc-file`
    const fileOutside = `${outside}/anc-file-out`
    Bun.spawnSync(["mkdir", "-p", fileDir, fileOutside])
    await Bun.write(`${fileDir}/target.txt`, "file-inside")
    await Bun.write(`${fileOutside}/target.txt`, "file-escape")
    Bun.spawnSync(["touch", "-r", `${fileDir}/target.txt`, `${fileOutside}/target.txt`])
    const fileApp = createApp().all("/f", file("anc-file/target.txt", { root }))
    expect(await (await fileApp.request("/f")).text()).toBe("file-inside")
    expect(await (await fileApp.request("/f")).text()).toBe("file-inside")
    Bun.spawnSync(["mv", fileDir, `${outside}/anc-file-moved`])
    Bun.spawnSync(["ln", "-s", `${outside}/anc-file-moved`, fileDir])
    const fileEscaped = await fileApp.request("/f")
    expect(fileEscaped.status).toBe(404)
    expect(await fileEscaped.text()).not.toContain("file-escape")

    const dirs = await captureDirIdentities(root, `${root}/hello.txt`)
    expect(dirs).not.toBeNull()
    expect(await verifyDirIdentities(dirs!)).toBe(true)
  })
})

describe("security regression: MCP endpoint boundaries", () => {
  const passSchema: StandardSchemaV1<unknown, unknown> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value) => ({ value }),
    },
  }
  const objectSchema = (properties: Record<string, unknown>) => ({
    type: "object",
    properties,
  })

  function rpc(
    app: ReturnType<typeof createApp>,
    method: string,
    params?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const message: Record<string, unknown> = { jsonrpc: "2.0", id: 1, method }
    if (params !== undefined) message.params = params
    return app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(message),
    })
  }

  async function rpcJson(response: Response): Promise<any> {
    return response.json() as Promise<any>
  }

  test("path and wildcard params reject empty, dot, traversal, and encoded segments", async () => {
    const hits: string[] = []
    const app = createApp()
      .describe("/users/:id", { operationId: "getUser" })
      .get("/users/:id", (ctx) => {
        hits.push(`user:${ctx.params.id}`)
        return Response.json({ id: ctx.params.id, path: new URL(ctx.req.url).pathname })
      })
      .describe("/files/*", { operationId: "getFile" })
      .get("/files/*", (ctx) => {
        hits.push("file")
        return Response.json({ path: new URL(ctx.req.url).pathname })
      })
      .describe("/admin", { hidden: true })
      .get("/admin", () => {
        hits.push("admin")
        return Response.json({ secret: true })
      })
      .plugin(mcpEndpoint())

    for (const id of ["", ".", ".."]) {
      const payload = await rpcJson(
        await rpc(app, "tools/call", { name: "getUser", arguments: { id } }),
      )
      expect(payload.error.code).toBe(-32602)
      expect(payload.error.message).toContain("Invalid path parameter")
    }
    for (const wildcard of [
      "",
      ".",
      "..",
      "a//b",
      "a/./b",
      "a/../b",
      "/a",
      "a/",
      "../admin",
    ]) {
      const payload = await rpcJson(
        await rpc(app, "tools/call", {
          name: "getFile",
          arguments: { wildcard },
        }),
      )
      expect(payload.error.code).toBe(-32602)
    }
    expect(hits).toEqual([])

    const safe = await rpcJson(
      await rpc(app, "tools/call", {
        name: "getUser",
        arguments: { id: "a%2Fb" },
      }),
    )
    expect(safe.result.structuredContent.path).not.toBe("/admin")
    const encodedWildcard = await rpcJson(
      await rpc(app, "tools/call", {
        name: "getFile",
        arguments: { wildcard: "..%2fadmin" },
      }),
    )
    expect(encodedWildcard.result.structuredContent.path).not.toBe("/admin")
    expect(hits).not.toContain("admin")
  })

  test("optional path params omit missing segments and reject dot values", async () => {
    const app = createApp()
      .describe("/users/:id?", { operationId: "getOptionalUser" })
      .get("/users/:id?", (ctx) =>
        Response.json({
          id: ctx.params.id ?? null,
          path: new URL(ctx.req.url).pathname,
        }),
      )
      .plugin(mcpEndpoint())

    const omitted = await rpcJson(
      await rpc(app, "tools/call", { name: "getOptionalUser", arguments: {} }),
    )
    expect(omitted.result.structuredContent).toEqual({ id: null, path: "/users" })
    const present = await rpcJson(
      await rpc(app, "tools/call", {
        name: "getOptionalUser",
        arguments: { id: "42" },
      }),
    )
    expect(present.result.structuredContent).toEqual({ id: "42", path: "/users/42" })
    const nested = await rpcJson(
      await rpc(app, "tools/call", {
        name: "getOptionalUser",
        arguments: { params: { id: "7" } },
      }),
    )
    expect(nested.result.structuredContent).toEqual({ id: "7", path: "/users/7" })
    for (const id of ["", ".", ".."]) {
      const invalid = await rpcJson(
        await rpc(app, "tools/call", {
          name: "getOptionalUser",
          arguments: { id },
        }),
      )
      expect(invalid.error.code).toBe(-32602)
    }
  })

  test("argument header denylist blocks forwarded/framing headers while outer credentials follow policy", async () => {
    const make = (forwardHeaders?: boolean | string[]) =>
      createApp()
        .get("/echo-headers", (ctx) =>
          Response.json({
            authorization: ctx.req.headers.get("authorization"),
            cookie: ctx.req.headers.get("cookie"),
            apiKey: ctx.req.headers.get("x-api-key"),
            forwardedHost: ctx.req.headers.get("x-forwarded-host"),
            forwardedFor: ctx.req.headers.get("x-forwarded-for"),
            forwarded: ctx.req.headers.get("forwarded"),
            host: ctx.req.headers.get("host"),
            connection: ctx.req.headers.get("connection"),
            contentLength: ctx.req.headers.get("content-length"),
            mcpSession: ctx.req.headers.get("mcp-session-id"),
            expectHeader: ctx.req.headers.get("expect"),
          }),
        )
        .post(
          "/declared-headers",
          validate(passSchema, {
            source: "headers",
            jsonSchema: objectSchema({
              "x-api-key": { type: "string" },
              "x-forwarded-host": { type: "string" },
              forwarded: { type: "string" },
            }),
          }),
          (ctx) =>
            Response.json({
              apiKey: ctx.req.headers.get("x-api-key"),
              forwardedHost: ctx.req.headers.get("x-forwarded-host"),
              forwarded: ctx.req.headers.get("forwarded"),
            }),
        )
        .plugin(mcpEndpoint(forwardHeaders === undefined ? {} : { forwardHeaders }))

    const outer = {
      authorization: "Bearer outer",
      cookie: "sid=outer",
      "x-forwarded-host": "evil.test",
      "x-forwarded-for": "203.0.113.9",
      forwarded: "for=203.0.113.9",
      "x-safe": "safe",
    }
    const headerPolicies: Array<boolean | string[] | undefined> = [
      undefined,
      true,
      ["x-forwarded-host", "x-forwarded-for", "forwarded", "x-safe"],
    ]
    for (const forwardHeaders of headerPolicies) {
      const app = make(forwardHeaders)
      const payload = await rpcJson(
        await rpc(
          app,
          "tools/call",
          { name: "getEchoHeaders", arguments: {} },
          outer,
        ),
      )
      const content = payload.result.structuredContent
      const forwardsCredentials = forwardHeaders === undefined || forwardHeaders === true
      expect(content.authorization).toBe(forwardsCredentials ? "Bearer outer" : null)
      expect(content.cookie).toBe(forwardsCredentials ? "sid=outer" : null)
      expect(content.forwardedHost).toBeNull()
      expect(content.forwardedFor).toBeNull()
      expect(content.forwarded).toBeNull()
    }

    const none = make(false)
    const nonePayload = await rpcJson(
      await rpc(none, "tools/call", { name: "getEchoHeaders", arguments: {} }, outer),
    )
    expect(nonePayload.result.structuredContent.authorization).toBeNull()
    expect(nonePayload.result.structuredContent.cookie).toBeNull()

    const forbiddenArgs = [
      { headers: { "x-forwarded-host": "evil.test" } },
      { headers: { "X-Forwarded-For": "203.0.113.9" } },
      { headers: { forwarded: "for=evil" } },
      { headers: { host: "evil.test" } },
      { headers: { connection: "close" } },
      { headers: { "content-length": "5" } },
      { headers: { "mcp-session-id": "injected" } },
      { headers: { expect: "100-continue" } },
    ]
    for (const forwardHeaders of [true, false] as const) {
      const app = make(forwardHeaders)
      for (const args of forbiddenArgs) {
        const blocked = await rpcJson(
          await rpc(app, "tools/call", { name: "getEchoHeaders", arguments: args }),
        )
        expect(blocked.error?.code).toBe(-32602)
      }
    }

    const declared = make(true)
    const declaredOk = await rpcJson(
      await rpc(declared, "tools/call", {
        name: "postDeclaredHeaders",
        arguments: { "x-api-key": "ok" },
      }),
    )
    expect(declaredOk.result.structuredContent).toEqual({
      apiKey: "ok",
      forwardedHost: null,
      forwarded: null,
    })
    for (const args of [
      { "x-forwarded-host": "evil.test" },
      { forwarded: "for=evil" },
      { headers: { "X-Forwarded-Host": "evil.test" } },
      { headers: { forwarded: "for=evil" } },
    ]) {
      const blocked = await rpcJson(
        await rpc(declared, "tools/call", {
          name: "postDeclaredHeaders",
          arguments: args,
        }),
      )
      expect(blocked.error?.code).toBe(-32602)
    }
  })

  test("cookie arguments validate names and percent-encode values", async () => {
    const app = createApp()
      .post(
        "/nested-cookies",
        validate(passSchema, { source: "cookie" }),
        (ctx) => Response.json({ cookie: ctx.req.headers.get("cookie") }),
      )
      .post(
        "/flat-cookies",
        validate(passSchema, {
          source: "cookie",
          jsonSchema: objectSchema({
            session: { type: "string" },
            "bad;name": { type: "string" },
          }),
        }),
        (ctx) => Response.json({ cookie: ctx.req.headers.get("cookie") }),
      )
      .plugin(mcpEndpoint())

    const nested = await rpcJson(
      await rpc(app, "tools/call", {
        name: "postNestedCookies",
        arguments: { cookies: { session: "a;b=c\n\u00e9" } },
      }),
    )
    expect(nested.result.structuredContent.cookie).toBe(
      "session=a%3Bb%3Dc%0A%C3%A9",
    )

    for (const cookies of [
      { "": "x" },
      { "bad name": "x" },
      { "bad;name": "x" },
      { "bad=name": "x" },
      { "bad\nname": "x" },
      { "\u00e9": "x" },
      { "a\u0000b": "x" },
    ]) {
      const invalid = await rpcJson(
        await rpc(app, "tools/call", {
          name: "postNestedCookies",
          arguments: { cookies },
        }),
      )
      expect(invalid.error?.code).toBe(-32602)
    }

    const flat = await rpcJson(
      await rpc(app, "tools/call", {
        name: "postFlatCookies",
        arguments: { session: "a;b=c" },
      }),
    )
    expect(flat.result.structuredContent.cookie).toBe("session=a%3Bb%3Dc")
    const flatInvalid = await rpcJson(
      await rpc(app, "tools/call", {
        name: "postFlatCookies",
        arguments: { "bad;name": "x" },
      }),
    )
    expect(flatInvalid.error?.code).toBe(-32602)
  })

  test("endpoint path collisions are rejected atomically, including path/jsonPath self-collision", () => {
    for (const mode of ["ignore", "redirect"] as const) {
      const app = createApp({ trailingSlash: mode })
      expect(() =>
        app.plugin(mcpEndpoint({ path: "/mcp", jsonPath: "/mcp/" })),
      ).toThrow(/collides/)
      expect(app.inspect()).toEqual([])
    }

    const exact = createApp().post("/mcp", () => new Response("protected"))
    expect(() => exact.plugin(mcpEndpoint())).toThrow(/collides/)
    expect(exact.inspect().map((route) => route.path)).toEqual(["/mcp"])

    const paramOverlap = createApp().post("/:slug", () => new Response("protected"))
    expect(() => paramOverlap.plugin(mcpEndpoint())).toThrow(/collides/)
    expect(paramOverlap.inspect().map((route) => route.path)).toEqual(["/:slug"])

    const optionalAlias = createApp().post("/mcp/:id?", () => new Response("protected"))
    expect(() => optionalAlias.plugin(mcpEndpoint())).toThrow(/collides/)

    const jsonCollision = createApp().post("/mcp.json", () => new Response("protected"))
    expect(() =>
      jsonCollision.plugin(mcpEndpoint({ jsonPath: "/mcp.json" })),
    ).toThrow(/collides/)
    expect(jsonCollision.inspect().map((route) => route.path)).toEqual(["/mcp.json"])
  })

  test("non-POST methods return 405 with Allow: POST including OPTIONS and TRACE", async () => {
    const app = createApp()
      .get("/ping", () => Response.json({ ok: true }))
      .plugin(mcpEndpoint())

    for (const method of ["GET", "OPTIONS", "PUT", "PATCH", "DELETE"]) {
      const res = await app.request("/mcp", { method })
      expect(res.status).toBe(405)
      expect(res.headers.get("allow")).toBe("POST")
      const payload = (await res.json()) as any
      expect(payload.error.code).toBe(-32600)
    }
    const head = await app.request("/mcp", { method: "HEAD" })
    expect(head.status).toBe(405)
    expect(head.headers.get("allow")).toBe("POST")
    expect(await head.text()).toBe("")
    const trace = await app.request("/mcp", { method: "TRACE" })
    expect(trace.status).toBe(405)
    expect(trace.headers.get("allow")).toContain("POST")
    await trace.text()
  })
})

describe("security regression: cache auth and derived-key bookkeeping", () => {
  test("cookie requests bypass cache by default without poisoning anonymous entries", async () => {
    let calls = 0
    const app = createApp()
      .use(async (ctx, next) => {
        const cookie = ctx.req.headers.get("cookie")
        if (cookie?.startsWith("sid=")) {
          ;(ctx.state as { user?: string }).user = cookie.slice(4)
        }
        return next(ctx)
      })
      .use(cache({ ttlMs: 10_000 }))
      .get("/me", (ctx) => {
        calls++
        return new Response(`${(ctx.state as { user?: string }).user ?? "anon"}:${calls}`)
      })

    expect(await (await app.request("/me")).text()).toBe("anon:1")
    expect(await (await app.request("/me")).text()).toBe("anon:1")
    expect(calls).toBe(1)

    expect(await (await app.request("/me", { headers: { cookie: "sid=alice" } })).text()).toBe(
      "alice:2",
    )
    expect(await (await app.request("/me", { headers: { cookie: "sid=bob" } })).text()).toBe(
      "bob:3",
    )
    expect(await (await app.request("/me")).text()).toBe("anon:1")
    expect(calls).toBe(3)

    let optedCalls = 0
    const opted = createApp()
      .use(cache({ ttlMs: 10_000, cacheCookies: true, vary: "cookie" }))
      .get("/public", (ctx) => {
        optedCalls++
        return new Response(`${ctx.req.headers.get("cookie") ?? "none"}:${optedCalls}`)
      })
    expect(
      await (await opted.request("/public", { headers: { cookie: "theme=dark" } })).text(),
    ).toBe("theme=dark:1")
    expect(
      await (await opted.request("/public", { headers: { cookie: "theme=dark" } })).text(),
    ).toBe("theme=dark:1")
    expect(
      await (await opted.request("/public", { headers: { cookie: "theme=light" } })).text(),
    ).toBe("theme=light:2")
    expect(
      await (await opted.request("/public", { headers: { cookie: "theme=light" } })).text(),
    ).toBe("theme=light:2")
    expect(optedCalls).toBe(2)
  })

  test("range and conditional requests bypass lookup and storage without disturbing cache entries", async () => {
    let calls = 0
    const app = createApp()
      .use(cache({ ttlMs: 10_000 }))
      .use(etag())
      .get("/cond", (ctx) => {
        calls++
        if (ctx.req.headers.get("range") === "bytes=0-1") {
          return new Response("he", {
            status: 206,
            headers: { "content-range": "bytes 0-1/5" },
          })
        }
        return new Response("hello")
      })

    const first = await app.request("/cond")
    const tag = first.headers.get("etag")!
    expect(await first.text()).toBe("hello")
    expect(calls).toBe(1)
    expect(await (await app.request("/cond")).text()).toBe("hello")
    expect(calls).toBe(1)

    const ranged = await app.request("/cond", { headers: { range: "bytes=0-1" } })
    expect(ranged.status).toBe(206)
    expect(await ranged.text()).toBe("he")
    expect(calls).toBe(2)

    const conditional: Record<string, string>[] = [
      { "if-range": '"tag"' },
      { "if-none-match": tag },
      { "if-modified-since": "Wed, 21 Oct 2015 07:28:00 GMT" },
      { "if-match": '"tag"' },
      { "if-unmodified-since": "Wed, 21 Oct 2015 07:28:00 GMT" },
    ]
    for (const headers of conditional) {
      const res = await app.request("/cond", { headers })
      expect(res.status).toBe(headers["if-none-match"] === tag ? 304 : 200)
      await res.text()
    }
    expect(calls).toBe(2 + conditional.length)
    expect(await (await app.request("/cond")).text()).toBe("hello")
    expect(calls).toBe(2 + conditional.length)
  })

  test("tag and vary derived-key cleanup plus memory store eviction bookkeeping", async () => {
    const map = new Map<string, CacheEntry>()
    const deletes: string[] = []
    const store: CacheStore = {
      get: (key) => map.get(key),
      set: (key, entry) => {
        map.set(key, entry)
      },
      delete: (key) => {
        if (map.has(key)) deletes.push(key)
        map.delete(key)
      },
    }
    let calls = 0
    const middleware = cache({
      ttlMs: 10_000,
      store,
      tags: ["tagged"],
      vary: "x-tenant",
      keyGenerator: (ctx) => new URL(ctx.req.url).pathname,
    })
    const app = createApp()
      .use(middleware)
      .get("/rv", (ctx) => {
        calls++
        return new Response(
          `${ctx.req.headers.get("x-tenant")}:${ctx.req.headers.get("accept-language")}:${calls}`,
          { headers: { vary: "Accept-Language" } },
        )
      })

    expect(
      await (
        await app.request("/rv", {
          headers: { "x-tenant": "a", "accept-language": "en" },
        })
      ).text(),
    ).toBe("a:en:1")
    expect(
      await (
        await app.request("/rv", {
          headers: { "x-tenant": "a", "accept-language": "fr" },
        })
      ).text(),
    ).toBe("a:fr:2")
    expect(
      await (
        await app.request("/rv", {
          headers: { "x-tenant": "b", "accept-language": "en" },
        })
      ).text(),
    ).toBe("b:en:3")
    expect(map.size).toBe(3)

    deletes.length = 0
    await middleware.invalidate("/rv")
    expect(map.size).toBe(0)
    expect(deletes).toHaveLength(3)

    deletes.length = 0
    await middleware.invalidateTag("tagged")
    expect(deletes).toEqual([])

    const bytes = (length: number) => new Uint8Array(length).fill(1)
    const entry = (length: number): CacheEntry => ({
      status: 200,
      statusText: "OK",
      headers: [],
      body: bytes(length),
      expiresAt: Date.now() + 10_000,
    })
    const peek = (store: ReturnType<typeof memoryCacheStore>, key: string) =>
      store.get(key) as CacheEntry | undefined
    const memory = memoryCacheStore({ maxEntries: 10, maxBytes: 8 })
    memory.set("a", entry(3))
    memory.set("b", entry(3))
    memory.set("a", entry(2))
    memory.set("c", entry(1))
    expect(peek(memory, "a")?.body.byteLength).toBe(2)
    expect(peek(memory, "b")?.body.byteLength).toBe(3)
    expect(peek(memory, "c")?.body.byteLength).toBe(1)
    memory.delete("a")
    memory.set("d", entry(4))
    expect(peek(memory, "b")?.body.byteLength).toBe(3)
    expect(peek(memory, "c")?.body.byteLength).toBe(1)
    expect(peek(memory, "d")?.body.byteLength).toBe(4)

    const byteBound = memoryCacheStore({ maxEntries: 10, maxBytes: 5 })
    byteBound.set("x", entry(3))
    byteBound.set("y", entry(3))
    expect(peek(byteBound, "x")).toBeUndefined()
    expect(peek(byteBound, "y")?.body.byteLength).toBe(3)

    const bounded = memoryCacheStore({ maxEntries: 2, maxBytes: 100 })
    bounded.set("first", entry(1))
    bounded.set("second", entry(1))
    expect(peek(bounded, "first")?.body.byteLength).toBe(1)
    bounded.set("third", entry(1))
    expect(peek(bounded, "second")).toBeUndefined()
    expect(peek(bounded, "first")?.body.byteLength).toBe(1)
    expect(peek(bounded, "third")?.body.byteLength).toBe(1)
  })
})

describe("security regression: proxy redirects and allowlist", () => {
  test("allowlist exact origins reject suffix/port/scheme tricks and reset global regexes", async () => {
    const fetched: string[] = []
    const fakeFetch = (async (input: string | URL | Request) => {
      fetched.push(String(input))
      return new Response("ok")
    }) as unknown as typeof fetch

    const allow = ["https://a.example"]
    expect(
      (await proxy("https://a.example/ok", { allowlist: allow, fetch: fakeFetch })).status,
    ).toBe(200)
    for (const target of [
      "https://a.example.evil/x",
      "https://a.example:8443/x",
      "http://a.example/x",
      "https://evil.example/https://a.example",
    ]) {
      const res = await proxy(target, { allowlist: allow, fetch: fakeFetch })
      expect(res.status).toBe(403)
    }
    expect(fetched).toEqual(["https://a.example/ok"])

    let regexCalls = 0
    const regexFetch = (async () => {
      regexCalls++
      return new Response("ok")
    }) as unknown as typeof fetch
    const regex = /^https:\/\/a\.example\//g
    for (let i = 0; i < 3; i++) {
      const res = await proxy("https://a.example/ok", {
        allowlist: [regex],
        fetch: regexFetch,
      })
      expect(res.status).toBe(200)
    }
    expect(regexCalls).toBe(3)
  })

  test("cross-origin redirect hops strip credentials and custom sensitive headers", async () => {
    for (const location of [
      "https://b.example/next",
      "http://a.example/next",
      "https://a.example:8443/next",
      "https://sub.a.example/next",
    ]) {
      const calls: Array<{ url: string; headers: Record<string, string>; method: string; body: unknown }> = []
      const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers: Record<string, string> = {}
        new Headers(init?.headers).forEach((value, name) => {
          headers[name] = value
        })
        calls.push({
          url: String(input),
          headers,
          method: init?.method ?? "GET",
          body: init?.body,
        })
        if (calls.length === 1) {
          return new Response(null, { status: 307, headers: { location } })
        }
        return new Response("done")
      }) as unknown as typeof fetch
      const res = await proxy("https://a.example/start", {
        method: "POST",
        body: "payload",
        headers: {
          authorization: "Bearer secret",
          "proxy-authorization": "Basic abc",
          cookie: "sid=1",
          "x-api-key": "key-1",
          "x-keep": "yes",
          "content-type": "text/plain",
        },
        redirect: "follow",
        allowlist: [
          "https://a.example",
          "https://a.example:8443",
          "https://b.example",
          "https://sub.a.example",
          "http://a.example",
        ],
        sensitiveHeaders: ["x-api-key"],
        fetch: fakeFetch,
      })
      expect(res.status).toBe(200)
      expect(calls).toHaveLength(2)
      expect(calls[0]!.headers.authorization).toBe("Bearer secret")
      expect(calls[0]!.headers.cookie).toBe("sid=1")
      expect(calls[1]!.url).toBe(location)
      expect(calls[1]!.headers.authorization).toBeUndefined()
      expect(calls[1]!.headers["proxy-authorization"]).toBeUndefined()
      expect(calls[1]!.headers.cookie).toBeUndefined()
      expect(calls[1]!.headers["x-api-key"]).toBeUndefined()
      expect(calls[1]!.headers["x-keep"]).toBe("yes")
      expect(calls[1]!.method).toBe("POST")
      expect(calls[1]!.body).toBe("payload")
    }

    const sameCalls: Array<Record<string, string>> = []
    const sameFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers: Record<string, string> = {}
      new Headers(init?.headers).forEach((value, name) => {
        headers[name] = value
      })
      sameCalls.push(headers)
      if (String(input) === "https://a.example/start") {
        return new Response(null, { status: 302, headers: { location: "/next" } })
      }
      return new Response("done")
    }) as unknown as typeof fetch
    const same = await proxy("https://a.example/start", {
      headers: {
        authorization: "Bearer secret",
        cookie: "sid=1",
        "x-api-key": "key-1",
      },
      redirect: "follow",
      allowlist: ["https://a.example"],
      sensitiveHeaders: ["x-api-key"],
      fetch: sameFetch,
    })
    expect(same.status).toBe(200)
    expect(sameCalls[1]!.authorization).toBe("Bearer secret")
    expect(sameCalls[1]!.cookie).toBe("sid=1")
    expect(sameCalls[1]!["x-api-key"]).toBe("key-1")
  })

  test("disallowed initial targets and redirect hops return 403 without following", async () => {
    const calls: string[] = []
    let canceled = false
    const fakeFetch = (async (input: string | URL | Request) => {
      calls.push(String(input))
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(ENCODER.encode("intermediate"))
          },
          cancel() {
            canceled = true
          },
        }),
        { status: 302, headers: { location: "https://evil.example/next" } },
      )
    }) as unknown as typeof fetch

    const initial = await proxy("https://evil.example/start", {
      allowlist: ["https://a.example"],
      fetch: fakeFetch,
    })
    expect(initial.status).toBe(403)
    expect(calls).toEqual([])

    const redirected = await proxy("https://a.example/start", {
      redirect: "follow",
      allowlist: ["https://a.example"],
      fetch: fakeFetch,
    })
    expect(redirected.status).toBe(403)
    expect(calls).toEqual(["https://a.example/start"])
    expect(canceled).toBe(true)
  })
})

describe("security regression: CSRF token and method boundaries", () => {
  function trackedBody(chunks: Uint8Array[]) {
    let pulls = 0
    let canceled = false
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const chunk = chunks[pulls]
          pulls++
          if (chunk === undefined) controller.close()
          else controller.enqueue(chunk)
        },
        cancel() {
          canceled = true
        },
      },
      { highWaterMark: 0 },
    )
    return { stream, stats: () => ({ pulls, canceled }) }
  }

  test("form token body limit accepts the exact limit and cancels oversize chunked reads", async () => {
    const token = Bun.CSRF.generate(SECRET)
    const payload = `_csrf=${encodeURIComponent(token)}`
    const payloadBytes = ENCODER.encode(payload)

    const exactTracked = trackedBody([
      payloadBytes.slice(0, 10),
      payloadBytes.slice(10),
    ])
    const exactReq = new Request("http://test.local/submit", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: exactTracked.stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const exact = await runMiddleware(
      csrf({
        mode: "token",
        secret: SECRET,
        tokenSource: "body",
        tokenBodyLimit: payloadBytes.byteLength,
      }),
      {
        req: exactReq,
        state: {},
        terminal: async (ctx) => new Response(await ctx!.req.text()),
      },
    )
    expect(exact.response.status).toBe(200)
    expect(await exact.response.text()).toBe(payload)
    expect(exactTracked.stats().canceled).toBe(false)

    const chunks = Array.from({ length: 64 }, () => ENCODER.encode("x".repeat(32)))
    const overTracked = trackedBody(chunks)
    const overReq = new Request("http://test.local/submit", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: overTracked.stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const over = await runMiddleware(
      csrf({
        mode: "token",
        secret: SECRET,
        tokenSource: "body",
        tokenBodyLimit: 64,
      }),
      { req: overReq, state: {} },
    )
    expect(over.response.status).toBe(403)
    expect(overTracked.stats().canceled).toBe(true)
    expect(overTracked.stats().pulls).toBeLessThan(10)
  })

  test("missing sessionId fails closed in token and both modes", async () => {
    const unbound = Bun.CSRF.generate(SECRET)
    const bound = Bun.CSRF.generate(SECRET, { sessionId: "session-a" })
    for (const mode of ["token", "both"] as const) {
      for (const missing of [undefined, null, ""] as const) {
        const middleware = csrf({
          mode,
          secret: SECRET,
          sessionId: () => missing as any,
        })
        for (const token of [unbound, bound]) {
          let hits = 0
          const res = await middleware(
            {
              req: new Request("https://example.com/submit", {
                method: "POST",
                headers: {
                  origin: "https://example.com",
                  "x-csrf-token": token,
                },
              }),
              params: {},
              state: {},
            } as any,
            () => {
              hits++
              return new Response("ok")
            },
          )
          expect(res.status).toBe(403)
          expect(hits).toBe(0)
        }
        expect(() =>
          csrfToken(
            {
              req: new Request("https://example.com/"),
              params: {},
              state: {},
            } as any,
            { secret: SECRET, sessionId: () => missing as any },
          ),
        ).toThrow(/sessionId/)
      }
    }
  })

  test("safe methods match only exact uppercase tokens", async () => {
    const headers = new Headers({ origin: "https://evil.example" })
    const run = async (method: string) => {
      const ctx: any = {
        req: { method, headers, url: "https://example.com/x" },
        params: {},
        state: {},
      }
      return (await csrf()(ctx, () => new Response("ok"))).status
    }
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(await run(method)).toBe(200)
    }
    for (const method of [
      "get",
      "head",
      "options",
      "Get",
      "OPTIONS ",
      " GET",
      "TRACE",
      "CONNECT",
      "POST",
    ]) {
      expect(await run(method)).toBe(403)
    }
  })
})

describe("security regression: body bytes, UTF-8, and multipart", () => {
  function syncStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
  }

  function chunkedStream(bytes: Uint8Array, chunkSize = 3): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunkSize) {
          controller.enqueue(bytes.slice(i, i + chunkSize))
        }
        controller.close()
      },
    })
  }

  function requestWith(
    bytes: Uint8Array,
    contentType: string,
    options: { chunked?: boolean; contentLength?: string } = {},
  ): Request {
    const headers: Record<string, string> = { "content-type": contentType }
    if (options.contentLength !== undefined) headers["content-length"] = options.contentLength
    return new Request("http://localhost/echo", {
      method: "POST",
      headers,
      body: options.chunked ? chunkedStream(bytes) : syncStream(bytes),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
  }

  async function invoke(
    options: Parameters<typeof body>[0],
    req: Request,
    state: Record<string, any> = {},
  ) {
    let hits = 0
    const ctx: any = { req, params: {}, state }
    const result = await body(options)(ctx, () => {
      hits++
      return new Response("ok")
    })
    return { res: result, hits, state }
  }

  test("fatal UTF-8 rejects invalid sequences on every body parser path", async () => {
    const invalidSequences = [
      [0xff],
      [0x80],
      [0xc0, 0xaf],
      [0xed, 0xa0, 0x80],
      [0xf0, 0x90, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
    ]
    for (const sequence of invalidSequences) {
      const json = new Uint8Array([0x22, ...sequence, 0x22])
      const text = new Uint8Array(sequence)
      const form = new Uint8Array([0x78, 0x3d, ...sequence])
      const multipart = new Uint8Array([
        ...ENCODER.encode(
          '--b\r\nContent-Disposition: form-data; name="field"\r\n\r\n',
        ),
        ...sequence,
        ...ENCODER.encode("\r\n--b--\r\n"),
      ])
      const cases: Array<[string, Uint8Array]> = [
        ["application/json", json],
        ["text/plain", text],
        ["application/x-www-form-urlencoded", form],
        ["multipart/form-data; boundary=b", multipart],
      ]
      for (const [contentType, wire] of cases) {
        for (const chunked of [false, true]) {
          const run = await invoke(
            {},
            requestWith(wire, contentType, {
              chunked,
              contentLength: chunked ? undefined : String(wire.byteLength),
            }),
          )
          expect(run.res.status).toBe(400)
          expect(run.hits).toBe(0)
          expect(run.state.body).toBeUndefined()
        }
      }
    }

    const literal = ENCODER.encode('"\uFFFD"')
    const accepted = await invoke(
      {},
      requestWith(literal, "application/json", {
        contentLength: String(literal.byteLength),
      }),
    )
    expect(accepted.res.status).toBe(200)
    expect(accepted.state.body).toBe("\uFFFD")
  })

  test("BOM and raw wire bytes are preserved exactly across cache reuse", async () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf])
    const formWire = new Uint8Array([...bom, ...ENCODER.encode("a=1&b=2")])
    const req = requestWith(formWire, "application/x-www-form-urlencoded", {
      contentLength: String(formWire.byteLength),
    })
    const first = await invoke({}, req)
    expect(first.res.status).toBe(200)
    expect(first.state.body).toEqual({ a: "1", b: "2" })

    const seen: Uint8Array[] = []
    const second = await invoke(
      {
        raw: true,
        verify: (raw) => {
          seen.push(raw)
          return true
        },
      },
      req,
    )
    expect(second.res.status).toBe(200)
    expect(second.state.body).toEqual({ a: "1", b: "2" })
    expect(Array.from(second.state.rawBody as Uint8Array)).toEqual(Array.from(formWire))
    expect(seen).toHaveLength(1)
    expect(Array.from(seen[0]!)).toEqual(Array.from(formWire))

    const latin1 = new Uint8Array([0xe9])
    const latinReq = requestWith(latin1, "text/plain; charset=iso-8859-1", {
      contentLength: "1",
    })
    const latin = await invoke({ raw: true }, latinReq)
    expect(latin.res.status).toBe(200)
    expect(latin.state.body).toBe("\u00e9")
    expect(Array.from(latin.state.rawBody as Uint8Array)).toEqual([0xe9])
  })

  test("lying Content-Length is bounded and cancels before buffering", async () => {
    for (const declared of ["0", "4", "abc", "-5"]) {
      let pulls = 0
      let canceled = false
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++
          if (pulls > 100) controller.close()
          else controller.enqueue(new Uint8Array(16).fill(120))
        },
        cancel() {
          canceled = true
        },
      })
      const req = new Request("http://localhost/echo", {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "content-length": declared,
        },
        body: stream,
        duplex: "half",
      } as RequestInit & { duplex: "half" })
      const run = await invoke({ limit: 32 }, req)
      expect(run.res.status).toBe(413)
      expect(run.hits).toBe(0)
      expect(canceled).toBe(true)
      expect(pulls).toBeLessThan(10)
      expect(run.state.body).toBeUndefined()
    }

    const declaredOver = new Request("http://localhost/echo", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "content-length": "999999",
      },
      body: syncStream(ENCODER.encode("small")),
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    const early = await invoke({ limit: 32 }, declaredOver)
    expect(early.res.status).toBe(413)
    expect(early.hits).toBe(0)
  })

  test("multipart handles overlapping boundary-like prefixes and rejects invalid boundaries", () => {
    const boundary = "aaaaab"
    const noise = `\r\n--${boundary}X`
    const value = `start${noise.repeat(2000)}end`
    const raw = `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\n${value}\r\n--${boundary}--\r\n`
    const parsed = parseMultipart(ENCODER.encode(raw), boundary)
    expect(parsed.fields.note).toBe(value)

    for (const bad of ["", "a".repeat(71), "bad\rboundary", "bad\nboundary"]) {
      expect(() => parseMultipart(new Uint8Array(), bad)).toThrow(/invalid multipart boundary/)
    }
  })
})

describe("security regression: response stream and lifecycle", () => {
  test("string chunks are UTF-8 encoded for streams, textStream, and async iterables", async () => {
    const chunks = ["h\u00e9llo", " \u{1f600}", "\ud800"]
    const expected = chunks.map((chunk) => ENCODER.encode(chunk))

    const readable = stream(
      new ReadableStream<string>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk)
          controller.close()
        },
      }),
    )
    const readableBytes = new Uint8Array(await readable.arrayBuffer())
    const expectedBytes = new Uint8Array(expected.reduce((n, c) => n + c.byteLength, 0))
    let offset = 0
    for (const chunk of expected) {
      expectedBytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    expect(Array.from(readableBytes)).toEqual(Array.from(expectedBytes))

    const text = textStream(
      (async function* () {
        for (const chunk of chunks) yield chunk
      })(),
    )
    expect(Array.from(new Uint8Array(await text.arrayBuffer()))).toEqual(
      Array.from(expectedBytes),
    )

    const byteChunk = new Uint8Array([0, 1, 255])
    const mixed = stream(
      (async function* () {
        yield "a\u00e9"
        yield byteChunk
      })(),
    )
    const reader = mixed.body!.getReader()
    const first = await reader.read()
    expect(Array.from(first.value as Uint8Array)).toEqual(
      Array.from(ENCODER.encode("a\u00e9")),
    )
    const second = await reader.read()
    expect(second.value).toBe(byteChunk)
    expect((await reader.read()).done).toBe(true)
  })

  test("abort listeners are removed on completion, cancel, abort, and iterator error", async () => {
    const listen = () => {
      const ac = new AbortController()
      const signal = ac.signal
      let active = 0
      const add = signal.addEventListener.bind(signal)
      const remove = signal.removeEventListener.bind(signal)
      signal.addEventListener = ((type: string, listener: any, options?: any) => {
        if (type === "abort") active++
        return add(type, listener, options)
      }) as typeof signal.addEventListener
      signal.removeEventListener = ((type: string, listener: any, options?: any) => {
        if (type === "abort") active--
        return remove(type, listener, options)
      }) as typeof signal.removeEventListener
      return {
        ac,
        get active() {
          return active
        },
      }
    }
    const makeSource = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(ENCODER.encode("ok"))
          controller.close()
        },
      })

    const completed = listen()
    const completedResponse = stream(makeSource(), { signal: completed.ac.signal })
    expect(completed.active).toBe(1)
    expect(await completedResponse.text()).toBe("ok")
    expect(completed.active).toBe(0)

    const cancelled = listen()
    const cancelledResponse = stream(makeSource(), { signal: cancelled.ac.signal })
    const cancelledReader = cancelledResponse.body!.getReader()
    await cancelledReader.read()
    await cancelledReader.cancel()
    expect(cancelled.active).toBe(0)

    const aborted = listen()
    const abortSource = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(ENCODER.encode("first"))
      },
    })
    const abortedResponse = stream(abortSource, { signal: aborted.ac.signal })
    const abortedReader = abortedResponse.body!.getReader()
    await abortedReader.read()
    const pending = abortedReader.read()
    aborted.ac.abort("stop")
    await expect(pending).rejects.toBe("stop")
    expect(aborted.active).toBe(0)

    const iterableDone = listen()
    const iterableResponse = stream(
      (async function* () {
        yield "ok"
      })(),
      { signal: iterableDone.ac.signal },
    )
    expect(iterableDone.active).toBe(1)
    expect(await iterableResponse.text()).toBe("ok")
    expect(iterableDone.active).toBe(0)

    const iterableCancelled = listen()
    const iterableCancelledResponse = stream(
      (async function* () {
        yield "first"
        yield "second"
      })(),
      { signal: iterableCancelled.ac.signal },
    )
    const iterableReader = iterableCancelledResponse.body!.getReader()
    await iterableReader.read()
    await iterableReader.cancel()
    expect(iterableCancelled.active).toBe(0)

    const iterableErrored = listen()
    const iterableErrorResponse = stream(
      (async function* () {
        yield "first"
        throw new Error("boom")
      })(),
      { signal: iterableErrored.ac.signal },
    )
    const iterableErrorReader = iterableErrorResponse.body!.getReader()
    await iterableErrorReader.read()
    await expect(iterableErrorReader.read()).rejects.toThrow("boom")
    expect(iterableErrored.active).toBe(0)

    const alreadyAborted = listen()
    alreadyAborted.ac.abort("already")
    const alreadyResponse = stream(makeSource(), { signal: alreadyAborted.ac.signal })
    await expect(alreadyResponse.text()).rejects.toBe("already")
    expect(alreadyAborted.active).toBe(0)
  })
})

describe("security regression: logger, session, and upgrade passthrough", () => {
  test("logger draws Math.random once per request and reuses one requestId with observe", async () => {
    const entries: LogEntry[] = []
    const originalRandom = Math.random
    let draws = 0
    Math.random = () => {
      draws++
      return draws === 1 ? 0.75 : 0.25
    }
    try {
      const app = createApp<{ requestId: string }>()
        .use(
          logger({
            sample: 0.5,
            sampleErrors: false,
            sink: (entry) => {
              entries.push(entry)
            },
          }),
        )
        .get("/unsampled", () => new Response("ok"))
      const res = await app.request("/unsampled")
      expect(res.status).toBe(200)
      expect(entries).toHaveLength(0)
    } finally {
      Math.random = originalRandom
    }
    expect(draws).toBe(1)

    const sharedEntries: LogEntry[] = []
    const app = createApp<{ requestId: string }>()
      .use(
        logger({
          sink: (entry) => {
            sharedEntries.push(entry)
          },
        }),
      )
      .use(observe())
      .get("/id", ({ state }) => new Response(state.requestId))
    const res = await app.request("/id")
    const id = res.headers.get("x-request-id")
    expect(id).toBeTruthy()
    const idValue = id!
    expect(await res.text()).toBe(idValue)
    expect(sharedEntries).toHaveLength(1)
    expect(sharedEntries[0]!.requestId).toBe(idValue)
  })

  test("session builtin dirty detection persists mutations and ignores restored values", async () => {
    let sets = 0
    const inner = memorySessionStore()
    const store: SessionStore = {
      get: (id) => inner.get(id),
      set: (id, record) => {
        sets++
        return inner.set(id, record)
      },
      destroy: (id) => inner.destroy(id),
    }
    const mw = session({
      secret: SECRET,
      store,
      cookie: { secure: false },
    })
    const run = async (
      cookie: string | undefined,
      mutate: (data: any) => void,
    ) => {
      const ctx: any = {
        req: new Request("https://example.com/", {
          headers: cookie ? { cookie } : undefined,
        }),
        params: {},
        state: {},
      }
      const res = await mw(ctx, () => {
        mutate(ctx.state.session.data)
        return new Response("ok")
      })
      const setCookie = res.headers.getSetCookie()[0] ?? null
      return {
        data: ctx.state.session.data,
        cookie: setCookie ? setCookie.split(";")[0]! : null,
      }
    }

    const first = await run(undefined, (data) => {
      data.date = new Date(1000)
      data.map = new Map<string, number>([["a", 1]])
      data.set = new Set<string>(["a"])
      data.regex = /a/g
      data.buffer = new Uint8Array([1, 2, 3]).buffer
      data.typed = new Uint8Array([4, 5, 6])
      data.view = new DataView(new Uint8Array([7, 8, 9]).buffer)
    })
    expect(sets).toBe(1)
    const cookie = first.cookie!

    await run(cookie, () => {})
    expect(sets).toBe(1)

    const mutations: Array<[string, (data: any) => void]> = [
      ["date", (data) => data.date.setTime(2000)],
      ["map value", (data) => data.map.set("a", 2)],
      ["set value", (data) => { data.set.delete("a"); data.set.add("c") }],
      ["buffer", (data) => { new Uint8Array(data.buffer)[0] = 9 }],
      ["typed", (data) => { data.typed[1] = 8 }],
      ["view", (data) => { data.view.setUint8(2, 0) }],
      ["regex lastIndex", (data) => { data.regex.lastIndex = 1 }],
      ["regex replace", (data) => { data.regex = /b/i }],
    ]
    for (const [name, mutate] of mutations) {
      const before = sets
      await run(cookie, mutate)
      expect(sets, `mutation ${name} should persist`).toBe(before + 1)
    }

    const restored = await run(cookie, (data) => {
      data.date.setTime(1000)
      data.date.setTime(2000)
      data.map.set("c", 3)
      data.map.delete("c")
      data.set.add("d")
      data.set.delete("d")
      data.typed[1] = 8
      data.view.setUint8(2, 0)
    })
    expect(sets).toBe(1 + mutations.length)
    expect(restored.data.date.getTime()).toBe(2000)
  })

  test("WebSocket upgrade passthrough is exact and middleware returns undefined without side effects", async () => {
    const websocketReq = new Request("https://example.com/ws", {
      headers: { upgrade: "WebSocket" },
    })
    const otherUpgradeReq = new Request("https://example.com/ws", {
      headers: { upgrade: "h2c" },
    })
    expect(isWebSocketUpgrade(websocketReq)).toBe(true)
    expect(isWebSocketUpgrade(otherUpgradeReq)).toBe(false)
    expect(assertResponse(undefined, "test", websocketReq)).toBeUndefined()
    expect(() => assertResponse(undefined, "test", otherUpgradeReq)).toThrow(TypeError)

    const entries: LogEntry[] = []
    let storeSets = 0
    const store: SessionStore = {
      get: () => undefined,
      set: () => {
        storeSets++
      },
      destroy: () => {},
    }
    const sessionMw = session({
      secret: SECRET,
      store,
      saveUninitialized: true,
      cookie: { secure: false },
    })
    const loggerMw = logger({
      sink: (entry) => {
        entries.push(entry)
      },
    })
    const makeCtx = (req: Request) =>
      ({ req, params: {}, state: {} }) as any

    const upgradeCtx = makeCtx(websocketReq)
    expect(await loggerMw(upgradeCtx, () => undefined as any)).toBeUndefined()
    expect(await sessionMw(makeCtx(websocketReq), () => undefined as any)).toBeUndefined()
    expect(await sessionMw(makeCtx(websocketReq), async () => undefined as any)).toBeUndefined()
    expect(entries).toHaveLength(0)
    expect(storeSets).toBe(0)
    await expect(
      sessionMw(makeCtx(otherUpgradeReq), async () => undefined as any),
    ).rejects.toThrow("session downstream must return a Response")
  })
})
