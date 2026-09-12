import { describe, expect, test } from "bun:test"
import { createApp, body, type App } from "../index.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

function jsonApp() {
  return createApp<{ body?: unknown }>()
    .use(body())
    .post("/echo", ({ state }) => Response.json(state.body ?? null))
}

describe("body", () => {
  test("parses JSON bodies", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "alice", age: 30 }),
      })
      expect(await res.json()).toEqual({ name: "alice", age: 30 })
    })
  })

  test("parses urlencoded bodies", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "name=alice&age=30",
      })
      expect(await res.json()).toEqual({ name: "alice", age: "30" })
    })
  })

  test("treats text bodies as strings", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "plain text",
      })
      expect(await res.json()).toEqual("plain text")
    })
  })

  test("requests without a body still reach the handler", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", { method: "POST" })
      expect(res.status).toBe(200)
    })
  })

  test("invalid JSON returns 400", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      })
      expect(res.status).toBe(400)
    })
  })

  test("rejects bodies over the size limit", async () => {
    const app = createApp<{ body?: unknown }>()
      .use(body({ limit: 16 }))
      .post("/echo", ({ state }) => Response.json(state.body))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "this body is way too long",
      })
      expect(res.status).toBe(413)
    })
  })

  test("multipart is rejected", async () => {
    await withApp(jsonApp(), async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x" },
        body: "--x\r\n",
      })
      expect(res.status).toBe(400)
    })
  })

  test("rejects early when content-length lies", async () => {
    const app = createApp<{ body?: unknown }>()
      .use(body({ limit: 16 }))
      .post("/echo", ({ state }) => Response.json(state.body))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/echo", {
        method: "POST",
        headers: { "content-type": "text/plain", "content-length": "10" },
        body: "y".repeat(10_000),
      })
      expect(res.status).toBe(413)
    })
  })
})
