/**
 * Executable state-machine model for Mushiki plugin registration.
 *
 * This is the formal-ish reference used by the model-based tests. It models
 * only definition-time registration state and deliberately excludes request
 * handling, logging, and other external side effects. The implementation in
 * `middleware/plugin.ts` must agree with this model for every generated
 * sequence of registrations, including failed nested registrations.
 */

export type DuplicateMode = "skip" | "error"

export type ModelMeta = {
  id: string
  version?: string
  dependsOn: readonly string[]
}

export type ModelAction =
  | { type: "route"; path: string }
  | { type: "middleware"; name: string }
  | { type: "finalizer"; name: string }
  | { type: "hook"; name: string }
  | { type: "meta"; path: string; summary: string }
  | { type: "cron"; name: string }
  | { type: "basePath"; prefix: string }
  | { type: "register"; plugin: number }
  | { type: "throw"; message: string }
  | { type: "thenable" }

export type PluginSpec = {
  meta?: ModelMeta
  actions: readonly ModelAction[]
}

export type ModelState = {
  registered: Record<string, ModelMeta>
  order: string[]
  active: string[]
  routes: string[]
  middlewares: string[]
  finalizers: string[]
  hooks: string[]
  metadata: Record<string, string>
  cron: string[]
  basePath: string
  /** Body invocation counts are external side effects and never rolled back. */
  runs: Record<number, number>
}

export type ModelErrorCode =
  | "body"
  | "async"
  | "circular-registration"
  | "duplicate"
  | "self-dependency"
  | "circular-dependency"
  | "missing-dependency"

export class ModelError extends Error {
  readonly code: ModelErrorCode

  constructor(code: ModelErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

type Snapshot = Pick<
  ModelState,
  | "registered"
  | "order"
  | "routes"
  | "middlewares"
  | "finalizers"
  | "hooks"
  | "metadata"
  | "cron"
  | "basePath"
>

export function emptyModelState(): ModelState {
  return {
    registered: {},
    order: [],
    active: [],
    routes: [],
    middlewares: [],
    finalizers: [],
    hooks: [],
    metadata: {},
    cron: [],
    basePath: "",
    runs: {},
  }
}

function snapshot(state: ModelState): Snapshot {
  return {
    registered: { ...state.registered },
    order: state.order.slice(),
    routes: state.routes.slice(),
    middlewares: state.middlewares.slice(),
    finalizers: state.finalizers.slice(),
    hooks: state.hooks.slice(),
    metadata: { ...state.metadata },
    cron: state.cron.slice(),
    basePath: state.basePath,
  }
}

function restore(state: ModelState, saved: Snapshot): void {
  state.registered = { ...saved.registered }
  state.order = saved.order.slice()
  state.routes = saved.routes.slice()
  state.middlewares = saved.middlewares.slice()
  state.finalizers = saved.finalizers.slice()
  state.hooks = saved.hooks.slice()
  state.metadata = { ...saved.metadata }
  state.cron = saved.cron.slice()
  state.basePath = saved.basePath
}

function normalizePrefix(prefix: string): string {
  if (prefix === "" || prefix === "/") return ""
  let result = prefix.startsWith("/") ? prefix : `/${prefix}`
  while (result.length > 1 && result.endsWith("/")) result = result.slice(0, -1)
  return result
}

function fullRoutePath(basePath: string, path: string): string {
  if (basePath === "") return path
  return path === "/" ? basePath : basePath + path
}

function label(meta: ModelMeta): string {
  return meta.version === undefined ? meta.id : `${meta.id}@${meta.version}`
}

/**
 * Apply one plugin registration to the model state, including nested
 * registrations and transactional rollback on any failure.
 */
export function runPlugin(
  state: ModelState,
  pluginIndex: number,
  specs: readonly PluginSpec[],
  mode: DuplicateMode,
): void {
  const spec = specs[pluginIndex]
  if (spec === undefined) throw new RangeError(`unknown plugin index ${pluginIndex}`)
  const meta = spec.meta

  if (meta) {
    const id = meta.id
    if (state.active.includes(id)) {
      const chain = [...state.active, id].join(" -> ")
      throw new ModelError(
        "circular-registration",
        `circular plugin registration detected: ${chain}`,
      )
    }
    const existing = state.registered[id]
    if (existing) {
      if (mode === "error") {
        throw new ModelError(
          "duplicate",
          `duplicate plugin id "${id}" (${label(existing)}, ${label(meta)})`,
        )
      }
      return
    }
    for (const dependency of meta.dependsOn) {
      if (dependency === id) {
        throw new ModelError(
          "self-dependency",
          `plugin ${id} cannot depend on itself`,
        )
      }
      if (state.active.includes(dependency)) {
        const chain = [...state.active, id, dependency].join(" -> ")
        throw new ModelError(
          "circular-dependency",
          `circular plugin dependency detected: ${chain}`,
        )
      }
      if (!state.registered[dependency]) {
        throw new ModelError(
          "missing-dependency",
          `plugin "${id}" depends on plugin "${dependency}" which is not registered`,
        )
      }
    }
  }

  const saved = snapshot(state)
  if (meta) state.active.push(meta.id)
  try {
    state.runs[pluginIndex] = (state.runs[pluginIndex] ?? 0) + 1
    for (const action of spec.actions) {
      applyAction(state, action, specs, mode)
    }
    if (meta) {
      state.registered[meta.id] = meta
      state.order.push(meta.id)
    }
  } catch (error) {
    restore(state, saved)
    throw error
  } finally {
    if (meta) state.active.pop()
  }
}

function applyAction(
  state: ModelState,
  action: ModelAction,
  specs: readonly PluginSpec[],
  mode: DuplicateMode,
): void {
  switch (action.type) {
    case "route":
      state.routes.push(fullRoutePath(state.basePath, action.path))
      return
    case "middleware":
      state.middlewares.push(action.name)
      return
    case "finalizer":
      state.finalizers.push(action.name)
      return
    case "hook":
      state.hooks.push(action.name)
      return
    case "meta":
      state.metadata[action.path] = action.summary
      return
    case "cron":
      state.cron.push(action.name)
      return
    case "basePath":
      state.basePath = normalizePrefix(action.prefix)
      return
    case "register":
      runPlugin(state, action.plugin, specs, mode)
      return
    case "throw":
      throw new ModelError("body", action.message)
    case "thenable":
      throw new ModelError("async", "plugins must be synchronous")
  }
}

/**
 * Safety/liveness-style invariants checked after every model transition:
 * dependency closure, dependency-before-dependent completion order, and an
 * empty active stack outside registration.
 */
export function invariantErrors(state: ModelState): string[] {
  const errors: string[] = []
  if (state.active.length > 0) {
    errors.push(`active registration stack not empty: ${state.active.join(" -> ")}`)
  }
  const seen = new Set<string>()
  for (const id of state.order) {
    if (seen.has(id)) errors.push(`duplicate registration order entry: ${id}`)
    seen.add(id)
    if (!state.registered[id]) errors.push(`order contains unregistered id: ${id}`)
  }
  for (const id of Object.keys(state.registered)) {
    if (!seen.has(id)) errors.push(`registered id missing from order: ${id}`)
  }
  for (const [id, meta] of Object.entries(state.registered)) {
    const position = state.order.indexOf(id)
    for (const dependency of meta.dependsOn) {
      if (dependency === id) errors.push(`self dependency registered: ${id}`)
      if (!state.registered[dependency]) {
        errors.push(`registered plugin ${id} is missing dependency ${dependency}`)
      }
      const dependencyPosition = state.order.indexOf(dependency)
      if (dependencyPosition !== -1 && dependencyPosition >= position) {
        errors.push(`dependency ${dependency} did not complete before ${id}`)
      }
    }
  }
  return errors
}
