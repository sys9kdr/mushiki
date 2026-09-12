import type { Middleware } from "../index.ts"

export type TimeoutState = { signal?: AbortSignal }

export function timeout(
  ms: number,
  onTimeout: () => Response = () => new Response("Request Timeout", { status: 408 }),
): Middleware<TimeoutState> {
  return async (ctx, next) => {
    const controller = new AbortController()
    ctx.state.signal = controller.signal

    let timer: ReturnType<typeof setTimeout>
    const timedOut = new Promise<Response>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(onTimeout())
      }, ms)
      ;(timer as unknown as { unref?: () => void }).unref?.()
    })

    try {
      return await Promise.race([next(ctx), timedOut])
    } finally {
      clearTimeout(timer!)
    }
  }
}
