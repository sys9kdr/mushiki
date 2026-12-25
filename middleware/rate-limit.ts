import type { Context, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"

export type RateLimitBucket = { count: number; resetAt: number }

export type RateLimitStore = {
  incr: (key: string, windowMs: number) => RateLimitBucket | Promise<RateLimitBucket>
}

export type MemoryStoreOptions = {
  /** Maximum buckets kept; oldest-expiring are evicted past this. Default 10000. */
  maxEntries?: number
}

export function memoryStore(options: MemoryStoreOptions = {}): RateLimitStore {
  if (options === null || typeof options !== "object") {
    throw new TypeError("memoryStore options must be an object")
  }
  const maxEntries = options.maxEntries ?? 10_000
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError("memoryStore maxEntries must be a positive integer")
  }

  const buckets = new Map<string, RateLimitBucket>()
  let callsSinceSweep = 0

  const sweepExpired = (now: number) => {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key)
    }
  }

  return {
    incr(key, windowMs) {
      const now = Date.now()
      // Bound memory: expired buckets for keys that never return would
      // otherwise accumulate forever (keys are client-influenced).
      if (++callsSinceSweep >= 1024) {
        callsSinceSweep = 0
        sweepExpired(now)
      }

      let bucket = buckets.get(key)
      if (!bucket || bucket.resetAt <= now) {
        if (!bucket && buckets.size >= maxEntries) {
          sweepExpired(now)
          if (buckets.size >= maxEntries) {
            // Evict a batch of the soonest-expiring buckets so the sort
            // is amortized instead of paid on every request at the cap.
            const evictCount = Math.max(1, Math.floor(maxEntries / 10))
            const oldest = [...buckets.entries()]
              .sort((a, b) => a[1].resetAt - b[1].resetAt)
              .slice(0, evictCount)
            for (const [oldKey] of oldest) buckets.delete(oldKey)
          }
        }
        bucket = { count: 0, resetAt: now + windowMs }
        buckets.set(key, bucket)
      }
      bucket.count++
      // Snapshot: callers must not observe (or mutate) later increments.
      return { count: bucket.count, resetAt: bucket.resetAt }
    },
  }
}

export type RateLimitInfo = {
  limit: number
  remaining: number
  resetAt: number
  resetInSeconds: number
}

export type RateLimitOptions = {
  windowMs?: number
  limit?: number
  key?: (ctx: { req: Request; clientIp?: string }) => string
  store?: RateLimitStore
  onLimit?: (
    ctx: { req: Request; clientIp?: string },
    info: RateLimitInfo,
  ) => Response | Promise<Response>
  /**
   * Legacy: trust the first X-Forwarded-For entry as the client key.
   * Default false — the default key is `ctx.clientIp` (the socket IP, or
   * whatever `clientIp({ trustProxy })` resolved upstream), so direct
   * clients cannot spoof XFF to rotate buckets or exhaust a victim's.
   * Prefer `clientIp({ trustProxy: n })` behind proxies; only set this
   * when a proxy overwrites XFF and you want the old behavior exactly.
   */
  trustForwardedFor?: boolean
  /** Namespace prefix for store keys, to share one store between limiters. */
  prefix?: string
  /** Return true to bypass limiting entirely (e.g. health checks). */
  skip?: (ctx: { req: Request; clientIp?: string }) => boolean | Promise<boolean>
}

export function rateLimit(options: RateLimitOptions = {}): Middleware {
  if (options === null || typeof options !== "object") {
    throw new TypeError("rateLimit options must be an object")
  }
  const {
    windowMs = 60_000,
    limit = 100,
    trustForwardedFor = false,
    prefix = "",
    skip,
    store = memoryStore(),
    onLimit = () => errorResponse(429, "Too Many Requests"),
  } = options
  const key =
    options.key ??
    ((ctx: { req: Request; clientIp?: string }) =>
      trustForwardedFor ? ipKey(ctx.req) : (ctx.clientIp ?? "unknown"))

  // Fail fast: windowMs 0/negative silently disables limiting, NaN makes
  // buckets never reset, limit NaN disables limiting with NaN headers.
  if (typeof windowMs !== "number" || !Number.isFinite(windowMs) || windowMs <= 0) {
    throw new TypeError("rateLimit windowMs must be a finite number > 0")
  }
  if (!Number.isInteger(limit) || limit < 0) {
    throw new TypeError("rateLimit limit must be an integer >= 0")
  }
  if (typeof key !== "function") throw new TypeError("rateLimit key must be a function")
  if (typeof onLimit !== "function") throw new TypeError("rateLimit onLimit must be a function")
  if (skip !== undefined && typeof skip !== "function") {
    throw new TypeError("rateLimit skip must be a function")
  }
  if (typeof trustForwardedFor !== "boolean") {
    throw new TypeError("rateLimit trustForwardedFor must be a boolean")
  }
  if (typeof prefix !== "string") throw new TypeError("rateLimit prefix must be a string")
  if (!store || typeof store.incr !== "function") {
    throw new TypeError("rateLimit store must have an incr function")
  }

  const limitString = String(limit)

  const applyHeaders = (
    res: Response,
    limited: boolean,
    remaining: number,
    resetInSeconds: number,
  ): Response => {
    if (!(res instanceof Response)) {
      throw new TypeError("rateLimit downstream/onLimit must return a Response")
    }
    if (res.status < 200 || res.status > 599) {
      const headers = res.headers
      headers.set("x-ratelimit-limit", limitString)
      headers.set("x-ratelimit-remaining", String(remaining))
      headers.set("x-ratelimit-reset", String(resetInSeconds))
      if (limited && !headers.has("retry-after")) {
        headers.set("retry-after", String(resetInSeconds))
      }
      return res
    }
    // Passing `res` as init copies headers once; mutating the clone leaves
    // the downstream Response object untouched.
    const out = new Response(res.body, res)
    const headers = out.headers
    headers.set("x-ratelimit-limit", limitString)
    headers.set("x-ratelimit-remaining", String(remaining))
    headers.set("x-ratelimit-reset", String(resetInSeconds))
    if (limited && !headers.has("retry-after")) {
      headers.set("retry-after", String(resetInSeconds))
    }
    return out
  }

  const handleBucket = (
    ctx: Context,
    next: Next,
    bucket: RateLimitBucket,
  ): Response | Promise<Response> => {
    if (
      !bucket ||
      !Number.isFinite(bucket.count) ||
      !Number.isFinite(bucket.resetAt)
    ) {
      throw new TypeError("rateLimit store.incr must return { count, resetAt } finite numbers")
    }
    const { count, resetAt } = bucket
    const remaining = Math.max(0, limit - count)
    const resetInSeconds = Math.max(0, Math.ceil((resetAt - Date.now()) / 1000))

    if (count > limit) {
      const info: RateLimitInfo = { limit, remaining, resetAt, resetInSeconds }
      const out = onLimit(ctx, info)
      if (out instanceof Promise) {
        return out.then((res) =>
          applyHeaders(res, true, remaining, resetInSeconds),
        )
      }
      return applyHeaders(out, true, remaining, resetInSeconds)
    }

    const out = next(ctx)
    if (out instanceof Promise) {
      return out.then((res) => applyHeaders(res, false, remaining, resetInSeconds))
    }
    return applyHeaders(out, false, remaining, resetInSeconds)
  }

  const continueRequest = (
    ctx: Context,
    next: Next,
  ): Response | Promise<Response> => {
    const rawKey = key(ctx)
    if (typeof rawKey !== "string") {
      throw new TypeError("rateLimit key must return a string")
    }
    const result = store.incr(storeKey(prefix, rawKey), windowMs)
    if (result instanceof Promise) {
      return result.then((bucket) => handleBucket(ctx, next, bucket))
    }
    return handleBucket(ctx, next, result)
  }

  return markSingleNext((ctx, next) => {
    try {
      if (skip !== undefined) {
        const skipped = skip(ctx)
        if (skipped instanceof Promise) {
          return skipped.then((shouldSkip) =>
            shouldSkip ? next(ctx) : continueRequest(ctx, next),
          )
        }
        if (skipped) return next(ctx)
      }
      return continueRequest(ctx, next)
    } catch (error) {
      // The original async middleware turned synchronous throws into
      // rejections; keep that contract for callers using `.rejects`.
      return Promise.reject(error)
    }
  })
}

function ipKey(req: Request): string {
  const first = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
  return first ? first : "unknown"
}

function storeKey(prefix: string, key: string): string {
  const full = prefix + key
  if (full.length <= 256) return full
  // Bound key size in the store (keys can be client-controlled) without
  // collapsing distinct long keys onto one bucket by truncation.
  let hash = 0xcbf29ce484222325n
  for (let i = 0; i < full.length; i++) {
    hash ^= BigInt(full.charCodeAt(i))
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return `h:${hash.toString(16)}:${full.length}`
}


