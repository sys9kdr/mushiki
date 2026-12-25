/**
 * HttpError and the unified JSON error envelope.
 *
 * Every error response produced by Mushiki's default error handler and by
 * built-in middleware uses the same shape:
 *
 *   { "error": { "code": "not_found", "message": "Not Found" } }
 *
 * Validation failures add `error.issues`; non-production unknown errors add
 * `error.stack`. Messages are JSON-serialized and HTML-significant characters
 * are escaped so a message can never be reflected as HTML.
 */

export type HttpErrorInit = {
  /** Human-readable message. Defaults to the HTTP status reason phrase. */
  message?: string
  /** Machine-readable code. Defaults to a snake_case name for the status. */
  code?: string
  /** Extra response headers (for example `Retry-After` on 429). */
  headers?: RequestInit["headers"]
  /** Underlying cause, available as `error.cause`. */
  cause?: unknown
}

export type HttpErrorOptions = {
  /** Machine-readable code. Defaults to a snake_case name for the status. */
  code?: string
  /** Extra response headers (for example `Retry-After` on 429). */
  headers?: RequestInit["headers"]
  /** Underlying cause, available as `error.cause`. */
  cause?: unknown
}

export type ErrorEnvelope = {
  error: {
    code: string
    message: string
    issues?: unknown
    stack?: string
  }
}

export type ErrorResponseOptions = {
  /** Machine-readable code. Defaults to a snake_case name for the status. */
  code?: string
  /** Extra response headers; content-type and cache-control default safely. */
  headers?: RequestInit["headers"]
  /** Optional structured details attached to `error.issues`. */
  issues?: unknown
  /** Optional diagnostic stack attached to `error.stack`. */
  stack?: string
}

const STATUS_DEFAULTS: Record<number, readonly [message: string, code: string]> = {
  400: ["Bad Request", "bad_request"],
  401: ["Unauthorized", "unauthorized"],
  402: ["Payment Required", "payment_required"],
  403: ["Forbidden", "forbidden"],
  404: ["Not Found", "not_found"],
  405: ["Method Not Allowed", "method_not_allowed"],
  406: ["Not Acceptable", "not_acceptable"],
  407: ["Proxy Authentication Required", "proxy_authentication_required"],
  408: ["Request Timeout", "request_timeout"],
  409: ["Conflict", "conflict"],
  410: ["Gone", "gone"],
  411: ["Length Required", "length_required"],
  412: ["Precondition Failed", "precondition_failed"],
  413: ["Payload Too Large", "payload_too_large"],
  414: ["URI Too Long", "uri_too_long"],
  415: ["Unsupported Media Type", "unsupported_media_type"],
  416: ["Range Not Satisfiable", "range_not_satisfiable"],
  417: ["Expectation Failed", "expectation_failed"],
  418: ["I'm a Teapot", "im_a_teapot"],
  421: ["Misdirected Request", "misdirected_request"],
  422: ["Unprocessable Content", "unprocessable_content"],
  423: ["Locked", "locked"],
  424: ["Failed Dependency", "failed_dependency"],
  425: ["Too Early", "too_early"],
  426: ["Upgrade Required", "upgrade_required"],
  428: ["Precondition Required", "precondition_required"],
  429: ["Too Many Requests", "too_many_requests"],
  431: ["Request Header Fields Too Large", "request_header_fields_too_large"],
  451: ["Unavailable For Legal Reasons", "unavailable_for_legal_reasons"],
  499: ["Client Closed Request", "client_closed_request"],
  500: ["Internal Server Error", "internal_error"],
  501: ["Not Implemented", "not_implemented"],
  502: ["Bad Gateway", "bad_gateway"],
  503: ["Service Unavailable", "service_unavailable"],
  504: ["Gateway Timeout", "gateway_timeout"],
  505: ["HTTP Version Not Supported", "http_version_not_supported"],
  507: ["Insufficient Storage", "insufficient_storage"],
  508: ["Loop Detected", "loop_detected"],
  511: ["Network Authentication Required", "network_authentication_required"],
}

function assertErrorStatus(status: number): void {
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    throw new RangeError(
      `HttpError status must be an integer between 400 and 599 (got ${String(status)})`,
    )
  }
}

function defaultMessage(status: number): string {
  return STATUS_DEFAULTS[status]?.[0] ?? `HTTP ${status}`
}

function defaultCode(status: number): string {
  return STATUS_DEFAULTS[status]?.[1] ?? `http_${status}`
}

function resolveCode(code: unknown, status: number): string {
  if (code === undefined) return defaultCode(status)
  if (typeof code !== "string" || code.length === 0) {
    throw new TypeError("HttpError code must be a non-empty string")
  }
  return code
}

/**
 * An expected HTTP error. Throw it from a handler, middleware, or deep
 * service code and the default error handler answers with `status`, the
 * unified JSON envelope, and any custom headers. Status must be an integer
 * from 400 through 599; anything else throws `RangeError` at construction so
 * an invalid status is never emitted as-is.
 */
export class HttpError extends Error {
  readonly status: number
  readonly code: string
  readonly headers: Headers

  constructor(
    status: number,
    messageOrInit?: string | HttpErrorInit,
    init?: HttpErrorOptions,
  ) {
    assertErrorStatus(status)
    let message: string | undefined
    let options: HttpErrorOptions | HttpErrorInit | undefined
    if (typeof messageOrInit === "string") {
      message = messageOrInit
      options = init
    } else if (messageOrInit === undefined) {
      options = init
    } else if (messageOrInit !== null && typeof messageOrInit === "object") {
      message = messageOrInit.message
      options = init === undefined ? messageOrInit : { ...messageOrInit, ...init }
    } else {
      throw new TypeError("HttpError message must be a string or options object")
    }
    if (options !== undefined && (options === null || typeof options !== "object")) {
      throw new TypeError("HttpError options must be an object")
    }
    const resolvedMessage = message ?? defaultMessage(status)
    const cause = options?.cause
    super(resolvedMessage, cause !== undefined ? { cause } : undefined)
    this.name = "HttpError"
    this.status = status
    this.code = resolveCode(options?.code, status)
    this.headers =
      options?.headers === undefined ? new Headers() : new Headers(options.headers)
  }
}

export function isHttpError(error: unknown): error is HttpError {
  return error instanceof HttpError
}

const JSON_ESCAPE = /[<>&\u2028\u2029]/g
const JSON_ESCAPE_TEST = /[<>&\u2028\u2029]/

function escapeJson(text: string): string {
  if (!JSON_ESCAPE_TEST.test(text)) return text
  return text.replace(JSON_ESCAPE, (char) => {
    switch (char) {
      case "<":
        return "\\u003c"
      case ">":
        return "\\u003e"
      case "&":
        return "\\u0026"
      case "\u2028":
        return "\\u2028"
      default:
        return "\\u2029"
    }
  })
}

function serializeEnvelope(envelope: ErrorEnvelope): string {
  return escapeJson(JSON.stringify(envelope))
}

const DEFAULT_JSON_HEADERS = new Headers({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
})

// Common default error envelopes are immutable; cache their serialized body so
// hot error paths (auth/csrf/rate-limit/405/404) avoid JSON.stringify + escape
// work on every rejection. Response headers are copied by the Response
// constructor, so the shared Headers template is never mutated.
const DEFAULT_BODIES = new Map<number, string>()

function defaultBody(status: number): string {
  let body = DEFAULT_BODIES.get(status)
  if (body === undefined) {
    body = serializeEnvelope({
      error: { code: defaultCode(status), message: defaultMessage(status) },
    })
    DEFAULT_BODIES.set(status, body)
  }
  return body
}

/**
 * Build a unified JSON error response. Exposed so custom `onError` handlers
 * and middleware error hooks can emit the same envelope as the defaults.
 */
export function errorResponse(
  status: number,
  message?: string,
  options: ErrorResponseOptions = {},
): Response {
  assertErrorStatus(status)
  if (options === null || typeof options !== "object") {
    throw new TypeError("errorResponse options must be an object")
  }
  const code = resolveCode(options.code, status)
  const text = message ?? defaultMessage(status)
  const issues = options.issues
  const stack = options.stack
  const customHeaders = options.headers
  const isDefaultEnvelope =
    (message === undefined || message === defaultMessage(status)) &&
    options.code === undefined &&
    issues === undefined &&
    stack === undefined
  let body: string
  if (isDefaultEnvelope) {
    body = defaultBody(status)
  } else {
    const error: ErrorEnvelope["error"] =
      issues !== undefined
        ? stack !== undefined
          ? { code, message: text, issues, stack }
          : { code, message: text, issues }
        : stack !== undefined
          ? { code, message: text, stack }
          : { code, message: text }
    body = serializeEnvelope({ error })
  }
  if (customHeaders === undefined) {
    return new Response(body, { status, headers: DEFAULT_JSON_HEADERS })
  }
  const headers = new Headers(customHeaders)
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json; charset=utf-8")
  }
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store")
  return new Response(body, { status, headers })
}

/** Turn an HttpError into its response, preserving status, code, and headers. */
export function httpErrorResponse(error: HttpError): Response {
  return errorResponse(error.status, error.message, {
    code: error.code,
    headers: error.headers,
  })
}
