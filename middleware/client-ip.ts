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

const SOCKET_IP = Symbol("mushiki.socketIp")
const FORWARDED_PROTO = Symbol("mushiki.forwardedProto")
const FORWARDED_HOST = Symbol("mushiki.forwardedHost")

/**
 * Resolve `ctx.clientIp` from the socket IP (set by the core from
 * `server.requestIP(req)`) and, per `trustProxy`, `X-Forwarded-For`.
 * This is the one place XFF is interpreted; downstream middleware
 * (rate-limit, logger, auth) should read `ctx.clientIp`, never the header.
 * The same trust decision also resolves `X-Forwarded-Proto` and
 * `X-Forwarded-Host` for `isSecure(ctx)` / `absoluteUrl(ctx, path)`.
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
    holder[FORWARDED_PROTO] = resolveForwardedProto(ctx.req.headers, trustProxy)
    holder[FORWARDED_HOST] = resolveForwardedHost(ctx.req.headers, trustProxy)
    return next(ctx)
  })
}

/** Non-breaking alias for the trust-proxy middleware. */
export const proxyTrust = clientIp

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

const HOST_MAX_LENGTH = 255

function parseForwardedList(
  header: string | null,
  trustProxy: TrustProxy,
  canonicalize: (value: string) => string | undefined,
): string | undefined {
  if (trustProxy === false || trustProxy === 0) return undefined
  if (!header) return undefined
  const entries = header.split(",")
  if (typeof trustProxy === "number" && entries.length < trustProxy) return undefined
  let agreed: string | undefined
  for (let i = 0; i < entries.length; i++) {
    const trimmed = entries[i]!.trim()
    if (trimmed.length === 0) return undefined
    const value = canonicalize(trimmed)
    if (value === undefined) return undefined
    if (agreed === undefined) agreed = value
    // Comma-joined disagreeing values are ambiguous; fail closed.
    else if (agreed !== value) return undefined
  }
  return agreed
}

function canonicalProto(value: string): string | undefined {
  const lower = value.toLowerCase()
  return lower === "http" || lower === "https" ? lower : undefined
}

function validPortSuffix(value: string): boolean {
  if (value.length < 2 || value.length > 6 || value.charCodeAt(0) !== 58) return false
  for (let i = 1; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 48 || code > 57) return false
  }
  const port = Number(value.slice(1))
  return port >= 1 && port <= 65535
}

function canonicalHost(value: string): string | undefined {
  if (value.length === 0 || value.length > HOST_MAX_LENGTH) return undefined
  // Reject whitespace/control/CRLF, userinfo, path/query/fragment, and
  // percent-encoding; a Host authority is only host[:port].
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return undefined
    const char = value[i]!
    if (char === "/" || char === "\\" || char === "@" || char === "?" || char === "#" || char === "%") {
      return undefined
    }
  }
  const lower = value.toLowerCase()
  if (lower.startsWith("[")) {
    const close = lower.indexOf("]")
    if (close === -1) return undefined
    const inner = lower.slice(1, close)
    if (!isValidIpv6(inner)) return undefined
    const rest = lower.slice(close + 1)
    if (rest !== "" && !validPortSuffix(rest)) return undefined
    return lower
  }
  let hostname = lower
  const colon = lower.indexOf(":")
  if (colon !== -1) {
    if (lower.indexOf(":", colon + 1) !== -1) return undefined
    hostname = lower.slice(0, colon)
    if (!validPortSuffix(lower.slice(colon))) return undefined
  }
  if (hostname.length === 0 || hostname.length > 253) return undefined
  if (isValidIpv4(hostname)) return lower
  if (hostname.endsWith(".")) hostname = hostname.slice(0, -1)
  if (hostname.length === 0) return undefined
  const labels = hostname.split(".")
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i]!
    if (label.length === 0 || label.length > 63) return undefined
    if (label.charCodeAt(0) === 45 || label.charCodeAt(label.length - 1) === 45) {
      return undefined
    }
    for (let j = 0; j < label.length; j++) {
      const code = label.charCodeAt(j)
      const ok =
        (code >= 48 && code <= 57) ||
        (code >= 97 && code <= 122) ||
        code === 45
      if (!ok) return undefined
    }
  }
  return lower
}

function resolveForwardedProtoUnchecked(
  headers: Headers,
  trustProxy: TrustProxy,
): string | undefined {
  return parseForwardedList(headers.get("x-forwarded-proto"), trustProxy, canonicalProto)
}

function resolveForwardedHostUnchecked(
  headers: Headers,
  trustProxy: TrustProxy,
): string | undefined {
  return parseForwardedList(headers.get("x-forwarded-host"), trustProxy, canonicalHost)
}

export function resolveForwardedProto(
  headers: Headers,
  trustProxy: TrustProxy = false,
): string | undefined {
  assertTrustProxy(trustProxy)
  return resolveForwardedProtoUnchecked(headers, trustProxy)
}

export function resolveForwardedHost(
  headers: Headers,
  trustProxy: TrustProxy = false,
): string | undefined {
  assertTrustProxy(trustProxy)
  return resolveForwardedHostUnchecked(headers, trustProxy)
}

/** True when the request arrived over https (trusted X-Forwarded-Proto honored). */
export function isSecure(ctx: Context<any>): boolean {
  const proto = (ctx as Context & Record<symbol, string | undefined>)[FORWARDED_PROTO]
  if (proto !== undefined) return proto === "https"
  const rawUrl = ctx.req.url
  if (typeof rawUrl === "string") {
    if (rawUrl.startsWith("https://")) return true
    if (rawUrl.startsWith("http://")) return false
  }
  try {
    return new URL(rawUrl).protocol === "https:"
  } catch {
    return false
  }
}

/**
 * Build an absolute URL from the request origin (trusted forwarded
 * proto/host honored). Only relative paths starting with a single `/` are
 * accepted; protocol-relative (`//evil`), external URLs, backslashes, and
 * control characters throw TypeError so this cannot become an open redirect.
 */
export function absoluteUrl(ctx: Context<any>, path = "/"): string {
  if (typeof path !== "string") {
    throw new TypeError("absoluteUrl path must be a string")
  }
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.startsWith("/\\") ||
    /[\\\u0000-\u001f\u007f]/.test(path)
  ) {
    throw new TypeError(
      "absoluteUrl path must be a relative path starting with a single '/'",
    )
  }
  let host = (ctx as Context & Record<symbol, string | undefined>)[FORWARDED_HOST]
  if (host === undefined) {
    try {
      host = new URL(ctx.req.url).host
    } catch {
      host = "localhost"
    }
  }
  const scheme = isSecure(ctx) ? "https" : "http"
  try {
    return new URL(path, `${scheme}://${host}`).href
  } catch {
    throw new TypeError("absoluteUrl could not build an absolute URL")
  }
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
