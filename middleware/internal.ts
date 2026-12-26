import type { Context, Middleware } from "../index.ts"

/**
 * Internal marker for built-in middleware that is guaranteed to call
 * `next(ctx)` at most once (and never `next()` without a context). Such
 * middleware can receive the downstream runner directly, skipping the
 * per-request single-call guard closure in `compose()`.
 */
export const SINGLE_NEXT = Symbol.for("mushiki.singleNext")

export function markSingleNext(middleware: Middleware<any>): Middleware<any> {
  Object.defineProperty(middleware, SINGLE_NEXT, { value: true })
  return middleware
}

export function isSingleNext(middleware: Middleware<any>): boolean {
  return (middleware as any)[SINGLE_NEXT] === true
}

export const ALLOW_DURING_DRAIN = Symbol.for("mushiki.allowDuringDrain")

export function markAllowDuringDrain<T extends Function>(fn: T): T {
  Object.defineProperty(fn, ALLOW_DURING_DRAIN, { value: true })
  return fn
}

export function isAllowDuringDrain(fn: unknown): boolean {
  return typeof fn === "function" && (fn as any)[ALLOW_DURING_DRAIN] === true
}

/**
 * Optional response-finalizer metadata attached to built-in middleware.
 * `app.use()`/route registration reads it so middleware such as helmet can
 * also cover responses that never return through the middleware chain
 * (notFound, thrown handler errors, and the default error handler).
 */
export type MiddlewareFinalizeHook = (
  ctx: Context<any>,
  response: Response,
) => Response | void

export const FINALIZE_HOOK = Symbol.for("mushiki.finalizeHook")

export function markFinalizeHook<T extends Middleware<any>>(
  middleware: T,
  hook: MiddlewareFinalizeHook,
): T {
  Object.defineProperty(middleware, FINALIZE_HOOK, { value: hook })
  return middleware
}

export function getFinalizeHook(middleware: unknown): MiddlewareFinalizeHook | undefined {
  if (typeof middleware !== "function") return undefined
  const hook = (middleware as any)[FINALIZE_HOOK]
  return typeof hook === "function" ? hook : undefined
}

/**
 * Create a derived context without spreading the prototype's lazy accessors
 * away. Own enumerable fields (including lifecycle symbols) are copied, the
 * prototype is preserved, and `patch` fields are applied over them.
 */
export function forkContext<State>(
  ctx: Context<State>,
  patch?: Partial<Context<State>>,
): Context<State> {
  const copy = Object.assign(
    Object.create(Object.getPrototypeOf(ctx)),
    ctx,
  ) as Context<State>
  if (patch !== undefined) Object.assign(copy, patch)
  return copy
}
