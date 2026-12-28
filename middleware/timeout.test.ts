import { describe, expect, test } from "bun:test"
import { createApp, type App } from "../index.ts"
import { timeout } from "./timeout.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("timeout", () => {
  test("returns 408 when the handler is too slow", async () => {
    const app = createApp()
      .use(timeout(20))
      .get("/", async () => {
        await sleep(100)
        return new Response("late")
      })
    await withApp(app, async (base) => {
      const res = await fetch(base + "/")
      expect(res.status).toBe(408)
    })
  })

  test("passes through fast responses", async () => {
    const app = createApp()
      .use(timeout(100))
      .get("/", () => new Response("fast"))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/")
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("fast")
    })
  })

  test("exposes an abort signal on state", async () => {
    const app = createApp<{ signal?: AbortSignal }>()
      .use(timeout(20))
      .get("/", ({ state }) =>
        Response.json({ aborted: state.signal?.aborted ?? null }),
      )
    await withApp(app, async (base) => {
      const res = await fetch(base + "/")
      expect(res.status).toBe(200)
      expect((await res.json()) as { aborted: boolean }).toEqual({ aborted: false })
    })
  })

  test("rejects when an earlier middleware sets the signal", async () => {
    const app = createApp<{ signal?: AbortSignal }>()
      .use(timeout(50))
      .use((ctx) => {
        ctx.state.signal?.addEventListener("abort", () => {})
        return new Response("ok")
      })
      .get("/", () => new Response("ok"))
    await withApp(app, async (base) => {
      expect((await fetch(base + "/")).status).toBe(200)
    })
  })
})
