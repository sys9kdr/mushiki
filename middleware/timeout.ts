import type { Middleware } from "../index.ts"

export type TimeoutState = { signal?: AbortSignal }

export function timeout(
  ms: number,
  onTimeout: () => Response = () => new Response("Request Timeout", { status: 408 }),
): Middleware<TimeoutState> {
  // setTimeout silently clamps NaN/negative to ~0 and values over 2^31-1
  // (including Infinity) to 1ms, which would 408 nearly every request.
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > 2_147_483_647) {
    throw new TypeError("timeout ms must be a finite number between 0 and 2147483647")
  }
  if (typeof onTimeout !== "function") {
    throw new TypeError("timeout onTimeout must be a function")
  }

  return (ctx, next) => {
    const controller = new AbortController()
    // Compose with any signal an earlier middleware set and with the
    // client-disconnect signal, instead of overwriting them: aborting
    // either must reach the handler.
    const sources: AbortSignal[] = [controller.signal]
    if (ctx.state.signal) sources.push(ctx.state.signal)
    if (ctx.req.signal) sources.push(ctx.req.signal)
    ctx.state.signal = sources.length > 1 ? AbortSignal.any(sources) : controller.signal

    let out: Response | Promise<Response>
    try {
      out = next(ctx)
    } catch (error) {
      return Promise.reject(error)
    }
    if (!(out instanceof Promise) && !isThenable(out)) return out
    return raceTimeout(out, ms, onTimeout, controller)
  }
}

function isThenable(value: unknown): value is PromiseLike<Response> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

async function raceTimeout(
  out: Response | PromiseLike<Response>,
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
