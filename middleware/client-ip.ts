import type { Context, Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"

/**
 * How much of `X-Forwarded-For` to trust:
 * - `false` / `0` (default): ignore the header; the socket IP is the client.
 * - `true`: trust the whole chain; the leftmost entry is the client. Only
 *   safe when every hop is yours and the outermost proxy overwrites the
 *   header — otherwise clients prepend entries and spoof their IP.
 * - `n >= 1`: trust the last `n` hops (the proxies you operate). The chain
 *   is `[...xForwardedFor, socketIp]` and the client is the entry just
 *   before those `n` hops, so entries a client prepends are ignored. If
 *   there is no socket IP or fewer than `n` XFF entries, the topology
 *   does not match the configuration and the socket IP wins (fail closed).
 */
export type TrustProxy = boolean | number

export type ClientIpOptions = {
  trustProxy?: TrustProxy
}

const SOCKET_IP = Symbol("seiro.socketIp")

/**
 * Resolve `ctx.clientIp` from the socket IP (set by the core from
 * `server.requestIP(req)`) and, per `trustProxy`, `X-Forwarded-For`.
 * This is the one place XFF is interpreted; downstream middleware
 * (rate-limit, logger, auth) should read `ctx.clientIp`, never the header.
 * Register it before anything that keys on the client IP. Safe to register
 * twice: resolution always starts from the original socket IP.
 */
export function clientIp(options: ClientIpOptions = {}): Middleware {
  if (options === null || typeof options !== "object") {
    throw new TypeError("clientIp options must be an object")
  }
  const trustProxy = options.trustProxy === undefined ? false : options.trustProxy
  assertTrustProxy(trustProxy)

  return markSingleNext((ctx, next) => {
    const holder = ctx as Context & Record<symbol, string | undefined>
    if (!(SOCKET_IP in holder)) holder[SOCKET_IP] = ctx.clientIp
    // trustProxy was validated at construction; skip per-request revalidation.
    ctx.clientIp = resolveClientIpUnchecked(holder[SOCKET_IP], ctx.req.headers, trustProxy)
    return next(ctx)
  })
}

/**
 * Pure form of the `clientIp()` resolution, for code that has a socket IP
 * and headers but no context. Returns `undefined` when no trustworthy IP
 * is known (no socket IP and no trusted XFF).
 */
export function resolveClientIp(
  socketIp: string | undefined,
  headers: Headers,
  trustProxy: TrustProxy = false,
): string | undefined {
  assertTrustProxy(trustProxy)
  return resolveClientIpUnchecked(socketIp, headers, trustProxy)
}

function resolveClientIpUnchecked(
  socketIp: string | undefined,
  headers: Headers,
  trustProxy: TrustProxy,
): string | undefined {
  const socket = socketIp === undefined ? undefined : canonicalIp(socketIp) ?? socketIp
  if (trustProxy === false || trustProxy === 0) return socket

  const header = headers.get("x-forwarded-for")
  if (!header) return socket

  const entries = header.split(",")

  if (trustProxy === true) {
    // Whole chain trusted: one malformed entry (empty, "unknown",
    // ip:port, garbage) means it was not produced by well-behaved
    // proxies, so none of it is trusted.
    let first: string | undefined
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!.trim().toLowerCase()
      if (!isValidIp(entry)) return socket
      if (i === 0) first = entry
    }
    return canonicalIp(first!)!
  }

  // Numeric trust needs a socket anchor and at least `trustProxy` XFF
  // entries (the hops we operate appended them). Without either, the
  // configured topology does not match reality — fail closed to the
  // socket instead of clamping to the client-controlled leftmost entry.
  if (socketIp === undefined || entries.length < trustProxy) return socket

  // The client is the entry just before the trusted hops. Entries left
  // of it are client-prepended and ignored entirely, malformed or not;
  // the resolved entry and the trusted suffix must be well-formed.
  const index = entries.length - trustProxy
  let client: string | undefined
  for (let i = index; i < entries.length; i++) {
    const entry = entries[i]!.trim().toLowerCase()
    if (!isValidIp(entry)) return socket
    if (i === index) client = entry
  }
  return canonicalIp(client!)!
}

/**
 * Canonical form for bucketing: IPv6 expanded/compressed spellings and
 * IPv4-mapped IPv6 collapse to one string, so equivalent representations
 * cannot split rate-limit buckets. Returns null for non-IP input.
 */
const CANONICAL_CACHE_MAX = 1024
const canonicalCache = new Map<string, string | null>()

function canonicalIp(value: string): string | null {
  const cached = canonicalCache.get(value)
  if (cached !== undefined) return cached
  const result = canonicalIpUncached(value)
  if (canonicalCache.size >= CANONICAL_CACHE_MAX) canonicalCache.clear()
  canonicalCache.set(value, result)
  return result
}

function canonicalIpUncached(value: string): string | null {
  if (!value.includes(":")) return isValidIpv4(value) ? value : null
  const lower = value.toLowerCase()
  if (!isValidIpv6(lower)) return null

  const halves = lower.split("::")
  const parseSide = (part: string): number[] => {
    if (part === "") return []
    const groups: number[] = []
    for (const group of part.split(":")) {
      if (group.includes(".")) {
        const [a, b, c, d] = group.split(".").map(Number)
        groups.push((a! << 8) | b!, (c! << 8) | d!)
      } else {
        groups.push(parseInt(group, 16))
      }
    }
    return groups
  }
  const left = parseSide(halves[0]!)
  const right = halves.length === 2 ? parseSide(halves[1]!) : []
  const groups =
    halves.length === 2
      ? [...left, ...Array(8 - left.length - right.length).fill(0), ...right]
      : left

  // IPv4-mapped (::ffff:a.b.c.d) is the same host as the IPv4 form.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`
  }

  // Compress the longest run of >= 2 zero groups (first such run wins).
  let bestStart = -1
  let bestLen = 0
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) { i++; continue }
    let j = i
    while (j < 8 && groups[j] === 0) j++
    if (j - i > bestLen) { bestStart = i; bestLen = j - i }
    i = j
  }
  const hex = groups.map((g) => g.toString(16))
  if (bestLen < 2) return hex.join(":")
  return `${hex.slice(0, bestStart).join(":")}::${hex.slice(bestStart + bestLen).join(":")}`
}

function assertTrustProxy(trustProxy: unknown): asserts trustProxy is TrustProxy {
  if (typeof trustProxy === "boolean") return
  if (typeof trustProxy !== "number" || !Number.isInteger(trustProxy) || trustProxy < 0) {
    throw new TypeError("trustProxy must be a boolean or an integer >= 0 (trusted hop count)")
  }
}

function isValidIp(value: string): boolean {
  return value.includes(":") ? isValidIpv6(value) : isValidIpv4(value)
}

function isValidIpv4(value: string): boolean {
  return isValidIpv4Range(value, 0, value.length)
}

function isValidIpv4Range(value: string, start: number, end: number): boolean {
  let i = start
  for (let part = 0; part < 4; part++) {
    if (part > 0) {
      if (i >= end || value.charCodeAt(i) !== 46) return false
      i++
    }
    if (i >= end) return false
    const first = value.charCodeAt(i)
    if (first < 48 || first > 57) return false
    let n = first - 48
    i++
    // No leading zeros: "010.0.0.1" is octal to some parsers, decimal to
    // others — an ambiguity an attacker can use to split buckets.
    if (first !== 48) {
      while (i < end) {
        const c = value.charCodeAt(i)
        if (c < 48 || c > 57) break
        n = n * 10 + (c - 48)
        i++
        if (n > 255) return false
      }
    }
    if (n > 255) return false
  }
  return i === end
}

function isValidIpv6(value: string): boolean {
  // Zone ids ("fe80::1%eth0") and bracketed forms are not valid in XFF.
  if (value.includes("%") || value.includes("[") || value.includes("]")) return false

  const halves = value.split("::")
  if (halves.length > 2) return false

  const countGroups = (part: string, allowEmbeddedV4: boolean): number | null => {
    if (part === "") return 0
    const len = part.length
    let count = 0
    let i = 0
    while (true) {
      let j = i
      let hasDot = false
      while (j < len) {
        const c = part.charCodeAt(j)
        if (c === 58) break
        if (c === 46) hasDot = true
        j++
      }
      if (j === i) return null
      if (hasDot) {
        // Embedded IPv4 is only legal as the final group and counts as two.
        if (!allowEmbeddedV4 || j !== len || !isValidIpv4Range(part, i, j)) return null
        count += 2
      } else {
        if (j - i > 4) return null
        for (let k = i; k < j; k++) {
          const c = part.charCodeAt(k)
          if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return null
        }
        count += 1
      }
      if (j === len) break
      i = j + 1
    }
    return count
  }

  if (halves.length === 1) return countGroups(halves[0]!, true) === 8
  const left = countGroups(halves[0]!, false)
  const right = countGroups(halves[1]!, true)
  if (left === null || right === null) return false
  // "::" must stand for at least one group of zeros.
  return left + right <= 7
}
