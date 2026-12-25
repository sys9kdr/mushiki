import type { Middleware } from "../index.ts"
import { authenticate, bearerToken, type AuthState } from "./auth.ts"

export type JwtAlgorithm = "HS256" | "RS256" | "ES256"

export type JwtClaims = {
  iss?: string
  sub?: string
  aud?: string | string[]
  exp?: number
  nbf?: number
  iat?: number
  jti?: string
  [claim: string]: unknown
}

export type JwtFetcher = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export type JwksOptions = {
  /** JWKS endpoint URL (http/https). */
  url: string | URL
  /** Override `fetch` (tests, custom transports). */
  fetcher?: JwtFetcher
  /** How long a fetched keyset is considered fresh. Default 5 minutes. */
  cacheTtlMs?: number
  /**
   * Minimum spacing between refreshes triggered by an unknown `kid` (or by a
   * failed fetch), preventing fetch storms from attacker-chosen kids.
   * Default 1000ms.
   */
  minRefreshIntervalMs?: number
  /** Per-fetch timeout. Default 5000ms. */
  timeoutMs?: number
  /** Maximum JWKS response size in bytes. Default 256 KiB. */
  maxBytes?: number
  /** Maximum number of keys accepted from a JWKS. Default 100. */
  maxKeys?: number
}

export type JwtVerifyOptions = {
  /** Pinned accepted algorithms. Inferred from the key source when omitted. */
  algorithms?: readonly JwtAlgorithm[]
  /** Expected `iss` value(s). */
  issuer?: string | readonly string[]
  /** Expected `aud` value(s); at least one must appear in the token. */
  audience?: string | readonly string[]
  /** Clock skew allowance in seconds for exp/nbf/iat. Default 0. */
  clockTolerance?: number
  /** Claims that must be present in the payload. */
  requiredClaims?: readonly string[]
  /** Maximum compact token length. Default 8192. */
  maxTokenLength?: number
  /** Current time in ms since epoch. Default `Date.now`. */
  now?: () => number
} & (
  | {
      /** HS256 shared secret. */
      secret: string | Uint8Array
      publicKey?: undefined
      jwks?: undefined
    }
  | {
      /** RS256/ES256 public key (CryptoKey, SPKI PEM, SPKI DER, or public JWK). */
      publicKey: CryptoKey | string | Uint8Array | Record<string, unknown>
      secret?: undefined
      jwks?: undefined
    }
  | {
      /** JWKS URL or options. */
      jwks: string | URL | JwksOptions
      secret?: undefined
      publicKey?: undefined
    }
)

export type JwtOptions<User = JwtClaims> = JwtVerifyOptions & {
  getToken?: (req: Request) => string | null
  unauthorized?: () => Response | Promise<Response>
  /** Map verified claims to the state user (return null/undefined to reject). */
  verify?: (
    claims: JwtClaims,
    req: Request,
  ) => User | null | undefined | Promise<User | null | undefined>
}

export type JwtVerifier = (token: string) => Promise<JwtClaims | null>

const SUPPORTED_ALGORITHMS: readonly JwtAlgorithm[] = ["HS256", "RS256", "ES256"]
type AsymmetricAlgorithm = "RS256" | "ES256"

const UTF8 = new TextEncoder()
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true })
const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
const BASE64URL_DECODE = new Uint8Array(256).fill(255)
for (let i = 0; i < BASE64URL_ALPHABET.length; i++) {
  BASE64URL_DECODE[BASE64URL_ALPHABET.charCodeAt(i)] = i
}
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000
const DEFAULT_MIN_REFRESH_MS = 1000
const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_MAX_BYTES = 256 * 1024
const DEFAULT_MAX_KEYS = 100
const DEFAULT_MAX_TOKEN_LENGTH = 8192
const MAX_KID_LENGTH = 256

type Header = {
  alg: JwtAlgorithm
  kid?: string
}

type JwksKeyEntry = {
  kid?: string
  kty: string
  alg?: string
  jwk: Record<string, unknown>
  imported: Map<JwtAlgorithm, Promise<CryptoKey | null>>
}

type JwksCache = {
  entries: JwksKeyEntry[]
  fetchedAt: number
}

type JwksManager = {
  verify: (
    alg: AsymmetricAlgorithm,
    kid: string | undefined,
    signingInput: Uint8Array,
    signature: Uint8Array,
  ) => Promise<boolean>
}

/**
 * Create a reusable JWT verifier (keeps imported keys and the JWKS cache
 * warm). Returns `null` for any malformed/invalid/expired token; throws only
 * for invalid options at construction.
 */
export function createJwtVerifier(options: JwtVerifyOptions): JwtVerifier {
  if (options === null || typeof options !== "object") {
    throw new TypeError("jwt options must be an object")
  }
  const nowMs = options.now ?? Date.now
  if (typeof nowMs !== "function") throw new TypeError("jwt now must be a function")
  const maxTokenLength = options.maxTokenLength ?? DEFAULT_MAX_TOKEN_LENGTH
  if (!Number.isInteger(maxTokenLength) || maxTokenLength < 1) {
    throw new TypeError("jwt maxTokenLength must be a positive integer")
  }
  const clockTolerance = options.clockTolerance ?? 0
  if (
    typeof clockTolerance !== "number" ||
    !Number.isFinite(clockTolerance) ||
    clockTolerance < 0
  ) {
    throw new TypeError("jwt clockTolerance must be a finite number >= 0")
  }
  const requiredClaims = normalizeStringList(options.requiredClaims, "requiredClaims")
  const issuers = normalizeStringList(options.issuer, "issuer")
  const audiences = normalizeStringList(options.audience, "audience")

  const hasSecret = options.secret !== undefined
  const hasPublicKey = options.publicKey !== undefined
  const hasJwks = options.jwks !== undefined
  const keySources = Number(hasSecret) + Number(hasPublicKey) + Number(hasJwks)
  if (keySources !== 1) {
    throw new TypeError("jwt requires exactly one of secret, publicKey, or jwks")
  }

  let secret: Uint8Array | null = null
  if (hasSecret) {
    if (typeof options.secret === "string") {
      if (options.secret.length === 0) throw new TypeError("jwt secret must be non-empty")
      secret = UTF8.encode(options.secret)
    } else if (options.secret instanceof Uint8Array) {
      if (options.secret.length === 0) throw new TypeError("jwt secret must be non-empty")
      secret = new Uint8Array(options.secret)
    } else {
      throw new TypeError("jwt secret must be a string or Uint8Array")
    }
  }

  let publicKey: CryptoKey | string | Uint8Array | Record<string, unknown> | null = null
  if (hasPublicKey) {
    const value = options.publicKey
    if (isCryptoKey(value)) {
      publicKey = value
    } else if (typeof value === "string") {
      if (value.length === 0) throw new TypeError("jwt publicKey must be non-empty")
      publicKey = value
    } else if (value instanceof Uint8Array) {
      if (value.length === 0) throw new TypeError("jwt publicKey must be non-empty")
      publicKey = new Uint8Array(value)
    } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      if (typeof (value as Record<string, unknown>).kty !== "string") {
        throw new TypeError("jwt publicKey JWK must have a string kty")
      }
      publicKey = value as Record<string, unknown>
    } else {
      throw new TypeError("jwt publicKey must be a CryptoKey, PEM string, DER bytes, or JWK")
    }
  }

  let algorithms: JwtAlgorithm[]
  if (options.algorithms === undefined) {
    if (hasSecret) algorithms = ["HS256"]
    else if (hasPublicKey && isCryptoKey(publicKey)) {
      const name = publicKey.algorithm?.name
      if (name === "RSASSA-PKCS1-v1_5") algorithms = ["RS256"]
      else if (name === "ECDSA") algorithms = ["ES256"]
      else algorithms = ["RS256", "ES256"]
    } else algorithms = ["RS256", "ES256"]
  } else {
    if (!Array.isArray(options.algorithms) || options.algorithms.length === 0) {
      throw new TypeError("jwt algorithms must be a non-empty array")
    }
    algorithms = []
    for (const alg of options.algorithms) {
      if (!SUPPORTED_ALGORITHMS.includes(alg as JwtAlgorithm)) {
        throw new TypeError(`unsupported jwt algorithm: ${String(alg)}`)
      }
      if (algorithms.includes(alg as JwtAlgorithm)) {
        throw new TypeError(`duplicate jwt algorithm: ${String(alg)}`)
      }
      algorithms.push(alg as JwtAlgorithm)
    }
  }
  for (const alg of algorithms) {
    if (hasSecret && alg !== "HS256") {
      throw new TypeError("jwt secret only supports HS256")
    }
    if (!hasSecret && alg === "HS256") {
      throw new TypeError("HS256 requires a jwt secret; asymmetric keys cannot verify HMAC")
    }
  }
  if (hasPublicKey && isCryptoKey(publicKey)) {
    const name = publicKey.algorithm?.name
    for (const alg of algorithms) {
      if (name === "RSASSA-PKCS1-v1_5" && alg !== "RS256") {
        throw new TypeError("RSA public key only supports RS256")
      }
      if (name === "ECDSA" && alg !== "ES256") {
        throw new TypeError("ECDSA public key only supports ES256")
      }
    }
  }
  const allowedAlgorithms = new Set<JwtAlgorithm>(algorithms)

  // Pre-keyed HMAC key (lazy promise so construction stays sync).
  let hmacKeyPromise: Promise<CryptoKey | null> | null = null
  const getHmacKey = (): Promise<CryptoKey | null> => {
    if (hmacKeyPromise === null) {
      hmacKeyPromise = (async () => {
        try {
          return await crypto.subtle.importKey(
            "raw",
            bufferSource(secret!),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["verify"],
          )
        } catch {
          return null
        }
      })()
    }
    return hmacKeyPromise
  }

  const staticKeyCache = new Map<JwtAlgorithm, Promise<CryptoKey | null>>()
  const getStaticKey = (alg: AsymmetricAlgorithm): Promise<CryptoKey | null> => {
    let cached = staticKeyCache.get(alg)
    if (cached === undefined) {
      cached = (async () => {
        try {
          if (isCryptoKey(publicKey)) return cryptoKeyMatchesAlgorithm(publicKey, alg) ? publicKey : null
          const importAlgorithm =
            alg === "RS256"
              ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
              : { name: "ECDSA", namedCurve: "P-256" }
          if (typeof publicKey === "string") {
            const der = pemToDer(publicKey)
            if (!der) return null
            return await crypto.subtle.importKey(
              "spki",
              bufferSource(der),
              importAlgorithm,
              false,
              ["verify"],
            )
          }
          if (publicKey instanceof Uint8Array) {
            return await crypto.subtle.importKey(
              "spki",
              bufferSource(publicKey),
              importAlgorithm,
              false,
              ["verify"],
            )
          }
          const jwk = publicKey as Record<string, unknown>
          if (!jwkMatchesAlgorithm(jwk, alg)) return null
          return await crypto.subtle.importKey(
            "jwk",
            jwk as any,
            importAlgorithm,
            false,
            ["verify"],
          )
        } catch {
          return null
        }
      })()
      staticKeyCache.set(alg, cached)
    }
    return cached
  }

  const jwksManager = hasJwks
    ? createJwksManager(options.jwks!, nowMs)
    : null

  const verifySignature = async (
    alg: JwtAlgorithm,
    kid: string | undefined,
    signingInput: Uint8Array,
    signature: Uint8Array,
  ): Promise<boolean> => {
    if (alg === "HS256") {
      if (signature.length !== 32) return false
      const key = await getHmacKey()
      if (!key) return false
      return await crypto.subtle.verify(
        { name: "HMAC" },
        key,
        bufferSource(signature),
        bufferSource(signingInput),
      )
    }
    if (alg === "ES256" && signature.length !== 64) return false
    if (publicKey !== null) {
      const key = await getStaticKey(alg)
      if (!key) return false
      return await verifyAsymmetric(alg, key, signature, signingInput)
    }
    if (jwksManager !== null) {
      return await jwksManager.verify(alg, kid, signingInput, signature)
    }
    return false
  }

  const verifyToken = async (token: string): Promise<JwtClaims | null> => {
    if (typeof token !== "string" || token.length === 0 || token.length > maxTokenLength) {
      return null
    }
    const firstDot = token.indexOf(".")
    const secondDot = token.indexOf(".", firstDot + 1)
    if (firstDot <= 0 || secondDot <= firstDot + 1 || token.indexOf(".", secondDot + 1) !== -1) {
      return null
    }
    const headerPart = token.slice(0, firstDot)
    const payloadPart = token.slice(firstDot + 1, secondDot)
    const signaturePart = token.slice(secondDot + 1)
    if (signaturePart.length === 0) return null

    const headerBytes = base64UrlDecode(headerPart)
    if (!headerBytes) return null
    let headerValue: unknown
    try {
      headerValue = JSON.parse(UTF8_FATAL.decode(headerBytes))
    } catch {
      return null
    }
    if (!isPlainObject(headerValue)) return null
    const header = headerValue as Record<string, unknown>
    const algValue = header.alg
    if (typeof algValue !== "string" || !allowedAlgorithms.has(algValue as JwtAlgorithm)) {
      return null
    }
    if (Object.hasOwn(header, "crit")) return null
    if (Object.hasOwn(header, "b64") && header.b64 !== true) return null
    if (Object.hasOwn(header, "typ") && typeof header.typ !== "string") return null
    let kid: string | undefined
    if (Object.hasOwn(header, "kid")) {
      if (
        typeof header.kid !== "string" ||
        header.kid.length === 0 ||
        header.kid.length > MAX_KID_LENGTH
      ) {
        return null
      }
      kid = header.kid
    }
    const alg = algValue as JwtAlgorithm

    const signature = base64UrlDecode(signaturePart)
    if (!signature || signature.length === 0) return null
    const signingInput = UTF8.encode(`${headerPart}.${payloadPart}`)
    const valid = await verifySignature(alg, kid, signingInput, signature)
    if (!valid) return null

    const payloadBytes = base64UrlDecode(payloadPart)
    if (!payloadBytes) return null
    let payloadValue: unknown
    try {
      payloadValue = JSON.parse(UTF8_FATAL.decode(payloadBytes))
    } catch {
      return null
    }
    if (!isPlainObject(payloadValue)) return null
    const claims = payloadValue as Record<string, unknown>

    const nowSeconds = nowMs() / 1000
    const tolerance = clockTolerance
    for (const name of ["exp", "nbf", "iat"] as const) {
      if (Object.hasOwn(claims, name)) {
        const value = claims[name]
        if (typeof value !== "number" || !Number.isFinite(value)) return null
      }
    }
    if (Object.hasOwn(claims, "iss") && typeof claims.iss !== "string") return null
    if (Object.hasOwn(claims, "sub") && typeof claims.sub !== "string") return null
    if (Object.hasOwn(claims, "jti") && typeof claims.jti !== "string") return null
    if (Object.hasOwn(claims, "aud")) {
      const aud = claims.aud
      if (typeof aud === "string") {
        // ok
      } else if (
        Array.isArray(aud) &&
        aud.length > 0 &&
        aud.every((entry) => typeof entry === "string")
      ) {
        // ok
      } else {
        return null
      }
    }

    const exp = claims.exp as number | undefined
    if (exp !== undefined && exp + tolerance <= nowSeconds) return null
    const nbf = claims.nbf as number | undefined
    if (nbf !== undefined && nbf > nowSeconds + tolerance) return null
    const iat = claims.iat as number | undefined
    if (iat !== undefined && iat > nowSeconds + tolerance) return null

    if (issuers !== null) {
      if (typeof claims.iss !== "string" || !issuers.includes(claims.iss)) return null
    }
    if (audiences !== null) {
      const aud = claims.aud
      if (typeof aud === "string") {
        if (!audiences.includes(aud)) return null
      } else if (Array.isArray(aud)) {
        let matched = false
        for (const entry of aud) {
          if (audiences.includes(entry as string)) {
            matched = true
            break
          }
        }
        if (!matched) return null
      } else {
        return null
      }
    }
    if (requiredClaims !== null) {
      for (const claim of requiredClaims) {
        if (!Object.hasOwn(claims, claim)) return null
      }
    }
    return claims as JwtClaims
  }

  return async (token: string): Promise<JwtClaims | null> => {
    try {
      return await verifyToken(token)
    } catch {
      return null
    }
  }
}

/**
 * Verify a single JWT. For repeated calls (especially JWKS) prefer
 * `createJwtVerifier()` or the `jwt()` middleware so keys stay cached.
 */
export function verifyJwt(token: string, options: JwtVerifyOptions): Promise<JwtClaims | null> {
  return createJwtVerifier(options)(token)
}

/**
 * JWT authentication middleware built on `authenticate()`: extracts a Bearer
 * token (or custom `getToken`), verifies it, optionally maps claims through
 * `verify`, and sets `ctx.state.user`. Invalid tokens get `401` with a
 * `WWW-Authenticate: Bearer` challenge and never reach the handler.
 */
export function jwt<User = JwtClaims>(options: JwtOptions<User>): Middleware<AuthState<User>> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("jwt options must be an object")
  }
  const verifier = createJwtVerifier(options)
  const mapUser = options.verify
  const authenticateOptions: {
    getToken?: (req: Request) => string | null
    unauthorized?: () => Response | Promise<Response>
  } = {}
  if (options.getToken !== undefined) authenticateOptions.getToken = options.getToken
  if (options.unauthorized !== undefined) authenticateOptions.unauthorized = options.unauthorized

  return authenticate<User>(async (token, req) => {
    const claims = await verifier(token)
    if (claims === null) return null
    if (mapUser) return await mapUser(claims, req)
    return claims as unknown as User
  }, authenticateOptions)
}

// --- key/JWKS helpers ------------------------------------------------------

function normalizeStringList(
  value: string | readonly string[] | undefined,
  name: string,
): string[] | null {
  if (value === undefined) return null
  const list = typeof value === "string" ? [value] : value
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError(`jwt ${name} must be a non-empty string or array of strings`)
  }
  const out: string[] = []
  for (const item of list) {
    if (typeof item !== "string" || item.length === 0) {
      throw new TypeError(`jwt ${name} entries must be non-empty strings`)
    }
    out.push(item)
  }
  return out
}

function isCryptoKey(value: unknown): value is CryptoKey {
  return typeof CryptoKey === "function" && value instanceof CryptoKey
}

function cryptoKeyMatchesAlgorithm(key: CryptoKey, alg: AsymmetricAlgorithm): boolean {
  const name = key.algorithm?.name
  return (alg === "RS256" && name === "RSASSA-PKCS1-v1_5") ||
    (alg === "ES256" && name === "ECDSA")
}

function jwkMatchesAlgorithm(jwk: Record<string, unknown>, alg: AsymmetricAlgorithm): boolean {
  if (jwk.alg !== undefined && jwk.alg !== alg) return false
  if (jwk.use !== undefined && jwk.use !== "sig") return false
  if (jwk.key_ops !== undefined) {
    if (!Array.isArray(jwk.key_ops) || !jwk.key_ops.includes("verify")) return false
  }
  if (alg === "RS256") return jwk.kty === "RSA"
  return jwk.kty === "EC" && jwk.crv === "P-256"
}

async function verifyAsymmetric(
  alg: AsymmetricAlgorithm,
  key: CryptoKey,
  signature: Uint8Array,
  signingInput: Uint8Array,
): Promise<boolean> {
  if (alg === "RS256") {
    return await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      key,
      bufferSource(signature),
      bufferSource(signingInput),
    )
  }
  return await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    bufferSource(signature),
    bufferSource(signingInput),
  )
}

function bufferSource(bytes: Uint8Array): any {
  return bytes
}

function pemToDer(pem: string): Uint8Array | null {
  const match = /-----BEGIN PUBLIC KEY-----([\s\S]+?)-----END PUBLIC KEY-----/.exec(pem)
  if (!match) return null
  const body = match[1]!.replace(/\s+/g, "")
  if (body.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null
  return base64DecodeStandard(body)
}

function base64UrlDecode(value: string): Uint8Array | null {
  const length = value.length
  if (length === 0 || (length & 3) === 1) return null
  // JWT compact serialization uses unpadded base64url only.
  if (value.includes("=")) return null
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
    if ((c1 & 0x0f) !== 0) return null
    out[o++] = (c0 << 2) | (c1 >>> 4)
  } else if (rem === 3) {
    const c0 = BASE64URL_DECODE[value.charCodeAt(i)] ?? 255
    const c1 = BASE64URL_DECODE[value.charCodeAt(i + 1)] ?? 255
    const c2 = BASE64URL_DECODE[value.charCodeAt(i + 2)] ?? 255
    if ((c0 | c1 | c2) === 255) return null
    if ((c2 & 0x03) !== 0) return null
    const n = (c0 << 12) | (c1 << 6) | c2
    out[o++] = n >>> 10
    out[o++] = (n >>> 2) & 255
  }
  return out.slice(0, o)
}

const STANDARD_BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const STANDARD_BASE64_DECODE = new Uint8Array(256).fill(255)
for (let i = 0; i < STANDARD_BASE64.length; i++) {
  STANDARD_BASE64_DECODE[STANDARD_BASE64.charCodeAt(i)] = i
}

function base64DecodeStandard(value: string): Uint8Array | null {
  const length = value.length
  if (length === 0 || (length & 3) === 1) return null
  let end = length
  let padding = 0
  while (end > 0 && value.charCodeAt(end - 1) === 61) {
    end--
    padding++
  }
  if (padding > 2 || (padding > 0 && (length & 3) !== 0)) return null
  if (end === 0) return null
  const out = new Uint8Array(Math.floor((end * 3) / 4))
  let i = 0
  let o = 0
  while (i + 4 <= end) {
    const c0 = STANDARD_BASE64_DECODE[value.charCodeAt(i)] ?? 255
    const c1 = STANDARD_BASE64_DECODE[value.charCodeAt(i + 1)] ?? 255
    const c2 = STANDARD_BASE64_DECODE[value.charCodeAt(i + 2)] ?? 255
    const c3 = STANDARD_BASE64_DECODE[value.charCodeAt(i + 3)] ?? 255
    if ((c0 | c1 | c2 | c3) === 255) return null
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    out[o++] = n >>> 16
    out[o++] = (n >>> 8) & 255
    out[o++] = n & 255
    i += 4
  }
  const rem = end - i
  if (rem === 2) {
    const c0 = STANDARD_BASE64_DECODE[value.charCodeAt(i)] ?? 255
    const c1 = STANDARD_BASE64_DECODE[value.charCodeAt(i + 1)] ?? 255
    if ((c0 | c1) === 255) return null
    out[o++] = (c0 << 2) | (c1 >>> 4)
  } else if (rem === 3) {
    const c0 = STANDARD_BASE64_DECODE[value.charCodeAt(i)] ?? 255
    const c1 = STANDARD_BASE64_DECODE[value.charCodeAt(i + 1)] ?? 255
    const c2 = STANDARD_BASE64_DECODE[value.charCodeAt(i + 2)] ?? 255
    if ((c0 | c1 | c2) === 255) return null
    const n = (c0 << 12) | (c1 << 6) | c2
    out[o++] = n >>> 10
    out[o++] = (n >>> 2) & 255
  }
  return out.slice(0, o)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function createJwksManager(
  options: string | URL | JwksOptions,
  nowMs: () => number,
): JwksManager {
  const config: JwksOptions = typeof options === "string" || options instanceof URL
    ? { url: options }
    : options
  if (config === null || typeof config !== "object") {
    throw new TypeError("jwt jwks must be a URL string, URL, or options object")
  }
  let url: URL
  try {
    url = config.url instanceof URL ? config.url : new URL(String(config.url))
  } catch {
    throw new TypeError("jwt jwks url must be a valid URL")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("jwt jwks url must use http or https")
  }
  const fetcher: JwtFetcher = config.fetcher ?? ((input, init) => fetch(input, init))
  if (typeof fetcher !== "function") throw new TypeError("jwt jwks fetcher must be a function")
  const cacheTtlMs = config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  if (typeof cacheTtlMs !== "number" || !Number.isFinite(cacheTtlMs) || cacheTtlMs <= 0) {
    throw new TypeError("jwt jwks cacheTtlMs must be a finite number > 0")
  }
  const minRefreshIntervalMs = config.minRefreshIntervalMs ?? DEFAULT_MIN_REFRESH_MS
  if (
    typeof minRefreshIntervalMs !== "number" ||
    !Number.isFinite(minRefreshIntervalMs) ||
    minRefreshIntervalMs < 0
  ) {
    throw new TypeError("jwt jwks minRefreshIntervalMs must be a finite number >= 0")
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("jwt jwks timeoutMs must be a finite number > 0")
  }
  const maxBytes = config.maxBytes ?? DEFAULT_MAX_BYTES
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("jwt jwks maxBytes must be a positive integer")
  }
  const maxKeys = config.maxKeys ?? DEFAULT_MAX_KEYS
  if (!Number.isInteger(maxKeys) || maxKeys < 1) {
    throw new TypeError("jwt jwks maxKeys must be a positive integer")
  }

  let cache: JwksCache | null = null
  let inFlight: Promise<boolean> | null = null
  let lastUnknownRefreshAt = Number.NEGATIVE_INFINITY
  let lastFailureAt = Number.NEGATIVE_INFINITY

  const importEntryKey = (
    entry: JwksKeyEntry,
    alg: AsymmetricAlgorithm,
  ): Promise<CryptoKey | null> => {
    let cached = entry.imported.get(alg)
    if (cached === undefined) {
      cached = (async () => {
        try {
          if (!jwkMatchesAlgorithm(entry.jwk, alg)) return null
          if (entry.alg !== undefined && entry.alg !== alg) return null
          const importAlgorithm =
            alg === "RS256"
              ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
              : { name: "ECDSA", namedCurve: "P-256" }
          return await crypto.subtle.importKey(
            "jwk",
            entry.jwk as any,
            importAlgorithm,
            false,
            ["verify"],
          )
        } catch {
          return null
        }
      })()
      entry.imported.set(alg, cached)
    }
    return cached
  }

  const verifyEntries = async (
    entries: JwksKeyEntry[],
    alg: AsymmetricAlgorithm,
    signingInput: Uint8Array,
    signature: Uint8Array,
  ): Promise<boolean> => {
    for (const entry of entries) {
      const key = await importEntryKey(entry, alg)
      if (key && (await verifyAsymmetric(alg, key, signature, signingInput))) return true
    }
    return false
  }

  const selectEntries = (
    entries: JwksKeyEntry[],
    alg: AsymmetricAlgorithm,
    kid: string | undefined,
  ): JwksKeyEntry[] => {
    const compatible = entries.filter((entry) => {
      if (entry.alg !== undefined && entry.alg !== alg) return false
      if (alg === "RS256") return entry.kty === "RSA"
      return entry.kty === "EC" && entry.jwk.crv === "P-256"
    })
    if (kid !== undefined) return compatible.filter((entry) => entry.kid === kid)
    // No kid in the token: only unambiguous single-key keysets are usable.
    return compatible.length === 1 ? compatible : []
  }

  const tryCache = async (
    alg: AsymmetricAlgorithm,
    kid: string | undefined,
    signingInput: Uint8Array,
    signature: Uint8Array,
  ): Promise<{ found: boolean; valid: boolean }> => {
    if (cache === null) return { found: false, valid: false }
    if (nowMs() - cache.fetchedAt >= cacheTtlMs) return { found: false, valid: false }
    const candidates = selectEntries(cache.entries, alg, kid)
    if (candidates.length === 0) return { found: false, valid: false }
    const valid = await verifyEntries(candidates, alg, signingInput, signature)
    return { found: true, valid }
  }

  const parseJwks = (data: unknown): JwksKeyEntry[] | null => {
    if (!isPlainObject(data) || !Array.isArray(data.keys)) return null
    if (data.keys.length > maxKeys) return null
    const entries: JwksKeyEntry[] = []
    for (const raw of data.keys) {
      if (!isPlainObject(raw)) continue
      if (typeof raw.kty !== "string") continue
      if (raw.use !== undefined && raw.use !== "sig") continue
      if (raw.key_ops !== undefined) {
        if (!Array.isArray(raw.key_ops) || !raw.key_ops.includes("verify")) continue
      }
      if (raw.kid !== undefined && (typeof raw.kid !== "string" || raw.kid.length === 0)) continue
      if (raw.alg !== undefined && typeof raw.alg !== "string") continue
      entries.push({
        kid: raw.kid as string | undefined,
        kty: raw.kty,
        alg: raw.alg as string | undefined,
        jwk: raw,
        imported: new Map(),
      })
    }
    return entries.length > 0 ? entries : null
  }

  const fetchJwks = (): Promise<boolean> => {
    if (inFlight !== null) return inFlight
    const task = (async (): Promise<boolean> => {
      try {
        const response = await fetchWithTimeout(url, fetcher, timeoutMs)
        if (!response || !response.ok) {
          lastFailureAt = nowMs()
          return false
        }
        const text = await readBoundedText(response, maxBytes)
        if (text === null) {
          lastFailureAt = nowMs()
          return false
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          lastFailureAt = nowMs()
          return false
        }
        const entries = parseJwks(parsed)
        if (entries === null) {
          lastFailureAt = nowMs()
          return false
        }
        cache = { entries, fetchedAt: nowMs() }
        return true
      } catch {
        lastFailureAt = nowMs()
        return false
      } finally {
        inFlight = null
      }
    })()
    inFlight = task
    return task
  }

  return {
    async verify(alg, kid, signingInput, signature) {
      const now = nowMs()
      const cached = await tryCache(alg, kid, signingInput, signature)
      if (cached.found) return cached.valid

      const cacheFresh = cache !== null && now - cache.fetchedAt < cacheTtlMs
      if (cacheFresh) {
        // Unknown kid (or no usable candidate) with a fresh cache: one
        // throttled refresh, sharing any in-flight fetch.
        if (inFlight !== null) {
          const ok = await inFlight
          if (!ok) return false
          const after = await tryCache(alg, kid, signingInput, signature)
          return after.found && after.valid
        }
        if (now - lastUnknownRefreshAt < minRefreshIntervalMs) return false
        lastUnknownRefreshAt = now
        const ok = await fetchJwks()
        if (!ok) return false
        const after = await tryCache(alg, kid, signingInput, signature)
        return after.found && after.valid
      }

      // Cache empty or expired: fetch (or join an in-flight fetch), with a
      // failure cooldown so an unreachable endpoint cannot be hammered.
      if (inFlight !== null) {
        const ok = await inFlight
        if (!ok) return false
        const after = await tryCache(alg, kid, signingInput, signature)
        return after.found && after.valid
      }
      if (now - lastFailureAt < minRefreshIntervalMs) return false
      const ok = await fetchJwks()
      if (!ok) return false
      const after = await tryCache(alg, kid, signingInput, signature)
      return after.found && after.valid
    },
  }
}

async function fetchWithTimeout(
  url: URL,
  fetcher: JwtFetcher,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error("jwks fetch timed out"))
    }, timeoutMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })
  try {
    return await Promise.race([
      fetcher(url.href, {
        headers: { accept: "application/json" },
        signal: controller.signal,
      }),
      timeout,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  const contentLength = response.headers.get("content-length")
  if (contentLength !== null) {
    const length = Number(contentLength)
    if (Number.isFinite(length) && length > maxBytes) {
      try {
        await response.body?.cancel()
      } catch {
        // ignore cancellation failures
      }
      return null
    }
  }
  if (response.body === null) {
    const text = await response.text()
    return UTF8.encode(text).byteLength > maxBytes ? null : text
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          try {
            await reader.cancel()
          } catch {
            // ignore cancellation failures
          }
          return null
        }
        chunks.push(value)
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // ignore release failures
    }
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return UTF8_FATAL.decode(bytes)
  } catch {
    return null
  }
}
