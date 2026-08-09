import { describe, expect, test } from "bun:test"
import { createApp, helmet } from "../index.ts"

async function withHelmet(
  fn: (base: string) => Promise<void>,
  options?: Parameters<typeof helmet>[0],
) {
  const app = createApp().use(helmet(options))
  app.get("/data", () => Response.json({ ok: true }))
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

describe("helmet", () => {
  test("sets default security headers", async () => {
    await withHelmet(async (base) => {
      const res = await fetch(base + "/data")
      expect(res.headers.get("content-security-policy")).toContain("default-src 'self'")
      expect(res.headers.get("x-content-type-options")).toBe("nosniff")
      expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN")
      expect(res.headers.get("x-dns-prefetch-control")).toBe("off")
      expect(res.headers.get("x-permitted-cross-domain-policies")).toBe("none")
      expect(res.headers.get("x-xss-protection")).toBe("0")
      expect(res.headers.get("referrer-policy")).toBe("no-referrer")
      expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin")
      expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin")
      expect(res.headers.get("strict-transport-security")).toContain("max-age=15552000")
    })
  })

  test("does not set cross-origin-embedder-policy by default", async () => {
    await withHelmet(async (base) => {
      const res = await fetch(base + "/data")
      expect(res.headers.get("cross-origin-embedder-policy")).toBeNull()
    })
  })

  test("enables cross-origin-embedder-policy when asked", async () => {
    await withHelmet(
      async (base) => {
        const res = await fetch(base + "/data")
        expect(res.headers.get("cross-origin-embedder-policy")).toBe("require-corp")
      },
      { crossOriginEmbedderPolicy: true },
    )
  })

  test("custom content security policy directives", async () => {
    await withHelmet(
      async (base) => {
        const res = await fetch(base + "/data")
        const csp = res.headers.get("content-security-policy")
        expect(csp).toContain("script-src 'self' https://cdn.example.com")
        expect(csp).not.toContain("upgrade-insecure-requests")
      },
      {
        contentSecurityPolicy: {
          directives: {
            "script-src": ["'self'", "https://cdn.example.com"],
            "upgrade-insecure-requests": false,
          },
        },
      },
    )
  })

  test("custom hsts options", async () => {
    await withHelmet(
      async (base) => {
        const res = await fetch(base + "/data")
        expect(res.headers.get("strict-transport-security")).toBe(
          "max-age=63072000; includeSubDomains; preload",
        )
      },
      { hsts: { maxAge: 63072000, includeSubDomains: true, preload: true } },
    )
  })

  test("can disable individual headers", async () => {
    await withHelmet(
      async (base) => {
        const res = await fetch(base + "/data")
        expect(res.headers.get("content-security-policy")).toBeNull()
        expect(res.headers.get("x-frame-options")).toBeNull()
        expect(res.headers.get("referrer-policy")).toBeNull()
      },
      { contentSecurityPolicy: false, xFrameOptions: false, referrerPolicy: false },
    )
  })

  test("keeps response body intact", async () => {
    await withHelmet(async (base) => {
      const res = await fetch(base + "/data")
      expect(await res.json()).toEqual({ ok: true })
    })
  })
})
