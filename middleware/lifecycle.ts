import type { Context } from "../index.ts"

/** Result information passed to finish/cancel/close callbacks. */
export type LifecycleInfo = {
  response?: Response
  status?: number
  cancelled: boolean
  error?: unknown
}

export type LifecycleCallback<State = {}> = (
  ctx: Context<State>,
  info: LifecycleInfo,
) => void | Promise<void>

export type WaitUntilErrorHandler = (
  error: unknown,
  ctx?: Context<any>,
) => void | Promise<void>

/**
 * App-level response finalizer registered with `app.finalize()`. Runs exactly
 * once per response exit after the handler/middleware/error handler has
 * produced a Response. It may mutate the response and return undefined, or
 * return a replacement Response (sync or async).
 */
export type FinalizeHandler<State = {}> = (
  ctx: Context<State>,
  response: Response,
) => Response | void | Promise<Response | void>

/**
 * Internal bridge between the core dispatcher and the per-request scope.
 * One instance is owned by each App.
 */
export type LifecycleRuntime = {
  draining(): boolean
  rejecting(): boolean
  shutdownSignal(): AbortSignal
  /** Count an in-flight request; returns the generation epoch for safe exit. */
  beginRequest(): number
  endRequest(epoch: number): void
  addScope(scope: RequestScope): void
  removeScope(scope: RequestScope): void
  trackWaitUntil(promise: Promise<unknown>, ctx: Context<any>): void
  reportWaitUntilError(error: unknown, ctx: Context<any>): void
}

type CallbackEntry = {
  phase: "finish" | "cancel" | "close"
  fn: LifecycleCallback<any>
  ctx: Context<any>
}

type FinalizeEntry = {
  fn: (ctx: Context<any>, response: Response) => Response | void
  ctx: Context<any>
}

export type RequestScope = {
  req: Request
  route: string | undefined
  runtime: LifecycleRuntime
  epoch: number
  signal: AbortSignal
  callbacks: CallbackEntry[]
  finalizers: FinalizeEntry[]
  finalized: boolean
  settled: boolean
  response: Response | undefined
  cancelStream: ((reason?: unknown) => void) | undefined
  cleanupAbort: (() => void) | undefined
}

/**
 * Hidden request/context slots. Contexts carry the runtime + generation
 * epoch so lifecycle APIs can lazily materialize a scope without any
 * per-request allocation on the common path. The active scope itself is
 * stored on the Request under a symbol (shared by `{ ...ctx }` copies).
 */
export const LIFECYCLE_RUNTIME = Symbol("mushiki.lifecycleRuntime")
export const LIFECYCLE_EPOCH = Symbol("mushiki.lifecycleEpoch")
const SCOPE_SLOT = Symbol("mushiki.requestScope")
const ENDED = Symbol("mushiki.requestEnded")

type ScopeSlot = RequestScope | typeof ENDED | undefined

function slotOf(req: Request | undefined): ScopeSlot {
  return req ? ((req as any)[SCOPE_SLOT] as ScopeSlot) : undefined
}

function isLiveScope(slot: ScopeSlot): slot is RequestScope {
  return slot !== undefined && slot !== ENDED
}

export function createRequestScope(
  req: Request,
  runtime: LifecycleRuntime,
  route: string | undefined,
  epoch = 0,
): RequestScope {
  const shutdown = runtime.shutdownSignal()
  const reqSignal = req.signal
  const signal =
    reqSignal && shutdown
      ? AbortSignal.any([reqSignal, shutdown])
      : reqSignal ?? shutdown ?? new AbortController().signal
  const scope: RequestScope = {
    req,
    route,
    runtime,
    epoch,
    signal,
    callbacks: [],
    finalizers: [],
    finalized: false,
    settled: false,
    response: undefined,
    cancelStream: undefined,
    cleanupAbort: undefined,
  }
  ;(req as any)[SCOPE_SLOT] = scope
  runtime.addScope(scope)

  // Client disconnect aborts req.signal; shutdown deadline/force aborts the
  // composed signal. Either cancels the scope (and any wrapped body stream).
  const onAbort = () => cancelScope(scope, scope.signal.reason)
  scope.signal.addEventListener("abort", onAbort, { once: true })
  scope.cleanupAbort = () => scope.signal.removeEventListener("abort", onAbort)
  return scope
}

export function getScopeForRequest(req: Request): RequestScope | undefined {
  const slot = slotOf(req)
  return isLiveScope(slot) ? slot : undefined
}

/**
 * True when `ctx` belongs to a live core request (even if no scope has been
 * materialized yet). Plain middleware unit-test contexts have no runtime
 * marker and return false.
 */
export function hasRequestScope(ctx: Context<any>): boolean {
  if ((ctx as any)[LIFECYCLE_RUNTIME] === undefined) return false
  return slotOf(ctx.req) !== ENDED
}

function ensureScope(ctx: Context<any>): RequestScope | undefined {
  const runtime = (ctx as any)[LIFECYCLE_RUNTIME] as LifecycleRuntime | undefined
  if (!runtime) return undefined
  const req = ctx.req
  if (!req) return undefined
  const slot = slotOf(req)
  if (slot === ENDED) return undefined
  if (isLiveScope(slot)) return slot
  const epoch = ((ctx as any)[LIFECYCLE_EPOCH] as number | undefined) ?? 0
  return createRequestScope(req, runtime, ctx.route, epoch)
}

/** Resolve the per-request abort signal, lazily materializing the scope. */
export function signalForContext(ctx: Context<any>): AbortSignal {
  const scope = ensureScope(ctx)
  if (scope) return scope.signal
  const runtime = (ctx as any)[LIFECYCLE_RUNTIME] as LifecycleRuntime | undefined
  const reqSignal = ctx.req?.signal
  const shutdown = runtime?.shutdownSignal()
  return reqSignal && shutdown
    ? AbortSignal.any([reqSignal, shutdown])
    : reqSignal ?? shutdown ?? new AbortController().signal
}

function assertCallback(fn: unknown): asserts fn is Function {
  if (typeof fn !== "function") {
    throw new TypeError("lifecycle callback must be a function")
  }
}

function addCallback<State>(
  phase: CallbackEntry["phase"],
  ctx: Context<State>,
  fn: LifecycleCallback<State>,
): void {
  assertCallback(fn)
  const scope = ensureScope(ctx)
  // No active request scope (e.g. middleware unit-tested directly): no-op.
  if (!scope || scope.settled) return
  if (scope.signal.aborted) {
    // The abort event already fired before this callback was registered.
    // Finish callbacks never run for a cancelled request; cancel/close
    // callbacks fire immediately with the cancelled info shape.
    if (phase !== "finish") {
      invokeDetached(fn, ctx, {
        cancelled: true,
        response: scope.response,
        status: scope.response?.status,
        error: scope.signal.reason,
      })
    }
    return
  }
  scope.callbacks.push({ phase, fn: fn as LifecycleCallback<any>, ctx })
}

/** Register a callback that runs once the response body has been consumed. */
export function onFinish<State>(ctx: Context<State>, fn: LifecycleCallback<State>): void {
  addCallback("finish", ctx, fn)
}

/** Register a callback that runs once if the request/body is cancelled. */
export function onCancel<State>(ctx: Context<State>, fn: LifecycleCallback<State>): void {
  addCallback("cancel", ctx, fn)
}

/** Register a callback that runs once on either finish or cancel. */
export function onClose<State>(ctx: Context<State>, fn: LifecycleCallback<State>): void {
  addCallback("close", ctx, fn)
}

/**
 * Internal finalize-exit registration: runs when the final Response exists
 * (after error handling), before its body is consumed. Used by metrics so
 * final status is accurate even when a handler throws.
 */
export function onFinalize<State>(
  ctx: Context<State>,
  fn: (ctx: Context<State>, response: Response) => Response | void,
): void {
  assertCallback(fn)
  const scope = ensureScope(ctx)
  if (!scope || scope.settled) return
  scope.finalizers.push({
    fn: fn as (ctx: Context<any>, response: Response) => Response | void,
    ctx,
  })
}

function invokeDetached(fn: Function, ctx: Context<any>, info: LifecycleInfo): void {
  try {
    const result = fn(ctx, info)
    if (result && typeof result.then === "function") {
      Promise.resolve(result).catch((error) => {
        console.error("lifecycle callback failed", error)
      })
    }
  } catch (error) {
    // Callback failures are isolated: they never affect the response or
    // prevent other callbacks from running.
    console.error("lifecycle callback failed", error)
  }
}

export function cancelScope(scope: RequestScope, reason?: unknown): void {
  if (scope.settled) return
  const cancel = scope.cancelStream
  if (cancel) {
    scope.cancelStream = undefined
    try {
      cancel(reason)
    } catch {
      // The stream is already gone; settling the scope is what matters.
    }
    if (scope.settled) return
  }
  settleScope(scope, "cancel", scope.response, reason)
}

export function settleScope(
  scope: RequestScope,
  kind: "finish" | "cancel",
  response?: Response,
  error?: unknown,
): void {
  if (scope.settled) return
  scope.settled = true
  if (response !== undefined) scope.response = response
  scope.cleanupAbort?.()
  scope.cleanupAbort = undefined
  scope.cancelStream = undefined
  scope.runtime.removeScope(scope)

  const finalResponse = response ?? scope.response
  const info: LifecycleInfo = {
    response: finalResponse,
    status: finalResponse?.status,
    cancelled: kind === "cancel",
    error,
  }
  const callbacks = scope.callbacks
  for (let i = callbacks.length - 1; i >= 0; i--) {
    const entry = callbacks[i]!
    if (kind === "finish" && entry.phase === "cancel") continue
    if (kind === "cancel" && entry.phase === "finish") continue
    invokeDetached(entry.fn, entry.ctx, info)
  }
  callbacks.length = 0
  // Keep the scope discoverable while callbacks run (a callback may call
  // waitUntil), then release the Request slot with an ended sentinel.
  if (slotOf(scope.req) === scope) {
    ;(scope.req as any)[SCOPE_SLOT] = ENDED
  }
}

function runFinalizers(scope: RequestScope, response: Response): Response {
  if (scope.finalized) return response
  scope.finalized = true
  const finalizers = scope.finalizers
  let current = response
  for (let i = finalizers.length - 1; i >= 0; i--) {
    const entry = finalizers[i]!
    try {
      const result = entry.fn(entry.ctx, current)
      if (result instanceof Response) current = result
    } catch (error) {
      console.error("finalize callback failed", error)
    }
  }
  finalizers.length = 0
  return current
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

function finalizeFailure(error: unknown): Response {
  console.error("response finalize failed", error)
  return new Response("Internal Server Error", {
    status: 500,
    headers: { "cache-control": "no-store" },
  })
}

/**
 * Run app-level finalizers in registration order. Sync finalizers stay on the
 * sync path; the first promise/thenable switches to a promise chain. A throw,
 * rejection, or non-Response return is logged and becomes a bare 500 without
 * re-entering the error handler or running further finalizers.
 */
export function runAppFinalizers(
  handlers: readonly FinalizeHandler<any>[],
  ctx: Context<any>,
  response: Response,
): Response | Promise<Response> {
  // Common fast path (single sync finalizer, e.g. helmet's hook): avoid the
  // per-request closure allocation used by the multi-handler runner.
  if (handlers.length === 1) {
    let result: Response | void | Promise<Response | void>
    try {
      result = handlers[0]!(ctx, response)
    } catch (error) {
      return finalizeFailure(error)
    }
    if (result === undefined) return response
    if (result instanceof Response) return result
    if (isThenable(result)) {
      return Promise.resolve(result).then(
        (value) => {
          if (value === undefined) return response
          if (value instanceof Response) return value
          return finalizeFailure(
            new TypeError("finalize handler must return a Response or undefined"),
          )
        },
        (error) => finalizeFailure(error),
      )
    }
    return finalizeFailure(
      new TypeError("finalize handler must return a Response or undefined"),
    )
  }

  let current = response
  const runFrom = (start: number): Response | Promise<Response> => {
    for (let i = start; i < handlers.length; i++) {
      let result: Response | void | Promise<Response | void>
      try {
        result = handlers[i]!(ctx, current)
      } catch (error) {
        return finalizeFailure(error)
      }
      if (result === undefined) continue
      if (result instanceof Response) {
        current = result
        continue
      }
      if (isThenable(result)) {
        const index = i + 1
        return Promise.resolve(result).then(
          (value) => {
            if (value === undefined) return runFrom(index)
            if (value instanceof Response) {
              current = value
              return runFrom(index)
            }
            return finalizeFailure(
              new TypeError("finalize handler must return a Response or undefined"),
            )
          },
          (error) => finalizeFailure(error),
        )
      }
      return finalizeFailure(
        new TypeError("finalize handler must return a Response or undefined"),
      )
    }
    return current
  }
  return runFrom(0)
}

function withErrorNoStore(response: Response): Response {
  if (!(response instanceof Response)) return response
  if (response.status < 400) return response
  if (response.headers.has("cache-control")) return response
  // Error responses are fresh per request in the common path. Setting the
  // header in place avoids cloning the response body (a measurable cost on
  // 4xx/5xx hot paths); fall back to a rebuilt response for immutable
  // headers (e.g. Response.redirect()/fetch() responses).
  try {
    response.headers.set("cache-control", "no-store")
    return response
  } catch {
    try {
      const out = new Response(response.body, response)
      out.headers.set("cache-control", "no-store")
      return out
    } catch {
      return response
    }
  }
}

/**
 * Fast-path completion for a dispatched request. No scope is allocated
 * unless one was materialized during the request or the app is draining.
 */
export function finishRouteResponse(
  req: Request,
  runtime: LifecycleRuntime,
  route: string | undefined,
  epoch: number,
  response: Response,
  ctx?: Context<any>,
  finalizers?: readonly FinalizeHandler<any>[],
  initialState?: () => any,
): Response | Promise<Response> {
  if (finalizers !== undefined && finalizers.length > 0 && response !== undefined) {
    const finalContext = ctx ?? fallbackContext(req, route, initialState)
    const finalized = runAppFinalizers(finalizers, finalContext, response)
    if (finalized instanceof Promise) {
      return finalized.then((res) =>
        finishRouteResponseSync(req, runtime, route, epoch, res),
      )
    }
    return finishRouteResponseSync(req, runtime, route, epoch, finalized)
  }
  return finishRouteResponseSync(req, runtime, route, epoch, response)
}

function fallbackContext(
  req: Request,
  route: string | undefined,
  initialState?: () => any,
): Context<any> {
  const params = (req as Request & { params?: Record<string, string> }).params
  return {
    req,
    params: params ? { ...params } : {},
    state: initialState ? initialState() : {},
    route,
    signal: req.signal,
  } as unknown as Context<any>
}

function finishRouteResponseSync(
  req: Request,
  runtime: LifecycleRuntime,
  route: string | undefined,
  epoch: number,
  response: Response,
): Response {
  const slot = slotOf(req)
  if (isLiveScope(slot)) return attachResponseBoundary(slot, response)
  if (slot === ENDED) return withErrorNoStore(response)
  if (runtime.draining() && !runtime.shutdownSignal().aborted) {
    const scope = createRequestScope(req, runtime, route, epoch)
    return attachResponseBoundary(scope, response)
  }
  const out = withErrorNoStore(response)
  runtime.endRequest(epoch)
  return out
}

/** Fast-path failure cleanup for a rejected handler/middleware chain. */
export function failRouteRequest(
  req: Request,
  runtime: LifecycleRuntime,
  epoch: number,
  error: unknown,
): void {
  const slot = slotOf(req)
  if (isLiveScope(slot)) {
    cancelScope(slot, error)
    return
  }
  if (slot !== ENDED) runtime.endRequest(epoch)
}

/**
 * Attach the finish/cancel boundary to the final Response produced by the
 * dispatcher (including error and fallback responses). Requests with no
 * lifecycle registrations pay nothing: their Response is returned untouched
 * and settled immediately.
 */
export function attachResponseBoundary(scope: RequestScope, response: Response): Response {
  if (!(response instanceof Response)) {
    settleScope(scope, "finish", response)
    return response
  }
  let out = withErrorNoStore(response)
  out = runFinalizers(scope, out)
  if (scope.settled) return out

  if (scope.callbacks.length === 0 && !scope.runtime.draining()) {
    settleScope(scope, "finish", out)
    return out
  }
  // HEAD/204/304 and null-body responses have nothing to consume.
  if (out.body === null || out.status === 204 || out.status === 304 || scope.req.method === "HEAD") {
    settleScope(scope, "finish", out)
    return out
  }

  const body = out.body
  type BodyReader = {
    read(): Promise<{ done: boolean; value?: Uint8Array }>
    cancel(reason?: unknown): Promise<void>
  }
  let reader: BodyReader
  try {
    reader = body.getReader() as unknown as BodyReader
  } catch {
    settleScope(scope, "finish", out)
    return out
  }

  let done = false
  const finish = () => {
    if (done) return
    done = true
    settleScope(scope, "finish", out)
  }
  const cancel = (reason?: unknown) => {
    if (done) return
    done = true
    try {
      void reader.cancel(reason).catch(() => {})
    } catch {
      // ignore
    }
    settleScope(scope, "cancel", out, reason)
  }
  scope.cancelStream = cancel

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) {
          finish()
          controller.close()
          return
        }
        if (done) {
          controller.close()
          return
        }
        controller.enqueue(chunk.value!)
      } catch (error) {
        if (!done) {
          done = true
          try {
            void reader.cancel(error).catch(() => {})
          } catch {
            // ignore
          }
          settleScope(scope, "cancel", out, error)
        }
        try {
          controller.error(error)
        } catch {
          // controller already closed/cancelled
        }
      }
    },
    cancel(reason) {
      cancel(reason)
      return Promise.resolve()
    },
  })

  try {
    return new Response(stream, out)
  } catch {
    cancel()
    return out
  }
}

/**
 * Schedule post-response work in the current request scope. Work is not
 * linked to ctx.signal: a client disconnect must not cancel audits/mail.
 * Throws outside a request so misuse fails closed.
 */
export function waitUntil(ctx: Context<any>, work: unknown): void {
  const scope = ensureScope(ctx)
  if (!scope) {
    throw new Error("waitUntil() called outside a request scope")
  }
  let value: unknown
  try {
    value = typeof work === "function" ? (work as () => unknown)() : work
  } catch (error) {
    try {
      scope.runtime.reportWaitUntilError(error, ctx)
    } catch (handlerError) {
      console.error("waitUntil error handler failed", handlerError)
    }
    return
  }
  const tracked = Promise.resolve(value).then(
    () => undefined,
    (error) => {
      try {
        scope.runtime.reportWaitUntilError(error, ctx)
      } catch (handlerError) {
        console.error("waitUntil error handler failed", handlerError)
      }
      return undefined
    },
  )
  scope.runtime.trackWaitUntil(tracked, ctx)
}

/** Compose ctx.signal with another signal without dropping either source. */
export function bindSignal(ctx: Context<any>, signal: AbortSignal): AbortSignal {
  if (!(signal instanceof AbortSignal)) {
    throw new TypeError("bindSignal signal must be an AbortSignal")
  }
  const base = ctx.signal ?? ctx.req?.signal
  if (!base || base === signal) return signal
  return AbortSignal.any([base, signal])
}

function abortError(): unknown {
  return typeof DOMException === "function"
    ? new DOMException("The operation was aborted", "AbortError")
    : undefined
}

/**
 * Wrap a ReadableStream or AsyncIterable so aborting `signal` cancels the
 * source and errors the returned stream with the abort reason.
 */
export function abortableStream<T>(
  source: ReadableStream<T> | AsyncIterable<T>,
  signal?: AbortSignal,
): ReadableStream<T> {
  if (signal?.aborted) {
    if (source instanceof ReadableStream) {
      try {
        void source.cancel(signal.reason).catch(() => {})
      } catch {
        // ignore
      }
    }
    return new ReadableStream<T>({
      start(controller) {
        controller.error(signal.reason ?? abortError())
      },
    })
  }

  const isReadable = source instanceof ReadableStream
  const reader = isReadable ? source.getReader() : undefined
  const iterator = isReadable ? undefined : source[Symbol.asyncIterator]()
  let done = false
  let cleanup = () => {}

  const closeSource = (reason?: unknown): Promise<void> => {
    try {
      if (reader) return reader.cancel(reason).then(() => undefined, () => undefined)
      if (iterator?.return) {
        return Promise.resolve(iterator.return()).then(() => undefined, () => undefined)
      }
    } catch {
      // ignore
    }
    return Promise.resolve()
  }

  return new ReadableStream<T>({
    start(controller) {
      if (!signal) return
      const onAbort = () => {
        if (done) return
        done = true
        cleanup()
        void closeSource(signal.reason)
        try {
          controller.error(signal.reason ?? abortError())
        } catch {
          // already closed/cancelled
        }
      }
      signal.addEventListener("abort", onAbort, { once: true })
      cleanup = () => signal.removeEventListener("abort", onAbort)
    },
    async pull(controller: ReadableStreamDefaultController<T>) {
      if (done) return
      try {
        if (reader) {
          const chunk = await reader.read()
          if (chunk.done) {
            done = true
            cleanup()
            controller.close()
            return
          }
          controller.enqueue(chunk.value)
        } else {
          const next = await iterator!.next()
          if (next.done) {
            done = true
            cleanup()
            controller.close()
            return
          }
          controller.enqueue(next.value)
        }
      } catch (error) {
        if (done) return
        done = true
        cleanup()
        try {
          controller.error(error)
        } catch {
          // ignore
        }
      }
    },
    cancel(reason) {
      if (done) return Promise.resolve()
      done = true
      cleanup()
      return closeSource(reason)
    },
  })
}
