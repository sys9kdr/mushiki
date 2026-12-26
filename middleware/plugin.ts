import type { App } from "../index.ts"

/**
 * An application-definition extension. Plugins mutate the app synchronously;
 * anonymous plugins keep the original `(app) => void` shape.
 */
export type Plugin<State = {}> = (app: App<State>) => void

/** Duplicate handling for plugins declared with an explicit `id`. */
export type DuplicatePluginOption = "skip" | "error"

export type PluginDefinition<State = {}, Id extends string = string> = {
  /** Stable identity used for duplicate detection on an App. */
  id: Id
  /** Optional informational version. Identity is the `id` alone. */
  version?: string
  /** Plugin ids that must already be registered on the same App. */
  dependsOn?: readonly string[]
  /** Synchronous plugin body. */
  fn: Plugin<State>
}

/** A plugin function carrying explicit identity metadata from `definePlugin()`. */
export type IdentifiedPlugin<State = {}, Id extends string = string> =
  Plugin<State> & {
    readonly id: Id
    readonly version: string | undefined
    readonly dependsOn: readonly string[]
  }

/** Generic definition shape shared by the root and tiny entry points. */
export type GenericPluginDefinition<AppT, Id extends string = string> = {
  id: Id
  version?: string
  dependsOn?: readonly string[]
  fn: (app: AppT) => void
}

/** Generic identified plugin shape shared by the root and tiny entry points. */
export type GenericIdentifiedPlugin<AppT, Id extends string = string> =
  ((app: AppT) => void) & {
    readonly id: Id
    readonly version: string | undefined
    readonly dependsOn: readonly string[]
  }

const PLUGIN_META = Symbol("mushiki.plugin")

type PluginMetadata = {
  id: string
  version: string | undefined
  dependsOn: readonly string[]
}

function isThenable(value: unknown): boolean {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

function pluginLabel(meta: PluginMetadata): string {
  return meta.version === undefined ? meta.id : `${meta.id}@${meta.version}`
}

/**
 * Create an explicitly identified plugin for an arbitrary app type. Entry
 * points wrap this with their own `App`/`Plugin` types.
 */
export function createDefinedPlugin<AppT, Id extends string>(
  definition: GenericPluginDefinition<AppT, Id>,
): GenericIdentifiedPlugin<AppT, Id> {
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
  const metadata: PluginMetadata = Object.freeze({ id, version, dependsOn: dependencies })
  const plugin = ((app: AppT) => fn(app)) as GenericIdentifiedPlugin<AppT, Id>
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
>(
  definition: PluginDefinition<State, Id>,
): IdentifiedPlugin<State, Id> {
  return createDefinedPlugin<App<State>, Id>(definition)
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
  private readonly duplicateMode: DuplicatePluginOption
  private readonly registered = new Map<string, PluginMetadata>()
  private readonly active: PluginMetadata[] = []

  constructor(duplicatePlugins?: unknown) {
    if (duplicatePlugins === undefined) {
      this.duplicateMode = "skip"
    } else if (duplicatePlugins === "skip" || duplicatePlugins === "error") {
      this.duplicateMode = duplicatePlugins
    } else {
      throw new TypeError(
        `duplicatePlugins must be "skip" or "error" (got ${JSON.stringify(duplicatePlugins)})`,
      )
    }
  }

  run<AppT>(app: AppT, plugin: (app: AppT) => void): void {
    if (typeof plugin !== "function") {
      throw new TypeError(`plugin must be a function (got ${typeof plugin})`)
    }
    const meta = getPluginMetadata(plugin)
    if (!meta) {
      this.invoke(app, plugin)
      return
    }

    if (this.active.some((entry) => entry.id === meta.id)) {
      const chain = [...this.active.map((entry) => entry.id), meta.id].join(" -> ")
      throw new TypeError(`circular plugin registration detected: ${chain}`)
    }

    const existing = this.registered.get(meta.id)
    if (existing) {
      if (this.duplicateMode === "error") {
        throw new TypeError(
          `duplicate plugin id "${meta.id}" (${pluginLabel(existing)} already registered, got ${pluginLabel(meta)})`,
        )
      }
      return
    }

    for (const dependency of meta.dependsOn) {
      if (dependency === meta.id) {
        throw new TypeError(`plugin "${meta.id}" cannot depend on itself`)
      }
      const activeDependency = this.active.find((entry) => entry.id === dependency)
      if (activeDependency) {
        const chain = [
          ...this.active.map((entry) => entry.id),
          meta.id,
          dependency,
        ].join(" -> ")
        throw new TypeError(`circular plugin dependency detected: ${chain}`)
      }
      if (!this.registered.has(dependency)) {
        throw new TypeError(
          `plugin "${meta.id}" depends on plugin "${dependency}" which is not registered`,
        )
      }
    }

    this.active.push(meta)
    try {
      this.invoke(app, plugin)
    } finally {
      this.active.pop()
    }
    this.registered.set(meta.id, meta)
  }

  private invoke<AppT>(app: AppT, plugin: (app: AppT) => void): void {
    const result: unknown = plugin(app)
    if (isThenable(result)) {
      throw new TypeError(
        "plugins must be synchronous (async registrations race toBun())",
      )
    }
  }
}
