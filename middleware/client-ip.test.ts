import { describe, expect, test } from "bun:test"
import { createApp, type App } from "../index.ts"
import { absoluteUrl, clientIp, isSecure, proxyTrust, resolveForwardedHost, resolveForwardedProto } from "./client-ip.ts"
import { rateLimit } from "./rate-limit.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

describe("clientIp", () => {
  test("ctx.clientIp carries the socket IP without any middleware", async () => {
    const app = createApp().get("/", (ctx) => Response.json({ ip: ctx.clientIp ?? null }))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/", { headers: { "x-forwarded-for": "1.2.3.4" } })
      const { ip } = (await res.json()) as { ip: string | null }
      expect(ip).toBeTruthy()
      expect(ip).not.toBe("1.2.3.4")
    })
  })

  test("trustProxy: 1 resolves the proxied client, ignoring prepended spoofing", async () => {
    const app = createApp()
      .use(clientIp({ trustProxy: 1 }))
      .get("/", (ctx) => Response.json({ ip: ctx.clientIp ?? null }))
    await withApp(app, async (base) => {
      // One trusted proxy appended the real client 203.0.113.7; the
      // attacker-prepended 1.2.3.4 must not win.
      const res = await fetch(base + "/", {
        headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.7" },
      })
      expect(await res.json()).toEqual({ ip: "203.0.113.7" })
    })
  })

  test("rateLimit buckets by resolved client IP behind clientIp()", async () => {
    const app = createApp()
      .use(clientIp({ trustProxy: 1 }))
      .use(rateLimit({ windowMs: 60_000, limit: 1 }))
      .get("/", () => new Response("ok"))
    await withApp(app, async (base) => {
      const via = (xff: string) => fetch(base + "/", { headers: { "x-forwarded-for": xff } })
      expect((await via("203.0.113.7")).status).toBe(200)
      // Same real client, different spoofed prefix: same bucket.
      expect((await via("9.9.9.9, 203.0.113.7")).status).toBe(429)
      // Different real client: fresh bucket.
      expect((await via("198.51.100.3")).status).toBe(200)
    })
  })
})

describe("proxy trust proto/host", () => {
  test("trusted forwarded proto/host drive isSecure and absoluteUrl", async () => {
    const app = createApp()
      .use(proxyTrust({ trustProxy: true }))
      .get("/", (ctx) =>
        Response.json({
          secure: isSecure(ctx),
          url: absoluteUrl(ctx, "/next?x=1"),
        }),
      )
    await withApp(app, async (base) => {
      const res = await fetch(base + "/", {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "public.example.com",
        },
      })
      expect(await res.json()).toEqual({
        secure: true,
        url: "https://public.example.com/next?x=1",
      })
    })
  })

  test("untrusted forwarded proto/host are ignored", async () => {
    const app = createApp()
      .use(clientIp({ trustProxy: false }))
      .get("/", (ctx) =>
        Response.json({
          secure: isSecure(ctx),
          url: absoluteUrl(ctx, "/next"),
        }),
      )
    await withApp(app, async (base) => {
      const res = await fetch(base + "/", {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "evil.example",
        },
      })
      const body = (await res.json()) as { secure: boolean; url: string }
      expect(body.secure).toBe(false)
      expect(body.url).toBe(base + "/next")
    })
  })

  test("numeric trust uses the same hop setting", () => {
    const headers = new Headers({
      "x-forwarded-proto": "https",
      "x-forwarded-host": "public.example.com",
    })
    expect(resolveForwardedProto(headers, 1)).toBe("https")
    expect(resolveForwardedHost(headers, 1)).toBe("public.example.com")
    expect(resolveForwardedProto(headers, 2)).toBeUndefined()
    expect(resolveForwardedHost(headers, 2)).toBeUndefined()
  })

  test("malformed or disagreeing forwarded values fail closed", () => {
    const proto = (value: string, trust: boolean | number = true) =>
      resolveForwardedProto(new Headers({ "x-forwarded-proto": value }), trust)
    expect(proto("https")).toBe("https")
    expect(proto("https, https")).toBe("https")
    expect(proto("https, http")).toBeUndefined()
    expect(proto("ftp")).toBeUndefined()
    expect(proto("https, ")).toBeUndefined()
    expect(proto("https", false)).toBeUndefined()

    const fakeHeaders = (value: string): Headers =>
      ({ get: (name: string) => (name === "x-forwarded-host" ? value : null) }) as Headers
    expect(resolveForwardedHost(new Headers({ "x-forwarded-host": "Example.COM:8443" }), true)).toBe(
      "example.com:8443",
    )
    expect(resolveForwardedHost(fakeHeaders("a.example, b.example"), true)).toBeUndefined()
    for (const bad of [
      "user@example.com",
      "example.com/path",
      "example.com?x=1",
      "example.com#frag",
      "example.com\r\nx: y",
      "exa mple.com",
      "a".repeat(300),
      "example.com:99999",
      "[not-ipv6]",
      "example..com",
      "-bad.example",
      "bad-.example",
      "example.com:",
    ]) {
      expect(resolveForwardedHost(fakeHeaders(bad), true)).toBeUndefined()
    }
  })

  test("absoluteUrl rejects protocol-relative and external paths", () => {
    const app = createApp().get("/", (ctx) => {
      const paths = ["//evil.example", "https://evil.example/x", "/\\evil.example", "/ok"]
      return Response.json(
        paths.map((path) => {
          try {
            return absoluteUrl(ctx, path)
          } catch {
            return "rejected"
          }
        }),
      )
    })
    return withApp(app, async (base) => {
      const res = await fetch(base + "/", {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "public.example.com",
        },
      })
      expect(await res.json()).toEqual([
        "rejected",
        "rejected",
        "rejected",
        `${base}/ok`,
      ])
    })
  })

  test("malformed forwarded host falls back to req.url host", async () => {
    const app = createApp()
      .use(clientIp({ trustProxy: true }))
      .get("/", (ctx) => Response.json({ url: absoluteUrl(ctx, "/x") }))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/", {
        headers: { "x-forwarded-host": "evil.example/path" },
      })
      expect(await res.json()).toEqual({ url: base + "/x" })
    })
  })

  test("IPv6 hosts, ports, and extra validation branches", () => {
    const host = (value: string, trust: boolean | number = true) =>
      resolveForwardedHost(
        { get: (name: string) => (name === "x-forwarded-host" ? value : null) } as Headers,
        trust,
      )
    expect(host("[::1]:8080")).toBe("[::1]:8080")
    expect(host("[::1]")).toBe("[::1]")
    expect(host("[::1]:bad")).toBeUndefined()
    expect(host("[::1")).toBeUndefined()
    expect(host("example.com:0")).toBeUndefined()
    expect(host("exa_mple.com")).toBeUndefined()
    expect(host("example.com:")).toBeUndefined()
    expect(host("example.com:80:90")).toBeUndefined()
    expect(() => resolveForwardedProto(new Headers(), -1)).toThrow(TypeError)
    expect(() => resolveForwardedHost(new Headers(), 1.5)).toThrow(TypeError)
  })

  test("isSecure/absoluteUrl handle https, non-http, and invalid URLs", () => {
    const ctx = (url: string) =>
      ({
        req: { url },
        params: {},
        state: {},
        signal: new AbortController().signal,
      }) as any
    expect(isSecure(ctx("https://example.com/"))).toBe(true)
    expect(isSecure(ctx("http://example.com/"))).toBe(false)
    expect(isSecure(ctx("ftp://example.com/"))).toBe(false)
    expect(isSecure(ctx("not a url"))).toBe(false)
    expect(absoluteUrl(ctx("not a url"), "/x")).toBe("http://localhost/x")
    expect(() => absoluteUrl(ctx("http://x/"), 123 as any)).toThrow(TypeError)
  })

  test("trusted forwarded http makes isSecure false even over https request URL", async () => {
    const app = createApp()
      .use(clientIp({ trustProxy: true }))
      .get("/", (ctx) =>
        Response.json({
          secure: isSecure(ctx),
          url: absoluteUrl(ctx, "/x"),
        }),
      )
    await withApp(app, async (base) => {
      const res = await fetch(base + "/", {
        headers: { "x-forwarded-proto": "http", "x-forwarded-host": "internal.local" },
      })
      expect(await res.json()).toEqual({
        secure: false,
        url: "http://internal.local/x",
      })
    })
  })
})
