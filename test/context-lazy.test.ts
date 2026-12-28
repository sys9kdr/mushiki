import { describe, expect, test } from "bun:test"
import { createApp, forkContext } from "../index.ts"
import { combine } from "../middleware/combine.ts"
import { testContext } from "./helpers.ts"

describe("lazy ctx.path and ctx.query", () => {
  test("exposes cached pathname and URLSearchParams helpers", async () => {
    const app = createApp()
      .get("/users/:id", (ctx) =>
        Response.json({
          path: ctx.path,
          query: ctx.query.get("q"),
          tag: ctx.query.getAll("tag"),
          plus: ctx.query.get("plus"),
        }),
      )
    const res = await app.request("/users/42?q=hello+world&tag=a&tag=b&plus=a%2Bb")
    expect(await res.json()).toEqual({
      path: "/users/42",
      query: "hello world",
      tag: ["a", "b"],
      plus: "a+b",
    })
  })

  test("normalizes repeated leading slashes and caches per request", async () => {
    const app = createApp().get("/*", (ctx) => Response.json({ path: ctx.path }))
    const res = await app.request("http://localhost//a//b?x=1")
    expect(await res.json()).toEqual({ path: "/a//b" })

    const ctx = testContext({ req: new Request("http://x/p?x=1&y=2") })
    expect(ctx.path).toBe("/p")
    expect(ctx.query).toBeInstanceOf(URLSearchParams)
    expect(ctx.query.get("x")).toBe("1")
    expect(ctx.query).toBe(ctx.query)
    expect(ctx.path).toBe(ctx.path)

    const forked = forkContext(ctx, { route: "/p" })
    expect(forked.path).toBe("/p")
    expect(forked.query.get("y")).toBe("2")
  })

  test("replacement contexts restore path and query", async () => {
    const app = createApp()
      .use(
        combine((ctx, next) => {
          // Touch lazy accessors before replacing so they are materialized.
          void ctx.path
          void ctx.query
          return next({ ...ctx, route: "/replaced" } as any)
        }),
      )
      .get("/replace", (ctx) => Response.json({ path: ctx.path, q: ctx.query.get("q") }))
    const res = await app.request("/replace?q=1")
    expect(await res.json()).toEqual({ path: "/replace", q: "1" })
  })
})
