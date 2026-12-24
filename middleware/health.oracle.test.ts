import { describe, expect, test } from "bun:test"
import { health } from "../index.ts"

describe("health oracle", () => {
  type Handler = (ctx: any, next?: any) => Response | Promise<Response>
  type Hook = () => unknown

  function createFakeApp() {
    const routes = new Map<string, Handler>()
    const shutdownHooks: Hook[] = []
    const startHooks: Hook[] = []

    const app = {
      get(path: string, handler: Handler) {
        routes.set(path, handler)
      },
      onShutdown(hook: Hook) {
        shutdownHooks.push(hook)
      },
      onStart(hook: Hook) {
        startHooks.push(hook)
      },
    }

    return { app, routes, shutdownHooks, startHooks }
  }

  function applyHealth(options: any = {}) {
    const fake = createFakeApp()
    health(options)(fake.app as any)
    const path = options?.path ?? "/health"
    const handler = fake.routes.get(path)
    if (!handler) throw new Error(`health route not registered: ${path}`)
    return { ...fake, handler }
  }

  async function call(handler: Handler): Promise<Response> {
    const ctx = { req: new Request("http://x/"), params: {}, state: {} }
    const next = async () => new Response("ok")
    return await handler(ctx, next)
  }

  function runHooks(hooks: Hook[]) {
    for (const hook of hooks) hook()
  }

  test("200 response includes Cache-Control: no-store", async () => {
    const { handler } = applyHealth()
    const res = await call(handler)
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
  })

  test("accepts path exactly /", async () => {
    const { routes, handler } = applyHealth({ path: "/" })
    expect([...routes.keys()]).toEqual(["/"])
    expect((await call(handler)).status).toBe(200)
  })

  test("readiness false yields 503 unavailable with no-store", async () => {
    const { handler } = applyHealth({ readiness: () => false })
    const res = await call(handler)
    expect(res.status).toBe(503)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({ status: "unavailable" })
  })

  test("readiness Promise true yields 200 ok", async () => {
    const { handler } = applyHealth({ readiness: async () => true })
    const res = await call(handler)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: "ok" })
  })

  test("readiness Promise false yields 503 unavailable", async () => {
    const { handler } = applyHealth({ readiness: async () => false })
    const res = await call(handler)
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ status: "unavailable" })
  })

  test("sync throwing readiness yields 503 unavailable without error leak", async () => {
    const { handler } = applyHealth({
      readiness: () => {
        throw new Error("db down")
      },
    })
    const res = await call(handler)
    expect(res.status).toBe(503)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({ status: "unavailable" })
  })

  test("async rejecting readiness yields 503 unavailable", async () => {
    const { handler } = applyHealth({
      readiness: async () => {
        throw new Error("boom")
      },
    })
    const res = await call(handler)
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ status: "unavailable" })
  })

  test("readiness throwing non-Error yields 503 unavailable", async () => {
    const { handler } = applyHealth({
      readiness: () => {
        throw "boom"
      },
    })
    const res = await call(handler)
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ status: "unavailable" })
  })

  test("readiness is evaluated on every request", async () => {
    const answers = [false, true, false]
    let calls = 0
    const { handler } = applyHealth({
      readiness: () => answers[calls++] ?? false,
    })

    expect((await call(handler)).status).toBe(503)
    expect((await call(handler)).status).toBe(200)
    expect((await call(handler)).status).toBe(503)
    expect(calls).toBe(3)
  })

  test("after shutdown hook returns 503 unavailable with no-store", async () => {
    const { handler, shutdownHooks } = applyHealth()
    runHooks(shutdownHooks)

    const res = await call(handler)
    expect(res.status).toBe(503)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({ status: "unavailable" })
  })

  test("onStart hook restores health after shutdown", async () => {
    const { handler, shutdownHooks, startHooks } = applyHealth()

    runHooks(shutdownHooks)
    runHooks(startHooks)

    const res = await call(handler)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: "ok" })
  })

  test("shutdown/start/shutdown cycle transitions correctly", async () => {
    const { handler, shutdownHooks, startHooks } = applyHealth()

    runHooks(shutdownHooks)
    expect((await call(handler)).status).toBe(503)

    runHooks(startHooks)
    expect((await call(handler)).status).toBe(200)

    runHooks(shutdownHooks)
    expect((await call(handler)).status).toBe(503)
  })

  test("shutdown state is per-app for a shared plugin instance", async () => {
    const plugin = health()
    const a = createFakeApp()
    const b = createFakeApp()

    plugin(a.app as any)
    plugin(b.app as any)

    const handlerA = a.routes.get("/health")!
    const handlerB = b.routes.get("/health")!

    runHooks(a.shutdownHooks)

    expect((await call(handlerA)).status).toBe(503)
    expect((await call(handlerB)).status).toBe(200)

    runHooks(b.shutdownHooks)
    expect((await call(handlerB)).status).toBe(503)
  })

  test("custom path with failing readiness returns 503 at that path", async () => {
    const { handler } = applyHealth({
      path: "/ready",
      readiness: () => false,
    })

    const res = await call(handler)
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ status: "unavailable" })
  })

  test("explicit undefined path and readiness use defaults", async () => {
    const { routes, handler } = applyHealth({
      path: undefined,
      readiness: undefined,
    })

    expect([...routes.keys()]).toEqual(["/health"])
    expect((await call(handler)).status).toBe(200)
  })
  test("rejects invalid path, options, and readiness at construction", () => {
    for (const path of ["health", "", " /health", null, 42]) {
      expect(() => health({ path } as any)).toThrow(TypeError)
    }
    expect(() => health(null as any)).toThrow(TypeError)
    for (const readiness of ["yes", {}, null, true]) {
      expect(() => health({ readiness } as any)).toThrow(TypeError)
    }
  })

})
