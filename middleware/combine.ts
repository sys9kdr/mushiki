/**
 * Compose middleware and/or a terminal handler into a single function.
 *
 * `combine(mw1, mw2)` returns a middleware that runs the chain and then calls
 * the downstream `next`; `combine(mw1, mw2, handler)` returns a handler that
 * terminates at `handler`. Single-next guards, replacement-context restoration,
 * error propagation, and finalizer hooks follow Mushiki's normal middleware
 * semantics.
 */
import type { Context, Handler, Middleware, Next } from "./core.ts"
import {
  getFinalizeHook,
  isSingleNext,
  markFinalizeHook,
  markSingleNext,
  type MiddlewareFinalizeHook,
} from "./internal.ts"

/** A middleware or terminal handler accepted by `combine()`. */
export type CombineInput = Middleware<any> | Handler<any>

type AnyMiddleware = Middleware<any>
type AnyHandler = Handler<any>

type MiddlewareStateOf<M> = M extends Middleware<infer S> ? S : unknown

type MergeMiddlewareList<Ms extends readonly unknown[]> = Ms extends readonly [
  infer Head,
  ...infer Tail,
] ? (Head extends AnyMiddleware
  ? MiddlewareStateOf<Head> & MergeMiddlewareList<Tail>
  : MergeMiddlewareList<Tail>)
  : unknown

type CombineParams<Fns extends readonly unknown[], State> = Fns extends readonly [
  ...infer Ms,
  infer Last,
] ? (Last extends AnyHandler
  ? Ms extends readonly [AnyMiddleware, ...AnyMiddleware[]]
    ? [...Ms, Handler<NoInfer<State> & MergeMiddlewareList<Ms>>]
    : [Handler<any>]
  : Fns)
  : Fns

type CombineResult<Fns extends readonly unknown[], State> = Fns extends readonly [
  ...infer Ms,
  infer Last,
] ? (Last extends AnyHandler
  ? Ms extends readonly [AnyMiddleware, ...AnyMiddleware[]]
    ? Handler<State>
    : Last
  : Middleware<MergeMiddlewareList<Fns>>)
  : never

export function combine<
  const Fns extends readonly [AnyMiddleware, ...AnyMiddleware[]],
  State = {},
>(
  ...fns: CombineParams<Fns, State>
): CombineResult<Fns, State>
export function combine(...fns: CombineInput[]): Handler<any> | Middleware<any> {
  if (fns.length === 0) {
    throw new TypeError("combine requires at least one middleware or handler")
  }
  for (let i = 0; i < fns.length; i++) {
    if (typeof fns[i] !== "function") {
      throw new TypeError(`combine argument ${i} must be a function`)
    }
  }

  const chain = fns.slice()
  const singleNext = chain.map((fn) => isSingleNext(fn as Middleware<any>))

  const dispatch = (
    index: number,
    ctx: Context<any>,
    tail: Next<any>,
  ): Response | Promise<Response> => {
    if (index >= chain.length) return tail(ctx)
    const fn = chain[index]!
    if (singleNext[index]) {
      return fn(ctx, (replacement?: Context<any>) =>
        dispatch(index + 1, replacement ?? ctx, tail),
      )
    }
    let called = false
    return fn(ctx, (replacement?: Context<any>) => {
      if (called) {
        throw new Error("next() called multiple times in the same middleware")
      }
      called = true
      if (replacement !== undefined && replacement !== ctx && replacement.req === ctx.req) {
        restoreReplacedContext(ctx, replacement)
      }
      return dispatch(index + 1, replacement ?? ctx, tail)
    })
  }

  const noTerminal: Next<any> = () => {
    throw new TypeError("combine() requires a terminal handler when used without next()")
  }

  const combined = (ctx: Context<any>, next?: Next<any>): Response | Promise<Response> =>
    dispatch(0, ctx, next ?? noTerminal)

  const hooks = chain
    .map((fn) => getFinalizeHook(fn))
    .filter((hook): hook is MiddlewareFinalizeHook => hook !== undefined)
  if (hooks.length > 0) {
    markFinalizeHook(combined, (ctx, response) => {
      let current = response
      for (const hook of hooks) {
        const result = hook(ctx, current)
        if (result instanceof Response) current = result
      }
      return current
    })
  }

  return markSingleNext(combined as Middleware<any>)
}

// Mirror the root context restorer: spreading a RequestContext loses its lazy
// prototype accessors, so replacements inherit missing fields from the prior
// context without overwriting explicitly supplied ones.
function restoreReplacedContext(ctx: Context<any>, replacement: Context<any>): void {
  const target = replacement as any
  if (!("signal" in target)) target.signal = ctx.signal
  if (!("clientIp" in target)) {
    const ip = ctx.clientIp
    if (ip !== undefined) target.clientIp = ip
  }
  if (!("params" in target)) target.params = ctx.params
  if (!("state" in target)) target.state = ctx.state
}
