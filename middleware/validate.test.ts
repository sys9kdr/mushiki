import { describe, expect, test } from "bun:test"
import { createApp, body, validate, type App, type StandardSchemaV1 } from "../index.ts"

function objectSchema(fields: Record<string, (v: unknown) => boolean>): StandardSchemaV1<unknown, Record<string, unknown>> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value: unknown) => {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          return { issues: [{ message: "Expected an object" }] }
        }
        const record = value as Record<string, unknown>
        for (const [key, check] of Object.entries(fields)) {
          if (!check(record[key])) {
            return { issues: [{ message: `Invalid ${key}`, path: [key] }] }
          }
        }
        return { value: { ...record } }
      },
      types: { input: {} as unknown, output: {} as Record<string, unknown> },
    },
  }
}

const userSchema = objectSchema({
  name: (v) => typeof v === "string" && v.length > 0,
  age: (v) => typeof v === "number" && v > 0,
})

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

describe("validate", () => {
  test("passes valid bodies through to the handler", async () => {
    const app = createApp<{ body?: Record<string, unknown> }>()
      .use(body())
      .post("/users", validate(userSchema), ({ state }) => Response.json(state.body))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "alice", age: 30 }),
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ name: "alice", age: 30 })
    })
  })

  test("returns 400 with issues for invalid bodies", async () => {
    const app = createApp<{ body?: Record<string, unknown> }>()
      .use(body())
      .post("/users", validate(userSchema), ({ state }) => Response.json(state.body))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "", age: -1 }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as {
        error: { code: string; message: string; issues: { message: string }[] }
      }
      expect(body.error.code).toBe("validation_failed")
      expect(body.error.issues.length).toBeGreaterThan(0)
    })
  })

  test("missing body fails validation", async () => {
    const app = createApp<{ body?: Record<string, unknown> }>()
      .use(body())
      .post("/users", validate(userSchema), ({ state }) => Response.json(state.body))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/users", { method: "POST" })
      expect(res.status).toBe(400)
    })
  })

  test("custom onError handler", async () => {
    const app = createApp<{ body?: Record<string, unknown> }>()
      .use(body())
      .post(
        "/users",
        validate(userSchema, { onError: (issues) => Response.json({ issues }, { status: 422 }) }),
        ({ state }) => Response.json(state.body),
      )
    await withApp(app, async (base) => {
      const res = await fetch(base + "/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "", age: 1 }),
      })
      expect(res.status).toBe(422)
    })
  })

  test("validates query strings", async () => {
    const pageSchema = objectSchema({ page: (v) => typeof v === "string" && /^\d+$/.test(v) })
    const app = createApp<{ body?: Record<string, unknown> }>().get(
      "/list",
      validate(pageSchema, { source: "query" }),
      ({ state }) => Response.json(state.body),
    )
    await withApp(app, async (base) => {
      const ok = await fetch(base + "/list?page=2")
      expect(ok.status).toBe(200)
      const bad = await fetch(base + "/list?page=abc")
      expect(bad.status).toBe(400)
    })
  })
})
