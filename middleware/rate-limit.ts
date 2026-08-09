import type { Middleware } from "../index.ts"

export type RateLimitBucket = { count: number; resetAt: number }

export type RateLimitStore = {
  incr: (key: string, windowMs: number) => Promise<RateLimitBucket>
}

export function memoryStore(): RateLimitStore {
  const buckets = new Map<string, RateLimitBucket>()

  return {
    async incr(key, windowMs) {
      const now = Date.now()
      let bucket = buckets.get(key)
      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + windowMs }
        buckets.set(key, bucket)
      }
      bucket.count++
      return bucket
    },
  }
}

export type RateLimitOptions = {
  windowMs?: number
  limit?: number
  key?: (ctx: { req: Request }) => string
  store?: RateLimitStore
  onLimit?: () => Response | Promise<Response>
}

export function rateLimit(options: RateLimitOptions = {}): Middleware {
  const {
    windowMs = 60_000,
    limit = 100,
    key = (ctx) => ipKey(ctx.req),
    store = memoryStore(),
    onLimit = () => new Response("Too Many Requests", { status: 429 }),
  } = options

  return async (ctx, next) => {
    const bucket = await store.incr(key(ctx), windowMs)
    const remaining = Math.max(0, limit - bucket.count)
    const resetInSeconds = Math.max(0, Math.ceil((bucket.resetAt - Date.now()) / 1000))

    const applyHeaders = (res: Response) => {
      res.headers.set("x-ratelimit-limit", String(limit))
      res.headers.set("x-ratelimit-remaining", String(remaining))
      res.headers.set("x-ratelimit-reset", String(resetInSeconds))
      return res
    }

    if (bucket.count > limit) {
      return applyHeaders(await onLimit())
    }

    return Promise.resolve(next(ctx)).then(applyHeaders)
  }
}

function ipKey(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown"
}
