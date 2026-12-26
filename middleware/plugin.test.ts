import { describe, expect, test } from "bun:test"
import {
  createApp,
  definePlugin,
  type App,
  type Plugin,
} from "../index.ts"
import {
  createApp as createTinyApp,
  definePlugin as defineTinyPlugin,
  type Plugin as TinyPlugin,
} from "../tiny.ts"
import { send } from "../test/helpers.ts"

describe("definePlugin", () => {
  test("attaches explicit metadata and keeps plugin behavior", async () => {
    const plugin = definePlugin({
      id: "health",
      version: "1.2.0",
      fn: (app) => {
        app.get("/health", () => new Response("ok"))
      },
    })
    expect(plugin.id).toBe("health")
    expect(plugin.version).toBe("1.2.0")
    expect(plugin.dependsOn).toEqual([])
    expect(Object.isFrozen(plugin.dependsOn)).toBe(true)

    const app = createApp().plugin(plugin)
    const res = await send(app, "/health")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("ok")
  })

  test("preserves id literal in the plugin type", () => {
    const plugin = definePlugin({ id: "typed", fn: () => {} })
    const id: "typed" = plugin.id
    expect(id).toBe("typed")
  })

  test("rejects invalid definitions", () => {
    expect(() => definePlugin(null as any)).toThrow(/definition object/)
    expect(() => definePlugin([] as any)).toThrow(/definition object/)
    expect(() => definePlugin({ id: "", fn: () => {} })).toThrow(/non-empty string/)
    expect(() => definePlugin({ id: 1 as any, fn: () => {} })).toThrow(/non-empty string/)
    expect(() => definePlugin({ id: "a", version: "", fn: () => {} })).toThrow(
      /version must be a non-empty string/,
    )
    expect(() => definePlugin({ id: "a", version: 1 as any, fn: () => {} })).toThrow(
      /version must be a non-empty string/,
    )
    expect(() => definePlugin({ id: "a", dependsOn: "b" as any, fn: () => {} })).toThrow(
      /dependsOn must be an array/,
    )
    expect(() => definePlugin({ id: "a", dependsOn: [""], fn: () => {} })).toThrow(
      /dependsOn entries/,
    )
    expect(() => definePlugin({ id: "a", dependsOn: [1 as any], fn: () => {} })).toThrow(
      /dependsOn entries/,
    )
    expect(() => definePlugin({ id: "a", fn: 1 as any })).toThrow(/fn must be a function/)
  })

  test("tiny rejects invalid definitions", () => {
    expect(() => defineTinyPlugin(null as any)).toThrow(/definition object/)
    expect(() => defineTinyPlugin([] as any)).toThrow(/definition object/)
    expect(() => defineTinyPlugin({ id: "", fn: () => {} })).toThrow(/non-empty string/)
    expect(() => defineTinyPlugin({ id: 1 as any, fn: () => {} })).toThrow(/non-empty string/)
    expect(() => defineTinyPlugin({ id: "a", version: "", fn: () => {} })).toThrow(
      /version must be a non-empty string/,
    )
    expect(() => defineTinyPlugin({ id: "a", version: 1 as any, fn: () => {} })).toThrow(
      /version must be a non-empty string/,
    )
    expect(() => defineTinyPlugin({ id: "a", dependsOn: "b" as any, fn: () => {} })).toThrow(
      /dependsOn must be an array/,
    )
    expect(() => defineTinyPlugin({ id: "a", dependsOn: [""], fn: () => {} })).toThrow(
      /dependsOn entries/,
    )
    expect(() => defineTinyPlugin({ id: "a", dependsOn: [1 as any], fn: () => {} })).toThrow(
      /dependsOn entries/,
    )
    expect(() => defineTinyPlugin({ id: "a", fn: 1 as any })).toThrow(/fn must be a function/)
  })

  test("works from the tiny entry as well", async () => {
    let runs = 0
    const plugin = defineTinyPlugin({
      id: "tiny-plugin",
      fn: (app) => {
        runs++
        app.get("/tiny-plugin", () => new Response("tiny"))
      },
    })
    const app = createTinyApp().plugin(plugin).plugin(plugin)
    expect(runs).toBe(1)
    const res = await app.toBun().routes["/tiny-plugin"].GET(
      new Request("http://localhost/tiny-plugin"),
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("tiny")
  })

  test("tiny keeps throwing plugins retryable", async () => {
    let attempts = 0
    const plugin = defineTinyPlugin({
      id: "tiny-flaky",
      fn: (app) => {
        attempts++
        if (attempts === 1) throw new Error("tiny boom")
        app.get("/tiny-flaky", () => new Response("ok"))
      },
    })
    const app = createTinyApp()
    expect(() => app.plugin(plugin)).toThrow("tiny boom")
    app.plugin(plugin).plugin(plugin)
    expect(attempts).toBe(2)
    const res = await app.toBun().routes["/tiny-flaky"].GET(
      new Request("http://localhost/tiny-flaky"),
    )
    expect(await res.text()).toBe("ok")
  })
})

describe("plugin duplicate policy", () => {
  test("defaults to skipping the same explicit id", async () => {
    let first = 0
    let second = 0
    const pluginA = definePlugin({
      id: "same-id",
      fn: (app) => {
        first++
        app.get("/first", () => new Response("first"))
      },
    })
    const pluginB = definePlugin({
      id: "same-id",
      fn: (app) => {
        second++
        app.get("/second", () => new Response("second"))
      },
    })
    const app = createApp().plugin(pluginA).plugin(pluginA).plugin(pluginB)
    expect(first).toBe(1)
    expect(second).toBe(0)
    expect((await send(app, "/first")).status).toBe(200)
    expect((await send(app, "/second")).status).toBe(404)
  })

  test("skip policy does not invoke the plugin body again", () => {
    let runs = 0
    const plugin = definePlugin({
      id: "once",
      fn: () => {
        runs++
      },
    })
    createApp().plugin(plugin).plugin(plugin).plugin(plugin)
    expect(runs).toBe(1)
  })

  test("error policy throws on duplicate id", () => {
    const plugin = definePlugin({ id: "dup", fn: () => {} })
    const app = createApp({ duplicatePlugins: "error" }).plugin(plugin)
    expect(() => app.plugin(plugin)).toThrow(/duplicate plugin id "dup"/)
  })

  test("error policy can be configured on tiny", () => {
    const plugin = defineTinyPlugin({ id: "tiny-dup", fn: () => {} })
    const app = createTinyApp(undefined, { duplicatePlugins: "error" }).plugin(plugin)
    expect(() => app.plugin(plugin)).toThrow(/duplicate plugin id "tiny-dup"/)
  })

  test("tiny duplicate errors include plugin versions", () => {
    const v1 = defineTinyPlugin({ id: "tiny-versioned", version: "1.0.0", fn: () => {} })
    const v2 = defineTinyPlugin({ id: "tiny-versioned", version: "2.0.0", fn: () => {} })
    const app = createTinyApp(undefined, { duplicatePlugins: "error" }).plugin(v1)
    expect(() => app.plugin(v2)).toThrow(
      /duplicate plugin id "tiny-versioned".*tiny-versioned@1\.0\.0.*tiny-versioned@2\.0\.0/,
    )
  })

  test("same id with a different version is still a duplicate", () => {
    const v1 = definePlugin({ id: "versioned", version: "1.0.0", fn: () => {} })
    const v2 = definePlugin({ id: "versioned", version: "2.0.0", fn: () => {} })
    const skipApp = createApp().plugin(v1).plugin(v2)
    expect(skipApp).toBeDefined()
    const errorApp = createApp({ duplicatePlugins: "error" }).plugin(v1)
    expect(() => errorApp.plugin(v2)).toThrow(
      /duplicate plugin id "versioned".*versioned@1\.0\.0.*versioned@2\.0\.0/,
    )
  })

  test("different ids with the same function name both run", () => {
    let runs = 0
    const one = definePlugin({ id: "one", fn: () => { runs++ } })
    const two = definePlugin({ id: "two", fn: () => { runs++ } })
    createApp().plugin(one).plugin(two)
    expect(runs).toBe(2)
  })

  test("anonymous plugins keep running on every registration", () => {
    let runs = 0
    const anonymous: Plugin = () => {
      runs++
    }
    createApp().plugin(anonymous).plugin(anonymous).plugin(anonymous)
    expect(runs).toBe(3)
  })

  test("rejects invalid duplicatePlugins option", () => {
    expect(() => createApp({ duplicatePlugins: "warn" as any })).toThrow(
      /duplicatePlugins must be "skip" or "error"/,
    )
  })

  test("tiny rejects invalid duplicatePlugins option", () => {
    expect(() => createTinyApp(undefined, { duplicatePlugins: "warn" as any })).toThrow(
      /duplicatePlugins must be "skip" or "error"/,
    )
  })

  test("rejects non-function plugins", () => {
    expect(() => createApp().plugin(123 as any)).toThrow(/plugin must be a function/)
  })
})

describe("plugin failure atomicity", () => {
  test("a throwing plugin is not marked registered and can be retried", async () => {
    let attempts = 0
    const plugin = definePlugin({
      id: "flaky",
      fn: (app) => {
        attempts++
        if (attempts === 1) throw new Error("boom")
        app.get("/flaky", () => new Response("recovered"))
      },
    })
    const app = createApp()
    expect(() => app.plugin(plugin)).toThrow("boom")
    expect(attempts).toBe(1)
    app.plugin(plugin)
    expect(attempts).toBe(2)
    app.plugin(plugin)
    expect(attempts).toBe(2)
    expect(await (await send(app, "/flaky")).text()).toBe("recovered")
  })

  test("an async plugin is not marked registered and can be retried", () => {
    let attempts = 0
    const plugin = definePlugin({
      id: "async-flaky",
      fn: (() => {
        attempts++
        if (attempts === 1) return Promise.resolve()
      }) as unknown as Plugin,
    })
    const app = createApp()
    expect(() => app.plugin(plugin)).toThrow(/plugins must be synchronous/)
    expect(attempts).toBe(1)
    app.plugin(plugin)
    expect(attempts).toBe(2)
    app.plugin(plugin)
    expect(attempts).toBe(2)
  })

  test("tiny async plugin is not marked registered and can be retried", () => {
    let attempts = 0
    const plugin = defineTinyPlugin({
      id: "tiny-async-flaky",
      fn: (() => {
        attempts++
        if (attempts === 1) return Promise.resolve()
      }) as unknown as TinyPlugin,
    })
    const app = createTinyApp()
    expect(() => app.plugin(plugin)).toThrow(/plugins must be synchronous/)
    expect(attempts).toBe(1)
    app.plugin(plugin)
    expect(attempts).toBe(2)
    app.plugin(plugin)
    expect(attempts).toBe(2)
  })
})

describe("plugin dependencies", () => {
  test("requires dependencies to be registered first", () => {
    const dep = definePlugin({ id: "dep", fn: () => {} })
    const dependent = definePlugin({ id: "dependent", dependsOn: ["dep"], fn: () => {} })
    const app = createApp()
    expect(() => app.plugin(dependent)).toThrow(
      /plugin "dependent" depends on plugin "dep" which is not registered/,
    )
    app.plugin(dep).plugin(dependent)
    app.plugin(dependent)
  })

  test("rejects self dependencies", () => {
    const plugin = definePlugin({ id: "self", dependsOn: ["self"], fn: () => {} })
    expect(() => createApp().plugin(plugin)).toThrow(/cannot depend on itself/)
  })

  test("detects circular dependencies through nested registration", () => {
    const app = createApp()
    const a: Plugin = definePlugin({
      id: "a",
      fn: (pluginApp) => {
        pluginApp.plugin(b)
      },
    })
    const b = definePlugin({
      id: "b",
      dependsOn: ["a"],
      fn: () => {},
    })
    expect(() => app.plugin(a)).toThrow(/circular plugin dependency detected: a -> b -> a/)
    expect(() => app.plugin(b)).toThrow(/depends on plugin "a" which is not registered/)
  })

  test("detects recursive registration of the same active id", () => {
    const app = createApp()
    const plugin = definePlugin({
      id: "recursive",
      fn: (pluginApp) => {
        pluginApp.plugin(plugin)
      },
    })
    expect(() => app.plugin(plugin)).toThrow(
      /circular plugin registration detected: recursive -> recursive/,
    )
  })

  test("dependencies are checked before the plugin body runs", () => {
    let ran = false
    const plugin = definePlugin({
      id: "blocked",
      dependsOn: ["missing"],
      fn: () => {
        ran = true
      },
    })
    expect(() => createApp().plugin(plugin)).toThrow(/depends on plugin "missing"/)
    expect(ran).toBe(false)
  })

  test("dependsOn metadata is copied and frozen", () => {
    const deps = ["a"]
    const plugin = definePlugin({ id: "b", dependsOn: deps, fn: () => {} })
    deps.push("c")
    expect(plugin.dependsOn).toEqual(["a"])
  })

  test("works with an App typed with state", () => {
    const plugin = definePlugin<"stateful", { count: number }>({
      id: "stateful",
      fn: (app: App<{ count: number }>) => {
        app.get("/stateful", (ctx) => new Response(String(ctx.state.count)))
      },
    })
    expect(plugin.id).toBe("stateful")
  })

  test("tiny requires dependencies to be registered first", () => {
    const dep = defineTinyPlugin({ id: "tiny-dep", fn: () => {} })
    const dependent = defineTinyPlugin({
      id: "tiny-dependent",
      dependsOn: ["tiny-dep"],
      fn: () => {},
    })
    const app = createTinyApp()
    expect(() => app.plugin(dependent)).toThrow(
      /plugin "tiny-dependent" depends on plugin "tiny-dep" which is not registered/,
    )
    app.plugin(dep).plugin(dependent)
    app.plugin(dependent)
  })

  test("tiny rejects self dependencies", () => {
    const plugin = defineTinyPlugin({ id: "tiny-self", dependsOn: ["tiny-self"], fn: () => {} })
    expect(() => createTinyApp().plugin(plugin)).toThrow(/cannot depend on itself/)
  })

  test("tiny detects circular dependencies through nested registration", () => {
    const app = createTinyApp()
    const b = defineTinyPlugin({
      id: "b",
      dependsOn: ["a"],
      fn: () => {},
    })
    const a = defineTinyPlugin({
      id: "a",
      fn: (pluginApp) => {
        pluginApp.plugin(b)
      },
    })
    expect(() => app.plugin(a)).toThrow(/circular plugin dependency detected: a -> b -> a/)
    expect(() => app.plugin(b)).toThrow(/depends on plugin "a" which is not registered/)
  })

  test("tiny detects recursive registration of the same active id", () => {
    const app = createTinyApp()
    const plugin = defineTinyPlugin({
      id: "recursive",
      fn: (pluginApp) => {
        pluginApp.plugin(plugin)
      },
    })
    expect(() => app.plugin(plugin)).toThrow(
      /circular plugin registration detected: recursive -> recursive/,
    )
  })

  test("tiny checks dependencies before the plugin body runs", () => {
    let ran = false
    const plugin = defineTinyPlugin({
      id: "tiny-blocked",
      dependsOn: ["missing"],
      fn: () => {
        ran = true
      },
    })
    expect(() => createTinyApp().plugin(plugin)).toThrow(
      /plugin "tiny-blocked" depends on plugin "missing" which is not registered/,
    )
    expect(ran).toBe(false)
  })

  test("tiny dependsOn metadata is copied and frozen", () => {
    const deps = ["a"]
    const plugin = defineTinyPlugin({ id: "tiny-b", dependsOn: deps, fn: () => {} })
    deps.push("c")
    expect(plugin.dependsOn).toEqual(["a"])
    expect(Object.isFrozen(plugin.dependsOn)).toBe(true)
  })
})
