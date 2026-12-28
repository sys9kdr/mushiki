import { describe, expect, test } from "bun:test"
import { createApp, type App } from "../index.ts"
import { authenticate, authorize } from "./auth.ts"

type User = { id: number; roles: string[] }

const verify = async (token: string) => {
  if (token === "admin-token") return { id: 1, roles: ["admin"] } satisfies User
  if (token === "user-token") return { id: 2, roles: ["user"] } satisfies User
  return null
}

async function withApp<State>(app: App<State>, fn: (base: string) => Promise<void>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  try {
    await fn(`http://localhost:${server.port}`)
  } finally {
    server.stop()
  }
}

function authedApp() {
  return createApp<{ user?: User }>()
    .use("/api", authenticate<User>(verify))
    .get("/api/me", ({ state }) => Response.json(state.user))
}

describe("authenticate", () => {
  test("sets the user from a valid bearer token", async () => {
    await withApp(authedApp(), async (base) => {
      const res = await fetch(base + "/api/me", {
        headers: { authorization: "Bearer admin-token" },
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ id: 1, roles: ["admin"] })
    })
  })

  test("rejects an unknown token with 401", async () => {
    await withApp(authedApp(), async (base) => {
      const res = await fetch(base + "/api/me", {
        headers: { authorization: "Bearer nope" },
      })
      expect(res.status).toBe(401)
    })
  })

  test("rejects a missing header with 401", async () => {
    await withApp(authedApp(), async (base) => {
      expect((await fetch(base + "/api/me")).status).toBe(401)
    })
  })

  test("supports a custom token extractor", async () => {
    const app = createApp<{ user?: User }>()
      .use(
        "/api",
        authenticate<User>(verify, {
          getToken: (req) => req.headers.get("x-api-key"),
        }),
      )
      .get("/api/me", ({ state }) => Response.json(state.user))
    await withApp(app, async (base) => {
      const ok = await fetch(base + "/api/me", { headers: { "x-api-key": "user-token" } })
      expect(ok.status).toBe(200)
      expect((await fetch(base + "/api/me")).status).toBe(401)
    })
  })

  test("does not protect routes outside its scope", async () => {
    await withApp(authedApp(), async (base) => {
      expect((await fetch(base + "/api/me")).status).toBe(401)
      const publicApp = createApp().get("/public", () => new Response("open"))
      const server = Bun.serve({ port: 0, ...publicApp.toBun() })
      try {
        expect((await fetch(`http://localhost:${server.port}/public`)).status).toBe(200)
      } finally {
        server.stop()
      }
    })
  })
})

describe("authorize", () => {
  test("allows matching roles", async () => {
    const app = createApp<{ user?: User }>()
      .use("/admin", authenticate<User>(verify), authorize((u) => u!.roles.includes("admin")))
      .get("/admin/panel", ({ state }) => Response.json({ user: state.user!.id }))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/admin/panel", {
        headers: { authorization: "Bearer admin-token" },
      })
      expect(res.status).toBe(200)
    })
  })

  test("forbids insufficient roles with 403", async () => {
    const app = createApp<{ user?: User }>()
      .use("/admin", authenticate<User>(verify), authorize((u) => u!.roles.includes("admin")))
      .get("/admin/panel", ({ state }) => Response.json({ user: state.user!.id }))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/admin/panel", {
        headers: { authorization: "Bearer user-token" },
      })
      expect(res.status).toBe(403)
    })
  })

  test("returns 401 when there is no authenticated user", async () => {
    const app = createApp<{ user?: User }>()
      .use("/admin", authorize((u) => u!.roles.includes("admin")))
      .get("/admin/panel", () => new Response("panel"))
    await withApp(app, async (base) => {
      const res = await fetch(base + "/admin/panel")
      expect(res.status).toBe(401)
    })
  })
})
