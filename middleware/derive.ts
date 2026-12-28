import type { Context, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"

type DeriveResult<Added> = Added extends (...args: any[]) => any
  ? never
  : Added extends readonly unknown[]
    ? never
    : Added

/** Callback that produces values to merge into `ctx.state`. */
export type DeriveCallback<Added extends object> = (
  ctx: Context<any>,
) => DeriveResult<Added> | Promise<DeriveResult<Added>>

function isDangerousKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype"
}

/**
 * Typed state derivation middleware. Runs `fn(ctx)` (sync or async), merges
 * the returned object's own enumerable properties into `ctx.state`, and
 * continues with `next(ctx)`. The return type `Middleware<Added>` composes
 * with `app.use()` and route-level middleware overloads, so downstream
 * handlers see the derived keys on `ctx.state` with their declared types.
 *
 * Registration order is explicit: place `derive()` after `body()` /
 * `validate()` when the callback needs validated input, or before them when
 * it only needs request metadata. Existing state keys are preserved unless
 * overwritten by the returned object. The callback must return a plain object
 * (not `null`, an array, or a primitive), and `__proto__` / `constructor` /
 * `prototype` keys are rejected to avoid prototype pollution.
 */
export function derive<Added extends object>(
  fn: DeriveCallback<Added>,
): Middleware<Added> {
  if (typeof fn !== "function") {
    throw new TypeError("derive callback must be a function")
  }
  return markSingleNext(function deriveMiddleware(ctx, next) {
    try {
      const added = fn(ctx)
      if (added instanceof Promise) {
        return added.then((resolved) => mergeAndNext(ctx, next, resolved))
      }
      return mergeAndNext(ctx, next, added)
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

function mergeAndNext<State, Added extends object>(
  ctx: Context<State>,
  next: Next<State>,
  added: Added,
): Response | Promise<Response> {
  if (added === null || typeof added !== "object" || Array.isArray(added)) {
    throw new TypeError("derive callback must return an object")
  }
  const keys = Object.keys(added)
  for (let i = 0; i < keys.length; i++) {
    if (isDangerousKey(keys[i]!)) {
      throw new TypeError(`derive result must not contain dangerous key ${JSON.stringify(keys[i])}`)
    }
  }
  const state = ctx.state as Record<PropertyKey, unknown>
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!
    state[key] = (added as Record<string, unknown>)[key]
  }
  const symbols = Object.getOwnPropertySymbols(added)
  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i]!
    if (Object.prototype.propertyIsEnumerable.call(added, symbol)) {
      state[symbol] = (added as Record<PropertyKey, unknown>)[symbol]
    }
  }
  return next(ctx)
}
