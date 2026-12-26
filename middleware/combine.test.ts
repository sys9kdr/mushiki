import { describe, expect, test } from "bun:test"
import {
  combine,
  createApp,
  derive,
  helmet,
  type Handler,
  type Middleware,
} from "../index.ts"
import { isSingleNext } from "./internal.ts"
import { runMiddleware, testContext } from "../test/helpers.ts"

describe("combine", () => {
  test("runs middleware and a terminal handler in order", async () => {
    const order: string[] = []
    const app = createApp().get(
      "/chain",
      combine(
        (ctx, next) => {
          order.push("mw1:before")
          return Promise.resolve(next(ctx)).then((response) => {
            order.push("mw1:after")
            return response
          })
        },
        (ctx, next) => {
          order.push("mw2")
          return next(ctx)
        },
        () => {
          order.push("handler")
          return new Response("done")
        },
      ),
    )
    const res = await app.request("/chain")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("done")
    expect(order).toEqual(["mw1:before", "mw2", "handler", "mw1:after"])
  })

  test("returns a middleware that continues to the downstream handler", async () => {
    const order: string[] = []
    const app = createApp()
      .use(
        combine(
          (ctx, next) => {
            order.push("a")
            return next(ctx)
          },
          (ctx, next) => {
            order.push("b")
            return next(ctx)
          },
        ),
      )
      .get("/", () => {
        order.push("handler")
        return new Response("ok")
      })
    const res = await app.request("/")
    expect(await res.text()).toBe("ok")
    expect(order).toEqual(["a", "b", "handler"])
  })

  test("merges middleware state and works at route level", async () => {
    const combined = combine(
      derive(() => ({ first: 1 })),
      derive(() => ({ second: "two" })),
    )
    const app = createApp().get("/state", combined, (ctx) =>
      Response.json({ first: ctx.state.first, second: ctx.state.second }),
    )
    const res = await app.request("/state")
    expect(await res.json()).toEqual({ first: 1, second: "two" })
  })

  test("short-circuits when a middleware returns without calling next", async () => {
    let secondCalled = false
    let handlerCalled = false
    const app = createApp()
      .use(
        combine(
          () => new Response("stop", { status: 403 }),
          (ctx, next) => {
            secondCalled = true
            return next(ctx)
          },
        ),
      )
      .get("/", () => {
        handlerCalled = true
        return new Response("ok")
      })
    const res = await app.request("/")
    expect(res.status).toBe(403)
    expect(await res.text()).toBe("stop")
    expect(secondCalled).toBe(false)
    expect(handlerCalled).toBe(false)
  })

  test("enforces the single-next guard per middleware", async () => {
    const combined = combine((_ctx, next) => {
      next()
      return next()
    })
    await expect(runMiddleware(combined)).rejects.toThrow(
      "next() called multiple times in the same middleware",
    )
  })

  test("restores lazy context fields after next(replacement)", async () => {
    let seenSignal: AbortSignal | undefined
    let seenParams: Record<string, string> | undefined
    const app = createApp<{ count: number }>({ count: 1 })
      .use(
        combine(
          (ctx, next) => {
            ctx.state.count = 2
            return next({ ...ctx, route: "/replaced" } as any)
          },
          (ctx, next) => {
            seenSignal = ctx.signal
            seenParams = ctx.params
            return next(ctx)
          },
        ),
      )
      .get("/replace", (ctx) =>
        Response.json({
          count: ctx.state.count,
          route: ctx.route,
          hasSignal: ctx.signal instanceof AbortSignal,
          hasParams: ctx.params !== undefined,
        }),
      )
    const res = await app.request("/replace")
    expect(await res.json()).toEqual({
      count: 2,
      route: "/replaced",
      hasSignal: true,
      hasParams: true,
    })
    expect(seenSignal).toBeInstanceOf(AbortSignal)
    expect(seenParams).toEqual({})
  })

  test("replacement contexts keep explicitly supplied fields", async () => {
    const app = createApp<{ a: number; b?: string }>()
      .use(
        combine((ctx, next) =>
          next({ ...ctx, state: { a: 9, b: "custom" } } as any),
        ),
      )
      .get("/", (ctx) => Response.json(ctx.state))
    const res = await app.request("/")
    expect(await res.json()).toEqual({ a: 9, b: "custom" })
  })

  test("propagates sync errors and async rejections unchanged", async () => {
    const syncApp = createApp()
      .onError((error) => new Response(`caught:${(error as Error).message}`, { status: 500 }))
      .get(
        "/sync",
        combine(
          () => {
            throw new Error("sync boom")
          },
          () => new Response("unreachable"),
        ),
      )
    const syncRes = await syncApp.request("/sync")
    expect(syncRes.status).toBe(500)
    expect(await syncRes.text()).toBe("caught:sync boom")

    const asyncApp = createApp()
      .onError((error) => new Response(`caught:${(error as Error).message}`, { status: 500 }))
      .get(
        "/async",
        combine(
          async (ctx, next) => next(ctx),
          async () => {
            throw new Error("async boom")
          },
        ),
      )
    const asyncRes = await asyncApp.request("/async")
    expect(asyncRes.status).toBe(500)
    expect(await asyncRes.text()).toBe("caught:async boom")
  })

  test("supports nested combine calls and single-argument forms", async () => {
    const order: string[] = []
    const app = createApp().get(
      "/nested",
      combine(
        combine(
          (ctx, next) => {
            order.push("inner1")
            return next(ctx)
          },
          (ctx, next) => {
            order.push("inner2")
            return next(ctx)
          },
        ),
        () => {
          order.push("handler")
          return new Response("nested")
        },
      ),
    )
    const res = await app.request("/nested")
    expect(await res.text()).toBe("nested")
    expect(order).toEqual(["inner1", "inner2", "handler"])

    const soloHandler: Handler = combine(() => new Response("solo"))
    expect(await (await soloHandler(testContext())).text()).toBe("solo")

    const soloMiddleware: Middleware = combine((ctx, next) => next(ctx))
    expect(isSingleNext(soloMiddleware)).toBe(true)
    const { response } = await runMiddleware(soloMiddleware)
    expect(await response.text()).toBe("ok")
  })

  test("preserves finalizer hooks from composed middleware", async () => {
    const app = createApp()
      .use(
        combine(
          helmet(),
          (ctx, next) => next(ctx),
        ),
      )
      .get("/ok", () => new Response("ok"))
    const ok = await app.request("/ok")
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff")
    const missing = await app.request("/missing")
    expect(missing.status).toBe(404)
    expect(missing.headers.get("x-content-type-options")).toBe("nosniff")
  })

  test("rejects invalid arguments and missing terminals", () => {
    expect(() => (combine as any)()).toThrow(TypeError)
    expect(() => combine(null as any)).toThrow(TypeError)
    expect(() => combine((() => new Response("ok")) as any, 1 as any)).toThrow(TypeError)
    const middlewareOnly = combine((_ctx, next) => next())
    expect(() => (middlewareOnly as any)(testContext())).toThrow(/terminal handler/)
  })
})
