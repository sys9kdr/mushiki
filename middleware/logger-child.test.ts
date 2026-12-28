import { describe, expect, test } from "bun:test"
import { createApp, forkContext, type ChildLogger, type LogEntry } from "../index.ts"
import { combine } from "./combine.ts"
import { logger } from "./logger.ts"
import { observe } from "./observe.ts"
import { requestId } from "./request-id.ts"

function silenced<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error
  console.error = () => {}
  return fn().finally(() => {
    console.error = original
  })
}

describe("logger child", () => {
  test("disabled by default adds nothing to ctx or state", async () => {
    let hasLog = true
    let stateHasLog = true
    const app = createApp()
      .use(logger({ sink: () => {} }))
      .get("/", (ctx) => {
        hasLog = "log" in ctx
        stateHasLog = "log" in (ctx.state as object)
        return new Response("ok")
      })
    const res = await app.request("/")
    expect(res.status).toBe(200)
    expect(hasLog).toBe(false)
    expect(stateHasLog).toBe(false)
  })

  test("child: false behaves like the default", async () => {
    let hasLog = true
    const app = createApp()
      .use(logger({ child: false, sink: () => {} }))
      .get("/", (ctx) => {
        hasLog = "log" in ctx
        return new Response("ok")
      })
    await app.request("/")
    expect(hasLog).toBe(false)
  })

  test("child: true attaches a typed request-scoped logger to ctx and state", async () => {
    const entries: LogEntry[] = []
    let seen: ChildLogger | undefined
    let sameAsState = false
    const app = createApp()
      .use(logger({ child: true, sink: (entry) => { entries.push(entry) } }))
      .get("/", (ctx) => {
        seen = ctx.log
        sameAsState = ctx.log === ctx.state.log
        return new Response("ok")
      })
    await app.request("/")
    expect(seen).toBeDefined()
    expect(typeof seen?.info).toBe("function")
    expect(typeof seen?.warn).toBe("function")
    expect(typeof seen?.error).toBe("function")
    expect(typeof seen?.debug).toBe("function")
    expect(sameAsState).toBe(true)
  })

  test("info/warn/error/debug use the sink with request metadata and fields", async () => {
    const entries: LogEntry[] = []
    const app = createApp()
      .use(logger({ child: true, sink: (entry) => { entries.push(entry) } }))
      .post("/items/42", (ctx) => {
        ctx.log?.debug("trace", { step: 0 })
        ctx.log?.info("started", { step: 1, ok: true })
        ctx.log?.warn("slow")
        ctx.log?.error("failed", { code: "E_TEST" })
        return new Response("ok")
      })
    const res = await app.request("/items/42?token=secret", {
      method: "POST",
      headers: { "x-request-id": "child-1" },
    })
    expect(res.status).toBe(200)
    expect(entries).toHaveLength(5)
    const childEntries = entries.slice(0, 4)
    expect(childEntries.map((entry) => [entry.level, entry.msg])).toEqual([
      ["debug", "trace"],
      ["info", "started"],
      ["warn", "slow"],
      ["error", "failed"],
    ])
    for (const entry of childEntries) {
      expect(entry.requestId).toBe("child-1")
      expect(entry.method).toBe("POST")
      expect(entry.path).toBe("/items/42")
      expect(entry.status).toBe(0)
      expect(entry.ms).toBeGreaterThanOrEqual(0)
    }
    expect(childEntries[0]!.fields).toEqual({ step: 0 })
    expect(childEntries[1]!.fields).toEqual({ step: 1, ok: true })
    expect("fields" in childEntries[2]!).toBe(false)
    expect(childEntries[3]!.fields).toEqual({ code: "E_TEST" })

    const requestEntry = entries[4]!
    expect(requestEntry.msg).toBe("request")
    expect(requestEntry.requestId).toBe("child-1")
    expect(requestEntry.method).toBe("POST")
    expect(requestEntry.path).toBe("/items/42")
    expect(requestEntry.status).toBe(200)
    expect(requestEntry.level).toBe("info")
  })

  test("child entries share the batch/write pipeline", async () => {
    const writes: string[] = []
    const app = createApp()
      .use(
        logger({
          child: true,
          batch: { size: 4 },
          write: (text) => { writes.push(text) },
        }),
      )
      .get("/x", (ctx) => {
        ctx.log?.info("one", { n: 1 })
        ctx.log?.warn("two")
        ctx.log?.error("three")
        return new Response("ok")
      })
    await app.request("/x")
    expect(writes).toHaveLength(1)
    const lines = writes[0]!.split("\n").map((line) => JSON.parse(line) as LogEntry)
    expect(lines).toHaveLength(4)
    expect(lines.slice(0, 3).map((entry) => entry.msg)).toEqual(["one", "two", "three"])
    expect(lines[0]!.fields).toEqual({ n: 1 })
    expect(lines[3]!.msg).toBe("request")
    expect(lines[3]!.status).toBe(200)
  })

  test("sync and async sink failures from child calls are isolated", async () => {
    await silenced(async () => {
      const syncApp = createApp()
        .use(
          logger({
            child: true,
            sink: () => {
              throw new Error("sync sink boom")
            },
          }),
        )
        .get("/sync", (ctx) => {
          ctx.log?.info("still works")
          return new Response("sync ok")
        })
      const syncRes = await syncApp.request("/sync")
      expect(syncRes.status).toBe(200)
      expect(await syncRes.text()).toBe("sync ok")

      const asyncApp = createApp()
        .use(
          logger({
            child: true,
            sink: async () => {
              throw new Error("async sink boom")
            },
          }),
        )
        .get("/async", (ctx) => {
          ctx.log?.error("still works")
          return new Response("async ok")
        })
      const asyncRes = await asyncApp.request("/async")
      await Bun.sleep(10)
      expect(asyncRes.status).toBe(200)
      expect(await asyncRes.text()).toBe("async ok")
    })
  })

  test("batch write failures and unserializable fields do not break the request", async () => {
    await silenced(async () => {
      const app = createApp()
        .use(
          logger({
            child: true,
            batch: { size: 1 },
            write: () => {
              throw new Error("write boom")
            },
          }),
        )
        .get("/x", (ctx) => {
          const circular: Record<string, unknown> = {}
          circular.self = circular
          ctx.log?.info("circular", circular)
          ctx.log?.info("ok", { fine: true })
          return new Response("ok")
        })
      const res = await app.request("/x")
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("ok")
    })
  })

  test("async handlers can log through ctx.log", async () => {
    const entries: LogEntry[] = []
    const app = createApp()
      .use(logger({ child: true, sink: (entry) => { entries.push(entry) } }))
      .get("/async", async (ctx) => {
        await Bun.sleep(5)
        ctx.log?.info("after await", { ok: true })
        return new Response("ok")
      })
    const res = await app.request("/async", {
      headers: { "x-request-id": "async-1" },
    })
    expect(await res.text()).toBe("ok")
    const child = entries.find((entry) => entry.msg === "after await")!
    expect(child.requestId).toBe("async-1")
    expect(child.fields).toEqual({ ok: true })
    expect(child.ms).toBeGreaterThanOrEqual(0)
  })

  test("shares one request id with observe and requestId", async () => {
    const entries: LogEntry[] = []
    const observed = createApp()
      .use(observe())
      .use(logger({ child: true, sink: (entry) => { entries.push(entry) } }))
      .get("/", (ctx) => {
        ctx.log?.info("observed")
        return new Response(ctx.state.requestId)
      })
    const observedRes = await observed.request("/", {
      headers: { "x-request-id": "shared-observe" },
    })
    expect(await observedRes.text()).toBe("shared-observe")
    expect(observedRes.headers.get("x-request-id")).toBe("shared-observe")
    expect(entries).toHaveLength(2)
    expect(entries.every((entry) => entry.requestId === "shared-observe")).toBe(true)

    const entries2: LogEntry[] = []
    const withRequestId = createApp()
      .use(logger({ child: true, sink: (entry) => { entries2.push(entry) } }))
      .use(requestId())
      .get("/", (ctx) => {
        ctx.log?.info("request-id")
        return new Response(ctx.state.requestId)
      })
    const reqIdRes = await withRequestId.request("/", {
      headers: { "x-request-id": "shared-request-id" },
    })
    expect(await reqIdRes.text()).toBe("shared-request-id")
    expect(reqIdRes.headers.get("x-request-id")).toBe("shared-request-id")
    expect(entries2).toHaveLength(2)
    expect(entries2.every((entry) => entry.requestId === "shared-request-id")).toBe(true)
  })

  test("scoped and route-level child loggers only attach where applied", async () => {
    const entries: LogEntry[] = []
    const app = createApp()
      .use("/api", logger({ child: true, sink: (entry) => { entries.push(entry) } }))
      .get("/api/ok", (ctx) => {
        ctx.log?.info("api")
        return new Response("api ok")
      })
      .get("/other", (ctx) => new Response(`other:${"log" in ctx}`))
    const apiRes = await app.request("/api/ok")
    expect(await apiRes.text()).toBe("api ok")
    const otherRes = await app.request("/other")
    expect(await otherRes.text()).toBe("other:false")
    expect(entries.map((entry) => entry.path)).toEqual(["/api/ok", "/api/ok"])

    const routeEntries: LogEntry[] = []
    const routeApp = createApp()
      .get(
        "/with",
        logger({ child: true, sink: (entry) => { routeEntries.push(entry) } }),
        (ctx) => {
          ctx.log?.warn("route")
          return new Response("with")
        },
      )
      .get("/without", (ctx) => new Response(`without:${"log" in ctx}`))
    const withRes = await routeApp.request("/with")
    expect(await withRes.text()).toBe("with")
    const withoutRes = await routeApp.request("/without")
    expect(await withoutRes.text()).toBe("without:false")
    expect(routeEntries.map((entry) => entry.msg)).toEqual(["route", "request"])
  })

  test("replacement contexts and forkContext keep the child logger", async () => {
    const entries: LogEntry[] = []
    const app = createApp()
      .use(logger({ child: true, sink: (entry) => { entries.push(entry) } }))
      .use(
        combine((ctx, next) => {
          const replaced = {
            req: ctx.req,
            params: ctx.params,
            state: {},
            route: "/replaced",
            signal: ctx.signal,
            path: ctx.path,
            query: ctx.query,
          } as any
          return next(replaced)
        }),
      )
      .get("/", (ctx) => {
        ctx.log?.info("replaced")
        expect("log" in (ctx.state as object)).toBe(true)
        const fork = forkContext(ctx)
        fork.log?.info("forked")
        return new Response("ok")
      })
    const res = await app.request("/", { headers: { "x-request-id": "replace-1" } })
    expect(res.status).toBe(200)
    const childEntries = entries.filter((entry) => entry.msg !== "request")
    expect(childEntries.map((entry) => entry.msg)).toEqual(["replaced", "forked"])
    expect(childEntries.every((entry) => entry.requestId === "replace-1")).toBe(true)
  })

  test("child logging works even when request sampling is disabled", async () => {
    const entries: LogEntry[] = []
    const app = createApp()
      .use(
        logger({
          child: true,
          sample: 0,
          sampleErrors: false,
          sink: (entry) => { entries.push(entry) },
        }),
      )
      .get("/x", (ctx) => {
        ctx.log?.info("sampled-out child")
        return new Response("ok")
      })
    const res = await app.request("/x")
    expect(res.status).toBe(200)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.msg).toBe("sampled-out child")
  })

  test("validates the child option eagerly", () => {
    expect(() => logger({ child: "yes" as any })).toThrow(TypeError)
    expect(() => logger({ child: null as any })).toThrow(TypeError)
  })
})
