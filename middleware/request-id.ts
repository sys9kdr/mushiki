/**
 * Standalone request-id middleware.
 *
 * Adopts a plausible incoming request id (or generates a UUID), stores it in
 * `ctx.state.requestId`, and echoes it on the response. Shared with
 * `observe()`/`logger()` so combining them still generates one id per request.
 */
import type { Middleware } from "./core.ts"
import { withHeaders } from "./headers.ts"
import { markSingleNext } from "./internal.ts"
import { ensureRequestId } from "./observe.ts"

export type RequestIdState = { requestId: string }

export type RequestIdOptions = {
  /** Header name used for both incoming and outgoing ids (default `x-request-id`). */
  header?: string
  /** Echo the id on the response (default true). */
  responseHeader?: boolean
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const FORBIDDEN_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "content-length",
  "transfer-encoding",
  "connection",
  "host",
  "location",
  "content-security-policy",
])

export function requestId(options: RequestIdOptions = {}): Middleware<RequestIdState> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("requestId options must be an object")
  }
  const { header = "x-request-id", responseHeader = true } = options
  if (typeof header !== "string" || !HEADER_NAME.test(header)) {
    throw new TypeError(`requestId header is not a valid header name: ${JSON.stringify(header)}`)
  }
  if (
    FORBIDDEN_HEADERS.has(header.toLowerCase()) ||
    header.toLowerCase().startsWith("access-control-")
  ) {
    throw new TypeError(`requestId header must not be ${JSON.stringify(header)}`)
  }
  if (typeof responseHeader !== "boolean") {
    throw new TypeError("requestId responseHeader must be a boolean")
  }

  return markSingleNext((ctx, next) => {
    const id = ensureRequestId(ctx, header)
    if (!responseHeader) return next(ctx)
    const out = next(ctx)
    if (out instanceof Promise) {
      return out.then((response) => withHeader(response, header, id))
    }
    return withHeader(out, header, id)
  })
}

function withHeader(response: Response, header: string, id: string): Response {
  if (!(response instanceof Response)) return response
  try {
    response.headers.set(header, id)
    return response
  } catch {
    return withHeaders(response, { [header]: id })
  }
}

