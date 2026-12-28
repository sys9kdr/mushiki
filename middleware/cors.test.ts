import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { cors } from "./cors.ts"

async function withCors(fn: (base: string) => Promise<void>, options?: Parameters<typeof cors>[0]) {
  const app = createApp().use(cors(options))
  app.get("/data", () => Response.json({ ok: true }))
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

describe("cors", () => {
  test("default reflects * for simple requests", async () => {
    await withCors(async (base) => {
      const res = await fetch(base + "/data")
      expect(res.headers.get("access-control-allow-origin")).toBe("*")
    })
  })

  test("allows credentials with reflected origin", async () => {
    await withCors(
      async (base) => {
        const res = await fetch(base + "/data", {
          headers: { origin: "https://app.example.com" },
        })
        expect(res.headers.get("access-control-allow-origin")).toBe("https://app.example.com")
        expect(res.headers.get("access-control-allow-credentials")).toBe("true")
        expect(res.headers.get("vary")?.split(",").map((s) => s.trim())).toContain("Origin")
      },
      { credentials: true, origin: true },
    )
  })

  test("rejects origins not in the allowlist", async () => {
    await withCors(
      async (base) => {
        const res = await fetch(base + "/data", {
          headers: { origin: "https://evil.example.com" },
        })
        expect(res.headers.get("access-control-allow-origin")).toBeNull()
      },
      { origin: "https://ok.example.com" },
    )
  })

  test("accepts allowlist origin", async () => {
    await withCors(
      async (base) => {
        const res = await fetch(base + "/data", {
          headers: { origin: "https://ok.example.com" },
        })
        expect(res.headers.get("access-control-allow-origin")).toBe("https://ok.example.com")
      },
      { origin: "https://ok.example.com" },
    )
  })

  test("preflight returns 204 with allow headers", async () => {
    await withCors(
      async (base) => {
        const res = await fetch(base + "/data", {
          method: "OPTIONS",
          headers: {
            origin: "https://app.example.com",
            "access-control-request-method": "POST",
            "access-control-request-headers": "content-type, authorization",
          },
        })
        expect(res.status).toBe(204)
        expect(res.headers.get("access-control-allow-methods")).toContain("POST")
        expect(res.headers.get("access-control-allow-headers")).toBe(
          "content-type, authorization",
        )
      },
      { credentials: true, origin: true },
    )
  })

  test("preflight uses explicit allowedHeaders and maxAge", async () => {
    await withCors(
      async (base) => {
        const res = await fetch(base + "/data", {
          method: "OPTIONS",
          headers: {
            origin: "https://app.example.com",
            "access-control-request-method": "DELETE",
            "access-control-request-headers": "x-something",
          },
        })
        expect(res.headers.get("access-control-allow-methods")).toBe("GET,POST")
        expect(res.headers.get("access-control-allow-headers")).toBe("content-type")
        expect(res.headers.get("access-control-max-age")).toBe("600")
      },
      { methods: ["GET", "POST"], allowedHeaders: ["content-type"], maxAge: 600 },
    )
  })

  test("exposedHeaders set on normal responses", async () => {
    await withCors(
      async (base) => {
        const res = await fetch(base + "/data")
        expect(res.headers.get("access-control-expose-headers")).toBe("x-total-count")
      },
      { exposedHeaders: ["x-total-count"] },
    )
  })

  test("rebuilds the response when downstream headers are immutable", async () => {
    const original = new Response("ok", { headers: { "x-original": "1" } })
    const realHeaders = original.headers
    const immutable = new Proxy(realHeaders, {
      get(target, prop) {
        if (prop === "set" || prop === "append" || prop === "delete") {
          return () => {
            throw new TypeError("immutable headers")
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
    Object.defineProperty(original, "headers", { value: immutable })
    const mw = cors({ origin: "https://app.example.com" })
    const res = await mw(
      { req: new Request("http://x/", { headers: { origin: "https://app.example.com" } }) } as any,
      async () => original,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("access-control-allow-origin")).toBe("https://app.example.com")
    expect(res.headers.get("x-original")).toBe("1")
    expect(await res.text()).toBe("ok")
  })

  test("wildcard fast path overwrites downstream headers and rejects joined origins", async () => {
    const mw = cors()
    const downstream = new Response("ok", {
      headers: {
        "access-control-allow-origin": "https://evil.example",
        "access-control-allow-credentials": "true",
        "access-control-expose-headers": "x-keep",
      },
    })
    const allowed = await mw(
      { req: new Request("http://x/", { headers: { origin: "https://ok.example" } }) } as any,
      async () => downstream,
    )
    expect(allowed.headers.get("access-control-allow-origin")).toBe("*")
    expect(allowed.headers.get("access-control-allow-credentials")).toBeNull()
    expect(allowed.headers.get("access-control-expose-headers")).toBe("x-keep")

    const denied = await mw(
      {
        req: new Request("http://x/", {
          headers: { origin: "https://a.example, https://b.example" },
        }),
      } as any,
      async () =>
        new Response("ok", {
          headers: {
            "access-control-allow-origin": "https://evil.example",
            "access-control-allow-credentials": "true",
            "access-control-expose-headers": "x-keep",
          },
        }),
    )
    expect(denied.headers.get("access-control-allow-origin")).toBeNull()
    expect(denied.headers.get("access-control-allow-credentials")).toBeNull()
    expect(denied.headers.get("access-control-expose-headers")).toBeNull()
  })

  test("passes through undefined results on WebSocket upgrades (sync and async)", async () => {
    const mw = cors()
    const ctx = {
      req: new Request("http://x/ws", {
        headers: { origin: "https://app.example.com", upgrade: "websocket" },
      }),
      params: {},
      state: {},
    } as any
    expect(mw(ctx, () => undefined as any)).toBeUndefined()
    expect(await mw(ctx, async () => undefined as any)).toBeUndefined()
  })

  test("does not run on preflight when origin is disallowed", async () => {
    await withCors(
      async (base) => {
        const res = await fetch(base + "/data", {
          method: "OPTIONS",
          headers: {
            origin: "https://evil.example.com",
            "access-control-request-method": "POST",
          },
        })
        expect(res.headers.get("access-control-allow-origin")).toBeNull()
      },
      { origin: "https://ok.example.com" },
    )
  })
})
