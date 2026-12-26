import type { Context, Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"

export type ObserveState = {
  requestId: string
  trace: string
}

export type ObserveOptions = {
  /** Request id header name (default `x-request-id`). */
  header?: string
  /** W3C traceparent header name (default `traceparent`). */
  traceHeader?: string
  /** Echo requestId/traceparent on the response (default true). */
  responseHeaders?: boolean
}

export type ParsedTraceparent = {
  traceId: string
  parentId: string
  flags: string
  traceparent: string
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const NON_PRINTABLE_ASCII = /[^\x21-\x7e]/
function validateObserveHeader(name: unknown, option: "header" | "traceHeader"): void {
  if (typeof name !== "string" || !HEADER_NAME.test(name)) {
    throw new TypeError(
      `observe ${option} is not a valid header name: ${JSON.stringify(name)}`,
    )
  }
  const lower = name.toLowerCase()
  // Reflecting one of these request headers into the response (and state/logs)
  // would leak credentials or let a client set framing/security headers.
  if (
    lower === "authorization" ||
    lower === "cookie" ||
    lower === "set-cookie" ||
    lower === "content-length" ||
    lower === "transfer-encoding" ||
    lower === "connection" ||
    lower === "host" ||
    lower === "location" ||
    lower === "content-security-policy" ||
    lower.startsWith("access-control-")
  ) {
    throw new TypeError(`observe ${option} must not be ${JSON.stringify(name)}`)
  }
}
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/
const ZERO_TRACE_ID = "0".repeat(32)
const ZERO_PARENT_ID = "0".repeat(16)
const HEX = "0123456789abcdef"

function sanitizeRequestId(raw: string | null): string {
  if (raw === null) return crypto.randomUUID()
  const trimmed = raw.trim()
  // Empty, oversized, or non-printable client-supplied ids are replaced
  // rather than echoed into logs, state, and the response.
  if (trimmed.length === 0 || trimmed.length > 256 || NON_PRINTABLE_ASCII.test(trimmed)) {
    return crypto.randomUUID()
  }
  return trimmed
}

/**
 * Resolve and store `state.requestId` once per request. If a middleware
 * (logger or observe) already generated/adopted one, reuse it so the
 * request id is generated exactly once.
 */
export function ensureRequestId<State>(ctx: Context<State>, header = "x-request-id"): string {
  const state = ctx.state as Record<string, unknown>
  const existing = state.requestId
  if (typeof existing === "string" && existing.length > 0) {
    const id = sanitizeRequestId(existing)
    if (id !== existing) state.requestId = id
    return id
  }
  const id = sanitizeRequestId(ctx.req.headers.get(header))
  state.requestId = id
  return id
}

/** Parse and validate a W3C traceparent value. Returns undefined when invalid. */
export function parseTraceparent(value: string | null | undefined): ParsedTraceparent | undefined {
  if (typeof value !== "string") return undefined
  const match = TRACEPARENT.exec(value)
  if (!match) return undefined
  const traceId = match[1]!
  const parentId = match[2]!
  const flags = match[3]!
  if (traceId === ZERO_TRACE_ID || parentId === ZERO_PARENT_ID) return undefined
  return { traceId, parentId, flags, traceparent: value }
}

export function formatTraceparent(
  traceId: string,
  parentId: string,
  flags = "01",
): string {
  return `00-${traceId}-${parentId}-${flags}`
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!
    out += HEX[byte >> 4]! + HEX[byte & 0x0f]!
  }
  return out
}

function generateTraceparent(): string {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  let traceId = bytesToHex(bytes.subarray(0, 16))
  if (traceId === ZERO_TRACE_ID) traceId = "0".repeat(31) + "1"
  let parentId = bytesToHex(bytes.subarray(16, 24))
  if (parentId === ZERO_PARENT_ID) parentId = "0".repeat(15) + "1"
  return formatTraceparent(traceId, parentId, "01")
}

/**
 * Validate the incoming traceparent or generate a new one, storing the
 * result in `state.trace`. Invalid values (bad version/flags, all-zero ids,
 * oversized) are replaced, never reflected.
 */
export function ensureTrace<State>(ctx: Context<State>, header = "traceparent"): string {
  const state = ctx.state as Record<string, unknown>
  const existing = state.trace
  if (typeof existing === "string" && parseTraceparent(existing) !== undefined) {
    return existing
  }
  const incoming = parseTraceparent(ctx.req.headers.get(header))
  const traceparent = incoming?.traceparent ?? generateTraceparent()
  state.trace = traceparent
  return traceparent
}

/** Headers to propagate the request's trace context to downstream services. */
export function traceHeaders<State>(ctx: Context<State>): Record<string, string> {
  return { traceparent: ensureTrace(ctx) }
}

export function observe(options: ObserveOptions = {}): Middleware<ObserveState> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("observe options must be an object")
  }
  const {
    header = "x-request-id",
    traceHeader = "traceparent",
    responseHeaders = true,
  } = options
  validateObserveHeader(header, "header")
  validateObserveHeader(traceHeader, "traceHeader")

  if (!responseHeaders) {
    return markSingleNext((ctx, next) => {
      ensureRequestId(ctx, header)
      ensureTrace(ctx, traceHeader)
      return next(ctx)
    })
  }

  return markSingleNext((ctx, next) => {
    const requestId = ensureRequestId(ctx, header)
    const trace = ensureTrace(ctx, traceHeader)
    const out = next(ctx)
    if (out instanceof Promise) {
      return out.then((res) => applyHeaders(res, header, requestId, traceHeader, trace))
    }
    return applyHeaders(out, header, requestId, traceHeader, trace)
  })
}

function applyHeaders(
  response: Response,
  header: string,
  requestId: string,
  traceHeader: string,
  trace: string,
): Response {
  if (!(response instanceof Response)) return response
  try {
    response.headers.set(header, requestId)
    response.headers.set(traceHeader, trace)
    return response
  } catch {
    const headers = new Headers(response.headers)
    headers.set(header, requestId)
    headers.set(traceHeader, trace)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}
