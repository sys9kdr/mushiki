import { describe, expect, test } from "bun:test"
import { createApp, cors } from "../index.ts"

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
