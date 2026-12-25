import type { Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"

/**
 * Per-request idle timeout override via `server.timeout(req, seconds)`.
 * Use `0` to disable the idle timeout for streaming/SSE responses.
 */
export function idleTimeout(seconds: number): Middleware {
  if (
    typeof seconds !== "number" ||
    !Number.isFinite(seconds) ||
    seconds < 0 ||
    seconds > 2_147_483_647
  ) {
    throw new TypeError("idleTimeout seconds must be a finite number >= 0")
  }
  return markSingleNext((ctx, next) => {
    const server = ctx.server as
      | (Bun.Server<any> & { timeout?: (req: Request, seconds: number) => void })
      | undefined
    if (server !== undefined && typeof server.timeout === "function") {
      server.timeout(ctx.req, seconds)
    }
    return next(ctx)
  })
}
