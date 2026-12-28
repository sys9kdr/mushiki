import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { logger } from "./logger.ts"
import { requestId } from "./request-id.ts"

describe("requestId", () => {
  test("adopts incoming ids, generates ids, and echoes the header", async () => {
    const app = createApp<{ requestId: string }>()
      .use(requestId())
      .get("/", ({ state }) => Response.json({ id: state.requestId }))
    const incoming = await app.request("/", { headers: { "x-request-id": "corr-1" } })
    expect(incoming.headers.get("x-request-id")).toBe("corr-1")
    expect(await incoming.json()).toEqual({ id: "corr-1" })

    const generated = await app.request("/")
    const id = generated.headers.get("x-request-id")
    expect(id).toBeTruthy()
    expect(await generated.json()).toEqual({ id })
  })

  test("supports custom header and responseHeader false, and shares ids with logger/observe", async () => {
    const entries: any[] = []
    const app = createApp<{ requestId: string }>()
      .use(requestId({ header: "x-trace-id" }))
      .use(logger({ sink: (entry) => { entries.push(entry) } }))
      .get("/", ({ state }) => new Response(state.requestId))
    const res = await app.request("/", { headers: { "x-trace-id": "abc" } })
    expect(res.headers.get("x-trace-id")).toBe("abc")
    expect(res.headers.get("x-request-id")).toBe("abc")
    expect(await res.text()).toBe("abc")
    expect(entries[0].requestId).toBe("abc")

    const quiet = createApp<{ requestId: string }>()
      .use(requestId({ responseHeader: false }))
      .get("/", ({ state }) => new Response(state.requestId))
    const quietRes = await quiet.request("/")
    expect(quietRes.headers.get("x-request-id")).toBeNull()
    expect(await quietRes.text()).toBeTruthy()
  })

  test("validates options", () => {
    expect(() => requestId(null as any)).toThrow(TypeError)
    expect(() => requestId({ header: "bad header" })).toThrow(TypeError)
    expect(() => requestId({ header: "set-cookie" })).toThrow(TypeError)
    expect(() => requestId({ responseHeader: "yes" as any })).toThrow(TypeError)
  })
})

describe("requestId edge cases", () => {
  test("handles async downstream responses", async () => {
    const app = createApp<{ requestId: string }>()
      .use(requestId())
      .get("/", async () => new Response("async"))
    const res = await app.request("/")
    expect(res.headers.get("x-request-id")).toBeTruthy()
    expect(await res.text()).toBe("async")
  })
})
