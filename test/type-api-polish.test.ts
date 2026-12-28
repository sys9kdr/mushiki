import { describe, expect, test } from "bun:test"
import { createApp, createAppWithOptions } from "../index.ts"
import { defineRequestBodyMeta, defineResponseMeta } from "../middleware/route-meta.ts"
import { isRequestBodyMeta, isResponseMeta } from "../middleware/openapi-shared.ts"

describe("type/API polish", () => {
  test("createAppWithOptions always treats its argument as options", async () => {
    const app = createAppWithOptions<{ count: number }>({
      basePath: "/api",
      initialState: { count: 5 },
    })
    app.get("/count", (ctx) => Response.json({ count: ctx.state.count }))
    expect(await (await app.request("/api/count")).json()).toEqual({ count: 5 })
  })

  test("createAppWithOptions preserves state objects with option-like keys", async () => {
    const app = createAppWithOptions<{
      basePath: string
      trailingSlash: string
      initialState: string
      strict: boolean
    }>({
      initialState: {
        basePath: "/state-base",
        trailingSlash: "ignore",
        initialState: "state-value",
        strict: false,
      },
    })
    app.get("/state", (ctx) => Response.json(ctx.state))
    expect((await app.request("/state/")).status).toBe(404)
    expect(await (await app.request("/state")).json()).toEqual({
      basePath: "/state-base",
      trailingSlash: "ignore",
      initialState: "state-value",
      strict: false,
    })
  })

  test("createAppWithOptions validates its options argument", () => {
    expect(() => createAppWithOptions(null as any)).toThrow(TypeError)
    expect(() => createAppWithOptions([] as any)).toThrow(TypeError)
    expect(() => createAppWithOptions("bad" as any)).toThrow(TypeError)
    expect(createAppWithOptions()).toBeDefined()
  })

  test("createApp keeps its runtime options/state key heuristic", async () => {
    const heuristicOptions = createApp<{ basePath: string }>({ basePath: "/v1" })
    heuristicOptions.get("/x", () => new Response("ok"))
    expect((await heuristicOptions.request("/v1/x")).status).toBe(200)

    const explicitState = createApp<{ basePath: string }>(
      { basePath: "/state" },
      {},
    )
    explicitState.get("/state", (ctx) => new Response(ctx.state.basePath))
    expect(await (await explicitState.request("/state")).text()).toBe("/state")
  })

  test("branded metadata helpers are exported from the root entry", () => {
    const response = defineResponseMeta({
      description: "OK",
      type: "string",
    } as any)
    const body = defineRequestBodyMeta({
      description: "Body",
      type: "object",
    } as any)
    expect(isResponseMeta(response)).toBe(true)
    expect(isRequestBodyMeta(body)).toBe(true)
  })
})
