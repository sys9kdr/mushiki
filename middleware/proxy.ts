import type { Context, Middleware, Next } from "../index.ts"
import { isSecure } from "./client-ip.ts"
import { assertNever, markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"

/**
 * A value for an `X-Forwarded-*` header. Functions receive the request
 * context when called through `proxy(ctx, ...)` / `proxyMiddleware()`.
 */
export type ProxyForwardedValue = string | ((ctx: Context<any>) => string | undefined)

/**
 * Explicit forwarded-header values. Inbound `Forwarded` and
 * `X-Forwarded-*` headers are always stripped first and never trusted by
 * default. Register `clientIp({ trustProxy })` before proxying and use
 * `forwarded: true` to derive `X-Forwarded-For` from the resolved
 * `ctx.clientIp` (not the raw header).
 */
export type ProxyForwarded = {
  /** Value for `X-Forwarded-For`. */
  for?: ProxyForwardedValue
  /** Value for `X-Forwarded-Host`. */
  host?: ProxyForwardedValue
  /** Value for `X-Forwarded-Proto`. */
  proto?: ProxyForwardedValue
}

/** Allowlist entry: an http(s) origin string, a RegExp over `url.href`, or a predicate. */
export type ProxyAllowRule = string | RegExp | ((url: URL) => boolean)

/**
 * Extra request headers merged over forwarded headers. Object values set to
 * `null`/`undefined` delete that header (for example
 * `{ cookie: null, authorization: null }`).
 */
export type ProxyHeaders = RequestInit["headers"] | Record<string, string | null | undefined>

/** Information passed to `onError` / `onTimeout` callbacks. */
export type ProxyErrorInfo = {
  request: Request
  url: URL
  ctx?: Context<any>
}

export type ProxyBaseOptions = {
  /** Extra request headers merged after forwarded headers; `null` deletes. */
  headers?: ProxyHeaders
  /**
   * Forwarded headers to set. Default `false`: inbound `Forwarded` /
   * `X-Forwarded-*` headers are stripped and none are added. `true` derives
   * them from the context (client IP) and request URL.
   */
  forwarded?: boolean | ProxyForwarded
  /**
   * `Accept-Encoding` sent upstream. Default `"identity"`: Bun's `fetch`
   * decodes compressed responses while leaving `Content-Encoding`, so
   * disabling upstream compression avoids header/body mismatches. The
   * proxy strips `Content-Encoding` (and the stale length) from any
   * compressed upstream response anyway.
   */
  acceptEncoding?: string
  /** Milliseconds to wait for upstream response headers. Omit for no timeout. */
  timeoutMs?: number
  /**
   * Redirect policy. Default `"manual"` so upstream `3xx` responses pass
   * through untouched (and credentials are not replayed to another origin).
   */
  redirect?: NonNullable<RequestInit["redirect"]>
  /** Abort signal composed with the source request signal and `ctx.signal`. */
  signal?: AbortSignal
  /**
   * Restrict upstream destinations. String entries are exact http(s)
   * origins, RegExp entries test `url.href`, and functions receive the
   * parsed URL. A non-matching target is rejected with `403`.
   *
   * Trust boundary: matching is URL-based only. Unless
   * `blockPrivateAddresses` is enabled, hostnames are not resolved and
   * DNS rebinding / private-IP SSRF is not prevented; combine with network
   * egress controls for untrusted targets. Avoid untrusted RegExp patterns
   * (catastrophic backtracking / ReDoS); prefer exact origin strings or
   * predicates.
   */
  allowlist?: readonly ProxyAllowRule[]
  /**
   * Extra header names stripped when a followed redirect crosses origins,
   * in addition to `authorization`, `proxy-authorization`, and `cookie`
   * (matching Fetch credential-stripping behavior).
   */
  sensitiveHeaders?: readonly string[]
  /**
   * Resolve the target host before fetching and reject loopback, private,
   * link-local, multicast, and reserved addresses with `403`. Also applies
   * to every followed redirect hop. Default `false`: only URL origins are
   * checked and DNS is not resolved. The check happens before `fetch`
   * resolves the host again, so pair it with network-level egress controls
   * for full DNS-rebinding protection.
   */
  blockPrivateAddresses?: boolean
  /**
   * Custom host resolver used with `blockPrivateAddresses` (defaults to
   * `Bun.dns.lookup`). Returns IP address strings for a hostname.
   */
  lookupHost?: (hostname: string) => Promise<readonly string[]> | readonly string[]
  /** Custom upstream URL builder; validated by the allowlist and http(s) checks. */
  buildUrl?: (target: URL, request: Request, ctx?: Context<any>) => string | URL
  /** Custom fetch implementation (defaults to the global `fetch`). */
  fetch?: typeof fetch
  /** Status for upstream failures. Default `502`. */
  errorStatus?: number
  /** Status for upstream timeouts. Default `504`. */
  timeoutStatus?: number
  /** Status when the caller/context signal aborts. Default `499`. */
  abortStatus?: number
  /** Custom response for upstream failures (sync or async). */
  onError?: (error: unknown, info: ProxyErrorInfo) => Response | Promise<Response>
  /** Custom response for upstream timeouts (sync or async). */
  onTimeout?: (error: unknown, info: ProxyErrorInfo) => Response | Promise<Response>
}

export type ProxyInit = ProxyBaseOptions & {
  /** Source request whose method, body, and end-to-end headers are forwarded. */
  request?: Request
  method?: string
  body?: RequestInit["body"]
}

export type ProxyTarget =
  | string
  | URL
  | ((ctx: Context<any>) => string | URL | undefined)

export type ProxyMiddlewareOptions = ProxyBaseOptions & {
  /** Upstream base URL, or a per-request resolver. */
  target: ProxyTarget
  /**
   * Path prefix stripped before appending the request path/query to the
   * target. Default `"/"` (forward the full pathname). `/api/users?x=1`
   * with `prefix: "/api"` maps to `<target>/users?x=1`.
   */
  prefix?: string
  /** Only proxy these methods (case-insensitive); others call `next(ctx)`. */
  methods?: readonly string[]
  /**
   * When the prefix does not match or a target resolver returns
   * `undefined`, call `next(ctx)` (default `true`). With `false`, answer
   * `404 Not Found`.
   */
  fallthrough?: boolean
}

type AllowRule = (url: URL) => boolean

type HeaderOp =
  | { kind: "delete"; name: string }
  | { kind: "set"; name: string; value: string }
  | { kind: "append"; name: string; value: string }

type PreparedHeaders = {
  apply: (headers: Headers) => void
  mayIntroduceHopByHop: boolean
}

type ForwardedApplier = (
  headers: Headers,
  request: Request,
  ctx: Context<any> | undefined,
) => void

type NormalizedProxyOptions = {
  headers?: ProxyHeaders
  preparedHeaders?: PreparedHeaders
  forwarded: ForwardedApplier
  acceptEncoding: string
  acceptEncodingSet: boolean
  timeoutMs?: number
  redirect: NonNullable<RequestInit["redirect"]>
  signal?: AbortSignal
  allowlist?: AllowRule[]
  crossOriginStrip: string[]
  blockPrivateAddresses: boolean
  lookupHost?: (hostname: string) => Promise<readonly string[]> | readonly string[]
  buildUrl?: (target: URL, request: Request, ctx?: Context<any>) => string | URL
  fetchImpl: typeof fetch
  errorStatus: number
  timeoutStatus: number
  abortStatus: number
  onError?: (error: unknown, info: ProxyErrorInfo) => Response | Promise<Response>
  onTimeout?: (error: unknown, info: ProxyErrorInfo) => Response | Promise<Response>
}

type RequestSpec = {
  method?: string
  body?: RequestInit["body"]
  hasExplicitBody: boolean
  prefix?: string
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/

const DEFAULT_CROSS_ORIGIN_STRIP = ["authorization", "proxy-authorization", "cookie"]

/**
 * Proxy a request to an upstream URL with a Web `Response` that streams the
 * upstream body.
 *
 * `proxy(target, init?)` forwards the method/body/end-to-end headers of
 * `init.request` (if any) or uses `init` directly; with the low-level form,
 * only headers you pass (or `request`) are sent — auth cookies/headers must
 * be forwarded explicitly. `proxy(ctx, target, options?)` uses `ctx.req`
 * (including its `Cookie`/`Authorization` headers) as the source request and
 * links `ctx.signal`; strip sensitive headers with
 * `headers: { cookie: null, authorization: null }` when they must not reach
 * the upstream.
 *
 * Hop-by-hop headers (`Connection`, `Keep-Alive`, `Proxy-*`, `TE`,
 * `Trailer`, `Transfer-Encoding`, `Upgrade`) and headers nominated by
 * `Connection` are stripped on both the request and the response. `Host` is
 * never copied from the inbound request (fetch sets it from the target).
 */
export function proxy(target: string | URL, init?: ProxyInit | Request): Promise<Response>
export function proxy(
  ctx: Context<any>,
  target: ProxyTarget,
  options?: ProxyInit,
): Promise<Response>
export function proxy(
  first: string | URL | Context<any>,
  second?: ProxyTarget | ProxyInit | Request,
  third?: ProxyInit,
): Promise<Response> {
  const lowLevel = typeof first === "string" || first instanceof URL
  let ctx: Context<any> | undefined
  let targetInput: ProxyTarget
  let init: ProxyInit
  if (lowLevel) {
    targetInput = first as string | URL
    if (second instanceof Request) init = { request: second }
    else if (second === undefined) init = {}
    else if (second !== null && typeof second === "object") init = second as ProxyInit
    else throw new TypeError("proxy init must be an object or Request")
  } else {
    if (first === null || typeof first !== "object" || !("req" in first)) {
      throw new TypeError("proxy first argument must be a target URL or Context")
    }
    ctx = first as Context<any>
    targetInput = second as ProxyTarget
    if (third === undefined) init = {}
    else if (third !== null && typeof third === "object") init = third
    else throw new TypeError("proxy options must be an object")
  }
  const config = normalizeProxyOptions(init, "proxy")
  if (init.request !== undefined && !(init.request instanceof Request)) {
    throw new TypeError("proxy request must be a Request")
  }
  if (init.method !== undefined && typeof init.method !== "string") {
    throw new TypeError("proxy method must be a string")
  }
  if (targetInput === undefined || targetInput === null) {
    throw new TypeError("proxy requires a target URL")
  }
  const sourceRequest = lowLevel ? init.request : init.request ?? ctx!.req
  let targetUrl: URL
  if (typeof targetInput === "function") {
    const resolved = targetInput(ctx!)
    if (resolved === undefined || resolved === null) {
      return Promise.resolve(errorResponse(404, "Not Found"))
    }
    targetUrl = parseTargetUrl(resolved, "proxy target")
  } else {
    targetUrl = parseTargetUrl(targetInput, "proxy target")
  }
  return executeProxy(config, targetUrl, sourceRequest, ctx, {
    method: init.method,
    body: init.body,
    hasExplicitBody: init.body !== undefined,
  })
}

/**
 * Middleware that forwards matching requests to an upstream target,
 * stripping `prefix` from the request path and appending the remainder (and
 * query) to the target. Non-matching requests call `next(ctx)`.
 *
 * Register it globally or under a scope:
 * `app.use("/api", proxyMiddleware({ target: "http://127.0.0.1:4000", prefix: "/api" }))`.
 * Always configure an `allowlist` when the target can be influenced by the
 * request, and strip auth cookies/headers explicitly if the upstream should
 * not receive them.
 */
export function proxyMiddleware(options: ProxyMiddlewareOptions): Middleware {
  if (options === null || typeof options !== "object") {
    throw new TypeError("proxyMiddleware options must be an object")
  }
  if (options.target === undefined) {
    throw new TypeError("proxyMiddleware requires target")
  }
  const config = normalizeProxyOptions(options, "proxyMiddleware")
  const prefix = normalizePrefix(options.prefix ?? "/")
  const fallthrough = options.fallthrough ?? true
  if (typeof fallthrough !== "boolean") {
    throw new TypeError("proxyMiddleware fallthrough must be a boolean")
  }
  const methods = normalizeMethods(options.methods)
  const targetInput = options.target
  let staticTarget: URL | undefined
  if (typeof targetInput === "string" || targetInput instanceof URL) {
    staticTarget = parseTargetUrl(targetInput, "proxyMiddleware target")
  } else if (typeof targetInput !== "function") {
    throw new TypeError("proxyMiddleware target must be a URL or function")
  }
  config.preparedHeaders = prepareHeaders(config.headers)

  return markSingleNext((ctx: Context<any>, next: Next<any>) => {
    if (methods !== undefined && !methods.has(ctx.req.method.toUpperCase())) {
      return next(ctx)
    }
    if (!matchesPrefix(ctx.req.url, prefix)) {
      return fallthrough ? next(ctx) : notFound()
    }
    let target: URL
    if (staticTarget !== undefined) {
      target = staticTarget
    } else {
      const resolved = (targetInput as (ctx: Context<any>) => string | URL | undefined)(ctx)
      if (resolved === undefined || resolved === null) {
        return fallthrough ? next(ctx) : notFound()
      }
      target = parseTargetUrl(resolved, "proxyMiddleware target")
    }
    return executeProxy(config, target, ctx.req, ctx, {
      hasExplicitBody: false,
      prefix,
    })
  }) as Middleware
}

async function executeProxy(
  config: NormalizedProxyOptions,
  baseTarget: URL,
  sourceRequest: Request | undefined,
  ctx: Context<any> | undefined,
  spec: RequestSpec,
): Promise<Response> {
  const method = spec.method ?? sourceRequest?.method ?? "GET"
  const requestForBuild = sourceRequest ?? new Request(baseTarget.href, { method })

  let url: URL
  try {
    if (config.buildUrl !== undefined) {
      const built = config.buildUrl(new URL(baseTarget.href), requestForBuild, ctx)
      url = parseTargetUrl(built, "proxy target")
    } else if (spec.prefix !== undefined) {
      url = joinMiddlewareUrl(baseTarget, requestForBuild, spec.prefix)
    } else {
      url = new URL(baseTarget.href)
      url.hash = ""
    }
  } catch (error) {
    return failureResponse(config, "error", error, requestForBuild, baseTarget, ctx)
  }

  if (config.allowlist !== undefined && !matchesAllowlist(config.allowlist, url)) {
    return errorResponse(403, "Forbidden")
  }

  const body = spec.hasExplicitBody ? spec.body ?? null : sourceRequest?.body ?? null
  const preparedHeaders = config.preparedHeaders ?? prepareHeaders(config.headers)
  const headers = buildRequestHeaders(
    sourceRequest?.headers,
    config,
    preparedHeaders,
    requestForBuild,
    ctx,
    body !== null && body !== undefined,
    spec.hasExplicitBody,
  )

  const signals: AbortSignal[] = []
  const addSignal = (signal: AbortSignal | undefined) => {
    if (signal !== undefined && !signals.includes(signal)) signals.push(signal)
  }
  addSignal(config.signal)
  addSignal(sourceRequest?.signal)
  addSignal(ctx?.signal)

  let timeoutController: AbortController | undefined
  let timeoutPromise: Promise<never> | undefined
  let timeoutReject: ((error: unknown) => void) | undefined
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  if (config.timeoutMs !== undefined) {
    const timeoutMs = config.timeoutMs
    timeoutController = new AbortController()
    timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutReject = reject
    })
    addSignal(timeoutController.signal)
    timer = setTimeout(() => {
      timedOut = true
      const error = timeoutError(timeoutMs)
      timeoutController!.abort(error)
      timeoutReject?.(error)
    }, timeoutMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }

  const signal =
    signals.length === 0
      ? undefined
      : signals.length === 1
        ? signals[0]
        : AbortSignal.any(signals)

  if (signal?.aborted) {
    if (timer !== undefined) clearTimeout(timer)
    return failureResponse(config, "abort", signal.reason, requestForBuild, url, ctx)
  }

  let abortPromise: Promise<never> | undefined
  let cleanupAbort: (() => void) | undefined
  if (signal !== undefined) {
    abortPromise = new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      signal.addEventListener("abort", onAbort, { once: true })
      cleanupAbort = () => signal.removeEventListener("abort", onAbort)
    })
  }

  const fetchInit: RequestInit & { duplex?: "half" } = {
    method,
    headers,
    redirect: config.redirect,
  }
  if (signal !== undefined) fetchInit.signal = signal
  if (body !== null && body !== undefined) {
    fetchInit.body = body
    if (body instanceof ReadableStream) fetchInit.duplex = "half"
  }

  const raceOperation = <T>(promise: Promise<T>): Promise<T> => {
    const races: Promise<T>[] = [promise]
    if (timeoutPromise !== undefined) races.push(timeoutPromise)
    if (abortPromise !== undefined) races.push(abortPromise)
    return races.length === 1 ? promise : Promise.race(races)
  }
  const fetchOnce = (target: URL, init: RequestInit & { duplex?: "half" }): Promise<Response> =>
    raceOperation(config.fetchImpl(target.href, init))
  const isPrivateTarget = async (target: URL): Promise<boolean> => {
    if (!config.blockPrivateAddresses) return false
    const hostname = stripIpv6Brackets(target.hostname)
    const addresses = isIpLiteral(hostname)
      ? [hostname]
      : await (config.lookupHost ?? defaultLookupHost)(hostname)
    if (addresses.length === 0) return true
    for (let i = 0; i < addresses.length; i++) {
      if (isPrivateAddress(addresses[i]!)) return true
    }
    return false
  }

  try {
    let upstream: Response
    let responseMethod = method
    // Native fetch redirect:"follow" checks only the initial URL, which
    // would let an allowlisted upstream redirect to a disallowed host
    // (SSRF). Follow redirects manually and validate every Location.
    if (
      config.redirect === "follow" &&
      (config.allowlist !== undefined ||
        config.blockPrivateAddresses ||
        config.crossOriginStrip.length > DEFAULT_CROSS_ORIGIN_STRIP.length)
    ) {
      const maxRedirects = 10
      let currentUrl = url
      let currentMethod = method
      let currentBody: RequestInit["body"] | null = body
      let currentHeaders: Headers = headers
      for (let redirects = 0; ; redirects++) {
        if (await raceOperation(isPrivateTarget(currentUrl))) {
          return errorResponse(403, "Forbidden")
        }
        const hopInit: RequestInit & { duplex?: "half" } = {
          method: currentMethod,
          headers: currentHeaders,
          redirect: "manual",
        }
        if (signal !== undefined) hopInit.signal = signal
        if (currentBody !== null && currentBody !== undefined) {
          hopInit.body = currentBody
          if (currentBody instanceof ReadableStream) hopInit.duplex = "half"
        }
        upstream = await fetchOnce(currentUrl, hopInit)
        if (
          upstream.status < 300 ||
          upstream.status > 399 ||
          upstream.status === 304
        ) {
          responseMethod = currentMethod
          break
        }
        const location = upstream.headers.get("location")
        if (location === null) {
          responseMethod = currentMethod
          break
        }
        if (redirects >= maxRedirects) {
          upstream.body?.cancel().catch(() => {})
          return failureResponse(
            config,
            "error",
            new Error("too many redirects"),
            requestForBuild,
            currentUrl,
            ctx,
          )
        }
        let nextUrl: URL
        try {
          nextUrl = parseTargetUrl(new URL(location, currentUrl.href), "proxy redirect target")
        } catch (error) {
          upstream.body?.cancel().catch(() => {})
          return failureResponse(config, "error", error, requestForBuild, currentUrl, ctx)
        }
        if (config.allowlist !== undefined && !matchesAllowlist(config.allowlist, nextUrl)) {
          upstream.body?.cancel().catch(() => {})
          return errorResponse(403, "Forbidden")
        }
        if (nextUrl.origin !== currentUrl.origin) {
          const nextHeaders = new Headers(currentHeaders)
          for (const name of config.crossOriginStrip) nextHeaders.delete(name)
          nextHeaders.delete("host")
          currentHeaders = nextHeaders
        }
        if (
          upstream.status === 303 ||
          ((upstream.status === 301 || upstream.status === 302) && currentMethod === "POST")
        ) {
          currentMethod = currentMethod === "HEAD" ? "HEAD" : "GET"
          currentBody = undefined
          const nextHeaders = new Headers(currentHeaders)
          nextHeaders.delete("content-length")
          nextHeaders.delete("content-type")
          nextHeaders.delete("content-encoding")
          nextHeaders.delete("content-language")
          nextHeaders.delete("content-location")
          currentHeaders = nextHeaders
        }
        upstream.body?.cancel().catch(() => {})
        currentUrl = nextUrl
      }
    } else {
      if (await raceOperation(isPrivateTarget(url))) {
        return errorResponse(403, "Forbidden")
      }
      upstream = await fetchOnce(url, fetchInit)
      responseMethod = method
    }
    return buildResponse(upstream, responseMethod)
  } catch (error) {
    if (timedOut) {
      return failureResponse(config, "timeout", error, requestForBuild, url, ctx)
    }
    if (signal?.aborted) {
      return failureResponse(config, "abort", error, requestForBuild, url, ctx)
    }
    return failureResponse(config, "error", error, requestForBuild, url, ctx)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    cleanupAbort?.()
  }
}

function normalizeProxyOptions(
  options: ProxyBaseOptions,
  who: string,
): NormalizedProxyOptions {
  const headers = options.headers
  const forwarded = compileForwarded(options.forwarded)
  const acceptEncodingSet = options.acceptEncoding !== undefined
  const acceptEncoding = options.acceptEncoding ?? "identity"
  if (
    typeof acceptEncoding !== "string" ||
    acceptEncoding.length === 0 ||
    /[\u0000-\u001f\u007f]/.test(acceptEncoding)
  ) {
    throw new TypeError(`${who} acceptEncoding must be a non-empty header value`)
  }
  const timeoutMs = options.timeoutMs
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > 2_147_483_647)
  ) {
    throw new TypeError(`${who} timeoutMs must be a finite number > 0`)
  }
  const redirect = options.redirect ?? "manual"
  if (redirect !== "follow" && redirect !== "manual" && redirect !== "error") {
    throw new TypeError(`${who} redirect must be "follow", "manual", or "error"`)
  }
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
    throw new TypeError(`${who} signal must be an AbortSignal`)
  }
  if (options.buildUrl !== undefined && typeof options.buildUrl !== "function") {
    throw new TypeError(`${who} buildUrl must be a function`)
  }
  if (options.fetch !== undefined && typeof options.fetch !== "function") {
    throw new TypeError(`${who} fetch must be a function`)
  }
  if (options.onError !== undefined && typeof options.onError !== "function") {
    throw new TypeError(`${who} onError must be a function`)
  }
  if (options.onTimeout !== undefined && typeof options.onTimeout !== "function") {
    throw new TypeError(`${who} onTimeout must be a function`)
  }
  const errorStatus = normalizeStatus(options.errorStatus ?? 502, `${who} errorStatus`)
  const timeoutStatus = normalizeStatus(options.timeoutStatus ?? 504, `${who} timeoutStatus`)
  const abortStatus = normalizeStatus(options.abortStatus ?? 499, `${who} abortStatus`)
  const crossOriginStrip = normalizeSensitiveHeaders(options.sensitiveHeaders)
  const blockPrivateAddresses = options.blockPrivateAddresses ?? false
  if (typeof blockPrivateAddresses !== "boolean") {
    throw new TypeError(`${who} blockPrivateAddresses must be a boolean`)
  }
  if (options.lookupHost !== undefined && typeof options.lookupHost !== "function") {
    throw new TypeError(`${who} lookupHost must be a function`)
  }
  return {
    headers,
    forwarded,
    acceptEncoding,
    acceptEncodingSet,
    timeoutMs,
    redirect,
    signal: options.signal,
    allowlist: normalizeAllowlist(options.allowlist),
    crossOriginStrip,
    blockPrivateAddresses,
    lookupHost: options.lookupHost,
    buildUrl: options.buildUrl,
    fetchImpl: options.fetch ?? fetch,
    errorStatus,
    timeoutStatus,
    abortStatus,
    onError: options.onError,
    onTimeout: options.onTimeout,
  }
}

function normalizeStatus(status: unknown, who: string): number {
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 200 ||
    status > 599
  ) {
    throw new TypeError(`${who} must be an integer HTTP status between 200 and 599`)
  }
  return status
}

function compileForwarded(forwarded: unknown): ForwardedApplier {
  if (forwarded === undefined || forwarded === false) return () => {}
  if (forwarded === true) {
    return (headers, request, ctx) => {
      let url: URL
      try {
        url = new URL(request.url)
      } catch {
        return
      }
      if (ctx?.clientIp !== undefined && ctx.clientIp !== "") {
        setSafeHeader(headers, "x-forwarded-for", ctx.clientIp)
      }
      setSafeHeader(headers, "x-forwarded-host", url.host)
      const proto =
        ctx !== undefined
          ? isSecure(ctx)
            ? "https"
            : "http"
          : url.protocol === "https:"
            ? "https"
            : "http"
      setSafeHeader(headers, "x-forwarded-proto", proto)
    }
  }
  if (forwarded === null || typeof forwarded !== "object") {
    throw new TypeError("proxy forwarded must be a boolean or object")
  }
  const source = forwarded as Record<string, unknown>
  const appliers: Array<(headers: Headers, ctx: Context<any> | undefined) => void> = []
  for (const key of ["for", "host", "proto"] as const) {
    const value = source[key]
    if (value === undefined) continue
    if (typeof value !== "string" && typeof value !== "function") {
      throw new TypeError(`proxy forwarded.${key} must be a string or function`)
    }
    const header =
      key === "for"
        ? "x-forwarded-for"
        : key === "host"
          ? "x-forwarded-host"
          : "x-forwarded-proto"
    if (typeof value === "string") {
      if (value === "") continue
      appliers.push((headers) => setSafeHeader(headers, header, value))
    } else {
      appliers.push((headers, ctx) => {
        const resolved: unknown = value(ctx as Context<any>)
        if (resolved === undefined) return
        if (typeof resolved !== "string") {
          throw new TypeError("proxy forwarded value must resolve to a string or undefined")
        }
        if (resolved === "") return
        setSafeHeader(headers, header, resolved)
      })
    }
  }
  if (appliers.length === 0) return () => {}
  return (headers, _request, ctx) => {
    for (let i = 0; i < appliers.length; i++) {
      appliers[i]?.(headers, ctx)
    }
  }
}

function normalizeAllowlist(allowlist: unknown): AllowRule[] | undefined {
  if (allowlist === undefined) return undefined
  if (!Array.isArray(allowlist)) {
    throw new TypeError("proxy allowlist must be an array")
  }
  return allowlist.map((rule) => {
    if (typeof rule === "string") {
      let originUrl: URL
      try {
        originUrl = new URL(rule)
      } catch {
        throw new TypeError("proxy allowlist origins must be valid http(s) URLs")
      }
      if (
        (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") ||
        originUrl.username !== "" ||
        originUrl.password !== "" ||
        originUrl.pathname !== "/" ||
        originUrl.search !== "" ||
        originUrl.hash !== ""
      ) {
        throw new TypeError("proxy allowlist string entries must be exact http(s) origins")
      }
      const origin = originUrl.origin
      return (url: URL) => url.origin === origin
    }
    if (rule instanceof RegExp) {
      return (url: URL) => {
        rule.lastIndex = 0
        return rule.test(url.href)
      }
    }
    if (typeof rule === "function") {
      return (url: URL) => Boolean(rule(url))
    }
    throw new TypeError("proxy allowlist entries must be origins, RegExp, or functions")
  })
}

function normalizeSensitiveHeaders(value: unknown): string[] {
  if (value === undefined) return [...DEFAULT_CROSS_ORIGIN_STRIP]
  if (!Array.isArray(value)) {
    throw new TypeError("proxy sensitiveHeaders must be an array of header names")
  }
  const names = [...DEFAULT_CROSS_ORIGIN_STRIP]
  for (const name of value) {
    if (typeof name !== "string") {
      throw new TypeError("proxy sensitiveHeaders entries must be header name strings")
    }
    const lower = name.toLowerCase()
    if (!TOKEN.test(lower)) {
      throw new TypeError("proxy sensitiveHeaders entries must be valid header names")
    }
    if (!names.includes(lower)) names.push(lower)
  }
  return names
}

function normalizePrefix(prefix: unknown): string {
  if (typeof prefix !== "string" || !prefix.startsWith("/")) {
    throw new TypeError('proxyMiddleware prefix must start with "/"')
  }
  if (prefix.includes("?") || prefix.includes("#")) {
    throw new TypeError("proxyMiddleware prefix must be a path without query or hash")
  }
  let normalized = prefix.replace(/\/{2,}/g, "/")
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1)
  }
  return normalized === "" ? "/" : normalized
}

function normalizeMethods(methods: unknown): Set<string> | undefined {
  if (methods === undefined) return undefined
  if (!Array.isArray(methods)) {
    throw new TypeError("proxyMiddleware methods must be an array of strings")
  }
  const result = new Set<string>()
  for (const method of methods) {
    if (typeof method !== "string" || method.length === 0) {
      throw new TypeError("proxyMiddleware methods must be non-empty strings")
    }
    result.add(method.toUpperCase())
  }
  return result
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname
}

function isIpLiteral(host: string): boolean {
  if (host.includes(":")) return true
  return parseIpv4(host) !== null
}

function parseIpv4(address: string): number[] | null {
  const parts = address.split(".")
  if (parts.length !== 4) return null
  const out: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const value = Number(part)
    if (value > 255) return null
    out.push(value)
  }
  return out
}

function isPrivateIpv4(octets: readonly number[]): boolean {
  const a = octets[0]!
  const b = octets[1]!
  const c = octets[2]!
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  )
}

function parseIpv6(address: string): number[] | null {
  let input = address.toLowerCase()
  const zone = input.indexOf("%")
  if (zone !== -1) input = input.slice(0, zone)
  const lastColon = input.lastIndexOf(":")
  if (lastColon !== -1 && input.includes(".")) {
    const v4 = parseIpv4(input.slice(lastColon + 1))
    if (v4 === null) return null
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16)
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16)
    input = input.slice(0, lastColon + 1) + hi + ":" + lo
  }
  const halves = input.split("::")
  if (halves.length > 2) return null
  const parse = (part: string): number[] | null => {
    if (part === "") return []
    const pieces = part.split(":")
    const out: number[] = []
    for (const piece of pieces) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null
      out.push(parseInt(piece, 16))
    }
    return out
  }
  const head = parse(halves[0]!)
  if (head === null) return null
  if (halves.length === 1) return head.length === 8 ? head : null
  const tail = parse(halves[1]!)
  if (tail === null) return null
  const missing = 8 - head.length - tail.length
  if (missing < 1) return null
  return [...head, ...new Array<number>(missing).fill(0), ...tail]
}

function isPrivateIpv6(groups: readonly number[]): boolean {
  if (groups.length !== 8) return true
  if (groups.every((group) => group === 0)) return true
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true
  const first = groups[0]!
  if ((first & 0xfe00) === 0xfc00) return true
  if ((first & 0xffc0) === 0xfe80) return true
  if ((first & 0xffc0) === 0xfec0) return true
  if ((first & 0xff00) === 0xff00) return true
  const mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    (groups[5] === 0xffff || groups[5] === 0)
  const nat64 =
    groups[0] === 0x64 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  if (mapped || nat64) {
    return isPrivateIpv4([
      groups[6]! >> 8,
      groups[6]! & 0xff,
      groups[7]! >> 8,
      groups[7]! & 0xff,
    ])
  }
  return false
}

function isPrivateAddress(address: string): boolean {
  const v4 = parseIpv4(address)
  if (v4 !== null) return isPrivateIpv4(v4)
  const v6 = parseIpv6(stripIpv6Brackets(address))
  if (v6 !== null) return isPrivateIpv6(v6)
  return true
}

async function defaultLookupHost(hostname: string): Promise<readonly string[]> {
  const records = await Bun.dns.lookup(hostname)
  return records.map((record) => record.address)
}

function parseTargetUrl(value: unknown, who: string): URL {
  let url: URL
  try {
    if (typeof value === "string") url = new URL(value)
    else if (value instanceof URL) url = new URL(value.href)
    else throw new TypeError("not a URL")
  } catch {
    throw new TypeError(`${who} must be a valid absolute http(s) URL`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError(`${who} must use http or https`)
  }
  url.hash = ""
  return url
}

function matchesAllowlist(allowlist: readonly AllowRule[], url: URL): boolean {
  for (let i = 0; i < allowlist.length; i++) {
    if (allowlist[i]!(url)) return true
  }
  return false
}

function joinMiddlewareUrl(base: URL, request: Request, prefix: string): URL {
  const requestUrl = new URL(request.url)
  let pathname = requestUrl.pathname
  while (pathname.length > 1 && pathname.charCodeAt(1) === 47) {
    pathname = pathname.slice(1)
  }
  let suffix: string
  if (prefix === "/") suffix = pathname
  else if (pathname === prefix) suffix = "/"
  else suffix = pathname.slice(prefix.length) || "/"
  suffix = "/" + suffix.replace(/^\/+/, "")

  const url = new URL(base.href)
  let basePath = url.pathname
  if (basePath === "/" || basePath === "") {
    url.pathname = suffix
  } else {
    if (basePath.endsWith("/")) basePath = basePath.slice(0, -1)
    url.pathname = basePath + suffix
  }
  if (requestUrl.search !== "") {
    url.search = url.search === "" ? requestUrl.search : `${url.search}&${requestUrl.search.slice(1)}`
  }
  url.hash = ""
  return url
}

function scanPath(url: string): { start: number; end: number } | null {
  const scheme = url.indexOf("://")
  if (scheme === -1) return null
  const length = url.length
  let i = scheme + 3
  while (i < length) {
    const code = url.charCodeAt(i)
    if (code === 47) break
    if (code === 63 || code === 35) return { start: -1, end: -1 }
    i++
  }
  if (i >= length) return { start: -1, end: -1 }
  const start = i
  let end = length
  for (let j = start; j < length; j++) {
    const code = url.charCodeAt(j)
    if (code === 63 || code === 35) {
      end = j
      break
    }
    if (code === 92) return null
    if (code === 47 && j + 1 < length && url.charCodeAt(j + 1) === 46) return null
    if (code === 37 && j + 2 < length) {
      const c1 = url.charCodeAt(j + 1) | 32
      const c2 = url.charCodeAt(j + 2) | 32
      if (c1 === 50 && c2 === 101) return null
    }
  }
  return { start, end }
}

function matchesPrefix(url: string, prefix: string): boolean {
  if (prefix === "/") return true
  const range = scanPath(url)
  if (range === null) {
    let pathname: string
    try {
      pathname = new URL(url).pathname
    } catch {
      return false
    }
    while (pathname.length > 1 && pathname.charCodeAt(1) === 47) {
      pathname = pathname.slice(1)
    }
    return pathname === prefix || pathname.startsWith(prefix + "/")
  }
  if (range.start < 0) return false
  let start = range.start
  const end = range.end
  while (start + 1 < end && url.charCodeAt(start + 1) === 47) start++
  const pathLength = end - start
  const prefixLength = prefix.length
  if (pathLength === prefixLength) return url.startsWith(prefix, start)
  if (pathLength < prefixLength) return false
  return url.startsWith(prefix, start) && url.charCodeAt(start + prefixLength) === 47
}

function prepareHeaders(extra: ProxyHeaders | undefined): PreparedHeaders | undefined {
  if (extra === undefined) return undefined
  const ops: HeaderOp[] = []
  if (extra instanceof Headers) {
    addEntryOps(ops, [...extra.entries()])
  } else if (Array.isArray(extra)) {
    addEntryOps(ops, [...(extra as Iterable<[string, string]>)])
  } else if (extra === null || typeof extra !== "object") {
    throw new TypeError("proxy headers must be a Headers, array, or object")
  } else {
    for (const [name, value] of Object.entries(extra)) {
      if (value === null || value === undefined) {
        ops.push({ kind: "delete", name })
      } else if (typeof value === "string") {
        ops.push({ kind: "set", name, value })
      } else {
        throw new TypeError("proxy header object values must be strings, null, or undefined")
      }
    }
  }
  let mayIntroduceHopByHop = false
  for (const op of ops) {
    switch (op.kind) {
      case "delete":
        continue
      case "set":
      case "append": {
        const lower = op.name.toLowerCase()
        if (HOP_BY_HOP.has(lower) || lower.startsWith("proxy-")) {
          mayIntroduceHopByHop = true
        }
        break
      }
      default:
        assertNever(op, "unexpected proxy header op")
    }
    if (mayIntroduceHopByHop) break
  }
  return {
    mayIntroduceHopByHop,
    apply(headers) {
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]
        if (op === undefined) continue
        switch (op.kind) {
          case "delete":
            headers.delete(op.name)
            break
          case "set":
            headers.set(op.name, op.value)
            break
          case "append":
            headers.append(op.name, op.value)
            break
          default:
            assertNever(op, "unexpected proxy header op")
        }
      }
    },
  }
}

function addEntryOps(ops: HeaderOp[], list: readonly (readonly [string, string])[]): void {
  const seen = new Set<string>()
  for (const entry of list) {
    const name = entry[0]
    const lower = name.toLowerCase()
    if (!seen.has(lower)) {
      seen.add(lower)
      ops.push({ kind: "delete", name: lower })
    }
  }
  for (const entry of list) {
    ops.push({ kind: "append", name: entry[0], value: entry[1] })
  }
}

function buildRequestHeaders(
  source: Headers | undefined,
  config: NormalizedProxyOptions,
  preparedHeaders: PreparedHeaders | undefined,
  request: Request,
  ctx: Context<any> | undefined,
  hasBody: boolean,
  hasExplicitBody: boolean,
): Headers {
  const headers = source === undefined ? new Headers() : new Headers(source)
  if (source !== undefined) {
    stripHopByHop(headers)
    headers.delete("host")
    headers.delete("accept-encoding")
    headers.delete("forwarded")
    headers.delete("x-forwarded-for")
    headers.delete("x-forwarded-host")
    headers.delete("x-forwarded-proto")
    if (!hasBody || hasExplicitBody) headers.delete("content-length")
  }
  if (preparedHeaders !== undefined) {
    preparedHeaders.apply(headers)
    // The inbound headers were stripped above; only extra headers that can
    // reintroduce hop-by-hop names (or nominate them via Connection) need the
    // second pass.
    if (preparedHeaders.mayIntroduceHopByHop) stripHopByHop(headers)
  }
  config.forwarded(headers, request, ctx)
  if (config.acceptEncodingSet) {
    headers.set("accept-encoding", config.acceptEncoding)
  } else if (!headers.has("accept-encoding")) {
    headers.set("accept-encoding", config.acceptEncoding)
  }
  return headers
}

function setSafeHeader(headers: Headers, name: string, value: string): void {
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError(`proxy forwarded header ${name} contains control characters`)
  }
  headers.set(name, value)
}

function collectConnectionTokens(headers: Headers): string[] {
  const connection = headers.get("connection")
  if (connection === null) return []
  const tokens: string[] = []
  for (const part of connection.split(",")) {
    const token = part.trim().toLowerCase()
    if (token !== "" && TOKEN.test(token)) tokens.push(token)
  }
  return tokens
}

function stripHopByHop(headers: Headers): void {
  const nominated = collectConnectionTokens(headers)
  for (const token of nominated) headers.delete(token)
  const names = [...headers.keys()]
  for (const name of names) {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower) || lower.startsWith("proxy-")) headers.delete(lower)
  }
}

function buildResponse(upstream: Response, method: string): Response {
  const headers = new Headers(upstream.headers)
  stripHopByHop(headers)
  const encoding = headers.get("content-encoding")
  if (encoding !== null && encoding.trim().toLowerCase() !== "identity") {
    // Bun's fetch decodes compressed bodies while leaving Content-Encoding
    // behind; strip the stale encoding and length so clients see identity.
    headers.delete("content-encoding")
    headers.delete("content-length")
    headers.delete("content-md5")
    headers.delete("digest")
    headers.delete("content-digest")
    headers.delete("repr-digest")
  }
  const body =
    method === "HEAD" || upstream.status === 204 || upstream.status === 205 || upstream.status === 304
      ? null
      : upstream.body
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  })
}

function failureResponse(
  config: NormalizedProxyOptions,
  kind: "error" | "timeout" | "abort",
  error: unknown,
  request: Request,
  url: URL,
  ctx: Context<any> | undefined,
): Response | Promise<Response> {
  const callback = kind === "timeout" ? config.onTimeout : kind === "error" ? config.onError : undefined
  const status =
    kind === "timeout"
      ? config.timeoutStatus
      : kind === "error"
        ? config.errorStatus
        : config.abortStatus
  const message =
    kind === "timeout"
      ? "Gateway Timeout"
      : kind === "error"
        ? "Bad Gateway"
        : "Client Closed Request"
  if (callback !== undefined) {
    try {
      const result = callback(error, { request, url, ctx })
      if (result instanceof Response) return result
      if (
        result !== null &&
        typeof result === "object" &&
        typeof (result as PromiseLike<Response>).then === "function"
      ) {
        return Promise.resolve(result).then(
          (response) => (response instanceof Response ? response : defaultFailure(status, message)),
          () => defaultFailure(status, message),
        )
      }
    } catch {
      // Fall back to the documented status response.
    }
  }
  return defaultFailure(status, message)
}

function defaultFailure(status: number, message: string): Response {
  if (status < 400) {
    return new Response(message, {
      status,
      headers: { "cache-control": "no-store" },
    })
  }
  return errorResponse(status, message)
}

function notFound(): Response {
  return errorResponse(404, "Not Found")
}

function timeoutError(ms: number): unknown {
  return typeof DOMException === "function"
    ? new DOMException(`Upstream timed out after ${ms}ms`, "TimeoutError")
    : new Error(`Upstream timed out after ${ms}ms`)
}
