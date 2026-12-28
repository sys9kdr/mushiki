import { describe, expect, test } from "bun:test"
import { createApp, type App } from "../index.ts"
import { health } from "./health.ts"

describe("lifecycle", () => {
  test("onStart hook receives the running server", async () => {
    let seen: Bun.Server<any> | undefined
    const app = createApp()
      .onStart((server) => {
        seen = server
      })
      .get("/", () => new Response("ok"))

    const server = await app.start({ port: 0 })
    try {
      expect(seen).toBeDefined()
      expect(seen!.port).toBe(server.port)
      expect(server.url).toBeInstanceOf(URL)
      const res = await fetch(`http://localhost:${server.port}`)
      expect(await res.text()).toBe("ok")
    } finally {
      server.stop()
    }
  })

  test("onStart hooks run in registration order", async () => {
    const order: string[] = []
    const app = createApp()
      .onStart(() => {
        order.push("first")
      })
      .onStart(() => {
        order.push("second")
      })
      .get("/", () => new Response("ok"))

    const server = await app.start({ port: 0 })
    server.stop()
    expect(order).toEqual(["first", "second"])
  })
})

describe("health", () => {
  async function withApp(app: App<any>, fn: (base: string) => Promise<void>) {
    const server = Bun.serve({ port: 0, ...app.toBun() })
    try {
      await fn(`http://localhost:${server.port}`)
    } finally {
      server.stop()
    }
  }

  test("returns 200 by default", async () => {
    const app = createApp().plugin(health())
    await withApp(app, async (base) => {
      const res = await fetch(base + "/health")
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ status: "ok" })
    })
  })

  test("custom path", async () => {
    const app = createApp().plugin(health({ path: "/live" }))
    await withApp(app, async (base) => {
      expect((await fetch(base + "/live")).status).toBe(200)
      expect((await fetch(base + "/health")).status).toBe(404)
    })
  })

  test("readiness gate returns 503 when not ready", async () => {
    let ready = false
    const app = createApp().plugin(health({ readiness: () => ready }))
    await withApp(app, async (base) => {
      expect((await fetch(base + "/health")).status).toBe(503)
      ready = true
      expect((await fetch(base + "/health")).status).toBe(200)
    })
  })
})
