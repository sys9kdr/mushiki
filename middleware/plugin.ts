import type { App } from "../index.ts"
import { isThenable } from "./thenable.ts"

/**
 * An application-definition extension. Plugins mutate the app synchronously;
 * anonymous plugins keep the original `(app) => void` shape.
 */
export type Plugin<State = {}> = (app: App<State>) => void

/** Duplicate handling for plugins declared with an explicit `id`. */
export type DuplicatePluginOption = "skip" | "error"

export type PluginDefinition<
  State = {},
  Id extends string = string,
  R = void,
> = {
  /** Stable identity used for duplicate detection on an App. */
  id: Id
  /** Optional informational version. Identity is the `id` alone. */
  version?: string
  /** Plugin ids that must already be registered on the same App. */
  dependsOn?: readonly string[]
  /** Synchronous plugin body. */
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

/** Generic definition shape shared by the root and tiny entry points. */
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

/** Generic identified plugin shape shared by the root and tiny entry points. */
export type GenericIdentifiedPlugin<
  AppT,
  Id extends string = string,
  R = void,
> = ((app: AppT) => R) & {
  readonly id: Id
  readonly version: string | undefined
  readonly dependsOn: readonly string[]
}

const PLUGIN_META = Symbol("mushiki.plugin")

type PluginMetadata = {
  i: string
  l: string
  d: readonly string[]
}

/**
 * Create an explicitly identified plugin for an arbitrary app type. Entry
 * points wrap this with their own `App`/`Plugin` types.
 */
export function createDefinedPlugin<AppT, Id extends string, R = void>(
  definition: GenericPluginDefinition<AppT, Id, R>,
): GenericIdentifiedPlugin<AppT, Id, R> {
  if (
    definition === null ||
    typeof definition !== "object" ||
    Array.isArray(definition)
  ) {
    throw new TypeError("definePlugin requires a plugin definition object")
  }
  const { id, version, dependsOn, fn } = definition
  if (typeof id !== "string" || id.length === 0) {
    throw new TypeError("plugin id must be a non-empty string")
  }
  if (version !== undefined && (typeof version !== "string" || version.length === 0)) {
    throw new TypeError("plugin version must be a non-empty string when provided")
  }
  if (dependsOn !== undefined) {
    if (!Array.isArray(dependsOn)) {
      throw new TypeError("plugin dependsOn must be an array of plugin ids")
    }
    for (const dependency of dependsOn) {
      if (typeof dependency !== "string" || dependency.length === 0) {
        throw new TypeError("plugin dependsOn entries must be non-empty strings")
      }
    }
  }
  if (typeof fn !== "function") {
    throw new TypeError("plugin fn must be a function")
  }

  const dependencies = Object.freeze(dependsOn ? dependsOn.slice() : [])
  const label = version === undefined ? id : `${id}@${version}`
  const metadata: PluginMetadata = Object.freeze({ i: id, l: label, d: dependencies })
  const plugin = ((app: AppT) => fn(app)) as GenericIdentifiedPlugin<AppT, Id, R>
  Object.defineProperties(plugin, {
    id: { value: id, enumerable: true },
    version: { value: version, enumerable: true },
    dependsOn: { value: dependencies, enumerable: true },
    [PLUGIN_META]: { value: metadata },
  })
  return plugin
}

/**
 * Define an explicitly identified plugin for the root `mushiki` entry.
 *
 * The returned function is still a normal `Plugin`, so it works with both the
 * root `mushiki` entry and `mushiki/tiny`. Metadata is read-only and the
 * `id` literal is preserved in the return type.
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

function getPluginMetadata(plugin: unknown): PluginMetadata | undefined {
  return (plugin as { [PLUGIN_META]?: PluginMetadata })[PLUGIN_META]
}

/**
 * Per-App plugin registration state. Kept in a small shared helper so the
 * root and tiny entries enforce the exact same dedupe, dependency, and
 * atomicity rules.
 */
export class PluginRegistry {
  declare readonly run: <AppT>(app: AppT, plugin: (app: AppT) => void) => void

  constructor(duplicatePlugins?: unknown) {
    if (
      duplicatePlugins !== undefined &&
      duplicatePlugins !== "skip" &&
      duplicatePlugins !== "error"
    ) {
      throw new TypeError(
        `duplicatePlugins must be "skip" or "error" (got ${JSON.stringify(duplicatePlugins)})`,
      )
    }
    const mode = duplicatePlugins ?? "skip"
    const registered = new Map<string, PluginMetadata>()
    const active: string[] = []
    const invoke = (app: unknown, plugin: (app: any) => unknown) => {
      const result = plugin(app)
      if (isThenable(result)) {
        throw new TypeError(
          "plugins must be synchronous (async registrations race toBun())",
        )
      }
    }
    this.run = (app, plugin) => {
      if (typeof plugin !== "function") {
        throw new TypeError(`plugin must be a function (got ${typeof plugin})`)
      }
      const meta = getPluginMetadata(plugin)
      if (!meta) {
        invoke(app, plugin)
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
            `duplicate plugin id "${id}" (${existing.l} already registered, got ${meta.l})`,
          )
        }
        return
      }

      for (const dependency of meta.d) {
        if (dependency === id) {
          throw new TypeError(`plugin "${id}" cannot depend on itself`)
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

      active.push(id)
      try {
        invoke(app, plugin)
      } finally {
        active.pop()
      }
      registered.set(id, meta)
    }
  }
}
