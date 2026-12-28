import { describe, expect, test } from "bun:test"
import { createApp, type Middleware } from "../index.ts"
import { derive } from "./derive.ts"
import { runMiddleware } from "../test/helpers.ts"

describe("derive", () => {
  test("merges sync derived values into state for downstream middleware and handler", async () => {
    const order: string[] = []
    const app = createApp<{ count: number }>({ count: 1 })
      .use(
        derive(({ req }) => {
          order.push("derive")
          return { user: req.headers.get("x-user") ?? "anonymous", role: "member" }
        }),
      )
      .get("/me", ({ state }) => {
        order.push("handler")
        return Response.json({ user: state.user, role: state.role, count: state.count })
      })

    const res = await app.request("/me", { headers: { "x-user": "alice" } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ user: "alice", role: "member", count: 1 })
    expect(order).toEqual(["derive", "handler"])
  })

  test("awaits async derive callbacks", async () => {
    const app = createApp().get(
      "/async/:id",
      derive(async ({ params }) => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return { tenant: `t-${params.id}` }
      }),
      ({ state }) => Response.json({ tenant: state.tenant }),
    )
    const res = await app.request("/async/42")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ tenant: "t-42" })
  })

  test("existing state keys are preserved unless overwritten", async () => {
    const middleware = derive(() => ({ added: 2, keep: "new" })) as unknown as Middleware<
      Record<string, unknown>
    >
    const { ctx, response } = await runMiddleware(middleware, {
      state: { keep: "old", untouched: true },
      terminal: (c) => Response.json(c!.state),
    })
    expect(await response.json()).toEqual({ keep: "new", untouched: true, added: 2 })
    expect(ctx.state).toEqual({ keep: "new", untouched: true, added: 2 })
  })

  test("copies own enumerable symbol keys but ignores non-enumerable properties", async () => {
    const symbol = Symbol("token")
    const derived = { visible: 1 } as Record<PropertyKey, unknown>
    derived[symbol] = "secret"
    Object.defineProperty(derived, "hidden", { value: 2, enumerable: false })
    const { ctx } = await runMiddleware(derive(() => derived))
    expect(ctx.state.visible).toBe(1)
    expect((ctx.state as any)[symbol]).toBe("secret")
    expect("hidden" in ctx.state).toBe(false)
  })

  test("composes with route-level middleware state typing and runs in explicit order", async () => {
    const app = createApp()
      .post(
        "/items",
        derive(({ req }) => ({ requestLine: req.method })),
        ({ state }) => Response.json({ requestLine: state.requestLine }),
      )
    const res = await app.request("/items", { method: "POST" })
    expect(await res.json()).toEqual({ requestLine: "POST" })
  })

  test("non-object results reject with TypeError without calling downstream", async () => {
    for (const bad of [null, undefined, "str", 42, true, [], () => ({})]) {
      let called = false
      const middleware = derive(() => bad as any) as Middleware
      await expect(
        runMiddleware(middleware, {
          terminal: () => {
            called = true
            return new Response("ok")
          },
        }),
      ).rejects.toThrow(TypeError)
      expect(called).toBe(false)
    }
  })

  test("rejects dangerous keys before mutating state", async () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const result = Object.create(null) as Record<string, unknown>
      result.safe = 1
      result[key] = "polluted"
      const state: Record<string, unknown> = { original: true }
      await expect(
        runMiddleware(derive(() => result), {
          state,
          terminal: () => new Response("ok"),
        }),
      ).rejects.toThrow(TypeError)
      expect(state).toEqual({ original: true })
      expect(({} as any).polluted).toBeUndefined()
    }
  })

  test("callback throws and async rejections propagate", async () => {
    await expect(
      runMiddleware(derive(() => {
        throw new Error("sync derive boom")
      })),
    ).rejects.toThrow("sync derive boom")
    await expect(
      runMiddleware(derive(async () => {
        throw new Error("async derive boom")
      })),
    ).rejects.toThrow("async derive boom")
  })

  test("non-function callback throws at construction", () => {
    expect(() => derive(null as any)).toThrow(TypeError)
    expect(() => derive({} as any)).toThrow(TypeError)
  })
})
