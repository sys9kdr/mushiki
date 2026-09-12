import type { Middleware } from "../index.ts"

export type RateLimitBucket = { count: number; resetAt: number }

export type RateLimitStore = {
  incr: (key: string, windowMs: number) => Promise<RateLimitBucket>
}

export function memoryStore(maxKeys = 10_000): RateLimitStore {
  const buckets = new Map<string, RateLimitBucket>()
  let lastSweep = 0

  return {
    async incr(key, windowMs) {
      const now = Date.now()
      let bucket = buckets.get(key)
      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + windowMs }
        buckets.set(key, bucket)
      }
      bucket.count++
      // Amortized eviction: at most one O(n) sweep per second, only when over budget.
      // (Sweeping on every insert degrades to O(n^2) under key-flood.)
      if (buckets.size > maxKeys && now - lastSweep > 1000) {
        lastSweep = now
        for (const [k, b] of buckets) {
          if (b.resetAt <= now) buckets.delete(k)
        }
      }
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
    const now = Date.now()
    const bucket = await store.incr(key(ctx), windowMs)
    const remaining = Math.max(0, limit - bucket.count)
    const resetInSeconds = Math.max(0, Math.ceil((bucket.resetAt - now) / 1000))

    const applyHeaders = (res: Response) => {
      res.headers.set("x-ratelimit-limit", String(limit))
      res.headers.set("x-ratelimit-remaining", String(remaining))
      res.headers.set("x-ratelimit-reset", String(resetInSeconds))
      return res
    }

    if (bucket.count > limit) {
      const limited = applyHeaders(await onLimit())
      limited.headers.set("retry-after", String(resetInSeconds))
      return limited
    }

    const out = next(ctx)
    if (out instanceof Promise) return out.then(applyHeaders)
    return applyHeaders(out)
  }
}

function ipKey(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown"
}
