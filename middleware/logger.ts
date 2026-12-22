import type { Middleware } from "../index.ts"

export type LogEntry = {
  level: "info" | "warn" | "error"
  msg: string
  requestId: string
  method: string
  path: string
  status: number
  ms: number
  error?: string
}

export type LoggerState = { requestId: string }

export type LoggerOptions = {
  header?: string
  sink?: (entry: LogEntry) => void | Promise<void>
}

// Reflecting one of these request headers into the response (and the log)
// would leak credentials or let a client set framing/security headers.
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

export function logger(options: LoggerOptions = {}): Middleware<LoggerState> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("logger options must be an object")
  }
  const {
    header = "x-request-id",
    sink = (entry) => console.log(JSON.stringify(entry)),
  } = options

  if (typeof header !== "string" || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(header)) {
    throw new TypeError(`logger header is not a valid header name: ${JSON.stringify(header)}`)
  }
  if (FORBIDDEN_HEADERS.has(header.toLowerCase()) || header.toLowerCase().startsWith("access-control-")) {
    throw new TypeError(`logger header must not be ${JSON.stringify(header)}`)
  }
  if (typeof sink !== "function") {
    throw new TypeError("logger sink must be a function")
  }

  return async (ctx, next) => {
    const start = performance.now()
    const incoming = sanitizeRequestId(ctx.req.headers.get(header))
    ctx.state.requestId = incoming

    let res: Response | undefined
    let error: unknown
    let failed = false

    try {
      res = await next(ctx)
      if (!(res instanceof Response)) {
        throw new TypeError("downstream handler must return a Response")
      }
    } catch (caught) {
      failed = true
      error = caught
    }

    const status = failed ? 500 : res!.status
    const entry: LogEntry = {
      level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
      msg: "request",
      requestId: incoming,
      method: ctx.req.method,
      path: safePathname(ctx.req.url),
      status,
      ms: Math.round((performance.now() - start) * 100) / 100,
      error: failed ? describeError(error) : undefined,
    }

    // A broken sink must never fail the request or mask the real error.
    try {
      const result = sink(entry) as Promise<void> | undefined
      if (result && typeof result.then === "function") {
        result.catch((sinkError) => console.error("logger sink failed", sinkError))
      }
    } catch (sinkError) {
      console.error("logger sink failed", sinkError)
    }

    // Rethrow (including falsy thrown values) so the framework error
    // handler owns the error response. Note that response therefore does
    // not carry the request-id header; the log entry does.
    if (failed) throw error

    const headers = new Headers(res!.headers)
    headers.set(header, incoming)
    return cloneWithHeaders(res!, headers)
  }
}

function sanitizeRequestId(raw: string | null): string {
  const trimmed = raw?.trim() ?? ""
  // Empty, oversized, or non-printable client-supplied ids are replaced
  // rather than echoed into logs, state, and the response.
  if (trimmed.length === 0 || trimmed.length > 256 || /[^\x21-\x7e]/.test(trimmed)) {
    return crypto.randomUUID()
  }
  return trimmed
}

function describeError(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return "[unserializable error]"
  }
}

function safePathname(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return url.split("?")[0] ?? ""
  }
}

function cloneWithHeaders(response: Response, headers: Headers): Response {
  if (response.status < 200 || response.status > 599) {
    for (const [name, value] of headers) response.headers.set(name, value)
    return response
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
