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
 * Internal bridge between the core dispatcher and the per-request scope.
 * One instance is owned by each App.
 */
export type LifecycleRuntime = {
  draining(): boolean
  rejecting(): boolean
  shutdownSignal(): AbortSignal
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
  fn: (ctx: Context<any>, response: Response) => void
  ctx: Context<any>
}

export type RequestScope = {
  req: Request
  route: string | undefined
  runtime: LifecycleRuntime
  signal: AbortSignal
  callbacks: CallbackEntry[]
  finalizers: FinalizeEntry[]
  finalized: boolean
  settled: boolean
  response: Response | undefined
  cancelStream: ((reason?: unknown) => void) | undefined
  cleanupAbort: (() => void) | undefined
}

const SCOPES = new WeakMap<Request, RequestScope>()

export function createRequestScope(
  req: Request,
  runtime: LifecycleRuntime,
  route: string | undefined,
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
    signal,
    callbacks: [],
    finalizers: [],
    finalized: false,
    settled: false,
    response: undefined,
    cancelStream: undefined,
    cleanupAbort: undefined,
  }
  SCOPES.set(req, scope)
  runtime.addScope(scope)

  // Client disconnect aborts req.signal; shutdown deadline/force aborts the
  // composed signal. Either cancels the scope (and any wrapped body stream).
  const onAbort = () => cancelScope(scope, scope.signal.reason)
  scope.signal.addEventListener("abort", onAbort, { once: true })
  scope.cleanupAbort = () => scope.signal.removeEventListener("abort", onAbort)
  return scope
}

export function getScopeForRequest(req: Request): RequestScope | undefined {
  return SCOPES.get(req)
}

export function hasRequestScope(ctx: Context<any>): boolean {
  return SCOPES.has(ctx.req)
}

function scopeOf(ctx: Context<any>): RequestScope | undefined {
  return SCOPES.get(ctx.req)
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
  const scope = scopeOf(ctx)
  // No active request scope (e.g. middleware unit-tested directly): no-op.
  if (!scope || scope.settled) return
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
  fn: (ctx: Context<State>, response: Response) => void,
): void {
  assertCallback(fn)
  const scope = scopeOf(ctx)
  if (!scope || scope.settled) return
  scope.finalizers.push({ fn: fn as (ctx: Context<any>, response: Response) => void, ctx })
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
  // waitUntil), then release the Request key.
  SCOPES.delete(scope.req)
}

function runFinalizers(scope: RequestScope, response: Response): void {
  if (scope.finalized) return
  scope.finalized = true
  const finalizers = scope.finalizers
  for (let i = finalizers.length - 1; i >= 0; i--) {
    const entry = finalizers[i]!
    try {
      entry.fn(entry.ctx, response)
    } catch (error) {
      console.error("finalize callback failed", error)
    }
  }
  finalizers.length = 0
}

function withErrorNoStore(response: Response): Response {
  if (!(response instanceof Response)) return response
  if (response.status < 400) return response
  if (response.headers.has("cache-control")) return response
  const headers = new Headers(response.headers)
  headers.set("cache-control", "no-store")
  try {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  } catch {
    return response
  }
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
  const out = withErrorNoStore(response)
  runFinalizers(scope, out)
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
  const scope = scopeOf(ctx)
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
