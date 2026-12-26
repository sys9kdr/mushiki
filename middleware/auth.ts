import type { Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"

export type AuthState<User> = { user?: User }

export type AuthenticateOptions = {
  getToken?: (req: Request) => string | null
  unauthorized?: () => Response | Promise<Response>
}

// RFC 9110 §15.5.2: a 401 response MUST carry a WWW-Authenticate challenge.
function defaultUnauthorized(): Response {
  return errorResponse(401, "Unauthorized", {
    headers: { "WWW-Authenticate": "Bearer" },
  })
}

export function authenticate<User = unknown>(
  verify: (
    token: string,
    req: Request,
  ) => User | null | undefined | Promise<User | null | undefined>,
  options: AuthenticateOptions = {},
): Middleware<AuthState<User>> {
  const { getToken = bearerToken, unauthorized = defaultUnauthorized } = options

  return markSingleNext((ctx, next) => {
    try {
      const req = ctx.req
      const token = getToken(req)
      if (!token) return unauthorized()

      // Contract: an invalid token is signalled by returning null/undefined.
      // A throwing verify() is a server-side failure and propagates as a 500.
      const user = verify(token, req)
      if (user instanceof Promise) {
        return user.then((resolved) => {
          if (resolved === null || resolved === undefined) return unauthorized()
          ctx.state.user = resolved
          return next(ctx)
        })
      }
      if (user === null || user === undefined) return unauthorized()

      ctx.state.user = user
      return next(ctx)
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

export type AuthorizeOptions = {
  unauthorized?: () => Response | Promise<Response>
  forbidden?: () => Response | Promise<Response>
}

export function authorize(
  check: (user: any) => boolean | Promise<boolean>,
  options: AuthorizeOptions = {},
): Middleware<{ user?: any }> {
  const {
    unauthorized = defaultUnauthorized,
    forbidden = () => errorResponse(403, "Forbidden"),
  } = options

  return markSingleNext((ctx, next) => {
    try {
      // null is "no authenticated user" just like undefined (optional-auth
      // middleware commonly sets state.user = null for anonymous requests).
      const user = ctx.state.user
      if (user === null || user === undefined) {
        return unauthorized()
      }
      const allowed = check(user)
      if (allowed instanceof Promise) {
        return allowed.then((ok) => (ok ? next(ctx) : forbidden()))
      }
      if (!allowed) return forbidden()
      return next(ctx)
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

export function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization")
  if (!header) return null
  // Auth scheme names are case-insensitive (RFC 9110 §11.1) and Bearer
  // allows 1*SP before the credential (RFC 6750 §2.1). The credential
  // itself must not contain whitespace.
  const length = header.length
  if (length < 8) return null
  if (
    (header.charCodeAt(0) | 32) !== 98 ||
    (header.charCodeAt(1) | 32) !== 101 ||
    (header.charCodeAt(2) | 32) !== 97 ||
    (header.charCodeAt(3) | 32) !== 114 ||
    (header.charCodeAt(4) | 32) !== 101 ||
    (header.charCodeAt(5) | 32) !== 114 ||
    header.charCodeAt(6) !== 32
  ) {
    return null
  }
  let start = 7
  while (start < length && header.charCodeAt(start) === 32) start++
  if (start >= length) return null
  for (let i = start; i < length; i++) {
    const code = header.charCodeAt(i)
    if (code === 32 || (code >= 9 && code <= 13)) return null
    if (code > 127) return BEARER_TOKEN.exec(header)?.[1] ?? null
  }
  return header.slice(start)
}

const BEARER_TOKEN = /^Bearer +(\S+)$/i

// --- basicAuth -------------------------------------------------------------

export type BasicAuthCredentials = { username: string; password: string }

export type BasicAuthVerify<User> = (
  username: string,
  password: string,
  req: Request,
) => User | null | undefined | Promise<User | null | undefined>

export type BasicAuthOptions = {
  /** Realm advertised in `WWW-Authenticate`. Default `"Restricted"`. */
  realm?: string
  /** Override the default 401 challenge response. */
  unauthorized?: () => Response | Promise<Response>
}

export type BasicAuthUser = { username: string }

const MAX_BASIC_HEADER_LENGTH = 8192
const BASIC_BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const BASIC_BASE64_DECODE = new Uint8Array(256).fill(255)
for (let i = 0; i < BASIC_BASE64.length; i++) {
  BASIC_BASE64_DECODE[BASIC_BASE64.charCodeAt(i)] = i
}
const UTF8 = new TextEncoder()
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true })

/**
 * HTTP Basic authentication. Pass either static credentials (compared in
 * constant time) or a `verify(username, password, req)` callback. On success
 * `ctx.state.user` is set (`{ username }` for static credentials, or the
 * callback's return value); missing, malformed, or invalid credentials get
 * `401` with a `Basic realm="..."` challenge and never invoke the handler.
 */
export function basicAuth(
  credentials: BasicAuthCredentials,
  options?: BasicAuthOptions,
): Middleware<AuthState<BasicAuthUser>>
export function basicAuth<User>(
  verify: BasicAuthVerify<User>,
  options?: BasicAuthOptions,
): Middleware<AuthState<User>>
export function basicAuth<User>(
  source: BasicAuthCredentials | BasicAuthVerify<User>,
  options: BasicAuthOptions = {},
): Middleware<AuthState<User | BasicAuthUser>> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("basicAuth options must be an object")
  }
  const realm = options.realm ?? "Restricted"
  if (typeof realm !== "string" || /[\r\n\u0000-\u001f\u007f]/.test(realm)) {
    throw new TypeError("basicAuth realm must be a string without control characters")
  }
  const escapedRealm = realm.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
  const unauthorized =
    options.unauthorized ??
    (() =>
      errorResponse(401, "Unauthorized", {
        headers: {
          "WWW-Authenticate": `Basic realm="${escapedRealm}"`,
          "Cache-Control": "no-store",
        },
      }))

  if (typeof source !== "function") {
    if (source === null || typeof source !== "object") {
      throw new TypeError("basicAuth credentials must be an object or verify function")
    }
    const { username, password } = source as BasicAuthCredentials
    if (
      typeof username !== "string" ||
      typeof password !== "string" ||
      username.length === 0 ||
      password.length === 0
    ) {
      throw new TypeError("basicAuth credentials require non-empty username and password strings")
    }
    const expectedUsername = UTF8.encode(username)
    const expectedPassword = UTF8.encode(password)
    return markSingleNext((ctx, next) => {
      try {
        const req = ctx.req
        const credentials = parseBasicCredentials(req)
        if (!credentials) return unauthorized()

        // Always compare both fields so a wrong username and a wrong password
        // are indistinguishable and neither leaks through short-circuiting.
        const userOk = timingSafeEqualBytes(UTF8.encode(credentials.username), expectedUsername)
        const passOk = timingSafeEqualBytes(UTF8.encode(credentials.password), expectedPassword)
        if (!(userOk && passOk)) return unauthorized()
        ctx.state.user = { username: credentials.username } as User | BasicAuthUser
        return next(ctx)
      } catch (error) {
        return Promise.reject(error)
      }
    })
  }

  const verify = source as BasicAuthVerify<User>
  return markSingleNext((ctx, next) => {
    try {
      const req = ctx.req
      const credentials = parseBasicCredentials(req)
      if (!credentials) return unauthorized()

      const user = verify(credentials.username, credentials.password, req)
      if (user instanceof Promise) {
        return user.then((resolved) => {
          if (resolved === null || resolved === undefined) return unauthorized()
          ctx.state.user = resolved
          return next(ctx)
        })
      }
      if (user === null || user === undefined) return unauthorized()
      ctx.state.user = user
      return next(ctx)
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

function parseBasicCredentials(
  req: Request,
): { username: string; password: string } | null {
  const header = req.headers.get("authorization")
  if (!header || header.length > MAX_BASIC_HEADER_LENGTH) return null
  // Scheme is case-insensitive; duplicate headers are joined with ", " by
  // Headers and rejected by the anchored pattern.
  const match = /^Basic +(\S+)$/i.exec(header)
  if (!match) return null
  const encoded = match[1]
  if (encoded === undefined) return null
  const bytes = base64Decode(encoded)
  if (!bytes) return null
  let decoded: string
  try {
    decoded = UTF8_FATAL.decode(bytes)
  } catch {
    return null
  }
  const colon = decoded.indexOf(":")
  if (colon === -1) return null
  return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) }
}

// --- apiKey ----------------------------------------------------------------

export type ApiKeyUser = { apiKey: true }

export type ApiKeyVerify<User> = (
  key: string,
  req: Request,
) => User | null | undefined | Promise<User | null | undefined>

export type ApiKeyOptions<User = ApiKeyUser> = {
  /** Static accepted key(s), compared in constant time. */
  key?: string | readonly string[]
  /** Dynamic key lookup/verification callback. */
  verify?: ApiKeyVerify<User>
  /** Header to read. Default `"x-api-key"`; `false`/`null` disables. */
  header?: string | false | null
  /** Query parameter to read when no header value is present. Default off. */
  query?: string | false | null
  /** Custom extractor; overrides header/query. */
  extract?: (req: Request) => string | null | undefined
  /** Override the default 401 response. */
  unauthorized?: () => Response | Promise<Response>
  /** Maximum credential length in characters. Default 4096. */
  maxLength?: number
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/**
 * API key authentication. Extracts the key from a header (`x-api-key` by
 * default), an optional query parameter, or a custom `extract` callback, and
 * checks it against static `key`/`keys` (constant-time) or a `verify`
 * callback. Valid keys set `ctx.state.user`; invalid or missing ones get 401
 * without invoking the handler. Failure responses contain no key material.
 */
export function apiKey<User>(
  options: ApiKeyOptions<User> & { verify: ApiKeyVerify<User>; key?: undefined },
): Middleware<AuthState<User>>
export function apiKey(
  options: ApiKeyOptions<ApiKeyUser> & {
    key: string | readonly string[]
    verify?: undefined
  },
): Middleware<AuthState<ApiKeyUser>>
export function apiKey(
  options: ApiKeyOptions<any> = {},
): Middleware<AuthState<any>> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("apiKey options must be an object")
  }
  const keyOption = options.key
  const verifyOption = options.verify
  const hasKey = keyOption !== undefined
  const hasVerify = verifyOption !== undefined
  if (hasKey === hasVerify) {
    throw new TypeError("apiKey requires exactly one of key or verify")
  }
  if (hasVerify && typeof verifyOption !== "function") {
    throw new TypeError("apiKey verify must be a function")
  }
  if (options.extract !== undefined && typeof options.extract !== "function") {
    throw new TypeError("apiKey extract must be a function")
  }

  let keys: string[] | undefined
  if (hasKey) {
    const raw = typeof keyOption === "string" ? [keyOption] : keyOption
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new TypeError("apiKey key must be a non-empty string or array of strings")
    }
    for (const key of raw) {
      if (typeof key !== "string" || key.length === 0) {
        throw new TypeError("apiKey keys must be non-empty strings")
      }
    }
    keys = [...raw]
  }

  const headerOption = options.header === undefined ? "x-api-key" : options.header
  let headerName: string | null = null
  if (headerOption !== false && headerOption !== null) {
    if (typeof headerOption !== "string" || !HEADER_NAME.test(headerOption)) {
      throw new TypeError("apiKey header must be a valid header name, false, or null")
    }
    headerName = headerOption.toLowerCase()
  }
  const queryOption = options.query ?? false
  let queryName: string | null = null
  if (queryOption !== false && queryOption !== null) {
    if (typeof queryOption !== "string" || queryOption.length === 0) {
      throw new TypeError("apiKey query must be a non-empty string, false, or null")
    }
    queryName = queryOption
  }
  const extract = options.extract
  if (!extract && headerName === null && queryName === null) {
    throw new TypeError("apiKey requires a header, query, or extract source")
  }
  const maxLength = options.maxLength ?? 4096
  if (!Number.isInteger(maxLength) || maxLength < 1) {
    throw new TypeError("apiKey maxLength must be a positive integer")
  }

  const unauthorized =
    options.unauthorized ??
    (() =>
      errorResponse(401, "Unauthorized", {
        headers: { "Cache-Control": "no-store" },
      }))

  let extractRaw: (req: Request) => unknown
  if (extract !== undefined) {
    extractRaw = extract
  } else if (headerName !== null && queryName !== null) {
    const header = headerName
    const query = queryName
    extractRaw = (req) => {
      const raw = req.headers.get(header)
      if (raw !== null) {
        // Duplicate headers are joined with ", " by Headers; treat that as
        // ambiguous rather than trying either value.
        return raw.length === 0 || raw.includes(",") ? null : raw
      }
      return readQueryKey(req, query)
    }
  } else if (headerName !== null) {
    const header = headerName
    extractRaw = (req) => {
      const raw = req.headers.get(header)
      if (raw === null) return null
      return raw.length === 0 || raw.includes(",") ? null : raw
    }
  } else {
    const query = queryName
    if (query === null) {
      throw new TypeError("apiKey requires a header, query, or extract source")
    }
    extractRaw = (req) => readQueryKey(req, query)
  }
  const extractKey = (req: Request): string | null => {
    const value = extractRaw(req)
    if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
      return null
    }
    return value
  }

  if (keys !== undefined) {
    const encodedKeys = keys.map((key) => UTF8.encode(key))
    return markSingleNext((ctx, next) => {
      try {
        const req = ctx.req
        const candidate = extractKey(req)
        if (candidate === null) return unauthorized()
        const candidateBytes = UTF8.encode(candidate)
        let matched = false
        // Compare every configured key (no short-circuit) for constant-time
        // behavior across multi-key rotations.
        for (const key of encodedKeys) {
          matched = timingSafeEqualBytes(candidateBytes, key) || matched
        }
        if (!matched) return unauthorized()
        ctx.state.user = { apiKey: true }
        return next(ctx)
      } catch (error) {
        return Promise.reject(error)
      }
    })
  }

  if (typeof verifyOption !== "function") {
    throw new TypeError("apiKey verify must be a function")
  }
  const verify = verifyOption
  return markSingleNext((ctx, next) => {
    try {
      const req = ctx.req
      const candidate = extractKey(req)
      if (candidate === null) return unauthorized()

      const user = verify(candidate, req)
      if (user instanceof Promise) {
        return user.then((resolved) => {
          if (resolved === null || resolved === undefined) return unauthorized()
          ctx.state.user = resolved
          return next(ctx)
        })
      }
      if (user === null || user === undefined) return unauthorized()
      ctx.state.user = user
      return next(ctx)
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

function readQueryKey(req: Request, name: string): string | null {
  let url: URL
  try {
    url = new URL(req.url)
  } catch {
    return null
  }
  const values = url.searchParams.getAll(name)
  if (values.length !== 1) return null
  return values[0] ?? null
}

// --- shared credential helpers ---------------------------------------------

/**
 * Constant-time-ish comparison of two strings via UTF-8 bytes. Length is
 * folded into the accumulator and every byte up to the longer length is
 * visited so mismatched lengths do not short-circuit the loop.
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  return timingSafeEqualBytes(UTF8.encode(a), UTF8.encode(b))
}

function timingSafeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
  const length = Math.max(left.length, right.length)
  let diff = left.length ^ right.length
  for (let i = 0; i < length; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0)
  }
  return diff === 0
}

function base64Decode(value: string): Uint8Array | null {
  const length = value.length
  if (length === 0 || (length & 3) === 1) return null
  // Standard base64: only trailing '=' padding is allowed.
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
    const c0 = BASIC_BASE64_DECODE[value.charCodeAt(i)] ?? 255
    const c1 = BASIC_BASE64_DECODE[value.charCodeAt(i + 1)] ?? 255
    const c2 = BASIC_BASE64_DECODE[value.charCodeAt(i + 2)] ?? 255
    const c3 = BASIC_BASE64_DECODE[value.charCodeAt(i + 3)] ?? 255
    if ((c0 | c1 | c2 | c3) === 255) return null
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    out[o++] = n >>> 16
    out[o++] = (n >>> 8) & 255
    out[o++] = n & 255
    i += 4
  }
  const rem = end - i
  if (rem === 2) {
    const c0 = BASIC_BASE64_DECODE[value.charCodeAt(i)] ?? 255
    const c1 = BASIC_BASE64_DECODE[value.charCodeAt(i + 1)] ?? 255
    if ((c0 | c1) === 255) return null
    out[o++] = (c0 << 2) | (c1 >>> 4)
  } else if (rem === 3) {
    const c0 = BASIC_BASE64_DECODE[value.charCodeAt(i)] ?? 255
    const c1 = BASIC_BASE64_DECODE[value.charCodeAt(i + 1)] ?? 255
    const c2 = BASIC_BASE64_DECODE[value.charCodeAt(i + 2)] ?? 255
    if ((c0 | c1 | c2) === 255) return null
    const n = (c0 << 12) | (c1 << 6) | c2
    out[o++] = n >>> 10
    out[o++] = (n >>> 2) & 255
  }
  return out.slice(0, o)
}
