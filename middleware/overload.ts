import type { Context, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"

export type OverloadGuardOptions = {
  /** Maximum concurrently running guarded requests. */
  maxConcurrent: number
  /** Maximum waiting requests before shedding. Default 0. */
  maxQueue?: number
  /** Maximum time a request may wait in the queue before 503. 0 disables. Default 0. */
  queueTimeoutMs?: number
  /** Retry-After header value on 503 responses. Default 1. */
  retryAfterSeconds?: number
  /** Return true to bypass the guard entirely (e.g. health checks). */
  skip?: (ctx: Context<any>) => boolean | Promise<boolean>
  /** Keep the slot until a streaming response body ends/cancels. Default false. */
  countStreaming?: boolean
}

export type OverloadStats = {
  active: number
  queued: number
  shed: number
}

export type OverloadGuard = {
  middleware: Middleware
  stats: () => OverloadStats
}

type Waiter = {
  ctx: Context<any>
  next: Next<any>
  resolve: (value: Response | PromiseLike<Response>) => void
  reject: (reason?: unknown) => void
  done: boolean
  timer?: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
}

export function createOverloadGuard(options: OverloadGuardOptions): OverloadGuard {
  if (options === null || typeof options !== "object") {
    throw new TypeError("overload guard options must be an object")
  }
  const { maxConcurrent } = options
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new TypeError("overload guard maxConcurrent must be a positive integer")
  }
  const maxQueue = options.maxQueue ?? 0
  if (!Number.isInteger(maxQueue) || maxQueue < 0) {
    throw new TypeError("overload guard maxQueue must be an integer >= 0")
  }
  const queueTimeoutMs = options.queueTimeoutMs ?? 0
  if (
    typeof queueTimeoutMs !== "number" ||
    !Number.isFinite(queueTimeoutMs) ||
    queueTimeoutMs < 0 ||
    queueTimeoutMs > 2_147_483_647
  ) {
    throw new TypeError("overload guard queueTimeoutMs must be a finite number >= 0")
  }
  const retryAfterSeconds = options.retryAfterSeconds ?? 1
  if (!Number.isInteger(retryAfterSeconds) || retryAfterSeconds < 0) {
    throw new TypeError("overload guard retryAfterSeconds must be an integer >= 0")
  }
  const skip = options.skip
  if (skip !== undefined && typeof skip !== "function") {
    throw new TypeError("overload guard skip must be a function")
  }
  const countStreaming = options.countStreaming ?? false
  if (typeof countStreaming !== "boolean") {
    throw new TypeError("overload guard countStreaming must be a boolean")
  }

  let active = 0
  let shed = 0
  let draining = false
  const queue: Waiter[] = []

  const overloadResponse = (): Response =>
    errorResponse(503, "Service Unavailable", {
      headers: {
        "retry-after": String(retryAfterSeconds),
        "cache-control": "no-store",
      },
    })

  const cleanupWaiter = (waiter: Waiter): void => {
    const index = queue.indexOf(waiter)
    if (index !== -1) queue.splice(index, 1)
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer)
      waiter.timer = undefined
    }
    waiter.cleanupAbort?.()
    waiter.cleanupAbort = undefined
  }

  const cancelWaiter = (waiter: Waiter): void => {
    if (waiter.done) return
    waiter.done = true
    cleanupWaiter(waiter)
    waiter.resolve(
      new Response(null, { status: 499, headers: { "cache-control": "no-store" } }),
    )
  }

  const timeoutWaiter = (waiter: Waiter): void => {
    if (waiter.done) return
    waiter.done = true
    cleanupWaiter(waiter)
    shed++
    waiter.resolve(overloadResponse())
  }

  const finishResponse = (
    ctx: Context<any>,
    res: Response,
    release: () => void,
  ): Response => {
    if (!(res instanceof Response)) {
      release()
      return res
    }
    if (!countStreaming || ctx.req.method === "HEAD" || res.body === null) {
      release()
      return res
    }
    let released = false
    const done = () => {
      if (released) return
      released = true
      release()
    }
    try {
      const reader = res.body.getReader()
      const wrapped = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read()
            if (chunk.done) {
              controller.close()
              try {
                reader.releaseLock()
              } catch {
                // ignore
              }
              done()
              return
            }
            controller.enqueue(chunk.value)
          } catch (error) {
            done()
            try {
              reader.releaseLock()
            } catch {
              // ignore
            }
            try {
              controller.error(error)
            } catch {
              // ignore
            }
          }
        },
        cancel(reason) {
          done()
          try {
            return reader
              .cancel(reason)
              .catch(() => {})
              .finally(() => {
                try {
                  reader.releaseLock()
                } catch {
                  // ignore
                }
              })
          } catch {
            return undefined
          }
        },
      })
      return new Response(wrapped, res)
    } catch (error) {
      release()
      throw error
    }
  }

  const run = (ctx: Context<any>, next: Next<any>): Response | Promise<Response> => {
    let released = false
    const release = () => {
      if (released) return
      released = true
      active--
      drain()
    }
    let out: Response | Promise<Response>
    try {
      out = next(ctx)
    } catch (error) {
      release()
      throw error
    }
    if (out instanceof Promise) {
      return out.then(
        (response) => finishResponse(ctx, response, release),
        (error) => {
          release()
          throw error
        },
      )
    }
    if (isThenable(out)) {
      return Promise.resolve(out).then(
        (response) => finishResponse(ctx, response, release),
        (error) => {
          release()
          throw error
        },
      )
    }
    return finishResponse(ctx, out, release)
  }

  const drain = (): void => {
    if (draining) return
    draining = true
    try {
      while (active < maxConcurrent && queue.length > 0) {
        const waiter = queue.shift()!
        if (waiter.done) continue
        waiter.done = true
        if (waiter.timer !== undefined) {
          clearTimeout(waiter.timer)
          waiter.timer = undefined
        }
        waiter.cleanupAbort?.()
        waiter.cleanupAbort = undefined
        active++
        try {
          waiter.resolve(run(waiter.ctx, waiter.next))
        } catch (error) {
          waiter.reject(error)
        }
      }
    } finally {
      draining = false
    }
  }

  const enqueue = (ctx: Context<any>, next: Next<any>): Promise<Response> => {
    return new Promise<Response>((resolve, reject) => {
      const waiter: Waiter = { ctx, next, resolve, reject, done: false }
      queue.push(waiter)

      const signals: AbortSignal[] = []
      const reqSignal = ctx.req.signal
      if (reqSignal) signals.push(reqSignal)
      const stateSignal = (ctx.state as { signal?: AbortSignal } | undefined)?.signal
      if (stateSignal && stateSignal !== reqSignal) signals.push(stateSignal)
      if (signals.length > 0) {
        const onAbort = () => cancelWaiter(waiter)
        for (const signal of signals) {
          signal.addEventListener("abort", onAbort, { once: true })
        }
        waiter.cleanupAbort = () => {
          for (const signal of signals) signal.removeEventListener("abort", onAbort)
        }
      }
      if (queueTimeoutMs > 0) {
        const timer = setTimeout(() => timeoutWaiter(waiter), queueTimeoutMs)
        ;(timer as unknown as { unref?: () => void }).unref?.()
        waiter.timer = timer
      }
      if (signals.some((signal) => signal.aborted)) {
        cancelWaiter(waiter)
      }
    })
  }

  const enter = (ctx: Context<any>, next: Next<any>): Response | Promise<Response> => {
    if (active < maxConcurrent) {
      active++
      return run(ctx, next)
    }
    if (queue.length >= maxQueue) {
      shed++
      return overloadResponse()
    }
    return enqueue(ctx, next)
  }

  const middleware = markSingleNext((ctx, next) => {
    try {
      if (skip !== undefined) {
        const skipped = skip(ctx)
        if (skipped instanceof Promise) {
          return skipped.then((value) => (value ? next(ctx) : enter(ctx, next)))
        }
        if (skipped) return next(ctx)
      }
      return enter(ctx, next)
    } catch (error) {
      return Promise.reject(error)
    }
  })

  return {
    middleware,
    stats: () => ({ active, queued: queue.length, shed }),
  }
}

function isThenable(value: unknown): value is PromiseLike<Response> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  )
}
