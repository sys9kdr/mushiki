import { describe, expect, test } from "bun:test"
import { helmet } from "../index.ts"

describe("helmet oracle", () => {
  const makeCtx = () => ({ req: new Request("http://x/"), params: {}, state: {} }) as any

  async function apply(options?: any, response: Response = new Response("ok")) {
    const mw = helmet(options)
    return await mw(makeCtx(), async () => response)
  }

  test("sets Origin-Agent-Cluster and X-Download-Options by default", async () => {
    const res = await apply()
    expect(res.headers.get("origin-agent-cluster")).toBe("?1")
    expect(res.headers.get("x-download-options")).toBe("noopen")
  })

  test("clones downstream response without mutating the original object", async () => {
    const downstream = new Response("body", {
      status: 201,
      statusText: "Created",
      headers: { "X-Custom": "downstream" },
    })
    const res = await apply({}, downstream)

    expect(res).not.toBe(downstream)
    expect(downstream.headers.get("x-custom")).toBe("downstream")
    expect(downstream.headers.get("x-content-type-options")).toBeNull()
    expect(res.headers.get("x-custom")).toBe("downstream")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(res.status).toBe(201)
    expect(res.statusText).toBe("Created")
    expect(await res.text()).toBe("body")
  })

  test("keeps a downstream explicit header instead of the helmet default", async () => {
    const downstream = new Response("ok", {
      headers: { "Referrer-Policy": "strict-origin" },
    })
    const res = await apply({}, downstream)
    expect(res.headers.get("referrer-policy")).toBe("strict-origin")
  })

  test("removes X-Powered-By by default without mutating downstream", async () => {
    const downstream = new Response("ok", {
      headers: { "X-Powered-By": "Express" },
    })
    const res = await apply({}, downstream)
    expect(res.headers.get("x-powered-by")).toBeNull()
    expect(downstream.headers.get("x-powered-by")).toBe("Express")
  })

  test("preserves X-Powered-By when xPoweredBy is false", async () => {
    const downstream = new Response("ok", {
      headers: { "X-Powered-By": "Express" },
    })
    const res = await apply({ xPoweredBy: false }, downstream)
    expect(res.headers.get("x-powered-by")).toBe("Express")
  })

  test("accepts contentSecurityPolicy true and emits the default policy", async () => {
    const res = await apply({ contentSecurityPolicy: true })
    const csp = res.headers.get("content-security-policy")
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("object-src 'none'")
  })

  test("contentSecurityPolicy false disables only the CSP header", async () => {
    const res = await apply({ contentSecurityPolicy: false })
    expect(res.headers.get("content-security-policy")).toBeNull()
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
  })

  test("CSP directive false removes a default directive", async () => {
    const res = await apply({
      contentSecurityPolicy: { directives: { "object-src": false } },
    })
    const csp = res.headers.get("content-security-policy")
    expect(csp).not.toContain("object-src")
    expect(csp).toContain("default-src 'self'")
  })

  test("rejects CSP directive values that are not arrays or contain non-strings", () => {
    expect(() =>
      helmet({
        contentSecurityPolicy: { directives: { "script-src": "'self'" as any } },
      }),
    ).toThrow(TypeError)
    expect(() =>
      helmet({
        contentSecurityPolicy: { directives: { "script-src": [123 as any] } },
      }),
    ).toThrow(TypeError)
  })

  test("rejects CSP directive values with whitespace, semicolons, or empty strings", () => {
    expect(() =>
      helmet({
        contentSecurityPolicy: { directives: { "script-src": ["'self' https:"] } },
      }),
    ).toThrow(TypeError)
    expect(() =>
      helmet({
        contentSecurityPolicy: { directives: { "script-src": ["'self';"] } },
      }),
    ).toThrow(TypeError)
    expect(() =>
      helmet({
        contentSecurityPolicy: { directives: { "script-src": [""] } },
      }),
    ).toThrow(TypeError)
  })

  test("rejects invalid CSP directive names", () => {
    expect(() =>
      helmet({
        contentSecurityPolicy: { directives: { script_src: ["'self'"] } },
      }),
    ).toThrow(TypeError)
    expect(() =>
      helmet({
        contentSecurityPolicy: { directives: { "script src": ["'self'"] } },
      }),
    ).toThrow(TypeError)
  })

  test("rejects CSP directives that are not an object", () => {
    expect(() =>
      helmet({ contentSecurityPolicy: { directives: null as any } }),
    ).toThrow(TypeError)
    expect(() =>
      helmet({ contentSecurityPolicy: { directives: [] as any } }),
    ).toThrow(TypeError)
    expect(() =>
      helmet({ contentSecurityPolicy: { directives: "script-src" as any } }),
    ).toThrow(TypeError)
  })

  test("floors decimal hsts maxAge", async () => {
    const res = await apply({ hsts: { maxAge: 123.9 } })
    expect(res.headers.get("strict-transport-security")).toBe(
      "max-age=123; includeSubDomains",
    )
  })

  test("supports hsts maxAge 0 with includeSubDomains false and preload true", async () => {
    const res = await apply({
      hsts: { maxAge: 0, includeSubDomains: false, preload: true },
    })
    expect(res.headers.get("strict-transport-security")).toBe("max-age=0; preload")
  })

  test("hsts false disables Strict-Transport-Security", async () => {
    const res = await apply({ hsts: false })
    expect(res.headers.get("strict-transport-security")).toBeNull()
  })

  test("rejects invalid hsts maxAge values", () => {
    expect(() => helmet({ hsts: { maxAge: NaN } })).toThrow(TypeError)
    expect(() => helmet({ hsts: { maxAge: -1 } })).toThrow(TypeError)
    expect(() => helmet({ hsts: { maxAge: Infinity } })).toThrow(TypeError)
    expect(() => helmet({ hsts: { maxAge: "100" as any } })).toThrow(TypeError)
  })

  test("rejects non-boolean hsts flags", () => {
    expect(() =>
      helmet({ hsts: { includeSubDomains: "yes" as any } }),
    ).toThrow(TypeError)
    expect(() => helmet({ hsts: { preload: 1 as any } })).toThrow(TypeError)
  })

  test("rejects hsts null", () => {
    expect(() => helmet({ hsts: null as any })).toThrow(TypeError)
  })

  test("rejects empty or CRLF referrerPolicy", () => {
    expect(() => helmet({ referrerPolicy: "" })).toThrow(TypeError)
    expect(() =>
      helmet({ referrerPolicy: "no-referrer\r\nX-Injected: 1" }),
    ).toThrow(TypeError)
  })

  test("rejects non-string or null referrerPolicy", () => {
    expect(() => helmet({ referrerPolicy: null as any })).toThrow(TypeError)
    expect(() => helmet({ referrerPolicy: 123 as any })).toThrow(TypeError)
  })

  test("rejects enum values outside allowed sets", () => {
    expect(() =>
      helmet({ crossOriginOpenerPolicy: "invalid" as any }),
    ).toThrow(TypeError)
    expect(() =>
      helmet({ crossOriginResourcePolicy: "invalid" as any }),
    ).toThrow(TypeError)
    expect(() => helmet({ xFrameOptions: "invalid" as any })).toThrow(TypeError)
  })

  test("accepts xFrameOptions DENY and crossOriginOpenerPolicy unsafe-none", async () => {
    const res = await apply({
      xFrameOptions: "DENY",
      crossOriginOpenerPolicy: "unsafe-none",
    })
    expect(res.headers.get("x-frame-options")).toBe("DENY")
    expect(res.headers.get("cross-origin-opener-policy")).toBe("unsafe-none")
  })

  test("rejects non-boolean boolean options", () => {
    const badOptions = [
      { crossOriginEmbedderPolicy: "true" },
      { originAgentCluster: 1 },
      { xContentTypeOptions: 0 },
      { xDnsPrefetchControl: "off" },
      { xDownloadOptions: null },
      { xXssProtection: "0" },
      { xPoweredBy: 1 },
    ]
    for (const options of badOptions) {
      expect(() => helmet(options as any)).toThrow(TypeError)
    }
  })

  test("rejects null attempts to disable options", () => {
    const nullOptions = [
      { contentSecurityPolicy: null },
      { crossOriginEmbedderPolicy: null },
      { crossOriginOpenerPolicy: null },
      { crossOriginResourcePolicy: null },
      { hsts: null },
      { originAgentCluster: null },
      { referrerPolicy: null },
      { xFrameOptions: null },
      { xPermittedCrossDomainPolicies: null },
      { xPoweredBy: null },
      { xContentTypeOptions: null },
      { xDnsPrefetchControl: null },
      { xDownloadOptions: null },
      { xXssProtection: null },
    ]
    for (const options of nullOptions) {
      expect(() => helmet(options as any)).toThrow(TypeError)
    }
  })

  test("disables individual boolean headers when set to false", async () => {
    const res = await apply({
      originAgentCluster: false,
      xContentTypeOptions: false,
      xDnsPrefetchControl: false,
      xDownloadOptions: false,
      xXssProtection: false,
    })
    expect(res.headers.get("origin-agent-cluster")).toBeNull()
    expect(res.headers.get("x-content-type-options")).toBeNull()
    expect(res.headers.get("x-dns-prefetch-control")).toBeNull()
    expect(res.headers.get("x-download-options")).toBeNull()
    expect(res.headers.get("x-xss-protection")).toBeNull()
  })

  test("supports custom xPermittedCrossDomainPolicies and false disable", async () => {
    const custom = await apply({ xPermittedCrossDomainPolicies: "master-only" })
    expect(custom.headers.get("x-permitted-cross-domain-policies")).toBe("master-only")

    const disabled = await apply({ xPermittedCrossDomainPolicies: false })
    expect(disabled.headers.get("x-permitted-cross-domain-policies")).toBeNull()
  })

  test("rejects empty or CRLF xPermittedCrossDomainPolicies", () => {
    expect(() =>
      helmet({ xPermittedCrossDomainPolicies: "" }),
    ).toThrow(TypeError)
    expect(() =>
      helmet({ xPermittedCrossDomainPolicies: "none\r\nX-Injected: 1" }),
    ).toThrow(TypeError)
  })

  test("rejects null or non-object helmet options", () => {
    expect(() => helmet(null as any)).toThrow(TypeError)
    expect(() => helmet("bad" as any)).toThrow(TypeError)
    expect(() => helmet(123 as any)).toThrow(TypeError)
  })

  test("rejects invalid contentSecurityPolicy types", () => {
    expect(() =>
      helmet({ contentSecurityPolicy: "yes" as any }),
    ).toThrow(TypeError)
    expect(() =>
      helmet({ contentSecurityPolicy: 1 as any }),
    ).toThrow(TypeError)
  })

  test("disables COOP and CORP when set to false", async () => {
    const res = await apply({
      crossOriginOpenerPolicy: false,
      crossOriginResourcePolicy: false,
    })
    expect(res.headers.get("cross-origin-opener-policy")).toBeNull()
    expect(res.headers.get("cross-origin-resource-policy")).toBeNull()
  })
})
