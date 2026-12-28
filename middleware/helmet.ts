import type { Middleware } from "../index.ts"
import { markFinalizeHook, markSingleNext } from "./internal.ts"

export type HelmetOptions = {
  contentSecurityPolicy?: boolean | { directives?: Record<string, string[] | false> }
  /** `true` = `"require-corp"`; `"credentialless"` allows cross-origin
   * resources without CORP headers by sending them without credentials. */
  crossOriginEmbedderPolicy?: boolean | "require-corp" | "credentialless"
  /**
   * Permissions-Policy directives merged over the defaults (sensitive
   * features disabled: camera, microphone, geolocation, payment, usb, …).
   * Values are allowlists: `[]` disables, `["self"]` allows this origin,
   * `["*"]` allows all, origins like `"https://pay.example.com"` are
   * quoted for you. `false` per feature removes it; `false` overall
   * disables the header.
   */
  permissionsPolicy?: false | Record<string, string[] | false>
  crossOriginOpenerPolicy?: false | "same-origin" | "same-origin-allow-popups" | "unsafe-none"
  crossOriginResourcePolicy?: false | "same-origin" | "same-site" | "cross-origin"
  hsts?: false | { maxAge?: number; includeSubDomains?: boolean; preload?: boolean }
  originAgentCluster?: boolean
  referrerPolicy?: false | string
  xContentTypeOptions?: boolean
  xDnsPrefetchControl?: boolean
  xDownloadOptions?: boolean
  xFrameOptions?: false | "DENY" | "SAMEORIGIN"
  xPermittedCrossDomainPolicies?: false | string
  /** Remove X-Powered-By (default true); false leaves it untouched. */
  xPoweredBy?: boolean
  xXssProtection?: boolean
}

// Conservative: features a typical app does not use, disabled for every
// origin including self. Deliberately NOT disabled by default, because
// disabling breaks common legitimate use: autoplay, fullscreen,
// picture-in-picture, clipboard-write, web-share,
// publickey-credentials-get (passkeys), encrypted-media.
const DEFAULT_PERMISSIONS_POLICY: Record<string, string[]> = {
  accelerometer: [],
  bluetooth: [],
  camera: [],
  "display-capture": [],
  geolocation: [],
  gyroscope: [],
  hid: [],
  magnetometer: [],
  microphone: [],
  midi: [],
  payment: [],
  serial: [],
  usb: [],
  "browsing-topics": [],
  "clipboard-read": [],
  "keyboard-lock": [],
  "pointer-lock": [],
  "screen-wake-lock": [],
}

const DEFAULT_DIRECTIVES: Record<string, string[]> = {
  "default-src": ["'self'"],
  "base-uri": ["'self'"],
  "font-src": ["'self'", "https:", "data:"],
  "form-action": ["'self'"],
  "frame-ancestors": ["'self'"],
  "img-src": ["'self'", "data:"],
  "object-src": ["'none'"],
  "script-src": ["'self'"],
  "script-src-attr": ["'none'"],
  "style-src": ["'self'", "https:", "'unsafe-inline'"],
  "upgrade-insecure-requests": [],
}

export function helmet(options: HelmetOptions = {}): Middleware {
  if (options === null || typeof options !== "object") {
    throw new TypeError("helmet options must be an object")
  }
  const {
    contentSecurityPolicy = true,
    crossOriginEmbedderPolicy = false,
    permissionsPolicy,
    crossOriginOpenerPolicy = "same-origin",
    crossOriginResourcePolicy = "same-origin",
    hsts = {},
    originAgentCluster = true,
    referrerPolicy = "no-referrer",
    xContentTypeOptions = true,
    xDnsPrefetchControl = true,
    xDownloadOptions = true,
    xFrameOptions = "SAMEORIGIN",
    xPermittedCrossDomainPolicies = "none",
    xPoweredBy = true,
    xXssProtection = true,
  } = options

  // Validate and precompute every header value once, at construction, so a
  // bad option fails fast at startup instead of 500-ing every request.
  const toSet: [string, string][] = []

  if (contentSecurityPolicy !== false) {
    if (contentSecurityPolicy !== true && typeof contentSecurityPolicy !== "object") {
      throw new TypeError("helmet contentSecurityPolicy must be a boolean or an object")
    }
    const directives =
      contentSecurityPolicy === true
        ? DEFAULT_DIRECTIVES
        : { ...DEFAULT_DIRECTIVES, ...validateDirectives(contentSecurityPolicy.directives) }
    toSet.push(["content-security-policy", serializeDirectives(directives)])
  }

  if (
    crossOriginEmbedderPolicy !== true &&
    crossOriginEmbedderPolicy !== false &&
    crossOriginEmbedderPolicy !== "require-corp" &&
    crossOriginEmbedderPolicy !== "credentialless"
  ) {
    throw new TypeError(
      'helmet crossOriginEmbedderPolicy must be a boolean, "require-corp", or "credentialless"',
    )
  }
  if (crossOriginEmbedderPolicy) {
    toSet.push([
      "cross-origin-embedder-policy",
      crossOriginEmbedderPolicy === true ? "require-corp" : crossOriginEmbedderPolicy,
    ])
  }

  if (permissionsPolicy !== false) {
    const directives = {
      ...DEFAULT_PERMISSIONS_POLICY,
      ...validatePermissionsPolicy(permissionsPolicy),
    }
    const value = serializePermissionsPolicy(directives)
    if (value) toSet.push(["permissions-policy", value])
  }

  checkEnum("crossOriginOpenerPolicy", crossOriginOpenerPolicy, [
    "same-origin",
    "same-origin-allow-popups",
    "unsafe-none",
  ])
  if (crossOriginOpenerPolicy) toSet.push(["cross-origin-opener-policy", crossOriginOpenerPolicy])

  checkEnum("crossOriginResourcePolicy", crossOriginResourcePolicy, [
    "same-origin",
    "same-site",
    "cross-origin",
  ])
  if (crossOriginResourcePolicy) {
    toSet.push(["cross-origin-resource-policy", crossOriginResourcePolicy])
  }

  if (hsts !== false) {
    if (hsts === null || typeof hsts !== "object") {
      throw new TypeError("helmet hsts must be false or an object")
    }
    const maxAge = hsts.maxAge ?? 15552000
    if (typeof maxAge !== "number" || !Number.isFinite(maxAge) || maxAge < 0) {
      throw new TypeError("helmet hsts.maxAge must be a finite number >= 0")
    }
    checkBoolean("hsts.includeSubDomains", hsts.includeSubDomains)
    checkBoolean("hsts.preload", hsts.preload)
    const parts = [`max-age=${Math.floor(maxAge)}`]
    if (hsts.includeSubDomains !== false) parts.push("includeSubDomains")
    if (hsts.preload) parts.push("preload")
    toSet.push(["strict-transport-security", parts.join("; ")])
  }

  checkBoolean("originAgentCluster", originAgentCluster)
  if (originAgentCluster) toSet.push(["origin-agent-cluster", "?1"])

  checkHeaderValue("referrerPolicy", referrerPolicy)
  if (referrerPolicy) toSet.push(["referrer-policy", referrerPolicy])

  checkBoolean("xContentTypeOptions", xContentTypeOptions)
  if (xContentTypeOptions) toSet.push(["x-content-type-options", "nosniff"])

  checkBoolean("xDnsPrefetchControl", xDnsPrefetchControl)
  if (xDnsPrefetchControl) toSet.push(["x-dns-prefetch-control", "off"])

  checkBoolean("xDownloadOptions", xDownloadOptions)
  if (xDownloadOptions) toSet.push(["x-download-options", "noopen"])

  checkEnum("xFrameOptions", xFrameOptions, ["DENY", "SAMEORIGIN"])
  if (xFrameOptions) toSet.push(["x-frame-options", xFrameOptions])

  checkHeaderValue("xPermittedCrossDomainPolicies", xPermittedCrossDomainPolicies)
  if (xPermittedCrossDomainPolicies) {
    toSet.push(["x-permitted-cross-domain-policies", xPermittedCrossDomainPolicies])
  }

  checkBoolean("xPoweredBy", xPoweredBy)
  checkBoolean("xXssProtection", xXssProtection)
  if (xXssProtection) toSet.push(["x-xss-protection", "0"])

  // Responses already processed by the middleware path are skipped by the
  // finalizer hook (which exists to cover errors/notFound that bypass it).
  const processed = new WeakSet<Response>()
  // Precomputed header template for the common plain-200 empty-response case:
  // constructing a Response from a Headers template copies once, avoiding a
  // clone followed by a dozen has/set calls.
  const defaultHeaders = toSet.length > 0 ? new Headers(toSet) : undefined
  const defaultTemplate =
    defaultHeaders !== undefined ? new Response(null, { headers: defaultHeaders }) : undefined
  const helmetNames = new Set(toSet.map((entry) => entry[0]))
  // Small bounded cache of merged headers for responses whose only header is
  // Content-Type (the common `new Response("ok")` / `Response.json()` shape).
  // Response init from a cached Response template copies once in Bun.
  const contentTypeTemplates = new Map<
    string,
    { headers: Headers; response: Response }
  >()
  const MAX_CONTENT_TYPE_TEMPLATES = 16
  const contentTypeTemplate = (
    contentType: string,
  ): { headers: Headers; response: Response } => {
    const cached = contentTypeTemplates.get(contentType)
    if (cached !== undefined) return cached
    const headers = new Headers(defaultHeaders)
    headers.set("content-type", contentType)
    const built = {
      headers,
      response: new Response(null, { headers }),
    }
    if (contentTypeTemplates.size < MAX_CONTENT_TYPE_TEMPLATES) {
      contentTypeTemplates.set(contentType, built)
    }
    return built
  }

  const apply = (response: Response): Response => {
    if (!(response instanceof Response)) return response
    if (processed.has(response)) return response
    const source = response.headers
    const status = response.status
    const statusText = response.statusText
    const body = response.body
    let anyHeader = false
    let onlyContentType = true
    let contentType: string | undefined
    let presentCount = 0
    let hasPoweredBy = false
    let merged: Headers | undefined
    source.forEach((value, name) => {
      anyHeader = true
      if (onlyContentType && name === "content-type" && contentType === undefined) {
        contentType = value
        return
      }
      if (onlyContentType) {
        onlyContentType = false
        if (defaultHeaders !== undefined) {
          merged =
            contentType !== undefined
              ? new Headers(contentTypeTemplate(contentType).headers)
              : new Headers(defaultHeaders)
        } else {
          merged = new Headers()
          if (contentType !== undefined) merged.set("content-type", contentType)
        }
      }
      if (xPoweredBy && name === "x-powered-by") {
        hasPoweredBy = true
        return
      }
      if (helmetNames.has(name)) {
        presentCount++
        merged?.set(name, value)
      } else {
        merged?.append(name, value)
      }
    })
    if (
      defaultTemplate !== undefined &&
      status === 200 &&
      statusText === "" &&
      !anyHeader
    ) {
      const out = new Response(body, defaultTemplate)
      processed.add(out)
      return out
    }
    if (
      presentCount === toSet.length &&
      !(xPoweredBy && hasPoweredBy)
    ) {
      processed.add(response)
      return response
    }
    // Response.error() (status 0) and other out-of-range statuses cannot be
    // passed to the Response constructor; fall back to mutating in place.
    if (status < 200 || status > 599) {
      for (let i = 0; i < toSet.length; i++) {
        const entry = toSet[i]!
        if (!source.has(entry[0])) source.set(entry[0], entry[1])
      }
      if (xPoweredBy && source.has("x-powered-by")) source.delete("x-powered-by")
      processed.add(response)
      return response
    }
    // Clone instead of mutating: the downstream Response may be shared
    // across requests, and its headers may be immutable outside Bun.
    // A header the downstream set explicitly wins over the helmet default
    // (same precedence as Express helmet, which sets headers before the
    // handler runs). Build the merged Headers once and let the Response
    // constructor copy it.
    let headers: Headers
    let template: Response | undefined
    if (merged !== undefined) {
      headers = merged
    } else if (contentType !== undefined && defaultHeaders !== undefined) {
      const cached = contentTypeTemplate(contentType)
      headers = cached.headers
      template = cached.response
    } else {
      headers = defaultHeaders !== undefined ? defaultHeaders : new Headers()
      if (headers === defaultHeaders) template = defaultTemplate
    }
    const out =
      status === 200 && statusText === "" && template !== undefined
        ? new Response(body, template)
        : new Response(body, { status, statusText, headers })
    processed.add(out)
    return out
  }

  const middleware = markSingleNext((ctx, next) => {
    const out = next(ctx)
    if (out instanceof Promise) return out.then(apply)
    return apply(out)
  })
  // Register a finalizer hook so `app.use(helmet())` also covers responses
  // that never return through the middleware chain (errors, notFound).
  return markFinalizeHook(middleware, (_ctx, response) => apply(response))
}

function hasAnyHeader(headers: Headers): boolean {
  for (const _ of headers) return true
  return false
}

function checkBoolean(name: string, value: unknown) {
  if (value !== undefined && typeof value !== "boolean") {
    throw new TypeError(`helmet ${name} must be a boolean`)
  }
}

function checkEnum(name: string, value: unknown, allowed: string[]) {
  if (value !== false && !allowed.includes(value as string)) {
    throw new TypeError(`helmet ${name} must be false or one of: ${allowed.join(", ")}`)
  }
}

function checkHeaderValue(name: string, value: unknown) {
  if (value === false) return
  if (typeof value !== "string" || value.length === 0 || /[\r\n]/.test(value)) {
    throw new TypeError(`helmet ${name} must be false or a non-empty string without CR/LF`)
  }
}

function validateDirectives(
  directives: Record<string, string[] | false> | undefined,
): Record<string, string[] | false> {
  if (directives === undefined) return {}
  if (directives === null || typeof directives !== "object" || Array.isArray(directives)) {
    throw new TypeError("helmet contentSecurityPolicy.directives must be an object")
  }
  for (const [name, values] of Object.entries(directives)) {
    if (!/^[A-Za-z0-9-]+$/.test(name)) {
      throw new TypeError(`helmet CSP directive name is invalid: ${JSON.stringify(name)}`)
    }
    if (values === false) continue
    if (!Array.isArray(values)) {
      throw new TypeError(`helmet CSP directive ${name} must be an array of strings or false`)
    }
    for (const value of values) {
      if (typeof value !== "string" || value.length === 0 || /[\s;]/.test(value)) {
        throw new TypeError(
          `helmet CSP directive ${name} has an invalid value: ${JSON.stringify(value)}`,
        )
      }
    }
  }
  return directives
}

function validatePermissionsPolicy(
  directives: Record<string, string[] | false> | undefined,
): Record<string, string[] | false> {
  if (directives === undefined) return {}
  if (directives === null || typeof directives !== "object" || Array.isArray(directives)) {
    throw new TypeError("helmet permissionsPolicy must be false or an object")
  }
  for (const [feature, allowlist] of Object.entries(directives)) {
    if (!/^[a-z][a-z0-9-]*$/.test(feature)) {
      throw new TypeError(`helmet Permissions-Policy feature is invalid: ${JSON.stringify(feature)}`)
    }
    if (allowlist === false) continue
    if (!Array.isArray(allowlist)) {
      throw new TypeError(
        `helmet Permissions-Policy ${feature} must be an array of "self", "*", or origins, or false`,
      )
    }
    for (const token of allowlist) {
      if (token === "self" || token === "*") continue
      let parsed: URL
      try {
        parsed = new URL(token)
      } catch {
        throw new TypeError(
          `helmet Permissions-Policy ${feature} has an invalid allowlist entry: ${JSON.stringify(token)}`,
        )
      }
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.origin !== token
      ) {
        throw new TypeError(
          `helmet Permissions-Policy ${feature} allowlist origins must be serialized origins: ${JSON.stringify(token)}`,
        )
      }
    }
  }
  return directives
}

function serializePermissionsPolicy(directives: Record<string, string[] | false>): string {
  const parts: string[] = []
  for (const [feature, allowlist] of Object.entries(directives)) {
    if (allowlist === false) continue
    const tokens: string[] = []
    for (let i = 0; i < allowlist.length; i++) {
      const token = allowlist[i]!
      tokens.push(token === "self" || token === "*" ? token : `"${token}"`)
    }
    parts.push(`${feature}=(${tokens.join(" ")})`)
  }
  return parts.join(", ")
}

function serializeDirectives(directives: Record<string, string[] | false>) {
  const parts: string[] = []
  for (const [name, values] of Object.entries(directives)) {
    if (values === false) continue
    parts.push([name, ...values].join(" "))
  }
  return parts.join("; ")
}
