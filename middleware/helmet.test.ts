import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { helmet } from "./helmet.ts"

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

  test("sets a conservative Permissions-Policy by default", async () => {
    await withHelmet(async (base) => {
      const res = await fetch(base + "/data")
      const policy = res.headers.get("permissions-policy")!
      expect(policy).toContain("camera=()")
      expect(policy).toContain("clipboard-read=()")
      expect(policy).toContain("keyboard-lock=()")
      expect(policy).toContain("pointer-lock=()")
      expect(policy).toContain("screen-wake-lock=()")
      expect(policy).toContain("microphone=()")
      expect(policy).toContain("geolocation=()")
      expect(policy).toContain("payment=()")
      expect(policy).toContain("usb=()")
      // Features whose disabling breaks common apps stay unrestricted.
      expect(policy).not.toContain("autoplay")
      expect(policy).not.toContain("fullscreen")
      expect(policy).not.toContain("publickey-credentials-get")
    })
  })

  test("permissionsPolicy directives merge, override, and remove", async () => {
    await withHelmet(
      async (base) => {
        const res = await fetch(base + "/data")
        const policy = res.headers.get("permissions-policy")!
        expect(policy).toContain("camera=(self)")
        expect(policy).toContain('payment=(self "https://pay.example.com")')
        expect(policy).not.toContain("microphone")
        expect(policy).toContain("geolocation=()")
      },
      {
        permissionsPolicy: {
          camera: ["self"],
          payment: ["self", "https://pay.example.com"],
          microphone: false,
        },
      },
    )
  })

  test("permissionsPolicy false disables the header", async () => {
    await withHelmet(
      async (base) => {
        const res = await fetch(base + "/data")
        expect(res.headers.get("permissions-policy")).toBeNull()
      },
      { permissionsPolicy: false },
    )
  })

  test("invalid permissionsPolicy throws at construction", () => {
    expect(() => helmet({ permissionsPolicy: { Camera: [] } })).toThrow(TypeError)
    expect(() => helmet({ permissionsPolicy: { camera: ["example.com"] } })).toThrow(TypeError)
    expect(() => helmet({ permissionsPolicy: { camera: ["https://x.example/path"] } })).toThrow(
      TypeError,
    )
    expect(() => helmet({ permissionsPolicy: { camera: "self" as any } })).toThrow(TypeError)
    expect(() => helmet({ permissionsPolicy: [] as any })).toThrow(TypeError)
  })

  test("cross-origin-embedder-policy credentialless option", async () => {
    await withHelmet(
      async (base) => {
        const res = await fetch(base + "/data")
        expect(res.headers.get("cross-origin-embedder-policy")).toBe("credentialless")
      },
      { crossOriginEmbedderPolicy: "credentialless" },
    )
    await withHelmet(
      async (base) => {
        const res = await fetch(base + "/data")
        expect(res.headers.get("cross-origin-embedder-policy")).toBe("require-corp")
      },
      { crossOriginEmbedderPolicy: "require-corp" },
    )
    expect(() => helmet({ crossOriginEmbedderPolicy: "banana" as any })).toThrow(TypeError)
  })

  test("downstream Permissions-Policy wins over the helmet default", async () => {
    const app = createApp()
      .use(helmet())
      .get("/data", () =>
        Response.json({ ok: true }, { headers: { "Permissions-Policy": "camera=(self)" } }),
      )
    const server = Bun.serve({ port: 0, ...app.toBun() })
    try {
      const res = await fetch(`http://localhost:${server.port}/data`)
      expect(res.headers.get("permissions-policy")).toBe("camera=(self)")
    } finally {
      server.stop()
    }
  })

  test("preserves multiple Set-Cookie headers and cached header templates", async () => {
    const mw = helmet()
    const source = new Response("ok", {
      headers: [
        ["set-cookie", "a=1; Path=/"],
        ["set-cookie", "b=2; Path=/"],
      ],
    })
    const ctx = () => ({ req: new Request("http://x/"), params: {}, state: {} }) as any
    const first = await mw(ctx(), () => source)
    expect(first.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"])
    expect(first.headers.get("content-security-policy")).toBeTruthy()
    first.headers.set("x-content-type-options", "changed")
    const second = await mw(ctx(), () => new Response("ok"))
    expect(second.headers.get("x-content-type-options")).toBe("nosniff")
    expect(source.headers.get("x-content-type-options")).toBeNull()
  })

  test("leaves X-Powered-By intact when disabled", async () => {
    const mw = helmet({ xPoweredBy: false })
    const res = await mw(
      { req: new Request("http://x/"), params: {}, state: {} } as any,
      () => new Response("ok", { headers: { "x-powered-by": "test" } }),
    )
    expect(res.headers.get("x-powered-by")).toBe("test")
  })

  test("passes through undefined results on WebSocket upgrades (sync and async)", async () => {
    const mw = helmet()
    const ctx = {
      req: new Request("http://x/ws", { headers: { upgrade: "websocket" } }),
      params: {},
      state: {},
    } as any
    expect(mw(ctx, () => undefined as any)).toBeUndefined()
    expect(await mw(ctx, async () => undefined as any)).toBeUndefined()
  })
})
