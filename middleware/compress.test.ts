import { describe, expect, test } from "bun:test"
import { createApp, type App } from "../index.ts"
import { compress } from "./compress.ts"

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

  test("rebuilds the response when downstream headers are immutable", async () => {
    const original = new Response("x".repeat(2000), {
      headers: { "content-type": "text/plain" },
    })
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
    const mw = compress({ threshold: 10 })
    const res = await mw(
      {
        req: new Request("http://x/", {
          headers: { "accept-encoding": "gzip" },
        }),
      } as any,
      async () => original,
    )
    expect(res.headers.get("content-encoding")).toBe("gzip")
    expect(res.headers.get("vary")).toContain("accept-encoding")
    const decoded = await new Response(
      res.body!.pipeThrough(new DecompressionStream("gzip")),
    ).text()
    expect(decoded.length).toBe(2000)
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

  test("passes through undefined results on WebSocket upgrades (sync and async)", async () => {
    const mw = compress()
    const ctx = {
      req: new Request("http://x/ws", { headers: { upgrade: "websocket" } }),
      params: {},
      state: {},
    } as any
    expect(mw(ctx, () => undefined as any)).toBeUndefined()
    expect(await mw(ctx, async () => undefined as any)).toBeUndefined()
  })
})
