/**
 * Hidden request/context slots shared by the core context and the lifecycle
 * runtime, plus tiny cross-module registries/brands. Kept in a side-effect-free
 * module with no core imports so middleware subpaths that only need lifecycle
 * helpers do not pull in the full core.
 */
export const LIFECYCLE_RUNTIME = Symbol("mushiki.lifecycleRuntime")
export const LIFECYCLE_EPOCH = Symbol("mushiki.lifecycleEpoch")

/**
 * Cross-copy symbol brand for HttpError's default-handler response method.
 * `Symbol.for` keeps root dispatch working when the error was constructed by a
 * separate copy of `http-error.ts` (for example a bundled subpath import).
 */
export const HTTP_ERROR_RESPONSE: unique symbol = Symbol.for("mushiki.httpErrorResponse")

/** Cross-copy symbol brand on a `staticDir()` route value for its JS fallback. */
export const STATIC_DIR_HANDLER = Symbol.for("mushiki.staticDirHandler")

export type StaticDirHandler = (
  route: Bun.Serve.DirectoryRouteOptions,
  req: Request,
  pattern: string,
) => Promise<Response>

let staticDirHandler: StaticDirHandler | undefined

/** Register the JS fallback used by root dispatch for directory routes. */
export function registerStaticDirHandler(handler: StaticDirHandler): void {
  staticDirHandler = handler
}

/** Look up the JS fallback for directory routes when `static-dir.ts` is loaded. */
export function getStaticDirHandler(): StaticDirHandler | undefined {
  return staticDirHandler
}


type FeatureSavepoint = () => () => void
type FeatureTransaction = { restores: Array<() => void>; done: boolean }

const appFeatureSavepoints = new WeakMap<object, Set<FeatureSavepoint>>()
const activeFeatureTransactions = new WeakMap<object, FeatureTransaction[]>()

/**
 * Register an optional feature's definition-time state savepoint for an app.
 * If a plugin transaction is already active, the provider is snapshotted
 * immediately so mutations made during the current plugin body roll back too.
 * @internal
 */
export function registerAppFeatureSavepoint(
  app: object,
  savepoint: FeatureSavepoint,
): void {
  let set = appFeatureSavepoints.get(app)
  if (set === undefined) {
    set = new Set()
    appFeatureSavepoints.set(app, set)
  } else if (set.has(savepoint)) {
    return
  }
  set.add(savepoint)
  const stack = activeFeatureTransactions.get(app)
  if (stack !== undefined) {
    for (const transaction of stack) {
      if (!transaction.done) transaction.restores.push(savepoint())
    }
  }
}

/**
 * Capture all registered optional feature state for one plugin transaction.
 * Call `commit()` on success or `rollback()` on failure.
 * @internal
 */
export function captureAppFeatureSavepoints(app: object): {
  commit(): void
  rollback(): void
} {
  const transaction: FeatureTransaction = { restores: [], done: false }
  let stack = activeFeatureTransactions.get(app)
  if (stack === undefined) {
    stack = []
    activeFeatureTransactions.set(app, stack)
  }
  stack.push(transaction)
  const set = appFeatureSavepoints.get(app)
  if (set !== undefined) {
    for (const savepoint of set) transaction.restores.push(savepoint())
  }
  const finish = () => {
    transaction.done = true
    const index = stack.indexOf(transaction)
    if (index >= 0) stack.splice(index, 1)
    if (stack.length === 0) activeFeatureTransactions.delete(app)
  }
  return {
    commit() {
      finish()
    },
    rollback() {
      if (transaction.done) return
      finish()
      for (let index = transaction.restores.length - 1; index >= 0; index--) {
        transaction.restores[index]!()
      }
    },
  }
}
