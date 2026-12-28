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

import { HTTP_ERROR_RESPONSE } from "./symbols.ts"
import {
  DEFAULT_ERROR_HEADERS,
  serializeEnvelope,
} from "./error-envelope.ts"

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

const STATUS_DEFAULTS: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  407: "Proxy Authentication Required",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  411: "Length Required",
  412: "Precondition Failed",
  413: "Payload Too Large",
  414: "URI Too Long",
  415: "Unsupported Media Type",
  416: "Range Not Satisfiable",
  417: "Expectation Failed",
  418: "I'm a Teapot",
  421: "Misdirected Request",
  422: "Unprocessable Content",
  423: "Locked",
  424: "Failed Dependency",
  425: "Too Early",
  426: "Upgrade Required",
  428: "Precondition Required",
  429: "Too Many Requests",
  431: "Request Header Fields Too Large",
  451: "Unavailable For Legal Reasons",
  499: "Client Closed Request",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  505: "HTTP Version Not Supported",
  507: "Insufficient Storage",
  508: "Loop Detected",
  511: "Network Authentication Required",
}

function assertErrorStatus(status: number): void {
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    throw new RangeError(
      `HttpError status must be an integer between 400 and 599 (got ${String(status)})`,
    )
  }
}

function defaultMessage(status: number): string {
  return STATUS_DEFAULTS[status] ?? `HTTP ${status}`
}

function defaultCode(status: number): string {
  if (status === 418) return "im_a_teapot"
  if (status === 500) return "internal_error"
  return defaultMessage(status)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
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

  // Root default error handling dispatches through this symbol method so a
  // minimal app bundle does not need to import `http-error.ts` (and its status
  // table) just to render expected errors. `Symbol.for` supports cross-copy
  // instances and subclasses inherit the method.
  [HTTP_ERROR_RESPONSE](): Response {
    return httpErrorResponse(this)
  }
}

export function isHttpError(error: unknown): error is HttpError {
  if (error instanceof HttpError) return true
  if (error === null || (typeof error !== "object" && typeof error !== "function")) {
    return false
  }
  return (
    typeof (error as Record<symbol, unknown>)[HTTP_ERROR_RESPONSE] === "function"
  )
}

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
  const defaultMsg = defaultMessage(status)
  const text = message ?? defaultMsg
  const issues = options.issues
  const stack = options.stack
  const customHeaders = options.headers
  const isDefaultEnvelope =
    text === defaultMsg &&
    options.code === undefined &&
    issues === undefined &&
    stack === undefined
  let body: string
  if (isDefaultEnvelope) {
    body = defaultBody(status)
  } else {
    const code = resolveCode(options.code, status)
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
    return new Response(body, { status, headers: DEFAULT_ERROR_HEADERS })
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
