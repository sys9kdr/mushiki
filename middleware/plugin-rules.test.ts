import { describe, expect, test } from "bun:test"
import { createApp, type App, type Plugin } from "../index.ts"
import { cron } from "./cron.ts"
import { health } from "./health.ts"
import { mcpEndpoint } from "./mcp-endpoint.ts"
import { openApiDocs } from "./openapi-docs.ts"
import { definePlugin } from "./plugin.ts"
import { getRouteMeta, getRouteMetaMap, pluginRouteMetaSavepoint } from "./route-meta.ts"
import { send } from "../test/helpers.ts"

const PLUGIN_META = Symbol.for("mushiki.plugin")

function foreignPlugin(
  id: string,
  version: string | undefined,
  dependsOn: readonly string[],
  fn: (app: App<any>) => void,
): Plugin<any> {
  const plugin = ((app: App<any>) => fn(app)) as Plugin<any>
  const dependencies = Object.freeze(dependsOn.slice())
  const label = version === undefined ? id : `${id}@${version}`
  Object.defineProperties(plugin, {
    id: { value: id, enumerable: true },
    version: { value: version, enumerable: true },
    dependsOn: { value: dependencies, enumerable: true },
    [PLUGIN_META]: {
      value: Object.freeze({ i: id, l: label, d: dependencies }),
    },
  })
  return plugin
}

function installFakeBunCron() {
  const schedules: string[] = []
  const original = Bun.cron
  ;(Bun as any).cron = Object.assign(
    (schedule: string) => {
      schedules.push(schedule)
      const job = {
        cron: schedule,
        stop() {
          return job
        },
        ref() {
          return job
        },
        unref() {
          return job
        },
        [Symbol.dispose]() {},
      }
      return job
    },
    { parse: original.parse },
  )
  return {
    schedules,
    restore: () => {
      ;(Bun as any).cron = original
    },
  }
}

describe("plugin identity metadata", () => {
  test("uses a global metadata symbol and exposes read-only fields", () => {
    const plugin = definePlugin({
      id: "acme/identity",
      version: "1.0.0",
      dependsOn: ["base"],
      fn: () => {},
    })
    expect(Object.getOwnPropertySymbols(plugin)).toContain(PLUGIN_META)
    expect(Object.getOwnPropertyDescriptor(plugin, "id")).toMatchObject({
      value: "acme/identity",
      writable: false,
      configurable: false,
    })
    expect(Object.getOwnPropertyDescriptor(plugin, "version")).toMatchObject({
      value: "1.0.0",
      writable: false,
      configurable: false,
    })
    expect(Object.getOwnPropertyDescriptor(plugin, "dependsOn")).toMatchObject({
      writable: false,
      configurable: false,
    })
    expect(Object.isFrozen(plugin.dependsOn)).toBe(true)
    expect(plugin.version).toBe("1.0.0")
  })

  test("recognizes metadata from another module copy via Symbol.for", async () => {
    let originalRuns = 0
    let foreignRuns = 0
    const original = definePlugin({
      id: "acme/shared",
      version: "1.0.0",
      fn: (app) => {
        originalRuns++
        app.get("/shared-original", () => new Response("original"))
      },
    })
    const foreign = foreignPlugin("acme/shared", "2.0.0", [], (app) => {
      foreignRuns++
      app.get("/shared-foreign", () => new Response("foreign"))
    })

    const app = createApp().plugin(original).plugin(foreign)
    expect(originalRuns).toBe(1)
    expect(foreignRuns).toBe(0)
    expect(app.inspect().map((route) => route.path)).toEqual(["/shared-original"])

    const strict = createApp({ duplicatePlugins: "error" }).plugin(original)
    expect(() => strict.plugin(foreign)).toThrow(
      /duplicate plugin id "acme\/shared".*acme\/shared@1\.0\.0.*acme\/shared@2\.0\.0/,
    )
  })

  test("foreign metadata participates in dependency ordering and dedupe", async () => {
    let foreignRuns = 0
    const base = definePlugin({
      id: "acme/db",
      fn: (app) => {
        app.get("/db", () => new Response("db"))
      },
    })
    const foreignBase = foreignPlugin("acme/db", "9.9.9", [], (app) => {
      foreignRuns++
      app.get("/foreign-db", () => new Response("foreign"))
    })
    const dependent = definePlugin({
      id: "acme/auth",
      dependsOn: ["acme/db"],
      fn: (app) => {
        app.get("/auth", () => new Response("auth"))
      },
    })
    const app = createApp().plugin(base).plugin(foreignBase).plugin(dependent)
    expect(foreignRuns).toBe(0)
    expect(app.inspect().map((route) => route.path)).toEqual(["/db", "/auth"])
  })

  test("rejects malformed global metadata", () => {
    const bad = (() => {}) as any
    Object.defineProperty(bad, PLUGIN_META, {
      value: { i: "", l: "", d: [] },
    })
    expect(() => createApp().plugin(bad)).toThrow(/invalid plugin metadata/)
    const badDeps = (() => {}) as any
    Object.defineProperty(badDeps, PLUGIN_META, {
      value: { i: "x", l: "x", d: [1] },
    })
    expect(() => createApp().plugin(badDeps)).toThrow(/invalid plugin metadata/)
  })

  test("wrapping a defined plugin with bind() loses identity and runs as anonymous", () => {
    let runs = 0
    const defined = definePlugin({
      id: "acme/bound",
      fn: () => {
        runs++
      },
    })
    const bound = defined.bind(null) as Plugin
    expect((bound as any).id).toBeUndefined()
    createApp().plugin(defined).plugin(bound)
    expect(runs).toBe(2)
  })
})

describe("plugin transactional rollback", () => {
  test("restores routes, middleware, finalizers, hooks, metadata, cron, and handlers", async () => {
    const app = createApp({ duplicateRoutes: "ignore" })
      .get("/existing", () => new Response("existing"))
      .get("/throws", () => {
        throw new Error("route-boom")
      })
      .describe("/existing", { summary: "original" })
      .onError(() => new Response("original-error", { status: 500 }))
    app.onWaitUntilError(() => {})
    const beforeWaitUntil = (app as any).waitUntilErrorHandler
    const beforeDiagnostics = app.diagnostics()
    const beforeMetaMap = getRouteMetaMap(app)
    const beforeMeta = beforeMetaMap === undefined ? undefined : new Map(beforeMetaMap)
    const boom = new Error("boom")
    let nestedRuns = 0
    const nested = definePlugin({
      id: "nested-ok",
      fn: (nestedApp) => {
        nestedRuns++
        nestedApp.get("/nested", () => new Response("nested"))
        nestedApp.describe("/nested", { summary: "nested" })
      },
    })
    const kitchenSink = definePlugin({
      id: "kitchen-sink",
      fn: (pluginApp) => {
        pluginApp.get("/added", () => new Response("added"))
        pluginApp.get("/existing", () => new Response("overwritten"))
        pluginApp.use(async (_ctx, next) => {
          const response = await next()
          response.headers.set("x-added-mw", "1")
          return response
        })
        pluginApp.finalize((_ctx, response) => {
          response.headers.set("x-added-fin", "1")
          return response
        })
        pluginApp.onStart(() => {})
        pluginApp.onShutdown(() => {})
        pluginApp.describe("/existing", { summary: "changed" })
        pluginApp.describe("/only-meta", { summary: "new" })
        pluginApp.plugin(cron("* * * * *", () => {}, { unref: true, name: "failed-job" }))
        pluginApp.plugin(cron.onError(() => {}))
        pluginApp.onError(() => new Response("custom-error", { status: 500 }))
        pluginApp.notFound(() => new Response("custom-404", { status: 404 }))
        pluginApp.websocket({ open() {} } as any)
        pluginApp.onWaitUntilError(() => {})
        pluginApp.basePath("/changed")
        pluginApp.plugin(nested)
        throw boom
      },
    })

    let caught: unknown
    try {
      app.plugin(kitchenSink)
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(boom)
    expect(nestedRuns).toBe(1)

    expect(app.inspect().map((route) => route.path)).toEqual(["/existing", "/throws"])
    expect(getRouteMeta(app, "/existing")?.summary).toBe("original")
    expect(getRouteMeta(app, "/only-meta")).toBeUndefined()
    expect(getRouteMetaMap(app)).toEqual(beforeMeta)
    expect(app.diagnostics()).toEqual(beforeDiagnostics)
    expect((app as any).startHooks).toHaveLength(0)
    expect((app as any).shutdownHooks).toHaveLength(0)
    expect((app as any).wsHandler).toBeUndefined()
    expect((app as any).basePathPrefix).toBe("")
    expect((app as any).waitUntilErrorHandler).toBe(beforeWaitUntil)

    const existing = await send(app, "/existing")
    expect(existing.status).toBe(200)
    expect(await existing.text()).toBe("existing")
    expect(existing.headers.get("x-added-mw")).toBeNull()
    expect(existing.headers.get("x-added-fin")).toBeNull()
    expect((await send(app, "/added")).status).toBe(404)
    expect((await send(app, "/nested")).status).toBe(404)
    const notFound = await send(app, "/missing")
    expect(notFound.status).toBe(404)
    expect(await notFound.text()).not.toBe("custom-404")
    const failed = await send(app, "/throws")
    expect(failed.status).toBe(500)
    expect(await failed.text()).toBe("original-error")

    // The nested plugin was not marked registered by the rolled-back outer body.
    app.plugin(nested)
    expect(nestedRuns).toBe(2)
    expect((await send(app, "/nested")).status).toBe(200)
  })

  test("rolls back cron registrations and error handlers on plugin failure", () => {
    const app = createApp()
    const calls: Array<{ schedule: string; handler: () => unknown }> = []
    const originalCron = Bun.cron
    ;(Bun as any).cron = Object.assign(
      (schedule: string, handler: () => unknown) => {
        const job = {
          cron: schedule,
          handler,
          stop() {
            return job
          },
          ref() {
            return job
          },
          unref() {
            return job
          },
          [Symbol.dispose]() {},
        }
        calls.push({ schedule, handler })
        return job
      },
      { parse: originalCron.parse },
    )
    const errors: unknown[][] = []
    const originalError = console.error
    try {
      expect(() =>
        app.plugin(
          definePlugin({
            id: "cron-fail",
            fn: (pluginApp) => {
              pluginApp.plugin(cron("* * * * *", () => {}, { name: "failed" }))
              pluginApp.plugin(cron.onError(() => {}))
              throw new Error("cron-boom")
            },
          }),
        ),
      ).toThrow("cron-boom")
      expect((app as any).startHooks).toHaveLength(0)
      expect((app as any).shutdownHooks).toHaveLength(0)

      app.plugin(
        cron(
          "* * * * *",
          () => {
            throw new Error("new-job")
          },
          { name: "new" },
        ),
      )
      expect((app as any).startHooks).toHaveLength(1)
      ;(app as any).startHooks[0](undefined)
      expect(calls).toHaveLength(1)
      console.error = (...args: unknown[]) => {
        errors.push(args)
      }
      calls[0]!.handler()
      expect(errors.some((args) => String(args[0]).includes("cron job failed"))).toBe(true)
      ;(app as any).shutdownHooks[0](undefined)
    } finally {
      console.error = originalError
      ;(Bun as any).cron = originalCron
    }
  })

  test("anonymous plugin rollback restores nested registrations and cron state", () => {
    const app = createApp()
    const fakeCron = installFakeBunCron()
    let nestedRuns = 0
    const nested = definePlugin({
      id: "anon-nested",
      fn: (pluginApp) => {
        nestedRuns++
        pluginApp.get("/anon-nested", () => new Response("nested"))
      },
    })
    const failing: Plugin = (pluginApp) => {
      pluginApp.plugin(nested)
      pluginApp.plugin(cron("* * * * *", () => {}, { unref: true, name: "anon-failed" }))
      throw new Error("anonymous-rollback")
    }
    try {
      expect(() => app.plugin(failing)).toThrow("anonymous-rollback")
      expect((app as any).startHooks).toHaveLength(0)
      expect((app as any).shutdownHooks).toHaveLength(0)
      expect(() =>
        app.plugin(
          definePlugin({
            id: "needs-anon-nested",
            dependsOn: ["anon-nested"],
            fn: () => {},
          }),
        ),
      ).toThrow(/depends on plugin "anon-nested" which is not registered/)

      app.plugin(nested)
      expect(nestedRuns).toBe(2)

      app.plugin(cron("* * * * *", () => {}, { unref: true, name: "after" }))
      expect((app as any).startHooks).toHaveLength(1)
      ;(app as any).startHooks[0](undefined)
      expect(fakeCron.schedules).toEqual(["* * * * *"])
      ;(app as any).shutdownHooks[0](undefined)
    } finally {
      fakeCron.restore()
    }
  })

  test("failed plugin rolls back only its cron additions and keeps earlier schedules", () => {
    const app = createApp()
    const fakeCron = installFakeBunCron()
    try {
      app.plugin(cron("* * * * *", () => {}, { unref: true, name: "kept" }))
      const failing = definePlugin({
        id: "adds-cron-then-fails",
        fn: (pluginApp) => {
          pluginApp.plugin(
            cron("@hourly", () => {}, { unref: true, name: "rolled-back" }),
          )
          throw new Error("cron-add-boom")
        },
      })
      expect(() => app.plugin(failing)).toThrow("cron-add-boom")
      ;(app as any).startHooks[0](undefined)
      expect(fakeCron.schedules).toEqual(["* * * * *"])
      ;(app as any).shutdownHooks[0](undefined)
    } finally {
      fakeCron.restore()
    }
  })

  test("route metadata savepoint rollback bumps the inspection revision", () => {
    const app = createApp().get("/a", () => new Response("a"))
    const before = app.inspectRevision()
    const restore = pluginRouteMetaSavepoint(app)
    restore()
    expect(app.inspectRevision()).not.toBe(before)
  })

  test("rolls back anonymous plugin failures and restores route indexes", async () => {
    const app = createApp({ duplicateRoutes: "ignore" })
      .get("/existing", () => new Response("existing"))
      .get("/throws", () => new Response("kept"))
    const plugin: Plugin = (pluginApp) => {
      pluginApp.get("/existing", () => new Response("replacement"))
      pluginApp.get("/fresh", () => new Response("fresh"))
      pluginApp.finalize((_ctx, response) => {
        response.headers.set("x-failed", "1")
        return response
      })
      pluginApp.describe("/existing", { summary: "changed" })
      throw new Error("anonymous-boom")
    }
    expect(() => app.plugin(plugin)).toThrow("anonymous-boom")
    expect(app.inspect().map((route) => route.path)).toEqual(["/existing", "/throws"])
    expect(getRouteMeta(app, "/existing")?.summary).toBeUndefined()
    expect(app.diagnostics()).toEqual([])
    const existing = await send(app, "/existing")
    expect(await existing.text()).toBe("existing")
    expect(existing.headers.get("x-failed")).toBeNull()

    // Registering /fresh now must not look like a duplicate of the rolled-back route.
    app.get("/fresh", () => new Response("fresh-now"))
    expect(app.diagnostics()).toEqual([])
    expect(await (await send(app, "/fresh")).text()).toBe("fresh-now")
  })

  test("rolls back a plugin that adds routes before returning a thenable", async () => {
    const app = createApp()
    const asyncPlugin = definePlugin({
      id: "async-rollback",
      fn: ((pluginApp: App<any>) => {
        pluginApp.get("/async-partial", () => new Response("partial"))
        pluginApp.describe("/async-partial", { summary: "partial" })
        return Promise.reject(new Error("late failure"))
      }) as unknown as Plugin,
    })
    expect(() => app.plugin(asyncPlugin)).toThrow(/plugins must be synchronous/)
    expect(app.inspect()).toEqual([])
    expect(getRouteMeta(app, "/async-partial")).toBeUndefined()
    // Let the rejected promise's rejection handler run without unhandled rejection.
    await Bun.sleep(0)
  })

  test("nested failure caught by an outer plugin keeps only outer state", async () => {
    let innerAttempts = 0
    const inner = definePlugin({
      id: "inner-caught",
      fn: (pluginApp) => {
        innerAttempts++
        pluginApp.get("/inner", () => new Response("inner"))
        pluginApp.describe("/inner", { summary: "inner" })
        if (innerAttempts === 1) throw new Error("inner-boom")
      },
    })
    let caught: unknown
    const outer = definePlugin({
      id: "outer-catches",
      fn: (pluginApp) => {
        pluginApp.get("/outer-before", () => new Response("before"))
        try {
          pluginApp.plugin(inner)
        } catch (error) {
          caught = error
        }
        pluginApp.get("/outer-after", () => new Response("after"))
      },
    })
    const app = createApp().plugin(outer)
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe("inner-boom")
    expect(app.inspect().map((route) => route.path)).toEqual([
      "/outer-before",
      "/outer-after",
    ])
    expect(getRouteMeta(app, "/inner")).toBeUndefined()
    app.plugin(outer) // duplicate skip; outer body does not run again
    expect(app.inspect().map((route) => route.path)).toEqual([
      "/outer-before",
      "/outer-after",
    ])
    app.plugin(inner) // failed inner was not registered; retry succeeds
    expect(innerAttempts).toBe(2)
    expect((await send(app, "/inner")).status).toBe(200)
  })

  test("nested plugin registration is rolled back with the outer transaction", async () => {
    let nestedRuns = 0
    const nested = definePlugin({
      id: "nested-rb",
      fn: (pluginApp) => {
        nestedRuns++
        pluginApp.get("/nested-rb", () => new Response("nested"))
      },
    })
    const dependent = definePlugin({
      id: "dependent-rb",
      dependsOn: ["nested-rb"],
      fn: () => {},
    })
    const outer = definePlugin({
      id: "outer-rb",
      fn: (pluginApp) => {
        pluginApp.plugin(nested)
        pluginApp.get("/outer-rb", () => new Response("outer"))
        throw new Error("outer-boom")
      },
    })
    const app = createApp()
    expect(() => app.plugin(outer)).toThrow("outer-boom")
    expect(nestedRuns).toBe(1)
    expect(app.inspect()).toEqual([])
    expect(() => app.plugin(dependent)).toThrow(
      /plugin "dependent-rb" depends on plugin "nested-rb" which is not registered/,
    )
    app.plugin(nested)
    expect(nestedRuns).toBe(2)
    app.plugin(dependent)
    expect((await send(app, "/nested-rb")).status).toBe(200)
  })

  test("plugin failure inside a group restores group prefix and prior state", async () => {
    const failing = definePlugin({
      id: "group-fail",
      fn: (pluginApp) => {
        pluginApp.basePath("/mutated")
        pluginApp.get("/bad", () => new Response("bad"))
        throw new Error("group-boom")
      },
    })
    const app = createApp()
    app.group("/api", (group) => {
      expect(() => group.plugin(failing)).toThrow("group-boom")
      group.get("/after", () => new Response("after"))
    })
    expect((app as any).basePathPrefix).toBe("")
    expect(app.inspect().map((route) => route.path)).toEqual(["/api/after"])
    expect(await (await send(app, "/api/after")).text()).toBe("after")
    expect((await send(app, "/api/bad")).status).toBe(404)
  })

  test("plugin failure restores an active basePath", async () => {
    const app = createApp()
      .basePath("/api")
      .get("/keep", () => new Response("keep"))
    const failing = definePlugin({
      id: "active-basepath-fail",
      fn: (pluginApp) => {
        pluginApp.get("/temp", () => new Response("temp"))
        pluginApp.basePath("/mutated")
        throw new Error("active-basepath-boom")
      },
    })
    expect(() => app.plugin(failing)).toThrow("active-basepath-boom")
    expect((app as any).basePathPrefix).toBe("/api")
    expect(app.inspect().map((route) => route.path)).toEqual(["/api/keep"])
    expect((await send(app, "/api/temp")).status).toBe(404)
    expect(await (await send(app, "/api/keep")).text()).toBe("keep")
  })

  test("retrying a failed plugin starts from a clean route table", async () => {
    let attempts = 0
    const plugin = definePlugin({
      id: "flaky-clean",
      fn: (pluginApp) => {
        attempts++
        pluginApp.get("/flaky-clean", () => new Response(`attempt-${attempts}`))
        if (attempts === 1) throw new Error("flaky")
      },
    })
    const app = createApp()
    expect(() => app.plugin(plugin)).toThrow("flaky")
    expect((await send(app, "/flaky-clean")).status).toBe(404)
    app.plugin(plugin)
    expect(attempts).toBe(2)
    expect(await (await send(app, "/flaky-clean")).text()).toBe("attempt-2")
  })

  test("restores mount, route, all, WebSocket, handler, index, and diagnostics state", async () => {
    const sub = createApp()
      .use(async (_ctx, next) => {
        const response = await next()
        response.headers.set("x-sub-mw", "1")
        return response
      })
      .finalize((_ctx, response) => {
        response.headers.set("x-sub-fin", "1")
        return response
      })
      .get("/sub", () => new Response("sub"))
    const app = createApp({ duplicateRoutes: "ignore" })
      .get("/existing", () => new Response("existing"))
    const beforeError = (app as any).errorHandler
    const beforeFallback = (app as any).fallback
    const beforeWaitUntil = (app as any).waitUntilErrorHandler
    const beforeWs = (app as any).wsHandler
    const beforeDiagnostics = app.diagnostics()
    const failing = definePlugin({
      id: "surface-fail",
      fn: (pluginApp) => {
        pluginApp.get("/existing", () => new Response("duplicate-1"))
        pluginApp.get("/existing", () => new Response("duplicate-2"))
        pluginApp.basePath("/api")
        pluginApp.all("/all", () => new Response("all"))
        pluginApp.get("/items/:id", () => new Response("item"))
        pluginApp.route("/subapp", sub)
        pluginApp.mount("/fetch", () => new Response("fetch"))
        pluginApp.wsRoute("/ws-route", { open() {} } as any)
        pluginApp.websocket("/ws-path", { open() {} } as any)
        pluginApp.websocket({ open() {} } as any)
        pluginApp.notFound(() => new Response("custom-404"))
        pluginApp.onError(() => new Response("custom-error", { status: 500 }))
        pluginApp.onWaitUntilError(() => {})
        throw new Error("surface-boom")
      },
    })

    expect(() => app.plugin(failing)).toThrow("surface-boom")
    expect(app.inspect().map((route) => route.path)).toEqual(["/existing"])
    expect(app.inspect()[0]!.middlewares).toEqual([])
    expect(app.diagnostics()).toEqual(beforeDiagnostics)
    expect((app as any).basePathPrefix).toBe("")
    expect((app as any).groupPrefix).toBe("")
    expect((app as any).middlewares).toHaveLength(0)
    expect((app as any).responseFinalizers).toHaveLength(0)
    expect((app as any).errorHandler).toBe(beforeError)
    expect((app as any).fallback).toBe(beforeFallback)
    expect((app as any).waitUntilErrorHandler).toBe(beforeWaitUntil)
    expect((app as any).wsHandler).toBe(beforeWs)

    const existing = await send(app, "/existing")
    expect(await existing.text()).toBe("existing")
    expect(existing.headers.get("x-sub-mw")).toBeNull()
    expect(existing.headers.get("x-sub-fin")).toBeNull()
    expect((await send(app, "/missing")).status).toBe(404)
    expect(await (await send(app, "/missing")).text()).not.toBe("custom-404")

    // Re-registering the rolled-back paths must not look like stale duplicates.
    app.basePath("/api")
    app.all("/all", () => new Response("all-now"))
    app.get("/items/:id", () => new Response("item-now"))
    app.route("/subapp", sub)
    app.mount("/fetch", () => new Response("fetch-now"))
    app.wsRoute("/ws-route", { open() {} } as any)
    app.websocket("/ws-path", { open() {} } as any)
    app.basePath("/")
    expect(app.diagnostics()).toEqual(beforeDiagnostics)
    expect(await (await send(app, "/api/all")).text()).toBe("all-now")
    expect(await (await send(app, "/api/items/42")).text()).toBe("item-now")
    expect(await (await send(app, "/api/fetch/anything")).text()).toBe("fetch-now")
    const mounted = await send(app, "/api/subapp/sub")
    expect(await mounted.text()).toBe("sub")
    expect(mounted.headers.get("x-sub-mw")).toBe("1")
    expect(mounted.headers.get("x-sub-fin")).toBe("1")
  })

  test("nested plugin success rolls back cron, routes, metadata, and hooks with outer failure", async () => {
    let innerRuns = 0
    let outerRuns = 0
    const inner = definePlugin({
      id: "nested-cron-inner",
      fn: (pluginApp) => {
        innerRuns++
        pluginApp.get("/nested-cron", () => new Response("nested"))
        pluginApp.describe("/nested-cron", { summary: "nested" })
        pluginApp.onStart(() => {})
        pluginApp.onShutdown(() => {})
        pluginApp.plugin(cron("* * * * *", () => {}, { unref: true, name: "nested-job" }))
      },
    })
    const outer = definePlugin({
      id: "nested-cron-outer",
      fn: (pluginApp) => {
        outerRuns++
        pluginApp.plugin(inner)
        pluginApp.get("/outer-cron", () => new Response("outer"))
        if (outerRuns === 1) throw new Error("outer-cron-boom")
      },
    })
    const app = createApp()
    expect(() => app.plugin(outer)).toThrow("outer-cron-boom")
    expect(innerRuns).toBe(1)
    expect(app.inspect()).toEqual([])
    expect(getRouteMeta(app, "/nested-cron")).toBeUndefined()
    expect((app as any).startHooks).toHaveLength(0)
    expect((app as any).shutdownHooks).toHaveLength(0)

    app.plugin(outer)
    expect(innerRuns).toBe(2)
    expect(app.inspect().map((route) => route.path)).toEqual([
      "/nested-cron",
      "/outer-cron",
    ])
    expect(getRouteMeta(app, "/nested-cron")?.summary).toBe("nested")
    expect((app as any).startHooks).toHaveLength(2)
    expect((app as any).shutdownHooks).toHaveLength(2)

    app.plugin(outer)
    expect(outerRuns).toBe(2)
    expect((app as any).startHooks).toHaveLength(2)
    expect((app as any).shutdownHooks).toHaveLength(2)
  })

  test("anonymous plugin failure rolls back nested plugin and cron state before retry", async () => {
    let nestedRuns = 0
    let attempts = 0
    const nested = definePlugin({
      id: "anonymous-nested-cron",
      fn: (pluginApp) => {
        nestedRuns++
        pluginApp.get("/anonymous-nested", () => new Response("nested"))
        pluginApp.plugin(cron("* * * * *", () => {}, { unref: true, name: "anonymous-job" }))
      },
    })
    const anonymous: Plugin = (pluginApp) => {
      attempts++
      pluginApp.plugin(nested)
      pluginApp.get("/anonymous-temp", () => new Response("temp"))
      if (attempts === 1) throw new Error("anonymous-nested-boom")
    }
    const app = createApp()
    expect(() => app.plugin(anonymous)).toThrow("anonymous-nested-boom")
    expect(nestedRuns).toBe(1)
    expect(app.inspect()).toEqual([])
    expect((app as any).startHooks).toHaveLength(0)
    expect((app as any).shutdownHooks).toHaveLength(0)

    app.plugin(anonymous)
    expect(nestedRuns).toBe(2)
    expect(app.inspect().map((route) => route.path)).toEqual([
      "/anonymous-nested",
      "/anonymous-temp",
    ])
    expect((app as any).startHooks).toHaveLength(1)
    expect((app as any).shutdownHooks).toHaveLength(1)
  })

  test("openApiDocs and mcpEndpoint caches see metadata restored after rollback", async () => {
    const app = createApp()
      .get("/x", () => new Response("x"))
      .describe("/x", { summary: "original", mcp: { name: "original_tool" } })
      .plugin(openApiDocs())
      .plugin(mcpEndpoint())
    const beforeRevision = app.inspectRevision()
    const listTools = async (id: number) => {
      const response = await app.request("/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" }),
      })
      return (await response.json()) as any
    }

    const docBefore = (await (await send(app, "/openapi.json")).json()) as any
    expect(docBefore.paths["/x"]?.get?.summary).toBe("original")
    const toolsBefore = await listTools(1)
    expect(toolsBefore.result.tools.map((tool: any) => tool.name)).toEqual([
      "original_tool",
    ])

    const failing = definePlugin({
      id: "cache-meta-fail",
      fn: (pluginApp) => {
        pluginApp.describe("/x", { summary: "changed", mcp: { name: "changed_tool" } })
        pluginApp.get("/temp", () => new Response("temp"))
        throw new Error("cache-meta-boom")
      },
    })
    expect(() => app.plugin(failing)).toThrow("cache-meta-boom")
    expect(app.inspectRevision()).not.toBe(beforeRevision)

    const docAfter = (await (await send(app, "/openapi.json")).json()) as any
    expect(docAfter.paths["/x"]?.get?.summary).toBe("original")
    expect(docAfter.paths["/temp"]).toBeUndefined()
    const toolsAfter = await listTools(2)
    expect(toolsAfter.result.tools.map((tool: any) => tool.name)).toEqual([
      "original_tool",
    ])
  })

  test("failed plugin after start restores definition state without disturbing the running server", async () => {
    const app = createApp().get("/live", () => new Response("live"))
    const server = await app.start({ port: 0, handleSignals: false })
    try {
      const failing = definePlugin({
        id: "after-start-fail",
        fn: (pluginApp) => {
          pluginApp.get("/after-start", () => new Response("temp"))
          pluginApp.describe("/after-start", { summary: "temp" })
          pluginApp.onStart(() => {})
          throw new Error("after-start-boom")
        },
      })
      expect(() => app.plugin(failing)).toThrow("after-start-boom")
      expect(app.inspect().map((route) => route.path)).toEqual(["/live"])
      expect(getRouteMeta(app, "/after-start")).toBeUndefined()
      expect((app as any).startHooks).toHaveLength(0)
      expect(await (await fetch(`http://localhost:${server.port}/live`)).text()).toBe("live")
      expect((await fetch(`http://localhost:${server.port}/after-start`)).status).toBe(404)
    } finally {
      await app.stop({ force: true })
    }
  })
})

describe("plugin re-entrancy and scoping", () => {
  test("rejects recursive registration of an active id, including after being caught", () => {
    const app = createApp()
    const recursive = definePlugin({
      id: "recursive-rules",
      fn: (pluginApp) => {
        pluginApp.plugin(recursive)
      },
    })
    expect(() => app.plugin(recursive)).toThrow(
      /circular plugin registration detected: recursive-rules -> recursive-rules/,
    )
    expect(app.inspect()).toEqual([])

    let caught: unknown
    const catches = definePlugin({
      id: "catches-self",
      fn: (pluginApp) => {
        try {
          pluginApp.plugin(catches)
        } catch (error) {
          caught = error
        }
        pluginApp.get("/catches-self", () => new Response("ok"))
      },
    })
    app.plugin(catches)
    expect(caught).toBeInstanceOf(TypeError)
    expect(app.inspect().map((route) => route.path)).toEqual(["/catches-self"])
  })

  test("rejects dependency on an active ancestor; caught error leaves dependency unregistered", async () => {
    const app = createApp()
    const b = definePlugin({
      id: "dep-b",
      dependsOn: ["dep-a"],
      fn: (pluginApp) => {
        pluginApp.get("/dep-b", () => new Response("b"))
      },
    })
    const a = definePlugin({
      id: "dep-a",
      fn: (pluginApp) => {
        pluginApp.plugin(b)
      },
    })
    expect(() => app.plugin(a)).toThrow(
      /circular plugin dependency detected: dep-a -> dep-b -> dep-a/,
    )
    expect(() => app.plugin(b)).toThrow(
      /plugin "dep-b" depends on plugin "dep-a" which is not registered/,
    )

    let caught: unknown
    const outer = definePlugin({
      id: "outer-dep",
      fn: (pluginApp) => {
        try {
          pluginApp.plugin(dependentOnOuter)
        } catch (error) {
          caught = error
        }
        pluginApp.get("/outer-dep", () => new Response("outer"))
      },
    })
    const dependentOnOuter = definePlugin({
      id: "dependent-on-outer",
      dependsOn: ["outer-dep"],
      fn: (pluginApp) => {
        pluginApp.get("/dependent-on-outer", () => new Response("dependent"))
      },
    })
    app.plugin(outer)
    expect((caught as Error).message).toMatch(/circular plugin dependency detected/)
    expect(app.inspect().map((route) => route.path)).toEqual(["/outer-dep"])
    app.plugin(dependentOnOuter)
    expect(await (await send(app, "/dependent-on-outer")).text()).toBe("dependent")
  })

  test("plugin ids are app-wide even when registered under different group prefixes", async () => {
    let runs = 0
    const plugin = definePlugin({
      id: "scoped-id",
      fn: (pluginApp) => {
        runs++
        pluginApp.get("/scoped", () => new Response("scoped"))
      },
    })
    const app = createApp()
    app.group("/api", (group) => group.plugin(plugin))
    app.group("/v2", (group) => group.plugin(plugin))
    expect(runs).toBe(1)
    expect(app.inspect().map((route) => route.path)).toEqual(["/api/scoped"])

    const strict = createApp({ duplicatePlugins: "error" })
    strict.group("/api", (group) => group.plugin(plugin))
    expect(() =>
      strict.group("/v2", (group) => group.plugin(plugin)),
    ).toThrow(/duplicate plugin id "scoped-id"/)
  })
})

describe("built-in plugin identity policy", () => {
  test("health, openApiDocs, and mcpEndpoint expose stable built-in ids", () => {
    expect(health().id).toBe("mushiki/health")
    expect(openApiDocs().id).toBe("mushiki/openapi-docs")
    expect(mcpEndpoint().id).toBe("mushiki/mcp-endpoint")
    expect(Object.isFrozen(health().dependsOn)).toBe(true)
    expect(Object.isFrozen(openApiDocs().dependsOn)).toBe(true)
    expect(Object.isFrozen(mcpEndpoint().dependsOn)).toBe(true)
  })

  test("health is single-instance per app and honors duplicate policy", async () => {
    const app = createApp().plugin(health()).plugin(health({ path: "/other" }))
    expect(app.inspect().map((route) => route.path)).toEqual(["/health"])
    expect((await send(app, "/health")).status).toBe(200)
    expect((await send(app, "/other")).status).toBe(404)

    const strict = createApp({ duplicatePlugins: "error" }).plugin(health())
    expect(() => strict.plugin(health({ path: "/other" }))).toThrow(
      /duplicate plugin id "mushiki\/health"/,
    )

    const shared = health()
    const first = createApp().plugin(shared)
    const second = createApp().plugin(shared)
    expect((await send(first, "/health")).status).toBe(200)
    expect((await send(second, "/health")).status).toBe(200)
  })

  test("openApiDocs is single-instance per app and honors duplicate policy", async () => {
    const app = createApp()
      .plugin(openApiDocs())
      .plugin(openApiDocs({ path: "/reference", jsonPath: "/spec.json" }))
    expect(app.inspect().map((route) => route.path)).toEqual([
      "/openapi.json",
      "/docs",
    ])
    expect((await send(app, "/docs")).status).toBe(200)
    expect((await send(app, "/reference")).status).toBe(404)

    const strict = createApp({ duplicatePlugins: "error" }).plugin(openApiDocs())
    expect(() => strict.plugin(openApiDocs({ path: "/reference" }))).toThrow(
      /duplicate plugin id "mushiki\/openapi-docs"/,
    )
  })

  test("mcpEndpoint is single-instance per app and honors duplicate policy", () => {
    const app = createApp()
      .plugin(mcpEndpoint())
      .plugin(mcpEndpoint({ path: "/other" }))
    expect(app.inspect().map((route) => route.path)).toEqual(["/mcp"])

    const strict = createApp({ duplicatePlugins: "error" }).plugin(mcpEndpoint())
    expect(() => strict.plugin(mcpEndpoint({ path: "/other" }))).toThrow(
      /duplicate plugin id "mushiki\/mcp-endpoint"/,
    )
  })

  test("cron stays anonymous so every schedule can be registered", () => {
    const first = cron("* * * * *", () => {}, { unref: true, name: "first-job" }) as Plugin
    const second = cron("* * * * *", () => {}, { unref: true, name: "second-job" }) as Plugin
    expect("id" in first).toBe(false)
    expect("id" in second).toBe(false)
    const app = createApp({ duplicatePlugins: "error" })
      .plugin(first)
      .plugin(second)
      .plugin(first)
    expect((app as any).startHooks).toHaveLength(1)
    expect((app as any).shutdownHooks).toHaveLength(1)
    const schedules: string[] = []
    const original = Bun.cron
    ;(Bun as any).cron = Object.assign(
      (schedule: string) => {
        schedules.push(schedule)
        const job = {
          cron: schedule,
          stop() {
            return job
          },
          ref() {
            return job
          },
          unref() {
            return job
          },
          [Symbol.dispose]() {},
        }
        return job
      },
      { parse: original.parse },
    )
    try {
      ;(app as any).startHooks[0](undefined)
      expect(schedules).toEqual(["* * * * *", "* * * * *", "* * * * *"])
      ;(app as any).shutdownHooks[0](undefined)
    } finally {
      ;(Bun as any).cron = original
    }
  })
})

describe("plugin return values and body rules", () => {
  test("accepts app/fragment return values and ignores them at runtime", async () => {
    const returning = definePlugin({
      id: "returning",
      fn: (pluginApp) => pluginApp.get("/returning", () => new Response("app")),
    })
    const fragment = definePlugin({
      id: "fragment",
      fn: (pluginApp) => [
        pluginApp.get("/fragment-a", () => new Response("a")),
        pluginApp.post("/fragment-b", () => new Response("b")),
      ],
    })
    const app = createApp().plugin(returning).plugin(fragment)
    expect(await (await send(app, "/returning")).text()).toBe("app")
    expect(await (await send(app, "/fragment-a")).text()).toBe("a")
    expect((await send(app, "/fragment-b", { method: "POST" })).status).toBe(200)
  })

  test("rejects thenables with the documented synchronous error", () => {
    const thenable = definePlugin({
      id: "thenable-custom",
      fn: (() => ({ then() {} })) as unknown as Plugin,
    })
    expect(() => createApp().plugin(thenable)).toThrow(/plugins must be synchronous/)
  })
})
