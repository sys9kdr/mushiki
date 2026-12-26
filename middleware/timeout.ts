import type { Context, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"

export type TimeoutState = { signal?: AbortSignal }

type TimeoutContext = Omit<Context<TimeoutState>, "signal"> & { signal?: AbortSignal }
type TimeoutMiddleware = Middleware<TimeoutState> &
  ((ctx: TimeoutContext, next: Next<TimeoutState>) => Response | Promise<Response>)

export function timeout(
  ms: number,
  onTimeout: () => Response = () => errorResponse(408, "Request Timeout"),
): TimeoutMiddleware {
  // setTimeout silently clamps NaN/negative to ~0 and values over 2^31-1
  // (including Infinity) to 1ms, which would 408 nearly every request.
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > 2_147_483_647) {
    throw new TypeError("timeout ms must be a finite number between 0 and 2147483647")
  }
  if (typeof onTimeout !== "function") {
    throw new TypeError("timeout onTimeout must be a function")
  }

  return markSingleNext((ctx, next) => {
    const controller = new AbortController()
    // Compose with the core request signal (client disconnect + shutdown),
    // any earlier middleware's signal, and req.signal for plain contexts in
    // unit tests. ctx.signal already includes req.signal, so avoid adding
    // the same source twice.
    const requestCtx = ctx as Context<TimeoutState>
    const sources: AbortSignal[] = [controller.signal]
    const requestSignal = requestCtx.signal
    if (requestSignal) {
      sources.push(requestSignal)
    } else if (ctx.req.signal) {
      sources.push(ctx.req.signal)
    }
    if (ctx.state.signal && ctx.state.signal !== requestSignal) {
      sources.push(ctx.state.signal)
    }
    const signal = sources.length > 1 ? AbortSignal.any(sources) : controller.signal
    // Keep state.signal for backwards compatibility; narrow ctx.signal for
    // downstream middleware/handlers without triggering the lazy clientIp
    // getter or copying the prototype's accessor surface.
    ctx.state.signal = signal
    const narrowed = Object.assign(
      Object.create(Object.getPrototypeOf(requestCtx)),
      requestCtx,
    ) as Context<TimeoutState>
    narrowed.signal = signal

    let out: Response | Promise<Response>
    try {
      out = next(narrowed)
    } catch (error) {
      return Promise.reject(error)
    }
    return out instanceof Promise ? raceTimeout(out, ms, onTimeout, controller) : out
  }) as TimeoutMiddleware
}

async function raceTimeout(
  out: PromiseLike<Response>,
  ms: number,
  onTimeout: () => Response,
  controller: AbortController,
): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<Response>((resolve, reject) => {
    timer = setTimeout(() => {
      let response: Response
      try {
        response = onTimeout()
        if (!(response instanceof Response)) {
          throw new TypeError("timeout onTimeout must return a Response")
        }
      } catch (error) {
        controller.abort(timeoutReason())
        reject(error)
        return
      }
      // Resolve before aborting: a handler that rejects synchronously
      // from its abort listener would otherwise settle the race first
      // and turn the 408 into a 500.
      resolve(response)
      controller.abort(timeoutReason())
    }, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })

  try {
    return await Promise.race([out, timedOut])
  } finally {
    clearTimeout(timer)
  }
}

function timeoutReason(): unknown {
  return typeof DOMException === "function"
    ? new DOMException("The operation timed out", "TimeoutError")
    : undefined
}
