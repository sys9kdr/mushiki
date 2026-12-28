import { describe, expect, test } from "bun:test"
import { createApp, type App } from "../index.ts"
import { csrf } from "./csrf.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

function csrfApp(options?: Parameters<typeof csrf>[0]) {
  return createApp()
    .use(csrf(options))
    .get("/", () => new Response("ok"))
    .post("/transfer", () => new Response("done"))
}

describe("csrf", () => {
  test("safe methods pass without any origin signal", async () => {
    await withApp(csrfApp(), async (base) => {
      expect((await fetch(base + "/")).status).toBe(200)
      expect((await fetch(base + "/", { method: "HEAD" })).status).toBe(200)
    })
  })

  test("same-origin POST passes", async () => {
    await withApp(csrfApp(), async (base) => {
      const res = await fetch(base + "/transfer", {
        method: "POST",
        headers: { origin: base },
      })
      expect(res.status).toBe(200)
    })
  })

  test("cross-origin POST is rejected with 403", async () => {
    await withApp(csrfApp(), async (base) => {
      const res = await fetch(base + "/transfer", {
        method: "POST",
        headers: { origin: "https://evil.example.com" },
      })
      expect(res.status).toBe(403)
    })
  })

  test("POST with no origin signal is rejected by default", async () => {
    await withApp(csrfApp(), async (base) => {
      expect((await fetch(base + "/transfer", { method: "POST" })).status).toBe(403)
    })
  })

  test("allowMissingOrigin lets signal-less POSTs through", async () => {
    await withApp(csrfApp({ allowMissingOrigin: true }), async (base) => {
      expect((await fetch(base + "/transfer", { method: "POST" })).status).toBe(200)
    })
  })

  test("allowlisted origin passes, other origins still fail", async () => {
    await withApp(csrfApp({ allowedOrigins: ["https://app.example.com"] }), async (base) => {
      const ok = await fetch(base + "/transfer", {
        method: "POST",
        headers: { origin: "https://app.example.com" },
      })
      expect(ok.status).toBe(200)
      const ng = await fetch(base + "/transfer", {
        method: "POST",
        headers: { origin: "https://other.example.com" },
      })
      expect(ng.status).toBe(403)
    })
  })

  test("custom onForbidden response", async () => {
    await withApp(
      csrfApp({ onForbidden: () => Response.json({ error: "csrf" }, { status: 403 }) }),
      async (base) => {
        const res = await fetch(base + "/transfer", {
          method: "POST",
          headers: { origin: "https://evil.example.com" },
        })
        expect(res.status).toBe(403)
        expect(await res.json()).toEqual({ error: "csrf" })
      },
    )
  })
})
