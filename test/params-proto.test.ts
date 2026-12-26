import { afterEach, describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"

const servers: ReturnType<typeof Bun.serve>[] = []

afterEach(() => {
  for (const server of servers) server.stop(true)
  servers.length = 0
})

describe("dangerous route parameter names", () => {
  test("__proto__ is captured as an own param in app.request()", async () => {
    const app = createApp().get("/:__proto__", ({ params }) =>
      Response.json({
        own: Object.hasOwn(params, "__proto__"),
        value: params["__proto__"] ?? null,
        prototype: Object.getPrototypeOf(params) === Object.prototype,
      }),
    )
    const res = await app.request("/safe-value")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      own: true,
      value: "safe-value",
      prototype: true,
    })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  test("__proto__ survives middleware params clones in app.request()", async () => {
    const app = createApp()
      .use((ctx, next) => {
        ;(ctx.params as Record<string, string>).touched = "1"
        return next(ctx)
      })
      .get("/items/:__proto__", ({ params }) =>
        Response.json({
          own: Object.hasOwn(params, "__proto__"),
          value: params["__proto__"] ?? null,
          touched: params.touched ?? null,
        }),
      )
    const res = await app.request("/items/item-1")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      own: true,
      value: "item-1",
      touched: "1",
    })
  })

  test("__proto__ route param reaches a real Bun.serve route", async () => {
    const app = createApp().get("/real/:__proto__", ({ params }) =>
      Response.json({
        own: Object.hasOwn(params, "__proto__"),
        value: params["__proto__"] ?? null,
      }),
    )
    const server = Bun.serve({ port: 0, ...app.toBun() })
    servers.push(server)
    const res = await fetch(`http://localhost:${server.port}/real/value`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ own: true, value: "value" })
  })
})
