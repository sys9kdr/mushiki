import type { App } from "../index.ts"
import { isThenable } from "./thenable.ts"

/**
 * An application-definition extension. Plugins mutate the app synchronously
 * through the public `App` API during definition time; anonymous plugins keep
 * the original `(app) => void` shape.
 */
export type Plugin<State = {}> = (app: App<State>) => void

/** Duplicate handling for plugins declared with an explicit `id`. */
export type DuplicatePluginOption = "skip" | "error"

export type PluginDefinition<
  State = {},
  Id extends string = string,
  R = void,
> = {
  /**
   * Stable app-wide identity used for duplicate detection and dependency
   * resolution. Identity is this string alone, independent of module copy or
   * `version`; built-ins reserve the `mushiki/` prefix.
   */
  id: Id
  /** Optional informational version. Same `id` with another version is a duplicate. */
  version?: string
  /** Plugin ids that must already be registered on the same App. */
  dependsOn?: readonly string[]
  /** Synchronous definition-time plugin body. Returning a thenable throws. */
  fn: (app: App<State>) => R
}

/** A plugin function carrying explicit identity metadata from `definePlugin()`. */
export type IdentifiedPlugin<
  State = {},
  Id extends string = string,
  R = void,
> = ((app: App<State>) => R) & {
  readonly id: Id
  readonly version: string | undefined
  readonly dependsOn: readonly string[]
}

/** Generic definition shape used by the root plugin API. */
export type GenericPluginDefinition<
  AppT,
  Id extends string = string,
  R = void,
> = {
  id: Id
  version?: string
  dependsOn?: readonly string[]
  fn: (app: AppT) => R
}

/** Generic identified plugin shape used by the root plugin API. */
export type GenericIdentifiedPlugin<
  AppT,
  Id extends string = string,
  R = void,
> = ((app: AppT) => R) & {
  readonly id: Id
  readonly version: string | undefined
  readonly dependsOn: readonly string[]
}

// `Symbol.for` keeps plugin identity working across duplicated module copies
// (for example a bundled plugin and a separately imported mushiki runtime).
const PLUGIN_META = Symbol.for("mushiki.plugin")

/**
 * Internal hook implemented by `App` to snapshot/restore all definition-time
 * registration state for transactional plugin rollback. Exported only so
 * `index.ts` and `middleware/plugin.ts` share the same global symbol.
 * @internal
 */
export const PLUGIN_SAVEPOINT: unique symbol = Symbol.for(
  "mushiki.pluginSavepoint",
) as any

type PluginSavepoint = { commit(): void; rollback(): void }

type TransactionalApp = {
  [PLUGIN_SAVEPOINT]?: () => PluginSavepoint
}

type PluginMetadata = {
  readonly i: string
  readonly l: string
  readonly d: readonly string[]
}

/**
 * Create an explicitly identified plugin for an app type. The root
 * `definePlugin()` wraps this with the `App`/`Plugin` types.
 */
export function createDefinedPlugin<AppT, Id extends string, R = void>(
  definition: GenericPluginDefinition<AppT, Id, R>,
): GenericIdentifiedPlugin<AppT, Id, R> {
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
    throw new TypeError("definePlugin needs a definition object")
  }
  const { id, version, dependsOn, fn } = definition
  if (typeof id !== "string" || !id) {
    throw new TypeError("id must be a non-empty string")
  }
  if (version !== undefined && (typeof version !== "string" || !version)) {
    throw new TypeError("version must be a non-empty string")
  }
  if (dependsOn !== undefined) {
    if (!Array.isArray(dependsOn)) throw new TypeError("dependsOn must be an array")
    if (dependsOn.some((dependency) => typeof dependency !== "string" || !dependency)) {
      throw new TypeError("dependsOn entries must be non-empty")
    }
  }
  if (typeof fn !== "function") throw new TypeError("fn must be a function")

  const dependencies = Object.freeze(dependsOn ? dependsOn.slice() : [])
  const label = version === undefined ? id : `${id}@${version}`
  const metadata: PluginMetadata = Object.freeze({ i: id, l: label, d: dependencies })
  const plugin = ((app: AppT) => fn(app)) as GenericIdentifiedPlugin<AppT, Id, R>
  Object.defineProperties(plugin, {
    id: { value: id, enumerable: true, writable: false, configurable: false },
    version: { value: version, enumerable: true, writable: false, configurable: false },
    dependsOn: { value: dependencies, enumerable: true, writable: false, configurable: false },
    [PLUGIN_META]: { value: metadata, writable: false, configurable: false },
  })
  return plugin
}

/**
 * Internal lightweight constructor for built-in plugins that validate their
 * own options. Produces the same read-only metadata as `definePlugin()`.
 * @internal
 */
export function createBuiltInPlugin<AppT, Id extends string>(
  id: Id,
  fn: (app: AppT) => void,
): GenericIdentifiedPlugin<AppT, Id> {
  const dependencies = Object.freeze([] as string[])
  const metadata: PluginMetadata = Object.freeze({ i: id, l: id, d: dependencies })
  const plugin = ((app: AppT) => fn(app)) as GenericIdentifiedPlugin<AppT, Id>
  Object.defineProperties(plugin, {
    id: { value: id, enumerable: true },
    version: { value: undefined, enumerable: true },
    dependsOn: { value: dependencies, enumerable: true },
    [PLUGIN_META]: { value: metadata },
  })
  return plugin
}

function readPluginMetadata(plugin: Function): PluginMetadata | undefined {
  const raw = (plugin as unknown as Record<PropertyKey, unknown>)[PLUGIN_META]
  if (raw === undefined) return undefined
  const candidate = raw as Partial<PluginMetadata> | null
  if (
    candidate === null ||
    typeof candidate !== "object" ||
    typeof candidate.i !== "string" ||
    candidate.i.length === 0 ||
    typeof candidate.l !== "string" ||
    !Array.isArray(candidate.d) ||
    candidate.d.some((dependency) => typeof dependency !== "string" || dependency.length === 0)
  ) {
    throw new TypeError("invalid plugin metadata")
  }
  return candidate as PluginMetadata
}

/**
 * Define an explicitly identified plugin for the root `mushiki` entry.
 *
 * The returned function is still a normal `Plugin`. Metadata is read-only and
 * the `id` literal is preserved in the return type.
 */
export function definePlugin<
  const Id extends string,
  State = any,
  R = void,
>(
  definition: PluginDefinition<State, Id, R>,
): IdentifiedPlugin<State, Id, R> {
  return createDefinedPlugin<App<State>, Id, R>(definition)
}

/**
 * Per-App plugin registration state. Enforces dedupe, dependency, and
 * atomicity rules for plugins registered on an app.
 */
export class PluginRegistry {
  declare readonly run: <AppT>(app: AppT, plugin: (app: AppT) => void) => void

  constructor(duplicatePlugins?: unknown) {
    if (
      duplicatePlugins !== undefined &&
      duplicatePlugins !== "skip" &&
      duplicatePlugins !== "error"
    ) {
      throw new TypeError('duplicatePlugins must be "skip" or "error"')
    }
    const mode = duplicatePlugins ?? "skip"
    const registered = new Map<string, PluginMetadata>()
    const active: string[] = []
    const savepointFor = (app: unknown): PluginSavepoint | undefined => {
      const capture = (app as TransactionalApp)[PLUGIN_SAVEPOINT]
      return typeof capture === "function" ? capture.call(app) : undefined
    }
    const restoreRegistered = (snapshot: Map<string, PluginMetadata>) => {
      registered.clear()
      for (const [key, value] of snapshot) registered.set(key, value)
    }
    const invoke = (app: unknown, plugin: (app: any) => unknown) => {
      const result = plugin(app)
      if (isThenable(result)) {
        // The body is rejected either way; observe a rejected promise so an
        // async body's failure cannot become an unhandled rejection.
        Promise.resolve(result).catch(() => {})
        throw new TypeError("plugins must be synchronous")
      }
    }
    this.run = (app, plugin) => {
      if (typeof plugin !== "function") throw new TypeError("plugin must be a function")
      const meta = readPluginMetadata(plugin)
      if (!meta) {
        const savepoint = savepointFor(app)
        const registeredBefore = new Map(registered)
        try {
          invoke(app, plugin)
          savepoint?.commit()
        } catch (error) {
          restoreRegistered(registeredBefore)
          savepoint?.rollback()
          throw error
        }
        return
      }

      const id = meta.i
      if (active.includes(id)) {
        const chain = [...active, id].join(" -> ")
        throw new TypeError(`circular plugin registration detected: ${chain}`)
      }

      const existing = registered.get(id)
      if (existing) {
        if (mode === "error") {
          throw new TypeError(
            `duplicate plugin id "${id}" (${existing.l}, ${meta.l})`,
          )
        }
        return
      }

      for (const dependency of meta.d) {
        if (dependency === id) {
          throw new TypeError(`plugin ${id} cannot depend on itself`)
        }
        if (active.includes(dependency)) {
          const chain = [...active, id, dependency].join(" -> ")
          throw new TypeError(`circular plugin dependency detected: ${chain}`)
        }
        if (!registered.has(dependency)) {
          throw new TypeError(
            `plugin "${id}" depends on plugin "${dependency}" which is not registered`,
          )
        }
      }

      const savepoint = savepointFor(app)
      const registeredBefore = new Map(registered)
      active.push(id)
      try {
        invoke(app, plugin)
        registered.set(id, meta)
        savepoint?.commit()
      } catch (error) {
        restoreRegistered(registeredBefore)
        savepoint?.rollback()
        throw error
      } finally {
        active.pop()
      }
    }
  }
}
