import { describe, expect, test } from "bun:test"
import { createApp, logger, type App, type LogEntry } from "../index.ts"

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

function collect() {
  const entries: LogEntry[] = []
  const app = createApp<{ requestId: string }>()
    .use(logger({ sink: (e) => { entries.push(e) } }))
  return { entries, app }
}

describe("logger", () => {
  test("emits a JSON entry per request", async () => {
    const { entries, app } = collect()
    app.get("/hello", () => new Response("hi"))
    await withApp(app, async (base) => {
      await fetch(base + "/hello")
    })
    expect(entries).toHaveLength(1)
    const entry = entries[0]!
    expect(entry.method).toBe("GET")
    expect(entry.path).toBe("/hello")
    expect(entry.status).toBe(200)
    expect(entry.level).toBe("info")
    expect(entry.requestId).toBeTruthy()
    expect(entry.ms).toBeGreaterThanOrEqual(0)
  })

  test("generates a request id and echoes it in the response", async () => {
    const { entries, app } = collect()
    app.get("/hello", () => new Response("hi"))
    let responseId = ""
    await withApp(app, async (base) => {
      const res = await fetch(base + "/hello")
      responseId = res.headers.get("x-request-id") ?? ""
    })
    expect(responseId).toBeTruthy()
    expect(responseId).toBe(entries[0]!.requestId)
  })

  test("forwards an incoming request id", async () => {
    const { entries, app } = collect()
    app.get("/hello", () => new Response("hi"))
    let responseId = ""
    await withApp(app, async (base) => {
      const res = await fetch(base + "/hello", {
        headers: { "x-request-id": "corr-123" },
      })
      responseId = res.headers.get("x-request-id") ?? ""
    })
    expect(responseId).toBe("corr-123")
    expect(entries[0]!.requestId).toBe("corr-123")
  })

  test("state carries the request id to the handler", async () => {
    const { app } = collect()
    let seenId = ""
    app.get("/id", ({ state }) => {
      seenId = state.requestId
      return new Response(state.requestId)
    })
    let body = ""
    await withApp(app, async (base) => {
      const res = await fetch(base + "/id")
      body = await res.text()
    })
    expect(seenId).toBeTruthy()
    expect(body).toBe(seenId)
  })

  test("levels: warn for 4xx, error for 5xx", async () => {
    const { entries, app } = collect()
    app.get("/warn", () => new Response("nope", { status: 404 }))
    app.get("/boom", () => {
      throw new Error("kaboom")
    })
    await withApp(app, async (base) => {
      await fetch(base + "/warn")
      await fetch(base + "/boom")
    })
    expect(entries[0]!.level).toBe("warn")
    expect(entries[1]!.level).toBe("error")
    expect(entries[1]!.status).toBe(500)
    expect(entries[1]!.error).toBe("kaboom")
  })
})
