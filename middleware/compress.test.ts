import { describe, expect, test } from "bun:test"
import { createApp, compress, type App } from "../index.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

const bigJson = () => Response.json({ data: "x".repeat(10_000) })

describe("compress", () => {
  test("gzip-compresses large JSON responses", async () => {
    const app = createApp().use(compress()).get("/big", bigJson)
    await withApp(app, async (base) => {
      const res = await fetch(base + "/big", {
        headers: { "accept-encoding": "gzip" },
      })
      expect(res.headers.get("content-encoding")).toBe("gzip")
      const body = (await res.json()) as { data: string }
      expect(body.data.length).toBe(10_000)
    })
  })

  test("leaves small responses uncompressed", async () => {
    const app = createApp().use(compress()).get("/small", () => Response.json({ ok: true }))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/small", {
        headers: { "accept-encoding": "gzip" },
      })
      expect(res.headers.get("content-encoding")).toBeNull()
    })
  })

  test("respects the threshold", async () => {
    const app = createApp()
      .use(compress({ threshold: 5_000 }))
      .get("/big", bigJson)
    await withApp(app, async (base) => {
      const res = await fetch(base + "/big", {
        headers: { "accept-encoding": "gzip" },
      })
      expect(res.headers.get("content-encoding")).toBe("gzip")
    })
  })

  test("does not compress when the client does not accept gzip", async () => {
    const app = createApp().use(compress()).get("/big", bigJson)
    await withApp(app, async (base) => {
      const res = await fetch(base + "/big", {
        headers: { "accept-encoding": "identity" },
      })
      expect(res.headers.get("content-encoding")).toBeNull()
    })
  })

  test("adds vary: accept-encoding", async () => {
    const app = createApp().use(compress()).get("/big", bigJson)
    await withApp(app, async (base) => {
      const res = await fetch(base + "/big", {
        headers: { "accept-encoding": "gzip" },
      })
      const vary = res.headers.get("vary")?.split(",").map((s) => s.trim())
      expect(vary).toContain("accept-encoding")
    })
  })

  test("passes through responses over maxSize", async () => {
    const app = createApp()
      .use(compress({ maxSize: 1024 }))
      .get("/big", () => new Response("x".repeat(10_000), { headers: { "content-type": "text/plain" } }))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/big", {
        headers: { "accept-encoding": "gzip" },
      })
      expect(res.headers.get("content-encoding")).toBeNull()
      expect((await res.text()).length).toBe(10_000)
    })
  })

  test("compresses unknown-length streams", async () => {
    const app = createApp()
      .use(compress())
      .get("/stream", () => new Response(
        (async function* () { for (let i = 0; i < 2000; i++) yield "chunk-data " })(),
        { headers: { "content-type": "text/plain" } },
      ))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/stream", {
        headers: { "accept-encoding": "gzip" },
      })
      expect(res.headers.get("content-encoding")).toBe("gzip")
      const text = await res.text()
      expect(text.length).toBe(22_000)
    })
  })
})
