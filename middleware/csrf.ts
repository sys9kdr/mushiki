import type { Context, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"

export type CsrfMode = "origin" | "token" | "both"

export type CsrfTokenEncoding = "base64" | "base64url" | "hex"

export type CsrfTokenAlgorithm =
  | "blake2b256"
  | "blake2b512"
  | "sha256"
  | "sha384"
  | "sha512"
  | "sha512-256"

export type CsrfTokenSourceMode = "header" | "body" | "both" | "form"

export type CsrfTokenSourceOptions = {
  header?: string | boolean
  formField?: string | boolean
  bodyField?: string | boolean
  body?: string | boolean
  form?: string | boolean
}

export type CsrfTokenExtractor = (
  ctx: Context<any>,
) => string | null | undefined | Promise<string | null | undefined>

export type CsrfTokenSource =
  | CsrfTokenSourceMode
  | CsrfTokenSourceOptions
  | CsrfTokenExtractor

export type CsrfSessionId<State = any> =
  | string
  | ((ctx: Context<State>) => string | null | undefined)

export type CsrfTokenOptions<State = any> = {
  /**
   * Signing secret(s) for Bun.CSRF. Required in production; outside
   * production omitting it falls back to Bun's per-process random default
   * secret (with a one-time warning), which breaks across restarts and
   * multiple instances. An array rotates: generation uses the first secret
   * and verification tries each in order.
   */
  secret?: string | string[]
  /**
   * Bind tokens to the requesting principal (session id, user id, ...).
   * A token generated for one session id only verifies for that same id.
   */
  sessionId?: CsrfSessionId<State>
  /** Lifetime of generated tokens in milliseconds (Bun default: 24 hours). */
  expiresIn?: number
  /**
   * Maximum accepted token age in milliseconds (Bun default: 24 hours).
   * On `csrfToken()`, used as the generated lifetime when `expiresIn` is
   * omitted.
   */
  maxAge?: number
  /** Token encoding. Default Bun's `"base64url"`. */
  encoding?: CsrfTokenEncoding
  /** HMAC algorithm. Default Bun's `"sha256"`. */
  algorithm?: CsrfTokenAlgorithm
  /**
   * When `sessionId` is configured but resolves to `undefined`, `null`, or
   * `""`, refuse to generate a token instead of falling back to an unbound
   * token. Set to `true` to explicitly opt back into the legacy fallback.
   */
  allowMissingSessionId?: boolean
}

export type CsrfOptions = {
  /**
   * `"origin"` (default) preserves the Origin / Fetch-Metadata check only.
   * `"token"` verifies a Bun.CSRF token on unsafe methods. `"both"`
   * requires both the origin check and a valid token.
   */
  mode?: CsrfMode
  /**
   * Exact serialized origins allowed to make state-changing requests in
   * addition to the request's own origin, e.g. `"https://app.example.com"`
   * (no path, no trailing slash, no `"*"`). For sibling-subdomain or
   * separate-frontend deployments.
   */
  allowedOrigins?: string[]
  /**
   * Allow unsafe requests that carry no Origin, Sec-Fetch-Site, or Referer
   * at all (default false). Non-browser clients (curl, native apps) send
   * none of these; they also do not attach cookies ambiently, so allowing
   * them is usually safe — but it also allows ancient browsers and
   * header-stripping proxies through unchecked.
   */
  allowMissingOrigin?: boolean
  /**
   * Allow `Sec-Fetch-Site: same-site` when no Origin header is present
   * (default false). Same-site includes sibling subdomains, so a compromised
   * sibling could otherwise POST cross-origin; modern browsers send Origin
   * on POST, making this case rare. Requests with an Origin are always
   * judged by the Origin, not by Sec-Fetch-Site.
   */
  allowSameSite?: boolean
  /** Custom rejection response. Default: `403 Forbidden`. */
  onForbidden?: (ctx: Context) => Response | Promise<Response>
  /** Token mode signing secret(s). See `CsrfTokenOptions.secret`. */
  secret?: string | string[]
  /** Token mode session/principal binding. See `CsrfTokenOptions.sessionId`. */
  sessionId?: CsrfSessionId
  /**
   * When `sessionId` is configured but resolves to `undefined`, `null`, or
   * `""`, reject verification (and `csrfToken()` generation) instead of
   * falling back to unbound tokens. Set to `true` to opt out explicitly.
   */
  allowMissingSessionId?: boolean
  /**
   * Maximum bytes read from an unparsed form/multipart request body to find
   * a token (default 16 KiB). Oversize bodies fail verification without
   * buffering the whole body; a token in the header is still accepted.
   */
  tokenBodyLimit?: number
  /** Token mode generated-token lifetime in milliseconds. */
  expiresIn?: number
  /** Token mode maximum accepted token age in milliseconds. */
  maxAge?: number
  /** Token mode token encoding. */
  encoding?: CsrfTokenEncoding
  /** Token mode HMAC algorithm. */
  algorithm?: CsrfTokenAlgorithm
  /**
   * Where unsafe requests may carry the token. Default `"both"`: the
   * `x-csrf-token` header and the `_csrf` form field. A string selects a
   * preset, an object customizes/disable either source, or a function is a
   * custom extractor `(ctx) => token | Promise<token>`.
   */
  tokenSource?: CsrfTokenSource
  /** Alias for configuring the header token source directly. */
  header?: string | boolean
  /** Alias for configuring the header token source directly. */
  headerName?: string | boolean
  /** Alias for configuring the form body field directly. */
  formField?: string | boolean
  /** Alias for configuring the form body field directly. */
  bodyField?: string | boolean
}

const DEFAULT_CSRF_HEADER = "x-csrf-token"
const DEFAULT_CSRF_FORM_FIELD = "_csrf"
const DEFAULT_TOKEN_BODY_LIMIT = 16 * 1024
const UTF8_DECODER = new TextDecoder()
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const ENCODINGS = new Set<CsrfTokenEncoding>(["base64", "base64url", "hex"])
const ALGORITHMS = new Set<CsrfTokenAlgorithm>([
  "blake2b256",
  "blake2b512",
  "sha256",
  "sha384",
  "sha512",
  "sha512-256",
])

const CSRF_CONFIG = Symbol("mushiki.csrf.config")

type ResolvedTokenSource = {
  header: string | false
  formField: string | false
  extractor?: CsrfTokenExtractor
}

type ResolvedTokenConfig = {
  secrets: string[] | undefined
  sessionId: CsrfSessionId | undefined
  allowMissingSessionId: boolean
  tokenBodyLimit: number
  expiresIn: number | undefined
  maxAge: number | undefined
  encoding: CsrfTokenEncoding | undefined
  algorithm: CsrfTokenAlgorithm | undefined
  source: ResolvedTokenSource
}

type CsrfContext = Context<any> & {
  [CSRF_CONFIG]?: () => ResolvedTokenConfig
}

/**
 * CSRF defense for cookie-authenticated apps, Origin / Fetch-Metadata
 * style (no tokens to issue or rotate). Safe methods pass. For unsafe
 * methods the first available signal decides, in order:
 *
 * 1. `Origin` — must equal the request URL's origin or an allowlisted one.
 *    (Stricter than Fetch-Metadata alone: a sibling subdomain is same-site
 *    but a different origin, and is rejected unless allowlisted.)
 * 2. `Sec-Fetch-Site` — `same-origin` / `none` pass, `cross-site` and
 *    unknown values fail, `same-site` needs `allowSameSite`.
 * 3. `Referer` — its origin must match like `Origin`.
 * 4. No signal at all — fails unless `allowMissingOrigin`.
 *
 * This complements, not replaces, `SameSite` session cookies: Lax already
 * blocks cross-site POST cookies in modern browsers, this covers same-site
 * attackers, older browsers, and `SameSite=None` deployments.
 *
 * `mode: "token"` or `"both"` adds Bun.CSRF token verification on unsafe
 * methods (Bun's native HMAC-signed tokens, with optional `sessionId`
 * binding and expiry). Safe methods still pass. Tokens are never added to
 * responses or logs; call `csrfToken(ctx, options?)` when rendering forms.
 */
export function csrf(options: CsrfOptions = {}): Middleware {
  if (options === null || typeof options !== "object") {
    throw new TypeError("csrf options must be an object")
  }
  const mode = options.mode === undefined ? "origin" : options.mode
  if (mode !== "origin" && mode !== "token" && mode !== "both") {
    throw new TypeError('csrf mode must be "origin", "token", or "both"')
  }
  const {
    allowedOrigins = [],
    allowMissingOrigin = false,
    allowSameSite = false,
    onForbidden = () => errorResponse(403, "Forbidden"),
  } = options

  if (!Array.isArray(allowedOrigins)) {
    throw new TypeError("csrf allowedOrigins must be an array of serialized origins")
  }
  for (const origin of allowedOrigins) assertSerializedOrigin(origin)
  if (typeof allowMissingOrigin !== "boolean") {
    throw new TypeError("csrf allowMissingOrigin must be a boolean")
  }
  if (typeof allowSameSite !== "boolean") {
    throw new TypeError("csrf allowSameSite must be a boolean")
  }
  if (typeof onForbidden !== "function") {
    throw new TypeError("csrf onForbidden must be a function")
  }
  const allowed = new Set(allowedOrigins)

  if (mode !== "origin") {
    return createTokenCsrf(
      options,
      mode,
      allowed,
      allowMissingOrigin,
      allowSameSite,
      onForbidden,
    )
  }

  return markSingleNext((ctx, next) => {
    try {
      if (isSafeMethod(ctx.req.method)) return next(ctx)
      if (isAllowed(ctx.req, allowed, allowMissingOrigin, allowSameSite)) return next(ctx)

      const response = onForbidden(ctx)
      if (response instanceof Promise) {
        return response.then((resolved) => {
          if (!(resolved instanceof Response)) {
            throw new TypeError("csrf onForbidden must return a Response")
          }
          return resolved
        })
      }
      if (!(response instanceof Response)) {
        throw new TypeError("csrf onForbidden must return a Response")
      }
      return response
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

function createTokenCsrf(
  options: CsrfOptions,
  mode: "token" | "both",
  allowed: Set<string>,
  allowMissingOrigin: boolean,
  allowSameSite: boolean,
  onForbidden: (ctx: Context) => Response | Promise<Response>,
): Middleware {
  const config: ResolvedTokenConfig = {
    secrets: resolveSecrets(options.secret, "csrf"),
    sessionId: assertSessionId(options.sessionId, "csrf"),
    allowMissingSessionId:
      assertBooleanOption(options.allowMissingSessionId, "csrf allowMissingSessionId") ?? false,
    tokenBodyLimit:
      assertTokenBodyLimit(options.tokenBodyLimit) ?? DEFAULT_TOKEN_BODY_LIMIT,
    expiresIn:
      options.expiresIn === undefined
        ? undefined
        : assertDuration(options.expiresIn, "csrf expiresIn"),
    maxAge:
      options.maxAge === undefined ? undefined : assertDuration(options.maxAge, "csrf maxAge"),
    encoding: assertEncoding(options.encoding, "csrf"),
    algorithm: assertAlgorithm(options.algorithm, "csrf"),
    source: resolveTokenSource(options),
  }
  if (config.expiresIn === undefined && config.maxAge !== undefined) {
    config.expiresIn = config.maxAge
  }
  if (config.maxAge === undefined && config.expiresIn !== undefined) {
    config.maxAge = config.expiresIn
  }
  // One accessor function shared by every request: no secret/token is
  // stored as a visible context property and cloning via spread keeps it.
  const configAccessor = () => config
  const extract = compileTokenExtractor(config.source, config.tokenBodyLimit)
  const verify = compileTokenVerifier(config)
  const processToken = (
    ctx: Context<any>,
    next: Next<any>,
  ): Response | Promise<Response> => {
    const extracted = extract(ctx)
    if (extracted instanceof Promise) {
      return extracted.then((token) => {
        if (token === undefined || !verify(ctx, token)) {
          return forbiddenResponse(ctx, onForbidden)
        }
        ;(ctx as CsrfContext)[CSRF_CONFIG] = configAccessor
        return next(ctx)
      })
    }
    if (extracted === undefined || !verify(ctx, extracted)) {
      return forbiddenResponse(ctx, onForbidden)
    }
    ;(ctx as CsrfContext)[CSRF_CONFIG] = configAccessor
    return next(ctx)
  }
  const handleUnsafe =
    mode === "both"
      ? (ctx: Context<any>, next: Next<any>): Response | Promise<Response> => {
          if (!isAllowed(ctx.req, allowed, allowMissingOrigin, allowSameSite)) {
            return forbiddenResponse(ctx, onForbidden)
          }
          return processToken(ctx, next)
        }
      : processToken

  return markSingleNext((ctx, next) => {
    try {
      if (isSafeMethod(ctx.req.method)) {
        ;(ctx as CsrfContext)[CSRF_CONFIG] = configAccessor
        return next(ctx)
      }
      return handleUnsafe(ctx, next)
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

function forbiddenResponse(
  ctx: Context<any>,
  onForbidden: (ctx: Context) => Response | Promise<Response>,
): Response | Promise<Response> {
  const response = onForbidden(ctx)
  if (response instanceof Promise) {
    return response.then((resolved) => {
      if (!(resolved instanceof Response)) {
        throw new TypeError("csrf onForbidden must return a Response")
      }
      return resolved
    })
  }
  if (!(response instanceof Response)) {
    throw new TypeError("csrf onForbidden must return a Response")
  }
  return response
}

function resolveSecrets(
  secret: string | string[] | undefined,
  who: "csrf" | "csrfToken",
): string[] | undefined {
  if (secret !== undefined) {
    const secrets = Array.isArray(secret) ? [...secret] : [secret]
    if (secrets.length === 0) {
      throw new TypeError(`${who} secret must be a non-empty string or array of strings`)
    }
    for (const value of secrets) {
      if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(`${who} secret must be a non-empty string or array of strings`)
      }
    }
    return secrets
  }
  if (process.env.NODE_ENV === "production") {
    throw new TypeError(
      `${who} token mode requires an explicit secret in production; pass secret (from the environment)`,
    )
  }
  warnDefaultSecretOnce()
  return undefined
}

let warnedDefaultSecret = false
function warnDefaultSecretOnce(): void {
  if (warnedDefaultSecret) return
  warnedDefaultSecret = true
  console.warn(
    "csrf token mode without an explicit secret uses Bun.CSRF's per-process random default " +
      "secret; set `secret` for multi-instance deployments or restarts.",
  )
}

function assertDuration(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer number of milliseconds`)
  }
  return value
}

function assertTokenBodyLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("csrf tokenBodyLimit must be a non-negative integer number of bytes")
  }
  return value
}

function assertBooleanOption(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "boolean") {
    throw new TypeError(`${label} must be a boolean`)
  }
  return value
}

function assertEncoding(
  value: unknown,
  who: string,
): CsrfTokenEncoding | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !ENCODINGS.has(value as CsrfTokenEncoding)) {
    throw new TypeError(`${who} encoding must be "base64", "base64url", or "hex"`)
  }
  return value as CsrfTokenEncoding
}

function assertAlgorithm(
  value: unknown,
  who: string,
): CsrfTokenAlgorithm | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !ALGORITHMS.has(value as CsrfTokenAlgorithm)) {
    throw new TypeError(
      `${who} algorithm must be one of blake2b256, blake2b512, sha256, sha384, sha512, sha512-256`,
    )
  }
  return value as CsrfTokenAlgorithm
}

function assertSessionId(
  value: unknown,
  who: string,
): CsrfSessionId | undefined {
  if (value === undefined) return undefined
  if (typeof value === "function") return value as CsrfSessionId
  if (typeof value === "string" && value.length > 0) return value
  throw new TypeError(`${who} sessionId must be a function or non-empty string`)
}

function resolveSessionId(
  sessionId: CsrfSessionId | undefined,
  ctx: Context<any>,
): string | undefined {
  if (sessionId === undefined) return undefined
  const value = typeof sessionId === "function" ? sessionId(ctx) : sessionId
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value !== "string") {
    throw new TypeError("csrf sessionId must return a string, null, or undefined")
  }
  return value
}

function applyHeaderSource(current: string | false, value: unknown): string | false {
  if (value === undefined) return current
  if (value === false) return false
  if (value === true) return DEFAULT_CSRF_HEADER
  if (typeof value === "string" && value.length > 0 && HEADER_NAME.test(value)) {
    return value
  }
  throw new TypeError(
    `csrf header token source must be a valid header name, true, or false: ${JSON.stringify(value)}`,
  )
}

function applyFormSource(current: string | false, value: unknown): string | false {
  if (value === undefined) return current
  if (value === false) return false
  if (value === true) return DEFAULT_CSRF_FORM_FIELD
  if (typeof value === "string" && value.length > 0) return value
  throw new TypeError(
    `csrf form field token source must be a non-empty string, true, or false: ${JSON.stringify(value)}`,
  )
}

function resolveTokenSource(options: CsrfOptions): ResolvedTokenSource {
  let header: string | false = DEFAULT_CSRF_HEADER
  let formField: string | false = DEFAULT_CSRF_FORM_FIELD
  let extractor: CsrfTokenExtractor | undefined

  const source = options.tokenSource
  if (source !== undefined) {
    if (typeof source === "function") {
      extractor = source
      header = false
      formField = false
    } else if (typeof source === "string") {
      if (source === "header") {
        formField = false
      } else if (source === "body" || source === "form") {
        header = false
      } else if (source !== "both") {
        throw new TypeError('csrf tokenSource must be "header", "body", "both", an object, or a function')
      }
    } else if (source !== null && typeof source === "object" && !Array.isArray(source)) {
      header = applyHeaderSource(header, source.header)
      formField = applyFormSource(formField, source.formField)
      formField = applyFormSource(formField, source.bodyField)
      formField = applyFormSource(formField, source.body)
      formField = applyFormSource(formField, source.form)
    } else {
      throw new TypeError("csrf tokenSource must be a string, object, or function")
    }
  }

  header = applyHeaderSource(header, options.header)
  header = applyHeaderSource(header, options.headerName)
  formField = applyFormSource(formField, options.formField)
  formField = applyFormSource(formField, options.bodyField)

  if (extractor === undefined && header === false && formField === false) {
    throw new TypeError("csrf tokenSource must enable header, formField, or a custom extractor")
  }
  return { header, formField, extractor }
}

function normalizeToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function singleTokenValue(value: unknown): string | undefined {
  if (typeof value === "string") return normalizeToken(value)
  if (Array.isArray(value)) {
    if (value.length !== 1) return undefined
    return normalizeToken(value[0])
  }
  return undefined
}

function ownFieldToken(container: unknown, field: string): string | undefined {
  if (container === null || typeof container !== "object") return undefined
  if (!Object.hasOwn(container, field)) return undefined
  return singleTokenValue((container as Record<string, unknown>)[field])
}

function tokenFromParsedBody(body: unknown, field: string): string | undefined {
  if (body === null || typeof body !== "object") return undefined
  if (Object.hasOwn(body, "fields")) {
    const fields = (body as { fields?: unknown }).fields
    if (fields !== null && typeof fields === "object" && !Array.isArray(fields)) {
      const value = ownFieldToken(fields, field)
      if (value !== undefined) return value
    }
  }
  return ownFieldToken(body, field)
}

function contentTypeEssence(req: Request): string {
  const value = req.headers.get("content-type")
  if (value === null) return ""
  const semi = value.indexOf(";")
  return (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase()
}

function cancelReader(reader: { cancel(): Promise<unknown> }): void {
  try {
    reader.cancel().catch(() => {})
  } catch {
    // The stream may already be errored or closed.
  }
}

async function readBoundedBody(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array | null> {
  let reader: ReturnType<typeof stream.getReader>
  try {
    reader = stream.getReader()
  } catch {
    return null
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      const value = result.value
      if (value === undefined) continue
      total += value.byteLength
      if (total > limit) {
        cancelReader(reader)
        return null
      }
      chunks.push(value)
    }
  } catch {
    cancelReader(reader)
    return null
  }
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]!
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function replaceRequestWithBody(
  ctx: Context<any>,
  original: Request,
  bytes: Uint8Array,
): void {
  let replacement: Request
  try {
    replacement = new Request(original.url, {
      method: original.method,
      headers: original.headers,
      body: bytes.byteLength > 0 ? bytes : undefined,
      signal: original.signal,
    })
  } catch {
    return
  }
  ctx.req = replacement
}

function readRawBodyToken(
  ctx: Context<any>,
  field: string,
  limit: number,
): Promise<string | undefined> | undefined {
  const req = ctx.req
  const essence = contentTypeEssence(req)
  if (
    essence !== "application/x-www-form-urlencoded" &&
    essence !== "multipart/form-data"
  ) {
    return undefined
  }
  const rawLength = req.headers.get("content-length")
  if (rawLength !== null) {
    const declaredLength = Number(rawLength)
    if (Number.isFinite(declaredLength) && declaredLength > limit) return undefined
  }
  if (req.bodyUsed) return undefined
  const requestBody = req.body
  if (requestBody === null) return undefined
  const contentType = req.headers.get("content-type") ?? ""
  return readBoundedBody(requestBody, limit).then(
    (bytes) => {
      if (bytes === null) return undefined
      if (essence === "application/x-www-form-urlencoded") {
        let token: string | undefined
        try {
          const params = new URLSearchParams(UTF8_DECODER.decode(bytes))
          const values = params.getAll(field)
          if (values.length === 1) token = normalizeToken(values[0])
        } catch {
          return undefined
        }
        if (token === undefined) return undefined
        replaceRequestWithBody(ctx, req, bytes)
        return token
      }
      return new Response(bytes, {
        headers: { "content-type": contentType },
      })
        .formData()
        .then(
          (form) => {
            const values = form.getAll(field)
            if (values.length !== 1) return undefined
            const token = singleTokenValue(values[0])
            if (token === undefined) return undefined
            replaceRequestWithBody(ctx, req, bytes)
            return token
          },
          () => undefined,
        )
    },
    () => undefined,
  )
}

function readFormToken(
  ctx: Context<any>,
  field: string,
  limit: number,
): string | undefined | Promise<string | undefined> {
  const parsed = (ctx.state as { body?: unknown } | undefined)?.body
  if (parsed !== undefined) return tokenFromParsedBody(parsed, field)
  const raw = readRawBodyToken(ctx, field, limit)
  return raw === undefined ? undefined : raw
}

function compileTokenExtractor(
  source: ResolvedTokenSource,
  tokenBodyLimit: number,
): (ctx: Context<any>) => string | undefined | Promise<string | undefined> {
  const extractor = source.extractor
  if (extractor !== undefined) {
    return (ctx) => {
      const result = extractor(ctx)
      if (result instanceof Promise) {
        return result.then((value) => normalizeToken(value), () => undefined)
      }
      return normalizeToken(result)
    }
  }
  const header = source.header
  const formField = source.formField
  if (header !== false && formField !== false) {
    return (ctx) => {
      const headerToken = normalizeToken(ctx.req.headers.get(header))
      if (headerToken !== undefined) return headerToken
      return readFormToken(ctx, formField, tokenBodyLimit)
    }
  }
  if (header !== false) {
    return (ctx) => normalizeToken(ctx.req.headers.get(header))
  }
  if (formField !== false) {
    return (ctx) => readFormToken(ctx, formField, tokenBodyLimit)
  }
  return () => undefined
}

function compileTokenVerifier(
  config: ResolvedTokenConfig,
): (ctx: Context<any>, token: string) => boolean {
  const baseOptions: Bun.CSRFVerifyOptions = {}
  if (config.maxAge !== undefined) baseOptions.maxAge = config.maxAge
  if (config.encoding !== undefined) baseOptions.encoding = config.encoding
  if (config.algorithm !== undefined) baseOptions.algorithm = config.algorithm
  const constantSessionId = typeof config.sessionId === "string" ? config.sessionId : undefined
  if (constantSessionId !== undefined) baseOptions.sessionId = constantSessionId
  const sessionIdFn = typeof config.sessionId === "function" ? config.sessionId : undefined
  const allowMissingSessionId = config.allowMissingSessionId
  // Bun.CSRF.verify only reads the options object; freeze the shared
  // templates so no call can mutate options reused across requests. Only a
  // dynamic sessionId needs a per-request copy.
  const templates: readonly Bun.CSRFVerifyOptions[] =
    config.secrets === undefined
      ? [Object.freeze(baseOptions)]
      : config.secrets.map((secret) => Object.freeze({ ...baseOptions, secret }))

  const verifyWithTemplates = (token: string, sessionId: string | undefined): boolean => {
    if (sessionId === undefined) {
      for (const options of templates) {
        try {
          if (Bun.CSRF.verify(token, options)) return true
        } catch {
          return false
        }
      }
      return false
    }
    for (const options of templates) {
      const verifyOptions: Bun.CSRFVerifyOptions = { ...options, sessionId }
      try {
        if (Bun.CSRF.verify(token, verifyOptions)) return true
      } catch {
        return false
      }
    }
    return false
  }

  return (ctx, token) => {
    if (token.length === 0) return false
    if (sessionIdFn === undefined) return verifyWithTemplates(token, undefined)
    const sessionId = resolveSessionId(sessionIdFn, ctx)
    if (sessionId === undefined && !allowMissingSessionId) return false
    return verifyWithTemplates(token, sessionId)
  }
}

function isSafeMethod(method: string): boolean {
  return method === "GET" || method === "HEAD" || method === "OPTIONS"
}

/**
 * Generate a Bun.CSRF token for a form/JSX response, bound to the same
 * `sessionId` as the upstream `csrf({ mode: "token" | "both", ... })`
 * middleware. Calling it with no options reuses that middleware's secret,
 * session binding, expiry, and encoding/algorithm; explicit options
 * override individual fields. The token is returned only to the caller and
 * is never attached to responses or logged automatically.
 */
export function csrfToken<State = any>(
  ctx: Context<State>,
  options?: CsrfTokenOptions<State>,
): string {
  if (ctx === null || typeof ctx !== "object") {
    throw new TypeError("csrfToken requires a request context")
  }
  if (
    options !== undefined &&
    (options === null || typeof options !== "object")
  ) {
    throw new TypeError("csrfToken options must be an object")
  }
  const accessor = (ctx as CsrfContext)[CSRF_CONFIG]
  const base = typeof accessor === "function" ? accessor() : undefined

  if (base === undefined && options === undefined) {
    throw new TypeError(
      "csrfToken requires an upstream csrf() token-mode middleware or explicit options",
    )
  }

  let secrets: string[] | undefined
  if (options?.secret !== undefined) {
    secrets = resolveSecrets(options.secret, "csrfToken")
  } else if (base !== undefined) {
    secrets = base.secrets
  } else {
    secrets = resolveSecrets(undefined, "csrfToken")
  }

  const sessionId =
    options?.sessionId !== undefined
      ? assertSessionId(options.sessionId, "csrfToken")
      : base?.sessionId
  const allowMissingSessionId =
    options?.allowMissingSessionId !== undefined
      ? (assertBooleanOption(
          options.allowMissingSessionId,
          "csrfToken allowMissingSessionId",
        ) ?? false)
      : (base?.allowMissingSessionId ?? false)

  let expiresIn: number | undefined
  if (options?.expiresIn !== undefined) {
    expiresIn = assertDuration(options.expiresIn, "csrfToken expiresIn")
  } else if (options?.maxAge !== undefined) {
    expiresIn = assertDuration(options.maxAge, "csrfToken maxAge")
  } else {
    expiresIn = base?.expiresIn
  }

  const encoding =
    options?.encoding !== undefined
      ? assertEncoding(options.encoding, "csrfToken")
      : base?.encoding
  const algorithm =
    options?.algorithm !== undefined
      ? assertAlgorithm(options.algorithm, "csrfToken")
      : base?.algorithm

  const generateOptions: Bun.CSRFGenerateOptions = {}
  if (expiresIn !== undefined) generateOptions.expiresIn = expiresIn
  if (encoding !== undefined) generateOptions.encoding = encoding
  if (algorithm !== undefined) generateOptions.algorithm = algorithm
  const resolvedSessionId =
    typeof sessionId === "string" ? sessionId : resolveSessionId(sessionId, ctx)
  if (resolvedSessionId !== undefined) {
    generateOptions.sessionId = resolvedSessionId
  } else if (sessionId !== undefined && !allowMissingSessionId) {
    throw new TypeError(
      "csrfToken cannot generate a token: sessionId resolved to a missing value; " +
        "set allowMissingSessionId: true to generate an unbound token",
    )
  }

  return Bun.CSRF.generate(secrets?.[0], generateOptions)
}

function isAllowed(
  req: Request,
  allowed: Set<string>,
  allowMissingOrigin: boolean,
  allowSameSite: boolean,
): boolean {
  const origin = req.headers.get("origin")
  if (origin !== null) {
    // A serialized origin never contains whitespace or a comma; a comma
    // means duplicate Origin headers were joined by Headers. The opaque
    // origin "null" (sandboxed documents, redirects) never matches, and
    // cannot be allowlisted (rejected at construction). Reject these
    // before paying for URL parsing of the request target.
    if (origin === "null" || /[\s,]/.test(origin)) return false
  }

  let ownOrigin: string
  try {
    ownOrigin = new URL(req.url).origin
  } catch {
    return false
  }
  // Non-http(s) request targets serialize to the opaque origin "null";
  // an attacker-supplied `Origin: null` must never match it.
  if (ownOrigin === "null") return false

  if (origin !== null) return origin === ownOrigin || allowed.has(origin)

  const secFetchSite = req.headers.get("sec-fetch-site")
  if (secFetchSite !== null) {
    switch (secFetchSite.trim().toLowerCase()) {
      case "same-origin":
      case "none":
        return true
      case "same-site":
        return allowSameSite
      default:
        // "cross-site" and anything unrecognized: fail closed.
        return false
    }
  }

  const referer = req.headers.get("referer")
  if (referer !== null) {
    // A serialized URL has no raw whitespace; its presence means duplicate
    // Referer headers were joined ("https://app/x, https://evil"), whose
    // parse would misleadingly keep the first origin.
    if (/\s/.test(referer)) return false
    try {
      const refererOrigin = new URL(referer).origin
      return refererOrigin === ownOrigin || allowed.has(refererOrigin)
    } catch {
      return false
    }
  }

  return allowMissingOrigin
}

function assertSerializedOrigin(origin: unknown): void {
  let parsed: URL
  try {
    parsed = new URL(origin as string)
  } catch {
    throw new TypeError(
      `csrf allowedOrigins entries must be serialized origins like "https://app.example.com": ${JSON.stringify(origin)}`,
    )
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.origin !== origin
  ) {
    throw new TypeError(
      `csrf allowedOrigins entries must be serialized origins like "https://app.example.com" (no path, no trailing slash, no "*"): ${JSON.stringify(origin)}`,
    )
  }
}
