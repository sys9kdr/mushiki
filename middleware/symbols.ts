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
