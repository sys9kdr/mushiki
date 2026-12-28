import { describe, expect, test } from "bun:test"
import { csrf } from "../index.ts"

function makeCtx(method: string, headers?: Record<string, string>, url = "https://example.com/transfer"): any {
  return { req: new Request(url, { method, headers }), params: {}, state: {} }
}

const okNext = async () => new Response("ok")

async function status(options: Parameters<typeof csrf>[0], ctx: any): Promise<number> {
  return (await csrf(options)(ctx, okNext)).status
}

describe("csrf oracle", () => {
  test("rejects invalid options at construction", () => {
    expect(() => csrf(null as any)).toThrow(TypeError)
    expect(() => csrf({ allowedOrigins: "https://a.example" as any })).toThrow(TypeError)
    expect(() => csrf({ allowMissingOrigin: "yes" as any })).toThrow(TypeError)
    expect(() => csrf({ allowSameSite: 1 as any })).toThrow(TypeError)
    expect(() => csrf({ onForbidden: "x" as any })).toThrow(TypeError)
  })

  test("allowedOrigins must be serialized http(s) origins", () => {
    for (const bad of [
      "*",
      "null",
      "https://app.example.com/",
      "https://app.example.com/path",
      "ftp://app.example.com",
      "app.example.com",
      "https://user@app.example.com",
      "",
    ]) {
      expect(() => csrf({ allowedOrigins: [bad] })).toThrow(TypeError)
    }
    expect(() => csrf({ allowedOrigins: ["https://app.example.com", "http://localhost:3000"] })).not.toThrow()
  })

  test("all unsafe methods are checked, safe ones are not", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(await status({}, makeCtx(method, { origin: "https://evil.example" }))).toBe(403)
      expect(await status({}, makeCtx(method, { origin: "https://example.com" }))).toBe(200)
    }
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(await status({}, makeCtx(method, { origin: "https://evil.example" }))).toBe(200)
    }
  })

  test("sibling subdomain origin is rejected (same-site is not same-origin)", async () => {
    expect(await status({}, makeCtx("POST", { origin: "https://sub.example.com" }))).toBe(403)
    expect(
      await status(
        { allowedOrigins: ["https://sub.example.com"] },
        makeCtx("POST", { origin: "https://sub.example.com" }),
      ),
    ).toBe(200)
  })

  test("scheme or port mismatch is a different origin", async () => {
    expect(await status({}, makeCtx("POST", { origin: "http://example.com" }))).toBe(403)
    expect(await status({}, makeCtx("POST", { origin: "https://example.com:8443" }))).toBe(403)
    expect(
      await status({}, makeCtx("POST", { origin: "https://example.com:8443" }, "https://example.com:8443/x")),
    ).toBe(200)
  })

  test("opaque and malformed origins never pass", async () => {
    for (const origin of [
      "null",
      "https://example.com https://evil.example",
      "https://example.com,https://evil.example",
      "https://example.com/path",
      "https://example.com/",
      "//example.com",
      "",
    ]) {
      expect(await status({}, makeCtx("POST", { origin }))).toBe(403)
    }
  })

  test("Origin wins over Sec-Fetch-Site in both directions", async () => {
    // Allowlisted origin with cross-site fetch metadata: explicit allow wins.
    expect(
      await status(
        { allowedOrigins: ["https://app.example.com"] },
        makeCtx("POST", { origin: "https://app.example.com", "sec-fetch-site": "cross-site" }),
      ),
    ).toBe(200)
    // Evil origin cannot be rescued by a forged same-origin fetch metadata.
    expect(
      await status(
        {},
        makeCtx("POST", { origin: "https://evil.example", "sec-fetch-site": "same-origin" }),
      ),
    ).toBe(403)
  })

  test("Sec-Fetch-Site decides when Origin is absent", async () => {
    for (const [value, expected] of [
      ["same-origin", 200],
      ["none", 200],
      ["same-site", 403],
      ["cross-site", 403],
      ["SAME-ORIGIN", 200],
      [" same-origin ", 200],
      ["banana", 403],
      ["", 403],
    ] as const) {
      expect(await status({}, makeCtx("POST", { "sec-fetch-site": value }))).toBe(expected)
    }
  })

  test("allowSameSite permits same-site fetch metadata without Origin", async () => {
    expect(
      await status({ allowSameSite: true }, makeCtx("POST", { "sec-fetch-site": "same-site" })),
    ).toBe(200)
    expect(
      await status({ allowSameSite: true }, makeCtx("POST", { "sec-fetch-site": "cross-site" })),
    ).toBe(403)
  })

  test("Referer is the fallback when Origin and Sec-Fetch-Site are absent", async () => {
    expect(await status({}, makeCtx("POST", { referer: "https://example.com/form" }))).toBe(200)
    expect(await status({}, makeCtx("POST", { referer: "https://evil.example/form" }))).toBe(403)
    expect(await status({}, makeCtx("POST", { referer: "not a url" }))).toBe(403)
    expect(
      await status(
        { allowedOrigins: ["https://app.example.com"] },
        makeCtx("POST", { referer: "https://app.example.com/form" }),
      ),
    ).toBe(200)
  })

  test("Sec-Fetch-Site cross-site is not rescued by a same-origin Referer", async () => {
    expect(
      await status(
        {},
        makeCtx("POST", {
          "sec-fetch-site": "cross-site",
          referer: "https://example.com/form",
        }),
      ),
    ).toBe(403)
  })

  test("no signal at all fails closed unless allowMissingOrigin", async () => {
    expect(await status({}, makeCtx("POST"))).toBe(403)
    expect(await status({ allowMissingOrigin: true }, makeCtx("POST"))).toBe(200)
    // allowMissingOrigin does not weaken present-but-wrong signals.
    expect(
      await status({ allowMissingOrigin: true }, makeCtx("POST", { origin: "https://evil.example" })),
    ).toBe(403)
  })

  test("downstream is not called on rejection", async () => {
    let called = false
    const res = await csrf()(makeCtx("POST", { origin: "https://evil.example" }), async () => {
      called = true
      return new Response("ok")
    })
    expect(res.status).toBe(403)
    expect(called).toBe(false)
  })

  test("opaque own origin never matches Origin: null", async () => {
    const ctx: any = {
      req: new Request("foo://example.com/x", { method: "POST", headers: { origin: "null" } }),
      params: {},
      state: {},
    }
    expect((await csrf()(ctx, okNext)).status).toBe(403)
  })

  test("joined duplicate Referer headers fail closed", async () => {
    expect(
      await status(
        {},
        makeCtx("POST", { referer: "https://example.com/x, https://evil.example" }),
      ),
    ).toBe(403)
  })

  test("onForbidden returning a non-Response throws", async () => {
    await expect(
      csrf({ onForbidden: () => "nope" as any })(
        makeCtx("POST", { origin: "https://evil.example" }),
        okNext,
      ),
    ).rejects.toThrow(TypeError)
    await expect(
      csrf({ onForbidden: async () => "nope" as any })(
        makeCtx("POST", { origin: "https://evil.example" }),
        okNext,
      ),
    ).rejects.toThrow(TypeError)
  })

  test("onForbidden may return an async Response in origin mode", async () => {
    const response = await csrf({
      onForbidden: async () => new Response("custom", { status: 403 }),
    })(makeCtx("POST", { origin: "https://evil.example" }), okNext)
    expect(response.status).toBe(403)
    expect(await response.text()).toBe("custom")
  })
})
