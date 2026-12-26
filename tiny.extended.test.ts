import { describe, expect, test } from "bun:test"
import { createApp, type App, type Method, type RouteHandler, type ServeConfig } from "./tiny.ts"
import { helmet } from "./middleware/helmet.ts"

function route(
  config: ServeConfig,
  method: Method,
  path: string,
  init?: RequestInit,
  params?: Record<string, string>,
  server?: unknown,
): Response | Promise<Response> {
  const entry = config.routes[path] as Partial<Record<Method, RouteHandler>> | undefined
  const handler = entry?.[method]
  if (!handler) throw new Error(`missing route ${method} ${path}`)
  const req = new Request(`http://localhost${path}`, init)
  if (params) (req as Request & { params?: Record<string, string> }).params = params
  return handler(req, server as any)
}

function muteConsoleError<T>(fn: () => T): T {
  const original = console.error
  console.error = () => {}
  try {
    const result = fn()
    if (result instanceof Promise) {
      return result.finally(() => {
        console.error = original
      }) as T
    }
    console.error = original
    return result
  } catch (error) {
    console.error = original
    throw error
  }
}

describe("mushiki/tiny extended", () => {
  test("initial state supports factories, flat copies, and nested clones", async () => {
    let factoryCalls = 0
    const fromFactory = createApp(() => {
      factoryCalls++
      return { count: 0 }
    }).get("/inc", (ctx) => {
      ctx.state.count++
      return Response.json(ctx.state)
    })
    const factoryConfig = fromFactory.toBun()
    expect(await (await route(factoryConfig, "GET", "/inc")).json()).toEqual({ count: 1 })
    expect(await (await route(factoryConfig, "GET", "/inc")).json()).toEqual({ count: 1 })
    expect(factoryCalls).toBe(2)

    const flatConfig = createApp({ count: 0 })
      .get("/inc", (ctx) => {
        ctx.state.count++
        return Response.json(ctx.state)
      })
      .toBun()
    expect(await (await route(flatConfig, "GET", "/inc")).json()).toEqual({ count: 1 })
    expect(await (await route(flatConfig, "GET", "/inc")).json()).toEqual({ count: 1 })

    const nestedConfig = createApp({ nested: { count: 0 }, tags: [] as string[] })
      .get("/inc", (ctx) => {
        ctx.state.nested.count++
        ctx.state.tags.push("x")
        return Response.json(ctx.state)
      })
      .toBun()
    expect(await (await route(nestedConfig, "GET", "/inc")).json()).toEqual({
      nested: { count: 1 },
      tags: ["x"],
    })
    expect(await (await route(nestedConfig, "GET", "/inc")).json()).toEqual({
      nested: { count: 1 },
      tags: ["x"],
    })

    expect(() => createApp({ nested: { callback: () => {} } })).toThrow(/structured-cloneable/)
  })

  test("all HTTP method helpers register routes and all() covers every method", async () => {
    const app = createApp()
      .put("/methods", () => new Response("put"))
      .patch("/methods", () => new Response("patch"))
      .delete("/methods", () => new Response("delete"))
      .head("/methods", () => new Response(null, { status: 204, headers: { "x-head": "1" } }))
      .options("/methods", () => new Response("options", { headers: { allow: "GET" } }))
      .all("/all", (ctx) => new Response(`${ctx.req.method}-all`))
    const config = app.toBun()
    expect(await (await route(config, "PUT", "/methods")).text()).toBe("put")
    expect(await (await route(config, "PATCH", "/methods")).text()).toBe("patch")
    expect(await (await route(config, "DELETE", "/methods")).text()).toBe("delete")
    const head = await route(config, "HEAD", "/methods")
    expect(head.status).toBe(204)
    expect(head.headers.get("x-head")).toBe("1")
    const options = await route(config, "OPTIONS", "/methods")
    expect(options.headers.get("allow")).toBe("GET")
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const) {
      expect(
        await (await route(config, method, "/all", { method })).text(),
      ).toBe(`${method}-all`)
    }
  })

  test("auto HEAD is only derived from GET and auto OPTIONS returns 404", async () => {
    const config = createApp()
      .get("/get", () => new Response("get"))
      .post("/post", () => new Response("post"))
      .toBun()
    const getEntry = config.routes["/get"] as Partial<Record<Method, RouteHandler>>
    expect(getEntry.HEAD).toBeDefined()
    expect(await (await route(config, "HEAD", "/get")).text()).toBe("get")
    const autoOptions = await route(config, "OPTIONS", "/get")
    expect(autoOptions.status).toBe(404)
    expect(await autoOptions.text()).toBe("Not Found")

    const postEntry = config.routes["/post"] as Partial<Record<Method, RouteHandler>>
    expect(postEntry.HEAD).toBeUndefined()
    expect(postEntry.OPTIONS).toBeDefined()
  })

  test("websocket handlers and upgrade responses pass through", async () => {
    const handler = { message() {}, open() {} } as unknown as Bun.WebSocketHandler<any>
    const viaWebsocket = createApp().websocket(handler).toBun()
    expect(viaWebsocket.websocket).toBe(handler)
    const viaWs = createApp().ws(handler).toBun()
    expect(viaWs.websocket).toBe(handler)

    const upgradeApp = createApp().get("/ws", () => undefined as unknown as Response)
    const upgradeConfig = upgradeApp.toBun()
    const upgraded = await route(upgradeConfig, "GET", "/ws", {
      headers: { upgrade: "websocket" },
    })
    expect(upgraded).toBeUndefined()

    const plain = await muteConsoleError(() => route(upgradeConfig, "GET", "/ws"))
    expect((await plain).status).toBe(500)
  })

  test("describe, routeMeta, inspect, and routesMeta share route metadata", () => {
    const app = createApp()
      .get("/users", () => new Response("users"))
      .describe("/users", { summary: "List users" })
      .routeMeta("/users", { tags: ["users"] })
    const inspected = app.routesMeta()
    expect(inspected).toEqual(app.inspect())
    const users = inspected.find((entry) => entry.path === "/users")
    expect(users?.meta.summary).toBe("List users")
    expect(users?.meta.tags).toEqual(["users"])
  })

  test("validation errors cover middleware, handlers, scopes, finalizers, and plugins", () => {
    expect(() =>
      (createApp() as unknown as { get: (...args: unknown[]) => unknown }).get(
        "/bad-mw",
        "nope",
        () => new Response("ok"),
      ),
    ).toThrow(/middleware for route \/bad-mw must be a function/)
    expect(() =>
      (createApp() as unknown as { get: (...args: unknown[]) => unknown }).get("/null", null),
    ).toThrow(/handler must be a function or static route value/)
    expect(() =>
      (createApp() as unknown as { use: (...args: unknown[]) => unknown }).use("api", () => {}),
    ).toThrow(/middleware scope must start with "\/"/)
    expect(() =>
      (createApp() as unknown as { use: (...args: unknown[]) => unknown }).use(42),
    ).toThrow(/middleware must be a function/)
    expect(() => createApp().finalize(null as any)).toThrow(/finalize handler must be a function/)
    expect(() => createApp().onError(null as any)).toThrow(/error handler must be a function/)
    expect(() => createApp().notFound("x" as any)).toThrow(/notFound handler must be a function/)
    expect(() => createApp().plugin(123 as any)).toThrow(/plugin must be a function/)
  })

  test("onError supports async, thenable, invalid, and throwing handlers", async () => {
    const asyncOk = createApp()
      .onError(() => Promise.resolve(new Response("async-handled", { status: 503 })))
      .get("/x", () => {
        throw new Error("x")
      })
    expect((await route(asyncOk.toBun(), "GET", "/x")).status).toBe(503)

    const thenableOk = createApp()
      .onError(
        () =>
          ({
            then(resolve: (value: Response) => void) {
              resolve(new Response("thenable-handled", { status: 502 }))
            },
          }) as unknown as Response,
      )
      .get("/x", () => {
        throw new Error("x")
      })
    expect(await (await route(thenableOk.toBun(), "GET", "/x")).text()).toBe("thenable-handled")

    const asyncReject = createApp()
      .onError(() => Promise.reject(new Error("handler rejected")))
      .get("/x", () => {
        throw new Error("x")
      })
    const asyncRejectRes = await muteConsoleError(() => route(asyncReject.toBun(), "GET", "/x"))
    expect((await asyncRejectRes).status).toBe(500)
    expect(await (await asyncRejectRes).text()).toBe("handler rejected")

    const thenableReject = createApp()
      .onError(
        () =>
          ({
            then(_resolve: unknown, reject: (error: Error) => void) {
              reject(new Error("thenable rejected"))
            },
          }) as unknown as Response,
      )
      .get("/x", () => {
        throw new Error("x")
      })
    const thenableRejectRes = await muteConsoleError(() =>
      route(thenableReject.toBun(), "GET", "/x"),
    )
    expect((await thenableRejectRes).status).toBe(500)

    const invalidReturn = createApp()
      .onError(() => "not a response" as unknown as Response)
      .get("/x", () => {
        throw new Error("x")
      })
    const invalidRes = await muteConsoleError(() => route(invalidReturn.toBun(), "GET", "/x"))
    expect((await invalidRes).status).toBe(500)
    expect(await (await invalidRes).text()).toContain("error handler must return a Response")

    const throwing = createApp()
      .onError(() => {
        throw new Error("handler threw")
      })
      .get("/x", () => {
        throw new Error("x")
      })
    const throwingRes = await muteConsoleError(() => route(throwing.toBun(), "GET", "/x"))
    expect((await throwingRes).status).toBe(500)
    expect(await (await throwingRes).text()).toBe("handler threw")
  })

  test("default error handler hides details in production", async () => {
    const config = createApp()
      .get("/boom", () => {
        throw new Error("secret detail")
      })
      .toBun()
    const previous = process.env.NODE_ENV
    process.env.NODE_ENV = "production"
    try {
      const res = await muteConsoleError(() => route(config, "GET", "/boom"))
      expect((await res).status).toBe(500)
      expect(await (await res).text()).toBe("Internal Server Error")
      expect((await res).headers.get("cache-control")).toBe("no-store")
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previous
    }
  })

  test("handler and middleware async/thenable results and errors are normalized", async () => {
    const handled: string[] = []
    const app = createApp()
      .onError((error) => {
        handled.push(error instanceof Error ? error.message : String(error))
        return new Response("handled", { status: 500 })
      })
      .get("/async-ok", async () => new Response("async-ok"))
      .get("/async-invalid", async () => "bad" as unknown as Response)
      .get("/async-reject", async () => {
        throw new Error("async-reject")
      })
      .get(
        "/thenable-ok",
        () =>
          ({
            then(resolve: (value: Response) => void) {
              resolve(new Response("thenable-ok"))
            },
          }) as unknown as Response,
      )
      .get(
        "/thenable-reject",
        () =>
          ({
            then(resolve: unknown, reject: (error: Error) => void) {
              reject(new Error("thenable-reject"))
            },
          }) as unknown as Response,
      )
    const config = app.toBun()
    expect(await (await route(config, "GET", "/async-ok")).text()).toBe("async-ok")
    expect((await route(config, "GET", "/async-invalid")).status).toBe(500)
    expect((await route(config, "GET", "/async-reject")).status).toBe(500)
    expect(await (await route(config, "GET", "/thenable-ok")).text()).toBe("thenable-ok")
    expect((await route(config, "GET", "/thenable-reject")).status).toBe(500)
    expect(handled).toContain("handler/middleware must return a Response (got string)")
    expect(handled).toContain("async-reject")
    expect(handled).toContain("thenable-reject")

    const syncHandled: string[] = []
    const syncApp = createApp()
      .onError((error) => {
        syncHandled.push(error instanceof Error ? error.message : String(error))
        return new Response("sync-handled", { status: 500 })
      })
      .use(async () => "bad" as unknown as Response)
      .get("/x", () => new Response("x"))
    const syncRes = await route(syncApp.toBun(), "GET", "/x")
    expect(syncRes.status).toBe(500)
    expect(await syncRes.text()).toBe("sync-handled")
    expect(syncHandled).toContain("handler/middleware must return a Response (got string)")

    const syncMiddlewareHandled: string[] = []
    const syncMiddlewareApp = createApp()
      .onError((error) => {
        syncMiddlewareHandled.push(error instanceof Error ? error.message : String(error))
        return new Response("sync-mw", { status: 500 })
      })
      .use(() => "bad" as unknown as Response)
      .get("/x", () => new Response("x"))
    const syncMiddlewareRes = await route(syncMiddlewareApp.toBun(), "GET", "/x")
    expect(await syncMiddlewareRes.text()).toBe("sync-mw")
    expect(syncMiddlewareHandled).toContain("handler/middleware must return a Response (got string)")

    const throwHandled: string[] = []
    const throwApp = createApp()
      .onError((error) => {
        throwHandled.push(error instanceof Error ? error.message : String(error))
        return new Response("mw-throw", { status: 500 })
      })
      .use(() => {
        throw new Error("mw throw")
      })
      .get("/x", () => new Response("x"))
    const throwRes = await route(throwApp.toBun(), "GET", "/x")
    expect(await throwRes.text()).toBe("mw-throw")
    expect(throwHandled).toContain("mw throw")

    const doubleHandled: string[] = []
    const doubleApp = createApp()
      .onError((error) => {
        doubleHandled.push(error instanceof Error ? error.message : String(error))
        return new Response("double", { status: 500 })
      })
      .use((_ctx, next) => {
        next()
        return next()
      })
      .get("/x", () => new Response("x"))
    const doubleRes = await route(doubleApp.toBun(), "GET", "/x")
    expect(doubleRes.status).toBe(500)
    expect(doubleHandled).toContain("next() called multiple times in the same middleware")
  })

  test("middleware thenable results are awaited and rejections handled", async () => {
    const errors: string[] = []
    const thenableApp = createApp()
      .onError((error) => {
        errors.push(error instanceof Error ? error.message : String(error))
        return new Response("handled", { status: 500 })
      })
      .use(
        () =>
          ({
            then(resolve: (value: Response) => void) {
              resolve(new Response("thenable-mw"))
            },
          }) as unknown as Response,
      )
      .get("/x", () => new Response("x"))
    expect(await (await route(thenableApp.toBun(), "GET", "/x")).text()).toBe("thenable-mw")

    const rejectApp = createApp()
      .onError((error) => {
        errors.push(error instanceof Error ? error.message : String(error))
        return new Response("rejected", { status: 500 })
      })
      .use(
        () =>
          ({
            then(_resolve: unknown, reject: (error: Error) => void) {
              reject(new Error("mw thenable reject"))
            },
          }) as unknown as Response,
      )
      .get("/x", () => new Response("x"))
    expect(await (await route(rejectApp.toBun(), "GET", "/x")).text()).toBe("rejected")
    expect(errors).toContain("mw thenable reject")
  })

  test("finalizers handle replacement, mutation, async, and failure semantics", async () => {
    const replacement = createApp()
      .finalize((_ctx, response) => {
        response.headers.set("x-first", "1")
      })
      .finalize(async (_ctx, response) => {
        return new Response(response.body, response)
      })
      .finalize((_ctx, response) => {
        return new Response(response.body, { status: 201, headers: response.headers })
      })
      .get("/ok", () => new Response("body"))
    const config = replacement.toBun()
    const res = await route(config, "GET", "/ok")
    expect(res.status).toBe(201)
    expect(res.headers.get("x-first")).toBe("1")
    expect(await res.text()).toBe("body")

    const asyncHandler = createApp()
      .finalize((_ctx, response) => {
        response.headers.set("x-finalized", "1")
      })
      .get("/async", async () => new Response("async"))
      .toBun()
    const asyncRes = await route(asyncHandler, "GET", "/async")
    expect(asyncRes.headers.get("x-finalized")).toBe("1")

    const undefinedFinalizer = createApp()
      .finalize(() => undefined)
      .get("/ok", () => new Response("ok"))
      .toBun()
    expect(await (await route(undefinedFinalizer, "GET", "/ok")).text()).toBe("ok")

    const asyncUndefined = createApp()
      .finalize(async () => undefined)
      .finalize((_ctx, response) => {
        response.headers.set("x-after", "1")
      })
      .get("/ok", () => new Response("ok"))
      .toBun()
    expect((await route(asyncUndefined, "GET", "/ok")).headers.get("x-after")).toBe("1")

    const throwing = createApp()
      .finalize(() => {
        throw new Error("finalize throw")
      })
      .get("/ok", () => new Response("ok"))
      .toBun()
    const throwRes = await muteConsoleError(() => route(throwing, "GET", "/ok"))
    expect((await throwRes).status).toBe(500)
    expect((await throwRes).headers.get("cache-control")).toBe("no-store")

    const invalid = createApp()
      .finalize(() => "bad" as unknown as Response)
      .get("/ok", () => new Response("ok"))
      .toBun()
    const invalidRes = await muteConsoleError(() => route(invalid, "GET", "/ok"))
    expect((await invalidRes).status).toBe(500)

    const asyncInvalid = createApp()
      .finalize(async () => "bad" as unknown as Response)
      .get("/ok", () => new Response("ok"))
      .toBun()
    const asyncInvalidRes = await muteConsoleError(() => route(asyncInvalid, "GET", "/ok"))
    expect((await asyncInvalidRes).status).toBe(500)

    const asyncReject = createApp()
      .finalize(() => Promise.reject(new Error("finalize reject")))
      .get("/ok", () => new Response("ok"))
      .toBun()
    const asyncRejectRes = await muteConsoleError(() => route(asyncReject, "GET", "/ok"))
    expect((await asyncRejectRes).status).toBe(500)
  })

  test("route-level middleware and finalize hooks apply only to their routes", async () => {
    const order: string[] = []
    const app = createApp()
      .use(async (_ctx, next) => {
        order.push("global")
        return next()
      })
      .get(
        "/r",
        async (_ctx, next) => {
          order.push("route")
          return next()
        },
        () => {
          order.push("handler")
          return new Response("ok")
        },
      )
      .get("/helmet", helmet(), () => new Response("helmet"))
      .get("/two", helmet(), helmet(), () => new Response("two"))
    const config = app.toBun()
    const res = await route(config, "GET", "/r")
    expect(await res.text()).toBe("ok")
    expect(order).toEqual(["global", "route", "handler"])

    const withHelmet = await route(config, "GET", "/helmet")
    expect(withHelmet.headers.get("x-content-type-options")).toBe("nosniff")
    const two = await route(config, "GET", "/two")
    expect(two.headers.get("x-content-type-options")).toBe("nosniff")

    const appFinalizer = createApp()
      .use(helmet())
      .get("/both", helmet(), () => new Response("both"))
      .toBun()
    const both = await route(appFinalizer, "GET", "/both")
    expect(both.headers.get("x-content-type-options")).toBe("nosniff")
  })

  test("scoped middleware and finalizers match path boundaries and normalizes slashes", async () => {
    const seen: string[] = []
    const app = createApp()
      .use("/api", async (ctx, next) => {
        seen.push(ctx.req.url)
        return next()
      })
      .use("/api", helmet())
      .use("/", async (_ctx, next) => next())
      .get("/api/x", () => new Response("api"))
      .get("/api", () => new Response("api-root"))
      .get("/other", () => new Response("other"))
      .get("/api/v1/*", () => new Response("wild"))
      .get("/:id/y", () => new Response("param"))
      .get("/short", () => new Response("short"))
      .use("/api/v1", async (_ctx, next) => next())
      .use("/api/v1/deep", async (_ctx, next) => next())
    const config = app.toBun()

    const api = await route(config, "GET", "/api/x")
    expect(api.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await api.text()).toBe("api")
    const other = await route(config, "GET", "/other")
    expect(other.headers.get("x-content-type-options")).toBeNull()
    expect(seen.length).toBe(1)

    const doubleSlash = await config.routes["/api/x"]!.GET!(
      new Request("http://localhost//api/x"),
    )
    expect(await doubleSlash.text()).toBe("api")
    expect(seen.length).toBe(2)

    const wild = await config.routes["/api/v1/*"]!.GET!(
      new Request("http://localhost/api/v1/x"),
    )
    expect(await wild.text()).toBe("wild")

    const paramHandler = config.routes["/:id/y"]!.GET!
    const paramRes = await paramHandler(new Request("http://localhost/users/y"))
    expect(await paramRes.text()).toBe("param")

    const fallback = await config.fetch(new Request("http://localhost/api/missing"))
    expect(fallback.status).toBe(404)
    expect(fallback.headers.get("x-content-type-options")).toBe("nosniff")
    const otherFallback = await config.fetch(new Request("http://localhost/missing"))
    expect(otherFallback.headers.get("x-content-type-options")).toBeNull()
  })

  test("config.error runs app finalizers for sync and async error handlers", async () => {
    const syncApp = createApp({ count: 1 })
      .use(helmet())
      .finalize((ctx, response) => {
        response.headers.set("x-state", String((ctx.state as { count: number }).count))
      })
      .onError(() => new Response("handled", { status: 502 }))
    const syncConfig = syncApp.toBun()
    const syncRes = await syncConfig.error(new Error("boom"))
    expect(syncRes.status).toBe(502)
    expect(syncRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(syncRes.headers.get("x-state")).toBe("1")

    const asyncApp = createApp()
      .use(helmet())
      .onError(async () => new Response("async", { status: 503 }))
    const asyncConfig = asyncApp.toBun()
    const asyncRes = await asyncConfig.error(new Error("boom"))
    expect(asyncRes.status).toBe(503)
    expect(asyncRes.headers.get("x-content-type-options")).toBe("nosniff")
  })

  test("static route values support empty Responses, Blobs, and reject unsupported wrappers", async () => {
    const empty = new Response(null, { status: 204 })
    const emptyConfig = createApp()
      .use(async (_ctx, next) => next())
      .get("/empty", empty)
      .toBun()
    const emptyRes = await route(emptyConfig, "GET", "/empty")
    expect(emptyRes.status).toBe(204)
    expect(emptyRes.body).toBeNull()

    const blob = new Blob(["blob-body"], { type: "text/plain" })
    const blobConfig = createApp()
      .use(async (_ctx, next) => next())
      .get("/blob", blob as unknown as Bun.BunFile)
      .toBun()
    expect(await (await route(blobConfig, "GET", "/blob")).text()).toBe("blob-body")

    const passthroughBundle = { html: "<h1>hi</h1>" }
    const passthroughConfig = createApp()
      .get("/page", passthroughBundle as any)
      .toBun()
    expect(passthroughConfig.routes["/page"]?.GET).toBe(passthroughBundle)

    expect(() =>
      createApp()
        .use(async (_ctx, next) => next())
        .get("/dir/*", { dir: "." })
        .toBun(),
    ).toThrow(/Static directory routes with middleware\/finalize require the full mushiki entry/)
    expect(() =>
      createApp()
        .use(async (_ctx, next) => next())
        .get("/page", { html: "<h1>hi</h1>" } as any)
        .toBun(),
    ).toThrow(/Static HTMLBundle routes cannot have middleware or finalize/)

    const streaming = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("stream"))
          controller.close()
        },
      }),
    )
    expect(() =>
      createApp()
        .use(async (_ctx, next) => next())
        .get("/stream", streaming)
        .toBun(),
    ).toThrow(/streaming bodies cannot be wrapped/)
  })

  test("context exposes lazy signal and clientIp accessors with server fallback", async () => {
    const signalApp = createApp().get("/signal", (ctx) => {
      const first = ctx.signal
      const second = ctx.signal
      expect(first).toBe(second)
      expect(first).toBe(ctx.req.signal)
      const controller = new AbortController()
      ctx.signal = controller.signal
      expect(ctx.signal).toBe(controller.signal)
      return new Response("signal")
    })
    expect(await (await route(signalApp.toBun(), "GET", "/signal")).text()).toBe("signal")

    let calls = 0
    const server = {
      requestIP: () => {
        calls++
        return { address: "203.0.113.9", port: 1234, family: "IPv4" }
      },
    }
    const ipApp = createApp().get("/ip", (ctx) => {
      const first = ctx.clientIp
      const second = ctx.clientIp
      expect(first).toBe("203.0.113.9")
      expect(second).toBe("203.0.113.9")
      ctx.clientIp = "198.51.100.7"
      expect(ctx.clientIp).toBe("198.51.100.7")
      return new Response(first ?? "")
    })
    const ipConfig = ipApp.toBun()
    expect(await (await route(ipConfig, "GET", "/ip", undefined, undefined, server)).text()).toBe(
      "203.0.113.9",
    )
    expect(calls).toBe(1)

    let fallbackCalls = 0
    const brokenServer = {
      requestIP: () => {
        fallbackCalls++
        throw new Error("unsupported")
      },
    }
    const fallbackIpApp = createApp().get("/ip", (ctx) => {
      const first = ctx.clientIp
      const second = ctx.clientIp
      expect(first).toBeUndefined()
      expect(second).toBeUndefined()
      ctx.clientIp = "192.0.2.1"
      expect(ctx.clientIp).toBe("192.0.2.1")
      return new Response("none")
    })
    const fallbackRes = await route(
      fallbackIpApp.toBun(),
      "GET",
      "/ip",
      undefined,
      undefined,
      brokenServer,
    )
    expect(await fallbackRes.text()).toBe("none")
    expect(fallbackCalls).toBe(1)

    const setterApp = createApp().get("/set-ip", (ctx) => {
      ctx.clientIp = "198.51.100.9"
      expect(ctx.clientIp).toBe("198.51.100.9")
      return new Response(ctx.clientIp ?? "")
    })
    expect(await (await route(setterApp.toBun(), "GET", "/set-ip")).text()).toBe("198.51.100.9")

    const scopedInvalidUrl = createApp()
      .use("/api/v1", async (_ctx, next) => next())
      .get("/api/*", (ctx) => new Response(String((ctx.state as { hit?: boolean }).hit ?? false)))
      .toBun()
    const fakeRequest = {
      url: "not a url",
      headers: new Headers(),
      method: "GET",
      signal: new AbortController().signal,
    } as unknown as Request
    const fakeRes = await scopedInvalidUrl.routes["/api/*"]!.GET!(fakeRequest)
    expect(await fakeRes.text()).toBe("false")
  })
})
