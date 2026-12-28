import { describe, expect, test } from "bun:test"
import fc from "fast-check"
import { createApp, type Plugin } from "../../index.ts"
import { cron } from "../../middleware/cron.ts"
import { definePlugin } from "../../middleware/plugin.ts"
import { getRouteMetaMap } from "../../middleware/route-meta.ts"
import { FC, check } from "../../test/fast-check/support.ts"
import {
  emptyModelState,
  invariantErrors,
  ModelError,
  runPlugin,
  type DuplicateMode,
  type ModelAction,
  type ModelMeta,
  type ModelState,
  type PluginSpec,
} from "./model.ts"

type MetaGen = {
  kind: "identified" | "anonymous"
  id: string
  version?: string
  dependsOn: string[]
}

type Scenario = {
  mode: DuplicateMode
  specs: PluginSpec[]
  ops: number[]
}

const idArb = fc.constantFrom("a", "b", "c")
const versionArb = fc.option(fc.constantFrom("1.0.0", "2.0.0"), { nil: undefined })
const depsArb = fc.uniqueArray(idArb, { maxLength: 2 })

function actionArb(targets: readonly number[]): fc.Arbitrary<ModelAction> {
  return fc.oneof(
    fc.record({
      type: fc.constant("route" as const),
      path: fc.constantFrom("/r1", "/r2", "/r3"),
    }),
    fc.record({
      type: fc.constant("middleware" as const),
      name: fc.constantFrom("m1", "m2"),
    }),
    fc.record({
      type: fc.constant("finalizer" as const),
      name: fc.constantFrom("f1", "f2"),
    }),
    fc.record({
      type: fc.constant("hook" as const),
      name: fc.constantFrom("h1", "h2"),
    }),
    fc.record({
      type: fc.constant("meta" as const),
      path: fc.constantFrom("/r1", "/r2", "/m1"),
      summary: fc.constantFrom("s1", "s2"),
    }),
    fc.record({
      type: fc.constant("cron" as const),
      name: fc.constantFrom("c1", "c2"),
    }),
    fc.record({
      type: fc.constant("basePath" as const),
      prefix: fc.constantFrom("/v1", "/v2", "/"),
    }),
    fc.record({
      type: fc.constant("register" as const),
      plugin: fc.constantFrom(...targets),
    }),
    fc.record({
      type: fc.constant("throw" as const),
      message: fc.constant("body-error"),
    }),
    fc.record({ type: fc.constant("thenable" as const) }),
  )
}

const scenarioArb: fc.Arbitrary<Scenario> = fc
  .record({
    mode: fc.constantFrom<DuplicateMode>("skip", "error"),
    first: fc.record({ id: idArb, version: versionArb, dependsOn: depsArb }),
    rest: fc.array(
      fc.record({
        kind: fc.constantFrom<"identified" | "anonymous">("identified", "anonymous"),
        id: idArb,
        version: versionArb,
        dependsOn: depsArb,
      }),
      { maxLength: 2 },
    ),
  })
  .chain(({ mode, first, rest }) => {
    const metas: MetaGen[] = [
      { kind: "identified", id: first.id, version: first.version, dependsOn: first.dependsOn },
      ...rest,
    ]
    const identified = metas.flatMap((meta, index) =>
      meta.kind === "identified" ? [index] : [],
    )
    const actionsArb = fc.array(actionArb(identified), { maxLength: 4 })
    const listsArb = fc.array(actionsArb, {
      minLength: metas.length,
      maxLength: metas.length,
    })
    const opsArb = fc.array(fc.integer({ min: 0, max: metas.length - 1 }), {
      maxLength: 8,
    })
    return fc.tuple(listsArb, opsArb).map(([actionLists, ops]) => ({
      mode,
      specs: metas.map((meta, index): PluginSpec => ({
        meta:
          meta.kind === "identified"
            ? { id: meta.id, version: meta.version, dependsOn: meta.dependsOn }
            : undefined,
        actions: actionLists[index]!,
      })),
      ops,
    }))
  })

function buildRealPlugins(
  specs: readonly PluginSpec[],
  runs: number[],
  cronObserved: string[],
): Plugin<any>[] {
  const real: Plugin<any>[] = []
  specs.forEach((spec, index) => {
    const body = (app: any): unknown => {
      runs[index] = (runs[index] ?? 0) + 1
      for (const action of spec.actions) {
        switch (action.type) {
          case "route":
            app.get(action.path, () => new Response(action.path))
            break
          case "middleware": {
            const mw = async (_ctx: any, next: any) => {
              const response = await next()
              response.headers.set(`x-mw-${action.name}`, "1")
              return response
            }
            Object.defineProperty(mw, "name", { value: action.name })
            app.use(mw)
            break
          }
          case "finalizer":
            app.finalize((_ctx: any, response: Response) => {
              const previous = response.headers.get("x-fin")
              response.headers.set(
                "x-fin",
                previous === null ? action.name : `${previous},${action.name}`,
              )
              return response
            })
            break
          case "hook": {
            const hook = () => {}
            Object.defineProperty(hook, "name", { value: action.name })
            app.onStart(hook)
            break
          }
          case "meta":
            app.describe(action.path, { summary: action.summary })
            break
          case "cron":
            app.plugin(
              cron(
                "* * * * *",
                (ctx: { name?: string }) => {
                  if (ctx.name !== undefined) cronObserved.push(ctx.name)
                },
                { unref: true, name: action.name },
              ),
            )
            break
          case "basePath":
            app.basePath(action.prefix)
            break
          case "register":
            app.plugin(real[action.plugin])
            break
          case "throw":
            throw new Error(action.message)
          case "thenable":
            return Promise.resolve()
        }
      }
    }
    if (spec.meta) {
      const meta = spec.meta
      real.push(
        definePlugin({
          id: meta.id,
          version: meta.version,
          dependsOn: meta.dependsOn,
          fn: body as (app: any) => void,
        }) as Plugin<any>,
      )
    } else {
      real.push(body as Plugin<any>)
    }
  })
  return real
}

function classifyRealError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message === "body-error") return "body"
  if (message === "plugins must be synchronous") return "async"
  if (message.startsWith("circular plugin registration detected")) {
    return "circular-registration"
  }
  if (message.startsWith("duplicate plugin id ")) return "duplicate"
  if (message.includes("cannot depend on itself")) return "self-dependency"
  if (message.startsWith("circular plugin dependency detected")) {
    return "circular-dependency"
  }
  if (message.includes("which is not registered")) return "missing-dependency"
  throw new Error(`unexpected plugin error: ${message}`)
}

function stableObject(record: Record<string, string>): [string, string][] {
  return Object.entries(record).sort(([a], [b]) => a.localeCompare(b))
}

function withoutRuns(state: ModelState): string {
  return JSON.stringify({ ...state, runs: {} })
}

async function assertStateMatches(
  app: any,
  state: ModelState,
  specs: readonly PluginSpec[],
  runs: number[],
  cronObserved: string[],
): Promise<void> {
  const inspections = app.inspect()
  const expectedPaths = state.routes
  const actualPaths = inspections.map((route: any) => route.path)
  check(
    JSON.stringify(actualPaths) === JSON.stringify(expectedPaths),
    `route paths ${JSON.stringify(actualPaths)} != ${JSON.stringify(expectedPaths)}`,
  )
  for (const route of inspections) {
    const names = route.middlewares.map((middleware: any) => middleware.name)
    check(
      JSON.stringify(names) === JSON.stringify(state.middlewares),
      `middleware names ${JSON.stringify(names)} != ${JSON.stringify(state.middlewares)}`,
    )
  }
  const metaMap = getRouteMetaMap(app)
  const actualMeta: Record<string, string> = {}
  if (metaMap) {
    for (const [path, meta] of metaMap) {
      if (typeof meta.summary === "string") actualMeta[path] = meta.summary
    }
  }
  check(
    JSON.stringify(stableObject(actualMeta)) === JSON.stringify(stableObject(state.metadata)),
    `route metadata ${JSON.stringify(actualMeta)} != ${JSON.stringify(state.metadata)}`,
  )
  const hookNames = app.startHooks
    .map((hook: any) => hook.name)
    .filter((name: string) => name !== "")
  check(
    JSON.stringify(hookNames) === JSON.stringify(state.hooks),
    `start hooks ${JSON.stringify(hookNames)} != ${JSON.stringify(state.hooks)}`,
  )
  cronObserved.length = 0
  const originalCron = Bun.cron
  const startedHandlers: Array<() => unknown> = []
  ;(Bun as any).cron = Object.assign(
    (_schedule: string, handler: () => unknown) => {
      startedHandlers.push(handler)
      const job = {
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
    { parse: originalCron.parse },
  )
  try {
    for (const hook of app.startHooks) hook(undefined)
    for (const handler of startedHandlers) handler()
    for (const hook of app.shutdownHooks) hook(undefined)
  } finally {
    ;(Bun as any).cron = originalCron
  }
  check(
    JSON.stringify(cronObserved) === JSON.stringify(state.cron),
    `cron entries ${JSON.stringify(cronObserved)} != ${JSON.stringify(state.cron)}`,
  )
  check(
    app.basePathPrefix === state.basePath,
    `basePath ${JSON.stringify(app.basePathPrefix)} != ${JSON.stringify(state.basePath)}`,
  )
  const expectedRuns = specs.map((_, index) => state.runs[index] ?? 0)
  const actualRuns = specs.map((_, index) => runs[index] ?? 0)
  check(
    JSON.stringify(actualRuns) === JSON.stringify(expectedRuns),
    `body runs ${JSON.stringify(actualRuns)} != ${JSON.stringify(expectedRuns)}`,
  )
  const response = await app.request("/base")
  const finalizerHeader = response.headers.get("x-fin")
  const expectedFinalizers =
    state.finalizers.length === 0 ? null : state.finalizers.join(",")
  check(
    finalizerHeader === expectedFinalizers,
    `finalizers ${JSON.stringify(finalizerHeader)} != ${JSON.stringify(expectedFinalizers)}`,
  )
}

describe("plugin registration state-machine model", () => {
  test("matches the implementation over generated registration sequences", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        const state = emptyModelState()
        state.routes.push("/base")
        const app: any = createApp({ duplicateRoutes: "ignore", duplicatePlugins: scenario.mode })
        app.get("/base", () => new Response("base"))
        const runs: number[] = []
        const cronObserved: string[] = []
        const realPlugins = buildRealPlugins(scenario.specs, runs, cronObserved)

        for (const pluginIndex of scenario.ops) {
          const before = structuredClone(state)
          let modelCode: string | undefined
          try {
            runPlugin(state, pluginIndex, scenario.specs, scenario.mode)
          } catch (error) {
            if (!(error instanceof ModelError)) throw error
            modelCode = error.code
          }
          let realCode: string | undefined
          try {
            app.plugin(realPlugins[pluginIndex])
          } catch (error) {
            realCode = classifyRealError(error)
          }
          check(
            modelCode === realCode,
            `error mismatch: model=${modelCode} real=${realCode} for ${JSON.stringify(scenario)}`,
          )
          check(
            invariantErrors(state).length === 0,
            `invariants: ${invariantErrors(state).join("; ")}`,
          )
          if (modelCode !== undefined) {
            check(
              withoutRuns(state) === withoutRuns(before),
              "failed registration did not roll back model state exactly",
            )
          }
          await assertStateMatches(app, state, scenario.specs, runs, cronObserved)
        }
      }),
      { ...FC, numRuns: 80 },
    )
  })

  test("idempotence: re-registering a committed plugin is a no-op or duplicate error", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<DuplicateMode>("skip", "error"),
        fc.record({ id: idArb, version: versionArb, dependsOn: fc.constant([] as string[]) }),
        (mode, meta) => {
          const spec: PluginSpec = {
            meta,
            actions: [{ type: "route", path: "/once" }],
          }
          const state = emptyModelState()
          runPlugin(state, 0, [spec], mode)
          const committed = structuredClone(state)
          if (mode === "skip") {
            runPlugin(state, 0, [spec], mode)
            check(
              JSON.stringify(state) === JSON.stringify(committed),
              "skip mode changed state on duplicate registration",
            )
          } else {
            let code: string | undefined
            try {
              runPlugin(state, 0, [spec], mode)
            } catch (error) {
              code = (error as ModelError).code
            }
            check(code === "duplicate", `expected duplicate error, got ${code}`)
            check(
              JSON.stringify(state) === JSON.stringify(committed),
              "error mode changed state on duplicate registration",
            )
          }
        },
      ),
      { ...FC, numRuns: 80 },
    )
  })

  test("rejects unknown plugin indices", () => {
    const state = emptyModelState()
    expect(() => runPlugin(state, 9, [], "skip")).toThrow(RangeError)
  })

  test("invariant checker detects dependency and ordering violations", () => {
    const state = emptyModelState()
    state.routes.push("/base")
    const missing: ModelMeta = { id: "b", dependsOn: ["a"] }
    state.registered["b"] = missing
    state.order.push("b")
    const errors = invariantErrors(state)
    expect(errors.some((message) => message.includes("missing dependency a"))).toBe(true)
    state.registered["a"] = { id: "a", dependsOn: [] }
    state.order.push("a")
    expect(invariantErrors(state).some((message) => message.includes("did not complete before b"))).toBe(true)
    state.order = ["b", "b"]
    state.registered = { a: { id: "a", dependsOn: [] } }
    expect(invariantErrors(state).some((message) => message.includes("duplicate registration order"))).toBe(true)
    expect(invariantErrors(state).some((message) => message.includes("unregistered id"))).toBe(true)
    expect(invariantErrors(state).some((message) => message.includes("missing from order"))).toBe(true)
    state.active.push("x")
    expect(invariantErrors(state).some((message) => message.includes("active registration stack"))).toBe(true)
  })
})
