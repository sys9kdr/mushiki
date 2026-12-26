/**
 * Compose middleware and/or a terminal handler into a single function.
 *
 * `combine(mw1, mw2)` returns a middleware that runs the chain and then calls
 * the downstream `next`; `combine(mw1, mw2, handler)` returns a handler that
 * terminates at `handler`. Single-next guards, replacement-context restoration,
 * error propagation, and finalizer hooks follow Mushiki's normal middleware
 * semantics.
 */
import { pathnameOf, type Context, type Handler, type Middleware, type Next } from "./core.ts"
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

/** Synchronous predicate for {@link when} / {@link unless}. */
export type MiddlewarePredicate<State = any> = (ctx: Context<State>) => boolean

function contextPath(ctx: Context<any>): string {
  const path = (ctx as { path?: unknown }).path
  return typeof path === "string" ? path : pathnameOf(ctx)
}

function splitPathSegments(path: string): string[] {
  const segments: string[] = []
  let start = path.charCodeAt(0) === 47 ? 1 : 0
  for (let i = start; i <= path.length; i++) {
    if (i === path.length || path.charCodeAt(i) === 47) {
      if (i > start) segments.push(path.slice(start, i))
      start = i + 1
    }
  }
  return segments
}

function matchPathSegments(
  pattern: readonly string[],
  path: readonly string[],
  pi: number,
  si: number,
): boolean {
  if (pi === pattern.length) return si === path.length
  const segment = pattern[pi]!
  if (segment === "*" || segment === "**") {
    if (pi === pattern.length - 1) return true
    for (let next = si; next <= path.length; next++) {
      if (matchPathSegments(pattern, path, pi + 1, next)) return true
    }
    return false
  }
  if (si >= path.length) return false
  const value = path[si]!
  if (segment.startsWith(":")) {
    if (value.length === 0) return false
  } else if (segment !== value) {
    return false
  }
  return matchPathSegments(pattern, path, pi + 1, si + 1)
}

function compilePathMatcher(pattern: unknown): (pathname: string) => boolean {
  if (typeof pattern !== "string" || !pattern.startsWith("/")) {
    throw new TypeError(`except pattern must start with "/": ${JSON.stringify(pattern)}`)
  }
  const segments = splitPathSegments(pattern)
  return (pathname) => matchPathSegments(segments, splitPathSegments(pathname), 0, 0)
}

function conditionalMiddleware<State>(
  predicate: MiddlewarePredicate<State>,
  middleware: Middleware<State>,
  negate: boolean,
  label: string,
): Middleware<State> {
  if (typeof predicate !== "function") {
    throw new TypeError(`${label} predicate must be a function`)
  }
  if (typeof middleware !== "function") {
    throw new TypeError(`${label} middleware must be a function`)
  }
  const decisions = new WeakMap<Context<any>, boolean>()
  const shouldRun = (ctx: Context<any>): boolean => {
    const cached = decisions.get(ctx)
    if (cached !== undefined) return cached
    const decision = Boolean((predicate as (ctx: Context<any>) => boolean)(ctx)) !== negate
    decisions.set(ctx, decision)
    return decision
  }
  const wrapper: Middleware<State> = (ctx, next) => {
    if (shouldRun(ctx)) return middleware(ctx, next)
    return next(ctx)
  }
  if (isSingleNext(middleware)) markSingleNext(wrapper)
  const hook = getFinalizeHook(middleware)
  if (hook) {
    markFinalizeHook(wrapper, (ctx, response) =>
      shouldRun(ctx) ? hook(ctx, response) : response,
    )
  }
  return wrapper
}

/**
 * Run one or more middleware only when `predicate(ctx)` is truthy; otherwise
 * continue to the downstream handler. Predicates are synchronous and
 * evaluated once per request. Finalizer hooks (e.g. from `helmet()`) follow
 * the same condition.
 */
export function when<State = any>(
  predicate: MiddlewarePredicate<State>,
  ...middlewares: [Middleware<State>, ...Middleware<State>[]]
): Middleware<State> {
  if (middlewares.length === 0) {
    throw new TypeError("when requires at least one middleware")
  }
  for (let i = 0; i < middlewares.length; i++) {
    if (typeof middlewares[i] !== "function") {
      throw new TypeError(`when middleware ${i} must be a function`)
    }
  }
  const inner =
    middlewares.length === 1
      ? middlewares[0]!
      : combine(...(middlewares as [AnyMiddleware, ...AnyMiddleware[]]))
  return conditionalMiddleware(predicate, inner, false, "when")
}

/** Inverse of {@link when}: run middleware only when `predicate(ctx)` is falsy. */
export function unless<State = any>(
  predicate: MiddlewarePredicate<State>,
  ...middlewares: [Middleware<State>, ...Middleware<State>[]]
): Middleware<State> {
  if (middlewares.length === 0) {
    throw new TypeError("unless requires at least one middleware")
  }
  for (let i = 0; i < middlewares.length; i++) {
    if (typeof middlewares[i] !== "function") {
      throw new TypeError(`unless middleware ${i} must be a function`)
    }
  }
  const inner =
    middlewares.length === 1
      ? middlewares[0]!
      : combine(...(middlewares as [AnyMiddleware, ...AnyMiddleware[]]))
  return conditionalMiddleware(predicate, inner, true, "unless")
}

/**
 * Skip a middleware when the request path matches any pattern. Patterns use
 * route-like segments (`/health`, `/api/*`, `/users/:id`). Accepts both
 * `except(middleware, ...patterns)` and `except(...patterns, middleware)`.
 */
export function except<State = any>(
  middleware: Middleware<State>,
  ...patterns: string[]
): Middleware<State>
export function except<State = any>(
  patterns: readonly string[],
  middleware: Middleware<State>,
): Middleware<State>
export function except<State = any>(
  pattern: string,
  middleware: Middleware<State>,
): Middleware<State>
export function except<State = any>(
  first: string,
  second: string,
  middleware: Middleware<State>,
): Middleware<State>
export function except<State = any>(
  ...patternsAndMiddleware: [...patterns: string[], middleware: Middleware<State>]
): Middleware<State>
export function except<State = any>(...args: unknown[]): Middleware<State> {
  let middleware: unknown
  let patterns: unknown[]
  if (typeof args[0] === "function") {
    middleware = args[0]
    patterns = args.slice(1)
  } else if (Array.isArray(args[0])) {
    patterns = args[0]
    middleware = args[1]
  } else {
    middleware = args[args.length - 1]
    patterns = args.slice(0, -1)
  }
  if (typeof middleware !== "function") {
    throw new TypeError("except requires a middleware function")
  }
  if (patterns.length === 0) {
    throw new TypeError("except requires at least one path pattern")
  }
  const matchers = patterns.map(compilePathMatcher)
  const skip = (ctx: Context<State>): boolean => {
    const path = contextPath(ctx)
    for (let i = 0; i < matchers.length; i++) {
      if (matchers[i]!(path)) return true
    }
    return false
  }
  return conditionalMiddleware(
    (ctx) => !skip(ctx),
    middleware as Middleware<State>,
    false,
    "except",
  )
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
  if (!("path" in target)) target.path = ctx.path
  if (!("query" in target)) target.query = ctx.query
  const log = (ctx as any).log
  if (log !== undefined) {
    if (!("log" in target)) target.log = log
    const state = target.state
    if (state !== null && typeof state === "object" && !("log" in state)) {
      try {
        state.log = log
      } catch {
        // A frozen replacement state keeps ctx.log as the primary accessor.
      }
    }
  }
}
