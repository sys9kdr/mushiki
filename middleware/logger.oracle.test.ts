import { describe, expect, test } from "bun:test"
import { logger, type LogEntry } from "../index.ts"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function ctxFor(url = "http://x/", init?: RequestInit) {
  return { req: new Request(url, init), params: {}, state: {} as any }
}

function collect() {
  const entries: LogEntry[] = []
  return {
    entries,
    sink: (entry: LogEntry) => {
      entries.push(entry)
    },
  }
}

async function silenced<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error
  console.error = () => {}
  try {
    return await fn()
  } finally {
    console.error = original
  }
}

describe("logger oracle", () => {
  test("rejects null and non-object options with TypeError", () => {
    expect(() => logger(null as any)).toThrow(TypeError)
    expect(() => logger("x" as any)).toThrow(TypeError)
    expect(() => logger(123 as any)).toThrow(TypeError)
  })

  test("rejects invalid header names at construction", () => {
    for (const header of ["", "bad header", "x:y", "x\ny", "héader", 123 as any]) {
      expect(() => logger({ header: header as any })).toThrow(TypeError)
    }
  })

  test("rejects forbidden headers and access-control-* case-insensitively", () => {
    const forbidden = [
      "Authorization",
      "COOKIE",
      "Set-Cookie",
      "Content-Length",
      "Transfer-Encoding",
      "Connection",
      "Host",
      "Location",
      "Content-Security-Policy",
      "Access-Control-Allow-Origin",
      "access-control-foo",
    ]
    for (const header of forbidden) {
      expect(() => logger({ header })).toThrow(TypeError)
    }
  })

  test("rejects non-function sink", () => {
    expect(() => logger({ sink: "no" as any })).toThrow(TypeError)
    expect(() => logger({ sink: null as any })).toThrow(TypeError)
  })

  test("uses a custom valid header for incoming id, state, log, and response", async () => {
    const { entries, sink } = collect()
    const mw = logger({ header: "x-correlation-id", sink }) as any
    const ctx = ctxFor("http://x/custom", {
      headers: { "x-correlation-id": "corr-custom" },
    })
    let seenState = ""
    const res = await mw(ctx, async () => {
      seenState = ctx.state.requestId
      return new Response("ok")
    })
    expect(seenState).toBe("corr-custom")
    expect(entries[0]!.requestId).toBe("corr-custom")
    expect(res.headers.get("x-correlation-id")).toBe("corr-custom")
    expect(res.headers.get("x-request-id")).toBeNull()
  })

  test("replaces an empty incoming id with a UUID in state, log, and response", async () => {
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/empty", {
      headers: { "x-request-id": "" },
    })
    let stateId = ""
    const res = await mw(ctx, async () => {
      stateId = ctx.state.requestId
      return new Response("ok")
    })
    const id = entries[0]!.requestId
    expect(id).toMatch(UUID_RE)
    expect(stateId).toBe(id)
    expect(res.headers.get("x-request-id")).toBe(id)
  })

  test("replaces non-printable incoming ids with UUIDs", async () => {
    for (const raw of ["abc def", "abc\tdef"]) {
      const { entries, sink } = collect()
      const mw = logger({ sink }) as any
      const ctx = ctxFor("http://x/np", {
        headers: { "x-request-id": raw },
      })
      const res = await mw(ctx, async () => new Response("ok"))
      const id = entries[0]!.requestId
      expect(id).toMatch(UUID_RE)
      expect(id).not.toBe(raw)
      expect(res.headers.get("x-request-id")).toBe(id)
    }
  })

  test("forwards a 256-character incoming id at the boundary", async () => {
    const raw = "a".repeat(256)
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/boundary", {
      headers: { "x-request-id": raw },
    })
    const res = await mw(ctx, async () => new Response("ok"))
    expect(entries[0]!.requestId).toBe(raw)
    expect(ctx.state.requestId).toBe(raw)
    expect(res.headers.get("x-request-id")).toBe(raw)
  })

  test("replaces a 257-character incoming id with a UUID", async () => {
    const raw = "b".repeat(257)
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/over-boundary", {
      headers: { "x-request-id": raw },
    })
    const res = await mw(ctx, async () => new Response("ok"))
    const id = entries[0]!.requestId
    expect(id).toMatch(UUID_RE)
    expect(id).not.toBe(raw)
    expect(ctx.state.requestId).toBe(id)
    expect(res.headers.get("x-request-id")).toBe(id)
  })

  test("trims surrounding whitespace from an otherwise valid incoming id", async () => {
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/trim", {
      headers: { "x-request-id": "  trim-me  " },
    })
    const res = await mw(ctx, async () => new Response("ok"))
    expect(entries[0]!.requestId).toBe("trim-me")
    expect(ctx.state.requestId).toBe("trim-me")
    expect(res.headers.get("x-request-id")).toBe("trim-me")
  })

  test("logs method and pathname without query string", async () => {
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/items/42?token=secret&x=1", {
      method: "POST",
    })
    await mw(ctx, async () => new Response("ok"))
    expect(entries[0]!.method).toBe("POST")
    expect(entries[0]!.path).toBe("/items/42")
    expect(entries[0]!.path).not.toContain("token")
  })

  test("maps status boundaries to info, warn, and error levels", async () => {
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    for (const status of [399, 400, 499, 500, 599]) {
      const ctx = ctxFor("http://x/status")
      const res = await mw(ctx, async () => new Response("x", { status }))
      expect(res.status).toBe(status)
    }
    expect(entries.map((entry) => [entry.status, entry.level])).toEqual([
      [399, "info"],
      [400, "warn"],
      [499, "warn"],
      [500, "error"],
      [599, "error"],
    ])
  })

  test("keeps a 200 response when the sink throws synchronously", async () => {
    await silenced(async () => {
      const entries: LogEntry[] = []
      const mw = logger({
        sink: (entry) => {
          entries.push(entry)
          throw new Error("sink boom")
        },
      }) as any
      const ctx = ctxFor("http://x/sink-sync")
      const res = await mw(ctx, async () => new Response("ok"))
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("ok")
      expect(res.headers.get("x-request-id")).toBe(entries[0]!.requestId)
      expect(entries).toHaveLength(1)
    })
  })

  test("keeps a 200 response when the sink rejects asynchronously", async () => {
    await silenced(async () => {
      const entries: LogEntry[] = []
      const mw = logger({
        sink: async (entry) => {
          entries.push(entry)
          throw new Error("async sink boom")
        },
      }) as any
      const ctx = ctxFor("http://x/sink-async")
      const res = await mw(ctx, async () => new Response("ok"))
      await Bun.sleep(10)
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("ok")
      expect(entries).toHaveLength(1)
      expect(res.headers.get("x-request-id")).toBe(entries[0]!.requestId)
    })
  })

  test("rethrows the original error even when the sink throws synchronously", async () => {
    await silenced(async () => {
      const original = new Error("downstream boom")
      const entries: LogEntry[] = []
      const mw = logger({
        sink: (entry) => {
          entries.push(entry)
          throw new Error("sink boom")
        },
      }) as any
      const ctx = ctxFor("http://x/err-sync")
      let caught: unknown
      try {
        await mw(ctx, async () => {
          throw original
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBe(original)
      expect(entries[0]!.status).toBe(500)
      expect(entries[0]!.level).toBe("error")
      expect(entries[0]!.error).toBe("downstream boom")
    })
  })

  test("rethrows the original error even when the sink rejects asynchronously", async () => {
    await silenced(async () => {
      const original = new Error("downstream async boom")
      const entries: LogEntry[] = []
      const mw = logger({
        sink: async (entry) => {
          entries.push(entry)
          throw new Error("sink async boom")
        },
      }) as any
      const ctx = ctxFor("http://x/err-async")
      let caught: unknown
      try {
        await mw(ctx, async () => {
          throw original
        })
      } catch (error) {
        caught = error
      }
      await Bun.sleep(10)
      expect(caught).toBe(original)
      expect(entries[0]!.status).toBe(500)
      expect(entries[0]!.error).toBe("downstream async boom")
    })
  })

  test("rethrows falsy thrown values and logs a 500 error for each", async () => {
    for (const value of [0, "", null, undefined] as unknown[]) {
      const { entries, sink } = collect()
      const mw = logger({ sink }) as any
      const ctx = ctxFor("http://x/falsy")
      let caught: unknown = Symbol("not-caught")
      try {
        await mw(ctx, async () => {
          throw value
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBe(value)
      expect(entries[0]!.status).toBe(500)
      expect(entries[0]!.level).toBe("error")
      expect(entries[0]!.error).toBe(value === undefined ? "undefined" : String(value))
    }
  })

  test("rethrows TypeError and logs 500 when downstream returns a non-Response", async () => {
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/not-response")
    let caught: unknown
    try {
      await mw(ctx, async () => ({ ok: true }) as any)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TypeError)
    expect((caught as Error).message).toBe("downstream handler must return a Response")
    expect(entries[0]!.status).toBe(500)
    expect(entries[0]!.level).toBe("error")
    expect(entries[0]!.error).toBe("downstream handler must return a Response")
  })

  test("logs a placeholder when the thrown value cannot be stringified", async () => {
    const bad = {
      toString() {
        throw new Error("no string")
      },
    }
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/unserializable")
    let caught: unknown
    try {
      await mw(ctx, async () => {
        throw bad
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(bad)
    expect(entries[0]!.status).toBe(500)
    expect(entries[0]!.error).toBe("[unserializable error]")
  })

  test("does not mutate the downstream Response object and returns a clone with the id header", async () => {
    const original = new Response("ok", {
      headers: { "x-original": "1" },
    })
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/immutable", {
      headers: { "x-request-id": "imm-1" },
    })
    const res = await mw(ctx, async () => original)
    expect(res).not.toBe(original)
    expect(original.headers.get("x-request-id")).toBeNull()
    expect(original.headers.get("x-original")).toBe("1")
    expect(res.headers.get("x-request-id")).toBe("imm-1")
    expect(res.headers.get("x-original")).toBe("1")
    expect(await res.text()).toBe("ok")
    expect(entries[0]!.requestId).toBe("imm-1")
  })

  test("overrides a downstream id header in the clone while leaving the original unchanged", async () => {
    const original = new Response("ok", {
      headers: { "x-request-id": "downstream-id" },
    })
    const { sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/override", {
      headers: { "x-request-id": "incoming-id" },
    })
    const res = await mw(ctx, async () => original)
    expect(original.headers.get("x-request-id")).toBe("downstream-id")
    expect(res.headers.get("x-request-id")).toBe("incoming-id")
  })

  test("still adds the id header to a downstream 404 Response without throwing", async () => {
    const original = new Response("missing", { status: 404 })
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/missing", {
      headers: { "x-request-id": "warn-id" },
    })
    const res = await mw(ctx, async () => original)
    expect(res.status).toBe(404)
    expect(res.headers.get("x-request-id")).toBe("warn-id")
    expect(original.headers.get("x-request-id")).toBeNull()
    expect(entries[0]!.level).toBe("warn")
    expect(await res.text()).toBe("missing")
  })

  test("preserves a 204 status and adds the id header for a null-body Response", async () => {
    const original = new Response(null, { status: 204 })
    const { sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/no-content", {
      headers: { "x-request-id": "nocontent-id" },
    })
    const res = await mw(ctx, async () => original)
    expect(res.status).toBe(204)
    expect(res.body).toBeNull()
    expect(res.headers.get("x-request-id")).toBe("nocontent-id")
    expect(original.headers.get("x-request-id")).toBeNull()
  })

  test("records a positive rounded duration for a delayed downstream", async () => {
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/slow")
    await mw(ctx, async () => {
      await Bun.sleep(20)
      return new Response("ok")
    })
    expect(entries[0]!.ms).toBeGreaterThanOrEqual(10)
    expect(entries[0]!.ms).toBeLessThan(500)
  })

  test("sets state.requestId before invoking downstream even when downstream throws", async () => {
    const { sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/state-throw", {
      headers: { "x-request-id": "state-id" },
    })
    let seen = ""
    try {
      await mw(ctx, async () => {
        seen = ctx.state.requestId
        throw new Error("x")
      })
    } catch {
      // expected
    }
    expect(seen).toBe("state-id")
  })

  test("preserves downstream statusText and existing headers in the cloned response", async () => {
    const original = new Response("created", {
      status: 201,
      statusText: "Created",
      headers: { "x-extra": "yes" },
    })
    const { entries, sink } = collect()
    const mw = logger({ sink }) as any
    const ctx = ctxFor("http://x/status-text", {
      headers: { "x-request-id": "status-text-id" },
    })
    const res = await mw(ctx, async () => original)
    expect(res.status).toBe(201)
    expect(res.statusText).toBe("Created")
    expect(res.headers.get("x-extra")).toBe("yes")
    expect(res.headers.get("x-request-id")).toBe(entries[0]!.requestId)
  })
})
