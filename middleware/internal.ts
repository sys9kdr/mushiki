import type { Middleware } from "../index.ts"

/**
 * Internal marker for built-in middleware that is guaranteed to call
 * `next(ctx)` at most once (and never `next()` without a context). Such
 * middleware can receive the downstream runner directly, skipping the
 * per-request single-call guard closure in `compose()`.
 */
export const SINGLE_NEXT = Symbol.for("seiro.singleNext")

export function markSingleNext(middleware: Middleware<any>): Middleware<any> {
  Object.defineProperty(middleware, SINGLE_NEXT, { value: true })
  return middleware
}

export function isSingleNext(middleware: Middleware<any>): boolean {
  return (middleware as any)[SINGLE_NEXT] === true
}
