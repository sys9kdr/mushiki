import { describe, expect, test } from "bun:test"
import { createApp, type RouteMeta } from "../index.ts"
import { resolveOperationMeta } from "../middleware/route-meta.ts"

describe("core audit cleanup", () => {
  test("array initial state is copied as an array per request", async () => {
    const app = createApp<number[]>([1, 2])
    app.use(async (ctx, next) => {
      ctx.state.push(9)
      return next(ctx)
    })
    app.get("/", (ctx) =>
      Response.json({ isArray: Array.isArray(ctx.state), state: ctx.state }),
    )

    expect(await (await app.request("/")).json()).toEqual({
      isArray: true,
      state: [1, 2, 9],
    })
    expect(await (await app.request("/")).json()).toEqual({
      isArray: true,
      state: [1, 2, 9],
    })
  })

  test("createApp treats a two-argument call with undefined options as state", async () => {
    const app = createApp<{ initialState: string }>(
      { initialState: "state" },
      undefined,
    )
    app.get("/", (ctx) => new Response(ctx.state.initialState))
    expect(await (await app.request("/")).text()).toBe("state")
  })

  test("initial state factories are not confused by an own l property", async () => {
    let calls = 0
    const factory = () => {
      calls++
      return { id: calls }
    }
    ;(factory as unknown as { l?: boolean }).l = true
    const app = createApp<{ id: number }>(factory)
    app.get("/", (ctx) => Response.json(ctx.state))

    expect(await (await app.request("/")).json()).toEqual({ id: 1 })
    expect(await (await app.request("/")).json()).toEqual({ id: 2 })
    expect(calls).toBe(2)
  })

  test("async onError resolving to a non-Response falls back to the default handler", async () => {
    const app = createApp()
      .onError(async () => "not a response" as unknown as Response)
      .get("/", () => {
        throw new Error("boom")
      })
    const originalError = console.error
    console.error = () => {}
    try {
      const res = await app.request("/")
      expect(res.status).toBe(500)
      expect(await res.text()).toContain("error handler must return a Response")
    } finally {
      console.error = originalError
    }
  })

  test("resolveOperationMeta does not return a stale cached object", () => {
    const meta: RouteMeta = {
      summary: "base",
      tags: ["a"],
      responses: { "200": { description: "OK" } },
      extensions: { "x-a": 1 },
    }
    const resolved = resolveOperationMeta(meta, "GET")!
    expect(resolved).not.toBe(resolveOperationMeta(meta, "GET")!)
    resolved.summary = "changed"

    meta.summary = "updated"
    expect(resolveOperationMeta(meta, "GET")!.summary).toBe("updated")
    expect(resolveOperationMeta(meta, "POST")!.summary).toBe("updated")
  })

  test("mounted WebSocket routes keep their composite handler and route index", () => {
    const sub = createApp().wsRoute("/ws", { message() {} })
    const parent = createApp().route("/api", sub)
    const config = parent.toBun()
    expect(config.websocket).toBeDefined()
    expect(typeof (config.websocket as { message?: unknown })?.message).toBe(
      "function",
    )
    expect(typeof config.routes["/api/ws"]?.GET).toBe("function")

    const dup = createApp({ duplicateRoutes: "error" })
    dup.wsRoute("/ws", { message() {} })
    expect(() => dup.get("/ws", () => new Response("http"))).toThrow(
      /duplicate route/,
    )
  })
})
