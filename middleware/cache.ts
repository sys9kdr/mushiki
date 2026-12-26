import type { Context, Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"

/** A stored response variant. Treat entries as immutable values. */
export type CacheEntry = {
  status: number
  statusText: string
  /** Header name/value pairs (already snapshotted from the downstream response). */
  headers: [string, string][]
  /** Response body bytes. Never a live stream. */
  body: Uint8Array
  /** Absolute expiry, ms since epoch. */
  expiresAt: number
  /** Optional invalidation tags. */
  tags?: readonly string[]
  /** Response `Vary` request header values captured with this entry. */
  vary?: [string, string | null][]
}

/**
 * Pluggable response cache storage, same shape as the rate-limit and session
 * stores. Methods may be sync or async. Implementations should treat entries
 * as immutable values and return them without sharing mutable header objects.
 */
export type CacheStore = {
  get: (key: string) => CacheEntry | undefined | Promise<CacheEntry | undefined>
  set: (key: string, entry: CacheEntry) => void | Promise<void>
  delete: (key: string) => void | Promise<void>
  /** Optional tag invalidation; memoryCacheStore implements it. */
  deleteByTag?: (tag: string) => number | void | Promise<number | void>
  /** Optional full flush; memoryCacheStore implements it. */
  clear?: () => void | Promise<void>
}

export type MemoryCacheStoreOptions = {
  /** Maximum entries kept (LRU eviction past this). Default 1000. */
  maxEntries?: number
  /** Maximum total stored body bytes. Default 32 MiB. */
  maxBytes?: number
}

export type MemoryCacheStore = CacheStore & {
  deleteByTag: (tag: string) => number
  clear: () => void
}

type MemoryCacheStoreInternals = {
  subscribe: (listener: (key: string) => void) => void
}
const memoryStoreInternals = new WeakMap<CacheStore, MemoryCacheStoreInternals>()

export type CacheTagSource =
  | readonly string[]
  | ((ctx: Context<any>, response: Response) => readonly string[] | undefined)

export type CacheOptions = {
  /** How long a stored response stays fresh, in ms. Default 60000. */
  ttlMs?: number
  /** Default-store entry cap (ignored with a custom `store`). Default 1000. */
  maxEntries?: number
  /** Default-store body-byte cap (ignored with a custom `store`). Default 32 MiB. */
  maxBytes?: number
  /** Responses with bodies larger than this are passed through without caching. Default 1 MiB. */
  maxBodyBytes?: number
  /** Request headers whose values form part of the cache key (e.g. `accept-language`). */
  vary?: string | readonly string[]
  /** Custom cache key generator; defaults to `GET <request url>`. */
  keyGenerator?: (ctx: Context<any>) => string
  /** Return true to skip cache lookup and storage for this request. */
  bypass?: (ctx: Context<any>) => boolean | Promise<boolean>
  /** Custom store; defaults to `memoryCacheStore({ maxEntries, maxBytes })`. */
  store?: CacheStore
  /** Called when a response is served from the cache (including single-flight followers). */
  onHit?: (ctx: Context<any>, key: string) => void
  /** Called when the downstream handler is invoked because of a miss. */
  onMiss?: (ctx: Context<any>, key: string) => void
  /** Tags attached to stored entries, for `invalidateTag()`. */
  tags?: CacheTagSource
  /**
   * Cache requests carrying `Authorization` (and serve cached responses to
   * them). Default false. Cookie/session auth is invisible here — register
   * `cache()` after auth middleware, or use `bypass`/`private`/`no-store`.
   */
  cacheAuthenticated?: boolean
  /**
   * Cache requests carrying `Cookie` (and serve cached responses to them).
   * Default false, so cookie/session-authenticated traffic bypasses the cache.
   * Opt in only for cookie-bearing public traffic or with a user-aware
   * `keyGenerator`/`vary` partition; the default key does not include cookies.
   */
  cacheCookies?: boolean
}

export type CacheMiddleware = Middleware & {
  /** Delete a key (and any variants stored for it in this process). */
  invalidate: (key: string) => void | Promise<void>
  /** Delete entries carrying a tag. */
  invalidateTag: (tag: string) => void | Promise<void>
  /** Delete every cached entry (uses `store.clear` when available). */
  clear: () => void | Promise<void>
}

const DEFAULT_TTL_MS = 60_000
const DEFAULT_MAX_ENTRIES = 1000
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024
const EMPTY_BYTES = new Uint8Array(0)
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

export function memoryCacheStore(options: MemoryCacheStoreOptions = {}): MemoryCacheStore {
  if (options === null || typeof options !== "object") {
    throw new TypeError("memoryCacheStore options must be an object")
  }
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError("memoryCacheStore maxEntries must be a positive integer")
  }
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError("memoryCacheStore maxBytes must be a non-negative integer")
  }

  // Map insertion order is the LRU order: a hit re-inserts the key at the end.
  const entries = new Map<string, CacheEntry>()
  const listeners = new Set<(key: string) => void>()
  let totalBytes = 0
  let setsSinceSweep = 0

  const remove = (key: string): void => {
    const entry = entries.get(key)
    if (!entry) return
    entries.delete(key)
    totalBytes -= entry.body.byteLength
    for (const listener of listeners) listener(key)
  }

  const sweepExpired = (now: number): void => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) remove(key)
    }
  }

  const store: MemoryCacheStore = {
    get(key) {
      const entry = entries.get(key)
      if (!entry) return undefined
      if (entry.expiresAt <= Date.now()) {
        remove(key)
        return undefined
      }
      entries.delete(key)
      entries.set(key, entry)
      return entry
    },
    set(key, entry) {
      if (!entry || !(entry.body instanceof Uint8Array)) {
        throw new TypeError("cache entry body must be a Uint8Array")
      }
      const now = Date.now()
      if (entry.expiresAt <= now) return
      const bytes = entry.body.byteLength
      if (bytes > maxBytes) return
      if (entries.has(key)) remove(key)
      if (++setsSinceSweep >= 1024) {
        setsSinceSweep = 0
        sweepExpired(now)
      }
      if (entries.size >= maxEntries || totalBytes + bytes > maxBytes) {
        while (
          entries.size >= maxEntries ||
          totalBytes + bytes > maxBytes
        ) {
          const oldest = entries.keys().next().value as string | undefined
          if (oldest === undefined) break
          remove(oldest)
        }
      }
      entries.set(key, entry)
      totalBytes += bytes
    },
    delete(key) {
      remove(key)
    },
    deleteByTag(tag) {
      let removed = 0
      for (const [key, entry] of entries) {
        if (entry.tags?.includes(tag)) {
          remove(key)
          removed++
        }
      }
      return removed
    },
    clear() {
      entries.clear()
      totalBytes = 0
    },
  }
  memoryStoreInternals.set(store, {
    subscribe(listener) {
      listeners.add(listener)
    },
  })
  return store
}

/**
 * Response cache middleware (in-memory by default, pluggable store).
 *
 * Only `GET` and `HEAD` are cached, and only eligible `2xx` responses:
 * `204`/`205`/`206`, `Content-Range`, `Set-Cookie`, `Cache-Control:
 * no-store`/`private`, `Vary: *`, SSE, streaming, and bodies over
 * `maxBodyBytes` pass through untouched. Requests carrying `Authorization`
 * bypass the cache unless `cacheAuthenticated: true`; requests carrying
 * `Cookie` bypass unless `cacheCookies: true`. Requests with `Range`,
 * `If-Range`, `If-None-Match`, `If-Modified-Since`, `If-Match`, or
 * `If-Unmodified-Since` bypass lookup and storage so downstream validators
 * and range handlers still run.
 *
 * Bodies are buffered once from eligible small responses (never
 * `Response.clone()`/`body.tee()`) and every hit builds a fresh `Response`
 * from the stored bytes. GET populates the cache; a HEAD hit reuses a stored
 * GET entry (headers + `Content-Length`, no body) and a HEAD miss runs the
 * handler without storing. Concurrent identical misses share one handler
 * call (single-flight) for cacheable responses.
 *
 * Register `cache()` after authentication/authorization when protected
 * routes must not be served from a hit before auth runs; cookie-bearing
 * requests bypass by default, and opting in with `cacheCookies` requires
 * user-aware keys for protected responses.
 */
export function cache(options: CacheOptions = {}): CacheMiddleware {
  if (options === null || typeof options !== "object") {
    throw new TypeError("cache options must be an object")
  }
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError("cache ttlMs must be a finite number > 0")
  }
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError("cache maxEntries must be a positive integer")
  }
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError("cache maxBytes must be a non-negative integer")
  }
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  if (typeof maxBodyBytes !== "number" || !Number.isFinite(maxBodyBytes) || maxBodyBytes < 0) {
    throw new TypeError("cache maxBodyBytes must be a non-negative number")
  }
  const configuredVary = normalizeVary(options.vary)
  const configuredVarySet = new Set(configuredVary)
  const keyGenerator = options.keyGenerator ?? defaultKey
  if (typeof keyGenerator !== "function") {
    throw new TypeError("cache keyGenerator must be a function")
  }
  const bypass = options.bypass
  if (bypass !== undefined && typeof bypass !== "function") {
    throw new TypeError("cache bypass must be a function")
  }
  const onHit = options.onHit
  if (onHit !== undefined && typeof onHit !== "function") {
    throw new TypeError("cache onHit must be a function")
  }
  const onMiss = options.onMiss
  if (onMiss !== undefined && typeof onMiss !== "function") {
    throw new TypeError("cache onMiss must be a function")
  }
  const tagsOption = options.tags
  if (
    tagsOption !== undefined &&
    typeof tagsOption !== "function" &&
    !Array.isArray(tagsOption)
  ) {
    throw new TypeError("cache tags must be an array or function")
  }
  if (Array.isArray(tagsOption)) {
    for (const tag of tagsOption) {
      if (typeof tag !== "string") throw new TypeError("cache tags must contain strings")
    }
  }
  const cacheAuthenticated = options.cacheAuthenticated ?? false
  if (typeof cacheAuthenticated !== "boolean") {
    throw new TypeError("cache cacheAuthenticated must be a boolean")
  }
  const cacheCookies = options.cacheCookies ?? false
  if (typeof cacheCookies !== "boolean") {
    throw new TypeError("cache cacheCookies must be a boolean")
  }
  const store = options.store ?? memoryCacheStore({ maxEntries, maxBytes })
  if (
    !store ||
    typeof store.get !== "function" ||
    typeof store.set !== "function" ||
    typeof store.delete !== "function"
  ) {
    throw new TypeError("cache store must have get, set, and delete functions")
  }

  const hasStoreDeleteByTag = typeof store.deleteByTag === "function"
  const hasStoreClearMethod = typeof store.clear === "function"

  // In-flight misses keyed by the lookup key (GET/HEAD normalized).
  type FlightResult =
    | { kind: "entry"; entry: CacheEntry }
    | { kind: "miss" }
    | { kind: "error"; error: unknown }
  const flights = new Map<string, Promise<FlightResult>>()

  // Derived key bookkeeping, used for response-Vary variants and invalidation.
  // It is bounded by maxEntries and pruned on store eviction/expiry and misses.
  type TrackedKey = {
    rawKey: string
    lookupKey: string
    tags?: readonly string[]
  }
  const trackedKeys = new Map<string, TrackedKey>()
  const derivedByRaw = new Map<string, Set<string>>()
  const responseVaryIndex = new Map<string, Set<string>>()
  const tagKeys = new Map<string, Set<string>>()
  const metadataLimit = maxEntries

  const rememberKey = (
    rawKey: string,
    lookupKey: string,
    fullKey: string,
    entry: CacheEntry,
  ): void => {
    const previous = trackedKeys.get(fullKey)
    if (previous) {
      trackedKeys.delete(fullKey)
      if (previous.tags) {
        for (const tag of previous.tags) {
          const set = tagKeys.get(tag)
          if (!set) continue
          set.delete(fullKey)
          if (set.size === 0) tagKeys.delete(tag)
        }
      }
    }
    while (trackedKeys.size >= metadataLimit) {
      const oldest = trackedKeys.keys().next().value as string | undefined
      if (oldest === undefined) break
      forgetKey(oldest)
    }
    const tags = entry.tags && entry.tags.length > 0 ? [...entry.tags] : undefined
    trackedKeys.set(fullKey, { rawKey, lookupKey, tags })
    if (tags) {
      for (const tag of tags) {
        let set = tagKeys.get(tag)
        if (!set) tagKeys.set(tag, (set = new Set()))
        set.add(fullKey)
      }
    }
    if (fullKey !== rawKey) {
      let keys = derivedByRaw.get(rawKey)
      if (!keys) derivedByRaw.set(rawKey, (keys = new Set()))
      keys.add(fullKey)
    }
    if (lookupKey !== rawKey && lookupKey !== fullKey) {
      let keys = derivedByRaw.get(rawKey)
      if (!keys) derivedByRaw.set(rawKey, (keys = new Set()))
      keys.add(lookupKey)
    }
    if (fullKey !== lookupKey) {
      let keys = responseVaryIndex.get(lookupKey)
      if (!keys) responseVaryIndex.set(lookupKey, (keys = new Set()))
      keys.add(fullKey)
    }
  }

  const forgetKey = (key: string): void => {
    const record = trackedKeys.get(key)
    if (!record) return
    trackedKeys.delete(key)
    if (record.tags) {
      for (const tag of record.tags) {
        const set = tagKeys.get(tag)
        if (!set) continue
        set.delete(key)
        if (set.size === 0) tagKeys.delete(tag)
      }
    }
    if (record.rawKey !== key) {
      const keys = derivedByRaw.get(record.rawKey)
      if (keys) {
        keys.delete(key)
        if (keys.size === 0) derivedByRaw.delete(record.rawKey)
      }
    }
    if (record.lookupKey !== key) {
      const keys = responseVaryIndex.get(record.lookupKey)
      if (keys) {
        keys.delete(key)
        if (keys.size === 0) responseVaryIndex.delete(record.lookupKey)
      }
    }
  }

  memoryStoreInternals.get(store)?.subscribe(forgetKey)

  const deleteKeys = (keys: Iterable<string>): void | Promise<void> => {
    const pending: Promise<void>[] = []
    for (const key of keys) {
      forgetKey(key)
      const result = store.delete(key)
      if (result instanceof Promise) pending.push(result)
    }
    if (pending.length === 0) return undefined
    return Promise.all(pending).then(() => undefined)
  }

  const invalidate = (key: string): void | Promise<void> => {
    const keys = new Set<string>([key])
    const derived = derivedByRaw.get(key)
    if (derived) {
      for (const derivedKey of derived) keys.add(derivedKey)
      derivedByRaw.delete(key)
    }
    const variants = responseVaryIndex.get(key)
    if (variants) {
      for (const variant of variants) keys.add(variant)
      responseVaryIndex.delete(key)
    }
    return deleteKeys(keys)
  }

  const invalidateTag = (tag: string): void | Promise<void> => {
    const keys = tagKeys.get(tag)
    const snapshot = keys && keys.size > 0 ? [...keys] : undefined
    const purge = (): void => {
      if (!snapshot) return
      for (const key of snapshot) forgetKey(key)
    }
    if (hasStoreDeleteByTag) {
      const result = store.deleteByTag!(tag)
      if (result instanceof Promise) return result.then(() => { purge() })
      purge()
      return undefined
    }
    if (!snapshot) return undefined
    tagKeys.delete(tag)
    return deleteKeys(snapshot)
  }

  const clear = (): void | Promise<void> => {
    const keys = hasStoreClearMethod ? undefined : [...trackedKeys.keys()]
    trackedKeys.clear()
    derivedByRaw.clear()
    responseVaryIndex.clear()
    tagKeys.clear()
    if (hasStoreClearMethod) {
      const result = store.clear!()
      return result instanceof Promise ? result.then(() => undefined) : undefined
    }
    if (!keys || keys.length === 0) return undefined
    const pending: Promise<void>[] = []
    for (const key of keys) {
      const result = store.delete(key)
      if (result instanceof Promise) pending.push(result)
    }
    if (pending.length === 0) return undefined
    return Promise.all(pending).then(() => undefined)
  }

  const isUsable = (entry: CacheEntry | undefined, req: Request): boolean => {
    if (!entry) return false
    if (entry.expiresAt <= Date.now()) return false
    if (entry.vary) {
      for (const [name, expected] of entry.vary) {
        if (req.headers.get(name) !== expected) return false
      }
    }
    return true
  }

  const lookupVariants = (
    req: Request,
    lookupKey: string,
  ): CacheEntry | undefined | Promise<CacheEntry | undefined> => {
    const set = responseVaryIndex.get(lookupKey)
    if (!set || set.size === 0) return undefined
    const candidates = [...set]
    let index = 0
    const pruneCandidate = (candidate: string): void => {
      set.delete(candidate)
      if (set.size === 0) responseVaryIndex.delete(lookupKey)
      forgetKey(candidate)
    }
    const step = (): CacheEntry | undefined | Promise<CacheEntry | undefined> => {
      while (index < candidates.length) {
        const candidate = candidates[index++]!
        const result = store.get(candidate)
        if (result instanceof Promise) {
          return result.then((entry) => {
            if (isUsable(entry, req)) return entry!
            if (!entry || entry.expiresAt <= Date.now()) pruneCandidate(candidate)
            return step()
          })
        }
        if (isUsable(result, req)) return result!
        if (!result || result.expiresAt <= Date.now()) pruneCandidate(candidate)
      }
      if (set.size === 0) responseVaryIndex.delete(lookupKey)
      return undefined
    }
    return step()
  }

  const lookup = (
    req: Request,
    lookupKey: string,
  ): CacheEntry | undefined | Promise<CacheEntry | undefined> => {
    const result = store.get(lookupKey)
    const finish = (
      entry: CacheEntry | undefined,
    ): CacheEntry | undefined | Promise<CacheEntry | undefined> => {
      if (isUsable(entry, req)) return entry!
      if ((!entry || entry.expiresAt <= Date.now()) && trackedKeys.has(lookupKey)) {
        forgetKey(lookupKey)
      }
      return lookupVariants(req, lookupKey)
    }
    if (result instanceof Promise) return result.then(finish)
    return finish(result)
  }

  const buildResponse = (entry: CacheEntry, isHead: boolean): Response => {
    const headers = new Headers()
    for (const [name, value] of entry.headers) headers.append(name, value)
    if (isHead) {
      if (!headers.has("content-length")) {
        headers.set("content-length", String(entry.body.byteLength))
      }
      return new Response(null, {
        status: entry.status,
        statusText: entry.statusText,
        headers,
      })
    }
    return new Response(entry.body, {
      status: entry.status,
      statusText: entry.statusText,
      headers,
    })
  }

  const serveHit = (
    ctx: Context<any>,
    entry: CacheEntry,
    rawKey: string,
    isHead: boolean,
  ): Response => {
    onHit?.(ctx, rawKey)
    return buildResponse(entry, isHead)
  }

  const processLeader = (
    ctx: Context<any>,
    res: Response,
    rawKey: string,
    lookupKey: string,
    isHead: boolean,
    settle: (entry: CacheEntry | null) => void,
    fail: (error: unknown) => void,
  ): Response | Promise<Response> => {
    if (!(res instanceof Response)) {
      settle(null)
      return res
    }
    if (!isStorableResponse(res)) {
      settle(null)
      return res
    }
    const knownLength = parseContentLength(res.headers)
    if (knownLength !== undefined && knownLength > maxBodyBytes) {
      settle(null)
      return res
    }
    if (res.body === null) {
      return storeResponse(
        ctx,
        res,
        EMPTY_BYTES,
        rawKey,
        lookupKey,
        isHead,
        settle,
        fail,
      )
    }
    let collected: Collected | Promise<Collected>
    try {
      collected = collectBody(res, maxBodyBytes)
    } catch (error) {
      fail(error)
      throw error
    }
    if (collected instanceof Promise) {
      return collected.then(
        (result) =>
          finishCollected(
            ctx,
            res,
            result,
            rawKey,
            lookupKey,
            isHead,
            settle,
            fail,
          ),
        (error) => {
          fail(error)
          throw error
        },
      )
    }
    return finishCollected(
      ctx,
      res,
      collected,
      rawKey,
      lookupKey,
      isHead,
      settle,
      fail,
    )
  }

  const finishCollected = (
    ctx: Context<any>,
    res: Response,
    collected: Collected,
    rawKey: string,
    lookupKey: string,
    isHead: boolean,
    settle: (entry: CacheEntry | null) => void,
    fail: (error: unknown) => void,
  ): Response | Promise<Response> => {
    if (collected.kind === "stream") {
      settle(null)
      return new Response(collected.stream, {
        status: res.status,
        statusText: res.statusText,
        headers: new Headers(res.headers),
      })
    }
    return storeResponse(
      ctx,
      res,
      collected.bytes,
      rawKey,
      lookupKey,
      isHead,
      settle,
      fail,
    )
  }

  const storeResponse = (
    ctx: Context<any>,
    res: Response,
    bytes: Uint8Array,
    rawKey: string,
    lookupKey: string,
    isHead: boolean,
    settle: (entry: CacheEntry | null) => void,
    fail: (error: unknown) => void,
  ): Response | Promise<Response> => {
    let fullKey: string
    let varyRecord: [string, string | null][] | undefined
    let tags: readonly string[] | undefined
    let entry: CacheEntry
    try {
      const req = ctx.req
      // isStorableResponse already rejected `Vary: *`, so null cannot occur.
      const responseVary = parseVary(res.headers) ?? []
      const extraVary = responseVary.filter((name) => !configuredVarySet.has(name))
      fullKey = lookupKey
      if (extraVary.length > 0) {
        fullKey = lookupKey + "\0rv" + varySuffix(req, responseVary)
      }
      if (responseVary.length > 0) {
        varyRecord = responseVary.map((name) => [name, req.headers.get(name)])
      }
      if (typeof tagsOption === "function") {
        const computed = tagsOption(ctx, res)
        if (computed !== undefined) {
          if (!Array.isArray(computed)) {
            throw new TypeError("cache tags function must return an array or undefined")
          }
          for (const tag of computed) {
            if (typeof tag !== "string") {
              throw new TypeError("cache tags must contain strings")
            }
          }
          tags = [...computed]
        }
      } else if (tagsOption !== undefined) {
        tags = [...tagsOption]
      }
      entry = {
        status: res.status,
        statusText: res.statusText,
        headers: snapshotHeaders(res.headers),
        body: bytes,
        expiresAt: Date.now() + ttlMs,
        tags,
        vary: varyRecord,
      }
    } catch (error) {
      fail(error)
      throw error
    }

    let setResult: void | Promise<void>
    try {
      setResult = store.set(fullKey, entry)
    } catch (error) {
      fail(error)
      throw error
    }
    const finish = (): Response => {
      rememberKey(rawKey, lookupKey, fullKey, entry)
      settle(entry)
      return buildResponse(entry, isHead)
    }
    if (setResult instanceof Promise) {
      return setResult.then(
        finish,
        (error) => {
          fail(error)
          throw error
        },
      )
    }
    return finish()
  }

  const handleMiss = (
    ctx: Context<any>,
    next: () => Response | Promise<Response>,
    rawKey: string,
    lookupKey: string,
    isHead: boolean,
  ): Response | Promise<Response> => {
    const existing = flights.get(lookupKey)
    if (existing) {
      const req = ctx.req
      return existing.then((result) => {
        if (result.kind === "error") throw result.error
        if (result.kind === "entry" && isUsable(result.entry, req)) {
          return serveHit(ctx, result.entry, rawKey, isHead)
        }
        return next()
      })
    }

    onMiss?.(ctx, rawKey)
    let settleFlight!: (entry: CacheEntry | null) => void
    let rejectFlight!: (error: unknown) => void
    const flight = new Promise<FlightResult>((resolve) => {
      settleFlight = (entry) => resolve(entry ? { kind: "entry", entry } : { kind: "miss" })
      rejectFlight = (error) => resolve({ kind: "error", error })
    })
    flights.set(lookupKey, flight)
    let settled = false
    const settle = (entry: CacheEntry | null): void => {
      if (settled) return
      settled = true
      flights.delete(lookupKey)
      settleFlight(entry)
    }
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      flights.delete(lookupKey)
      rejectFlight(error)
    }

    let out: Response | Promise<Response>
    try {
      out = next()
    } catch (error) {
      fail(error)
      throw error
    }
    if (out instanceof Promise) {
      return out.then(
        (res) =>
          processLeader(ctx, res, rawKey, lookupKey, isHead, settle, fail),
        (error) => {
          fail(error)
          throw error
        },
      )
    }
    return processLeader(ctx, out, rawKey, lookupKey, isHead, settle, fail)
  }

  const continueRequest = (
    ctx: Context<any>,
    next: () => Response | Promise<Response>,
    isHead: boolean,
  ): Response | Promise<Response> => {
    const req = ctx.req
    if (!cacheAuthenticated && req.headers.has("authorization")) return next()
    if (!cacheCookies && req.headers.has("cookie")) return next()
    if (
      req.headers.has("range") ||
      req.headers.has("if-range") ||
      req.headers.has("if-none-match") ||
      req.headers.has("if-modified-since") ||
      req.headers.has("if-match") ||
      req.headers.has("if-unmodified-since")
    ) {
      return next()
    }
    const requestCacheControl = req.headers.get("cache-control")
    if (
      requestCacheControl !== null &&
      (hasCacheDirective(requestCacheControl, "no-store") ||
        hasCacheDirective(requestCacheControl, "no-cache"))
    ) {
      return next()
    }
    const rawKey = keyGenerator(ctx)
    if (typeof rawKey !== "string") {
      throw new TypeError("cache keyGenerator must return a string")
    }
    const lookupKey =
      configuredVary.length === 0
        ? rawKey
        : rawKey + "\0v" + varySuffix(req, configuredVary)

    const found = lookup(req, lookupKey)
    if (found instanceof Promise) {
      return found.then((entry) => {
        if (entry) return serveHit(ctx, entry, rawKey, isHead)
        if (isHead) return next()
        return handleMiss(ctx, next, rawKey, lookupKey, isHead)
      })
    }
    if (found) return serveHit(ctx, found, rawKey, isHead)
    if (isHead) return next()
    return handleMiss(ctx, next, rawKey, lookupKey, isHead)
  }

  const middleware = markSingleNext((ctx, next) => {
    const method = ctx.req.method
    if (method !== "GET" && method !== "HEAD") return next(ctx)
    const isHead = method === "HEAD"
    if (bypass !== undefined) {
      const skipped = bypass(ctx)
      if (skipped instanceof Promise) {
        return skipped.then((value) =>
          value
            ? next(ctx)
            : continueRequest(ctx, () => next(ctx), isHead),
        )
      }
      if (skipped) return next(ctx)
    }
    return continueRequest(ctx, () => next(ctx), isHead)
  }) as CacheMiddleware

  middleware.invalidate = invalidate
  middleware.invalidateTag = invalidateTag
  middleware.clear = clear
  return middleware
}

function defaultKey(ctx: Context<any>): string {
  return "GET " + ctx.req.url
}

function normalizeVary(input: string | readonly string[] | undefined): string[] {
  if (input === undefined) return []
  const list = typeof input === "string" ? [input] : input
  if (!Array.isArray(list)) {
    throw new TypeError("cache vary must be a string or array of header names")
  }
  const names: string[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    if (typeof raw !== "string") {
      throw new TypeError("cache vary must contain header name strings")
    }
    const name = raw.trim().toLowerCase()
    if (!HEADER_NAME.test(name)) {
      throw new TypeError(`cache vary contains an invalid header name: ${JSON.stringify(raw)}`)
    }
    if (seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

function varySuffix(req: Request, names: readonly string[]): string {
  let suffix = ""
  for (const name of names) {
    const value = req.headers.get(name)
    suffix += "\0" + name + "=" + (value === null ? "\u0001" : value)
  }
  return suffix
}

function parseVary(headers: Headers): string[] | null {
  const raw = headers.get("vary")
  if (raw === null) return []
  const names: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(",")) {
    const name = part.trim().toLowerCase()
    if (name === "") continue
    if (name === "*") return null
    if (seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

function hasCacheDirective(header: string, directive: string): boolean {
  for (const part of header.split(",")) {
    const eq = part.indexOf("=")
    const token = (eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase()
    if (token === directive) return true
  }
  return false
}

function isStorableResponse(res: Response): boolean {
  const status = res.status
  if (status < 200 || status > 299) return false
  if (status === 204 || status === 205 || status === 206) return false
  const headers = res.headers
  if (headers.has("content-range")) return false
  if (headers.has("set-cookie")) return false
  const cacheControl = headers.get("cache-control")
  if (
    cacheControl !== null &&
    (hasCacheDirective(cacheControl, "no-store") ||
      hasCacheDirective(cacheControl, "private"))
  ) {
    return false
  }
  if (isStreamingResponse(headers)) return false
  if (headers.has("transfer-encoding")) return false
  if (parseVary(headers) === null) return false
  return true
}

function isStreamingResponse(headers: Headers): boolean {
  const contentType = headers.get("content-type")
  if (contentType === null) return false
  const semi = contentType.indexOf(";")
  const essence = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase()
  return essence === "text/event-stream"
}

function parseContentLength(headers: Headers): number | undefined {
  const raw = headers.get("content-length")
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : undefined
}

function snapshotHeaders(headers: Headers): [string, string][] {
  const entries: [string, string][] = []
  headers.forEach((value, name) => {
    entries.push([name, value])
  })
  return entries
}

type Collected =
  | { kind: "complete"; bytes: Uint8Array }
  | { kind: "stream"; stream: ReadableStream<Uint8Array> }

type BodyRead = { done: boolean; value?: Uint8Array }

type BodyReader = {
  read(): Promise<BodyRead>
  releaseLock(): void
  cancel(reason?: unknown): Promise<void>
}

function collectBody(res: Response, maxSize: number): Collected | Promise<Collected> {
  const reader = res.body!.getReader() as unknown as BodyReader
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    let promise: Promise<BodyRead>
    try {
      promise = reader.read()
    } catch (error) {
      releaseReader(reader)
      throw error
    }
    let peeked: BodyRead | Promise<BodyRead>
    try {
      peeked = Bun.peek(promise) as BodyRead | Promise<BodyRead>
    } catch (error) {
      releaseReader(reader)
      throw error
    }
    if (peeked instanceof Promise) {
      if (chunks.length === 0) {
        // No body bytes are immediately available: treat it as streaming and
        // pass through without waiting or buffering it.
        const pending = peeked.then(
          (value) => ({ ok: true as const, value }),
          (error) => ({ ok: false as const, error }),
        )
        return { kind: "stream", stream: resumeStream(chunks, reader, pending) }
      }
      return drainBody(reader, chunks, total, peeked, maxSize)
    }
    if (peeked.done) {
      releaseReader(reader)
      return { kind: "complete", bytes: concatChunks(chunks, total) }
    }
    const chunk = peeked.value
    if (chunk !== undefined) {
      chunks.push(chunk)
      total += chunk.byteLength
      if (total > maxSize) {
        return { kind: "stream", stream: resumeStream(chunks, reader) }
      }
    }
  }
}

async function drainBody(
  reader: BodyReader,
  chunks: Uint8Array[],
  total: number,
  first: Promise<BodyRead>,
  maxSize: number,
): Promise<Collected> {
  try {
    let current = await first
    while (true) {
      if (current.done) {
        releaseReader(reader)
        return { kind: "complete", bytes: concatChunks(chunks, total) }
      }
      const chunk = current.value
      if (chunk !== undefined) {
        chunks.push(chunk)
        total += chunk.byteLength
        if (total > maxSize) {
          return { kind: "stream", stream: resumeStream(chunks, reader) }
        }
      }
      current = await reader.read()
    }
  } catch (error) {
    releaseReader(reader)
    throw error
  }
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0) return EMPTY_BYTES
  if (chunks.length === 1) return chunks[0]!
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

type PendingRead = Promise<
  { ok: true; value: BodyRead } | { ok: false; error: unknown }
>

function resumeStream(
  prefix: Uint8Array[],
  reader: BodyReader,
  pending?: PendingRead,
): ReadableStream<Uint8Array> {
  let index = 0
  let first = pending
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < prefix.length) {
        controller.enqueue(prefix[index++]!)
        return
      }
      try {
        let result: BodyRead
        if (first !== undefined) {
          const handled = await first
          first = undefined
          if (!handled.ok) {
            releaseReader(reader)
            controller.error(handled.error)
            return
          }
          result = handled.value
        } else {
          result = await reader.read()
        }
        if (result.done) {
          releaseReader(reader)
          controller.close()
          return
        }
        if (result.value !== undefined) controller.enqueue(result.value)
      } catch (error) {
        releaseReader(reader)
        controller.error(error)
      }
    },
    cancel(reason) {
      try {
        return reader.cancel(reason).finally(() => releaseReader(reader))
      } catch {
        releaseReader(reader)
        return undefined
      }
    },
  })
}

function releaseReader(reader: BodyReader): void {
  try {
    reader.releaseLock()
  } catch {
    // Already released or errored.
  }
}
