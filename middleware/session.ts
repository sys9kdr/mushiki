import type { Context, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { getCookie, prepareCookie, type CookieWriter } from "./cookie.ts"

export type SessionData = Record<string, unknown>

export type SessionRecord = {
  data: SessionData
  /** Absolute expiry, ms since epoch. Enforced by the middleware and stores. */
  expiresAt: number
}

/**
 * Server-side session storage, same pluggable shape as the rate-limit
 * store. Methods may be sync or async. Implementations should treat
 * records as values (clone on read/write) so callers cannot mutate stored
 * state by reference.
 */
export type SessionStore = {
  get: (id: string) => SessionRecord | undefined | Promise<SessionRecord | undefined>
  set: (id: string, record: SessionRecord) => void | Promise<void>
  destroy: (id: string) => void | Promise<void>
}

export type MemorySessionStoreOptions = {
  /** Maximum sessions kept; soonest-expiring are evicted past this. Default 10000. */
  maxEntries?: number
}

// Internal capability for the default store: session() may read the stored
// record without cloning (it clones the handler copy itself and compares
// against the untouched stored record) and may hand its handler copy to set()
// because set() clones synchronously before retaining it. Public get()/set()
// still clone, so direct store users keep value semantics.
type MemorySessionStoreInternals = {
  peek: (id: string) => SessionRecord | undefined
}
const memoryStoreInternals = new WeakMap<SessionStore, MemorySessionStoreInternals>()

export function memorySessionStore(options: MemorySessionStoreOptions = {}): SessionStore {
  if (options === null || typeof options !== "object") {
    throw new TypeError("memorySessionStore options must be an object")
  }
  const maxEntries = options.maxEntries ?? 10_000
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError("memorySessionStore maxEntries must be a positive integer")
  }

  const records = new Map<string, SessionRecord>()
  let setsSinceSweep = 0

  const sweepExpired = (now: number) => {
    for (const [id, record] of records) {
      if (record.expiresAt <= now) records.delete(id)
    }
  }

  const peek = (id: string): SessionRecord | undefined => {
    const record = records.get(id)
    if (!record) return undefined
    if (record.expiresAt <= Date.now()) {
      records.delete(id)
      return undefined
    }
    return record
  }

  const store: SessionStore = {
    get(id) {
      const record = peek(id)
      if (!record) return undefined
      return { data: structuredClone(record.data), expiresAt: record.expiresAt }
    },
    set(id, record) {
      // Clone before mutating the map so a non-cloneable value cannot trigger
      // sweep/eviction side effects before failing.
      const data = cloneSessionData(record.data)
      const now = Date.now()
      // Bound memory: abandoned sessions (ids are server-generated, but a
      // client can mint fresh ones at will) must not accumulate forever.
      if (++setsSinceSweep >= 1024) {
        setsSinceSweep = 0
        sweepExpired(now)
      }
      if (!records.has(id) && records.size >= maxEntries) {
        sweepExpired(now)
        if (records.size >= maxEntries) {
          const evictCount = Math.max(1, Math.floor(maxEntries / 10))
          const oldest = [...records.entries()]
            .sort((a, b) => a[1].expiresAt - b[1].expiresAt)
            .slice(0, evictCount)
          for (const [oldId] of oldest) records.delete(oldId)
        }
      }
      records.set(id, { data, expiresAt: record.expiresAt })
    },
    destroy(id) {
      records.delete(id)
    },
  }
  memoryStoreInternals.set(store, { peek })
  return store
}

export type Session<Data extends SessionData = SessionData> = {
  /** Current session id. Changes after `regenerate()`. */
  readonly id: string
  /** True when this request created the session (no valid cookie/store hit). */
  readonly isNew: boolean
  /**
   * Mutable session data, persisted after the handler returns if it
   * changed. Must stay structured-cloneable (plain JSON-like values).
   */
  data: Data
  /**
   * Issue a fresh id, keeping the data and destroying the old id in the
   * store. Call after login / privilege change to defeat session fixation.
   */
  regenerate: () => Promise<void>
  /** Destroy the session in the store and expire the cookie. */
  destroy: () => Promise<void>
}

export type SessionState<Data extends SessionData = SessionData> = {
  session?: Session<Data>
}

export type SessionOptions<Data extends SessionData = SessionData> = {
  /**
   * Signing secret(s), at least 32 bytes each. Required — there is no safe
   * default. Pass an array to rotate: cookies are signed with the first
   * secret and verified against any; a cookie verified under an old secret
   * is re-issued under the new one. Generate with e.g.
   * `crypto.getRandomValues(new Uint8Array(32))` base64-encoded, and load
   * from the environment, never commit it.
   */
  secret: string | string[]
  /** Cookie name. Default `"sid"`. */
  name?: string
  /** Default: `memorySessionStore()` (single instance only). */
  store?: SessionStore
  /**
   * Session lifetime in seconds, also the cookie Max-Age. Default 7 days.
   * With `rolling: false` (default) this is an absolute expiry from
   * creation; data writes do not extend it.
   */
  maxAge?: number
  /** Extend expiry (and re-issue the cookie) on every request. Default false. */
  rolling?: boolean
  /**
   * Store and set a cookie for brand-new sessions even when the handler
   * wrote no data. Default false, so anonymous traffic that never touches
   * the session mints no sessions (and cannot exhaust the store).
   */
  saveUninitialized?: boolean
  cookie?: {
    /** Default true. Browsers accept Secure cookies on http://localhost. */
    secure?: boolean
    /** Default true. */
    httpOnly?: boolean
    /** Default `"lax"`. */
    sameSite?: "strict" | "lax" | "none"
    /** Default `"/"`. */
    path?: string
    domain?: string
  }
}

const ID_BYTES = 32
const ID_PATTERN = /^[A-Za-z0-9_-]{43}$/
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const UTF8 = new TextEncoder()
const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
const BASE64URL_DECODE = new Uint8Array(256).fill(255)
for (let i = 0; i < BASE64URL_ALPHABET.length; i++) {
  BASE64URL_DECODE[BASE64URL_ALPHABET.charCodeAt(i)] = i
}

/**
 * Cookie session middleware: the cookie carries only a signed opaque id
 * (`id.base64url(HMAC-SHA256(secret, id))`), data lives in the store. A
 * missing, tampered, expired, or unknown id silently starts a
 * fresh anonymous session — never an error, and never adopts a
 * client-chosen id (fixation).
 *
 * `ctx.state.session.data` is persisted after the handler returns, only
 * when it changed (or per `rolling`/`saveUninitialized`). If the chain
 * throws, nothing is saved and no cookie is set, matching how other
 * post-processing middleware behave here. Concurrent requests on one
 * session are last-write-wins.
 *
 * Pair with `csrf()` for cookie-authenticated state-changing routes, and
 * call `session.regenerate()` after login.
 */
export function session<Data extends SessionData = SessionData>(
  options: SessionOptions<Data>,
): Middleware<SessionState<Data>> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("session options must be an object")
  }
  const secrets = Array.isArray(options.secret) ? options.secret : [options.secret]
  if (secrets.length === 0) {
    throw new TypeError("session secret is required (at least 32 bytes, from the environment)")
  }
  for (const secret of secrets) assertSecret(secret)

  const name = options.name ?? "sid"
  if (typeof name !== "string" || !COOKIE_NAME.test(name)) {
    throw new TypeError(`invalid session cookie name: ${JSON.stringify(name)}`)
  }
  const maxAge = options.maxAge ?? 7 * 24 * 60 * 60
  if (typeof maxAge !== "number" || !Number.isFinite(maxAge) || maxAge <= 0) {
    throw new TypeError("session maxAge must be a finite number of seconds > 0")
  }
  const rolling = options.rolling ?? false
  const saveUninitialized = options.saveUninitialized ?? false
  if (typeof rolling !== "boolean") throw new TypeError("session rolling must be a boolean")
  if (typeof saveUninitialized !== "boolean") {
    throw new TypeError("session saveUninitialized must be a boolean")
  }
  const store = options.store ?? memorySessionStore()
  if (
    !store ||
    typeof store.get !== "function" ||
    typeof store.set !== "function" ||
    typeof store.destroy !== "function"
  ) {
    throw new TypeError("session store must have get, set, and destroy functions")
  }
  const memoryInternals = memoryStoreInternals.get(store)

  // Validate cookie attributes once at construction (SameSite=None without
  // Secure, __Host-/__Secure- prefixes) and precompute the static suffix.
  const writeCookie = prepareCookie(name, {
    secure: options.cookie?.secure ?? true,
    httpOnly: options.cookie?.httpOnly ?? true,
    sameSite: options.cookie?.sameSite ?? "lax",
    path: options.cookie?.path ?? "/",
    domain: options.cookie?.domain,
  })

  // Pre-keyed SHA-256 HMAC hashers. copy() gives each sign/verify its own
  // state without re-importing the key; output is identical to WebCrypto
  // HMAC-SHA256, so existing signed cookies verify unchanged.
  const secretHashers = secrets.map(
    (secret) => new Bun.CryptoHasher("sha256", UTF8.encode(secret)),
  )

  const sign = (id: string): string => {
    const hasher = secretHashers[0]!.copy()
    hasher.update(id)
    return `${id}.${hasher.digest("base64url") as string}`
  }

  // Cache only successful verifications (bounded): repeated requests on the
  // same session skip base64url decode + HMAC recomputation. Store/tombstone/
  // expiry checks still run on every request, so revocation is unaffected.
  const verifiedCache = new Map<string, { id: string; secretIndex: number }>()

  /** Returns which secret verified, or null. */
  const verify = (value: string): { id: string; secretIndex: number } | null => {
    const cached = verifiedCache.get(value)
    if (cached !== undefined) return cached
    const dot = value.lastIndexOf(".")
    if (dot === -1) return null
    const id = value.slice(0, dot)
    if (!ID_PATTERN.test(id)) return null
    const signature = base64UrlDecode(value.slice(dot + 1))
    if (!signature || signature.length !== 32) return null
    for (let i = 0; i < secretHashers.length; i++) {
      const hasher = secretHashers[i]!.copy()
      hasher.update(id)
      if (timingSafeEqual(hasher.digest(), signature)) {
        const result = { id, secretIndex: i }
        if (value.length <= 256) {
          if (verifiedCache.size >= 1024) {
            const oldest = verifiedCache.keys().next().value
            if (oldest !== undefined) verifiedCache.delete(oldest)
          }
          verifiedCache.set(value, result)
        }
        return result
      }
    }
    return null
  }

  // Ids invalidated by regenerate()/destroy() in this process. A
  // concurrent request that loaded the old record before invalidation
  // must not resurrect it by saving afterwards (logout/fixation race).
  // Single-process only: with a shared external store, other instances
  // cannot see these tombstones.
  const tombstones = new Map<string, number>()
  const tombstone = (id: string) => {
    const now = Date.now()
    // Expiry is insertion-ordered (fixed maxAge, monotonic clock): only the
    // oldest prefix can be expired, so pruning is amortized O(1).
    while (tombstones.size > 0) {
      const first = tombstones.entries().next()
      if (first.done) break
      const [oldId, until] = first.value
      if (until > now) break
      tombstones.delete(oldId)
    }
    // Re-insert so a refreshed tombstone moves to the back of the queue.
    tombstones.delete(id)
    tombstones.set(id, now + maxAge * 1000)
    while (tombstones.size > 10_000) {
      tombstones.delete(tombstones.keys().next().value!)
    }
  }
  const isTombstoned = (id: string) => {
    const until = tombstones.get(id)
    if (until === undefined) return false
    if (until <= Date.now()) {
      tombstones.delete(id)
      return false
    }
    return true
  }

  type RequestState = {
    now: number
    id: string
    data: Data
    snapshot: Data
    isNew: boolean
    expiresAt: number
    verifiedUnderOldSecret: boolean
    destroyed: boolean
    mustSave: boolean
    regenerated: boolean
  }

  const finishSaved = (st: RequestState, response: Response): Response => {
    const issueCookie = st.isNew || st.regenerated || rolling || st.verifiedUnderOldSecret
    if (!issueCookie) return response
    return appendCookie(
      response,
      writeCookie,
      sign(st.id),
      Math.max(0, Math.ceil((st.expiresAt - Date.now()) / 1000)),
    )
  }

  const finish = (
    st: RequestState,
    response: unknown,
    isUpgrade: boolean,
  ): Response | Promise<Response> => {
    if (!(response instanceof Response)) {
      // Successful WebSocket upgrades return undefined (Bun owns the socket).
      if (isUpgrade) return response as Response
      throw new TypeError("session downstream must return a Response")
    }

    if (st.destroyed) {
      return appendCookie(response, writeCookie, "", 0)
    }

    const shouldSave =
      st.mustSave ||
      (st.isNew ? saveUninitialized : rolling) ||
      !deepEqual(st.data, st.snapshot)
    if (!shouldSave) {
      // Still migrate a cookie signed under a rotated-out secret.
      if (st.verifiedUnderOldSecret) {
        return appendCookie(
          response,
          writeCookie,
          sign(st.id),
          Math.max(0, Math.ceil((st.expiresAt - Date.now()) / 1000)),
        )
      }
      return response
    }

    if (isTombstoned(st.id)) {
      // Invalidated by a concurrent regenerate()/destroy() while this
      // request was in flight: do not resurrect the id, clear the cookie.
      return appendCookie(response, writeCookie, "", 0)
    }
    if (rolling && !st.isNew) st.expiresAt = Date.now() + maxAge * 1000
    const setResult = store.set(
      st.id,
      memoryInternals
        ? { data: st.data, expiresAt: st.expiresAt }
        : { data: cloneSessionData(st.data), expiresAt: st.expiresAt },
    )
    if (isThenable(setResult)) {
      return Promise.resolve(setResult).then(() => finishSaved(st, response))
    }
    return finishSaved(st, response)
  }

  const proceed = (
    st: RequestState,
    ctx: Context<SessionState<Data>>,
    next: Next<SessionState<Data>>,
    snapshot: Data,
  ): Response | Promise<Response> => {
    st.snapshot = snapshot
    const sessionObject: Session<Data> = {
      get id() {
        return st.id
      },
      get isNew() {
        return st.isNew
      },
      get data() {
        return st.data
      },
      set data(value: Data) {
        if (!isPlainRecord(value)) {
          throw new TypeError("session data must be a plain object")
        }
        st.data = value
      },
      regenerate() {
        tombstone(st.id)
        try {
          const result = store.destroy(st.id)
          if (isThenable(result)) {
            return Promise.resolve(result).then(() => {
              st.id = newSessionId()
              st.isNew = true
              st.destroyed = false
              st.regenerated = true
              st.mustSave = true
              st.expiresAt = Date.now() + maxAge * 1000
            })
          }
          st.id = newSessionId()
          st.isNew = true
          st.destroyed = false
          st.regenerated = true
          st.mustSave = true
          st.expiresAt = Date.now() + maxAge * 1000
          return Promise.resolve()
        } catch (error) {
          return Promise.reject(error)
        }
      },
      destroy() {
        tombstone(st.id)
        try {
          const result = store.destroy(st.id)
          if (isThenable(result)) {
            return Promise.resolve(result).then(() => {
              st.destroyed = true
              st.mustSave = false
              for (const key of Object.keys(st.data)) delete st.data[key]
            })
          }
          st.destroyed = true
          st.mustSave = false
          for (const key of Object.keys(st.data)) delete st.data[key]
          return Promise.resolve()
        } catch (error) {
          return Promise.reject(error)
        }
      },
    }
    ctx.state.session = sessionObject
    const isUpgrade = ctx.req.headers.get("upgrade")?.toLowerCase() === "websocket"
    const response = next(ctx)
    if (response instanceof Response) return finish(st, response, isUpgrade)
    if (isThenable(response)) {
      return Promise.resolve(response).then((r) => finish(st, r, isUpgrade))
    }
    return finish(st, response, isUpgrade)
  }

  const finishFresh = (
    st: RequestState,
    ctx: Context<SessionState<Data>>,
    next: Next<SessionState<Data>>,
  ): Response | Promise<Response> => {
    // Mint a fresh id only when no valid cookie session is adopted (or
    // regenerate() is called), avoiding random+encode on every verified hit.
    if (st.id === "") st.id = newSessionId()
    return proceed(st, ctx, next, {} as Data)
  }

  const handleRecord = (
    st: RequestState,
    ctx: Context<SessionState<Data>>,
    next: Next<SessionState<Data>>,
    verifiedId: string,
    secretIndex: number,
    record: SessionRecord | undefined,
  ): Response | Promise<Response> => {
    if (record && record.expiresAt > st.now && isPlainRecord(record.data)) {
      st.id = verifiedId
      st.data = cloneSessionData(record.data) as Data
      st.expiresAt = record.expiresAt
      st.isNew = false
      st.verifiedUnderOldSecret = secretIndex > 0
      // The default store's internal record is untouched by the handler
      // (which gets a clone), so it doubles as the dirty-check snapshot and
      // saves one clone. Custom stores keep the defensive snapshot clone.
      return proceed(
        st,
        ctx,
        next,
        memoryInternals ? (record.data as Data) : cloneSessionData(st.data),
      )
    }
    if (record) {
      // Expired (or malformed) record: clean it up, start fresh.
      const result = store.destroy(verifiedId)
      if (isThenable(result)) {
        return Promise.resolve(result).then(() => finishFresh(st, ctx, next))
      }
    }
    return finishFresh(st, ctx, next)
  }

  return markSingleNext((ctx, next) => {
    const now = Date.now()
    const st: RequestState = {
      now,
      id: "",
      data: {} as Data,
      snapshot: {} as Data,
      isNew: true,
      expiresAt: now + maxAge * 1000,
      verifiedUnderOldSecret: false,
      destroyed: false,
      mustSave: false,
      regenerated: false,
    }
    try {
      const cookieHeader = ctx.req.headers.get("cookie")
      // Duplicate occurrences of the session cookie (e.g. a sibling
      // subdomain tossing a Domain=parent cookie ahead of the host-only
      // one) are ambiguous: adopt neither, start fresh. This blocks
      // session fixation/hijack via cookie tossing at the cost of a
      // fresh anonymous session while the duplicate persists.
      const cookieValue = getCookie(cookieHeader, name)
      if (cookieValue) {
        const verified = verify(cookieValue)
        if (verified && isTombstoned(verified.id)) {
          const result = store.destroy(verified.id)
          if (isThenable(result)) {
            return Promise.resolve(result).then(() => finishFresh(st, ctx, next))
          }
          return finishFresh(st, ctx, next)
        }
        if (verified) {
          if (memoryInternals) {
            return handleRecord(
              st,
              ctx,
              next,
              verified.id,
              verified.secretIndex,
              memoryInternals.peek(verified.id),
            )
          }
          const record = store.get(verified.id)
          if (isThenable(record)) {
            return Promise.resolve(record).then((r) =>
              handleRecord(st, ctx, next, verified.id, verified.secretIndex, r),
            )
          }
          return handleRecord(st, ctx, next, verified.id, verified.secretIndex, record)
        }
      }
      return finishFresh(st, ctx, next)
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

function assertSecret(secret: unknown): void {
  if (typeof secret !== "string" || UTF8.encode(secret).length < 32) {
    throw new TypeError(
      "session secret must be at least 32 bytes; generate a random one and load it from the environment",
    )
  }
  // Length alone is not entropy: "aaaa…" x32 or "abcabc…" must not pass.
  if (new Set(secret).size < 8) {
    throw new TypeError("session secret looks low-entropy (fewer than 8 distinct characters)")
  }
}

function newSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(ID_BYTES))
  return (bytes as Uint8Array & { toBase64(options: { alphabet: "base64url"; omitPadding: boolean }): string }).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  })
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

function base64UrlDecode(value: string): Uint8Array | null {
  const length = value.length
  // Reject empty, invalid length (1 leftover char), and non-base64url bytes.
  if (length === 0 || (length & 3) === 1) return null
  const out = new Uint8Array(Math.floor((length * 3) / 4))
  let i = 0
  let o = 0
  while (i + 4 <= length) {
    const c0 = BASE64URL_DECODE[value.charCodeAt(i)] ?? 255
    const c1 = BASE64URL_DECODE[value.charCodeAt(i + 1)] ?? 255
    const c2 = BASE64URL_DECODE[value.charCodeAt(i + 2)] ?? 255
    const c3 = BASE64URL_DECODE[value.charCodeAt(i + 3)] ?? 255
    if ((c0 | c1 | c2 | c3) === 255) return null
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    out[o++] = n >>> 16
    out[o++] = (n >>> 8) & 255
    out[o++] = n & 255
    i += 4
  }
  const rem = length - i
  if (rem === 2) {
    const c0 = BASE64URL_DECODE[value.charCodeAt(i)] ?? 255
    const c1 = BASE64URL_DECODE[value.charCodeAt(i + 1)] ?? 255
    if ((c0 | c1) === 255) return null
    out[o++] = (c0 << 2) | (c1 >>> 4)
  } else if (rem === 3) {
    const c0 = BASE64URL_DECODE[value.charCodeAt(i)] ?? 255
    const c1 = BASE64URL_DECODE[value.charCodeAt(i + 1)] ?? 255
    const c2 = BASE64URL_DECODE[value.charCodeAt(i + 2)] ?? 255
    if ((c0 | c1 | c2) === 255) return null
    const n = (c0 << 12) | (c1 << 6) | c2
    out[o++] = n >>> 10
    out[o++] = (n >>> 2) & 255
  }
  return out
}

function cloneSessionData<T>(data: T): T {
  try {
    return structuredClone(data)
  } catch {
    throw new TypeError(
      "session data must be structured-cloneable (plain JSON-like values, no functions/class instances)",
    )
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

function isPlainRecord(value: unknown): value is SessionData {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function deepEqual(
  a: unknown,
  b: unknown,
  stackA?: object[],
  stackB?: object[],
): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  // Cycle-safe: session data may contain reference cycles (structuredClone
  // preserves them), and comparing a reloaded cyclic record must not
  // overflow the stack. Ancestors are tracked in plain stacks (no WeakMap
  // allocation for flat session data).
  const sa = stackA ?? []
  const sb = stackB ?? []
  if (stackA !== undefined) {
    for (let i = 0; i < sa.length; i++) {
      if (sa[i] === a && sb[i] === b) return true
    }
  }
  const proto = Object.getPrototypeOf(a)
  if (proto !== Object.getPrototypeOf(b)) return false
  sa.push(a)
  sb.push(b)
  let equal = true
  if (Array.isArray(a)) {
    const bArr = b as unknown[]
    if (a.length !== bArr.length) {
      equal = false
    } else {
      for (let i = 0; i < a.length; i++) {
        if (!deepEqual(a[i], bArr[i], sa, sb)) {
          equal = false
          break
        }
      }
    }
  } else if (proto === Date.prototype) {
    equal = Object.is((a as Date).getTime(), (b as Date).getTime())
  } else if (proto === RegExp.prototype) {
    const ra = a as RegExp
    const rb = b as RegExp
    equal =
      ra.source === rb.source &&
      ra.flags === rb.flags &&
      ra.lastIndex === rb.lastIndex
  } else if (proto === Map.prototype) {
    const ma = a as Map<unknown, unknown>
    const mb = b as Map<unknown, unknown>
    if (ma.size !== mb.size) {
      equal = false
    } else {
      const ia = ma.entries()
      const ib = mb.entries()
      while (equal) {
        const ea = ia.next()
        const eb = ib.next()
        if (ea.done || eb.done) {
          if (ea.done !== eb.done) equal = false
          break
        }
        if (
          !deepEqual(ea.value[0], eb.value[0], sa, sb) ||
          !deepEqual(ea.value[1], eb.value[1], sa, sb)
        ) {
          equal = false
        }
      }
    }
  } else if (proto === Set.prototype) {
    const saSet = a as Set<unknown>
    const sbSet = b as Set<unknown>
    if (saSet.size !== sbSet.size) {
      equal = false
    } else {
      const ia = saSet.values()
      const ib = sbSet.values()
      while (equal) {
        const ea = ia.next()
        const eb = ib.next()
        if (ea.done || eb.done) {
          if (ea.done !== eb.done) equal = false
          break
        }
        if (!deepEqual(ea.value, eb.value, sa, sb)) equal = false
      }
    }
  } else if (
    proto === ArrayBuffer.prototype ||
    (typeof SharedArrayBuffer !== "undefined" && proto === SharedArrayBuffer.prototype)
  ) {
    const ba = a as ArrayBufferLike
    const bb = b as ArrayBufferLike
    if (ba.byteLength !== bb.byteLength) {
      equal = false
    } else {
      const ua = new Uint8Array(ba)
      const ub = new Uint8Array(bb)
      for (let i = 0; i < ua.length; i++) {
        if (ua[i] !== ub[i]) {
          equal = false
          break
        }
      }
    }
  } else if (ArrayBuffer.isView(a)) {
    const va = a as ArrayBufferView
    const vb = b as ArrayBufferView
    if (va.byteLength !== vb.byteLength) {
      equal = false
    } else {
      const ua = new Uint8Array(va.buffer, va.byteOffset, va.byteLength)
      const ub = new Uint8Array(vb.buffer, vb.byteOffset, vb.byteLength)
      for (let i = 0; i < ua.length; i++) {
        if (ua[i] !== ub[i]) {
          equal = false
          break
        }
      }
    }
  } else {
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    if (aKeys.length !== bKeys.length) {
      equal = false
    } else {
      for (let i = 0; i < aKeys.length; i++) {
        const key = aKeys[i]!
        if (
          !Object.hasOwn(b, key) ||
          !deepEqual(
            (a as Record<string, unknown>)[key],
            (b as Record<string, unknown>)[key],
            sa,
            sb,
          )
        ) {
          equal = false
          break
        }
      }
    }
  }
  sa.pop()
  sb.pop()
  return equal
}

function appendCookie(
  response: Response,
  writeCookie: CookieWriter,
  value: string,
  maxAge?: number,
): Response {
  const outOfRange = response.status < 200 || response.status > 599
  try {
    return writeCookie(response, value, maxAge)
  } catch (error) {
    // Out-of-range statuses (Response.error() is 0) cannot be rebuilt by
    // the immutable-header fallback; mutate in place, and if even that fails
    // return the response untouched rather than masking it with a throw.
    if (outOfRange) return response
    throw error
  }
}
