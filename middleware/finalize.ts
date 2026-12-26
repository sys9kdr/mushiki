import type { Context, FinalizeHandler } from "./core.ts"
import { isThenable } from "./thenable.ts"

export function finalizeFailure(error: unknown): Response {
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
export function runFinalizers(
  handlers: readonly FinalizeHandler<any>[],
  ctx: Context<any>,
  response: Response,
): Response | Promise<Response> {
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
