import type { Context, Middleware } from "../index.ts"
import { hasRequestScope, onFinalize } from "./lifecycle.ts"
import { markSingleNext } from "./internal.ts"
import { ensureRequestId } from "./observe.ts"

export type LogLevel = "debug" | "info" | "warn" | "error"

/** Structured fields attached to a log entry. */
export type LogFields = Record<string, unknown>

export type LogEntry = {
  level: LogLevel
  msg: string
  requestId: string
  method: string
  path: string
  status: number
  ms: number
  error?: string
  fields?: LogFields
}

/**
 * Entry emitted by a child logger call made while a request is in flight.
 * `status` is `0` because no response status exists yet.
 */
export type ChildLogEntry = Omit<LogEntry, "status"> & { status: 0 }

/** Request-scoped logger attached to `ctx.log` by `logger({ child: true })`. */
export type ChildLogger = {
  debug(msg: string, fields?: LogFields): void
  info(msg: string, fields?: LogFields): void
  warn(msg: string, fields?: LogFields): void
  error(msg: string, fields?: LogFields): void
}

export type LoggerState = { requestId: string }

/** State shape when `logger({ child: true })` attaches the child logger. */
export type ChildLoggerState = LoggerState & { log: ChildLogger }

export type LoggerOptions = {
  header?: string
  sink?: (entry: LogEntry) => void | Promise<void>
  /** Fraction of requests to log (0..1). Default 1. */
  sample?: number
  /** Always log 4xx/5xx even when unsampled. Default true. */
  sampleErrors?: boolean
  /**
   * Buffer entries and flush as one write instead of one I/O per request.
   * `size` flushes when reached, `flushMs` flushes on interval (unref'd).
   * Note: up to `size` trailing entries can be lost on abrupt shutdown;
   * set `flushMs` to bound the window.
   */
  batch?: { size?: number; flushMs?: number }
  /** String writer used in batch mode. Default `console.log`. */
  write?: (text: string) => void
  /**
   * Attach a request-scoped child logger to `ctx.log` (also exposed as
   * `ctx.state.log`) before calling downstream. Default false: no context
   * property is added and the request path stays zero-cost.
   */
  child?: boolean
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

export function logger(
  options: LoggerOptions & { child: true },
): Middleware<ChildLoggerState> & { flush: () => void }
export function logger(options?: LoggerOptions): Middleware<LoggerState> & { flush: () => void }
export function logger(
  options: LoggerOptions = {},
): Middleware<any> & { flush: () => void } {
  if (options === null || typeof options !== "object") {
    throw new TypeError("logger options must be an object")
  }
  const {
    header = "x-request-id",
    sink = (entry) => console.log(JSON.stringify(entry)),
    sample = 1,
    sampleErrors = true,
    batch,
    write = (text) => console.log(text),
    child = false,
  } = options

  if (typeof header !== "string" || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(header)) {
    throw new TypeError(`logger header is not a valid header name: ${JSON.stringify(header)}`)
  }
  const lowerHeader = header.toLowerCase()
  if (FORBIDDEN_HEADERS.has(lowerHeader) || lowerHeader.startsWith("access-control-")) {
    throw new TypeError(`logger header must not be ${JSON.stringify(header)}`)
  }
  if (typeof sink !== "function") {
    throw new TypeError("logger sink must be a function")
  }
  if (
    typeof sample !== "number" ||
    !Number.isFinite(sample) ||
    sample < 0 ||
    sample > 1
  ) {
    throw new TypeError("logger sample must be a finite number between 0 and 1")
  }
  if (typeof sampleErrors !== "boolean") {
    throw new TypeError("logger sampleErrors must be a boolean")
  }
  if (typeof write !== "function") {
    throw new TypeError("logger write must be a function")
  }
  if (typeof child !== "boolean") {
    throw new TypeError("logger child must be a boolean")
  }
  if (batch !== undefined) {
    if (batch === null || typeof batch !== "object") {
      throw new TypeError("logger batch must be an object")
    }
    if (
      batch.size !== undefined &&
      (!Number.isInteger(batch.size) || batch.size < 1)
    ) {
      throw new TypeError("logger batch.size must be a positive integer")
    }
    if (
      batch.flushMs !== undefined &&
      (typeof batch.flushMs !== "number" ||
        !Number.isFinite(batch.flushMs) ||
        batch.flushMs <= 0 ||
        batch.flushMs > 2_147_483_647)
    ) {
      throw new TypeError("logger batch.flushMs must be a positive finite number")
    }
  }

  const batchSize = typeof batch === "object" ? (batch.size ?? 100) : 0
  const flushMs = typeof batch === "object" ? batch.flushMs : undefined
  const alwaysSample = sample >= 1
  let buffer: string[] | undefined = batchSize > 0 ? [] : undefined
  let timer: ReturnType<typeof setInterval> | undefined

  function clearTimer() {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  function armTimer() {
    if (flushMs === undefined || timer !== undefined) return
    timer = setInterval(() => flush(), flushMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }

  function flush() {
    clearTimer()
    if (!buffer || buffer.length === 0) return
    const lines = buffer
    buffer = []
    try {
      write(lines.join("\n"))
    } catch (sinkError) {
      console.error("logger sink failed", sinkError)
    }
  }

  function emit(entry: LogEntry) {
    if (!buffer) {
      // A broken sink must never fail the request or mask the real error.
      try {
        const result = sink(entry) as Promise<void> | undefined
        if (result && typeof result.then === "function") {
          result.catch((sinkError) => console.error("logger sink failed", sinkError))
        }
      } catch (sinkError) {
        console.error("logger sink failed", sinkError)
      }
      return
    }
    let line: string
    try {
      line = JSON.stringify(entry)
    } catch (sinkError) {
      // Unserializable structured fields must not break the request.
      console.error("logger sink failed", sinkError)
      return
    }
    buffer.push(line)
    if (buffer.length >= batchSize) {
      flush()
    } else {
      armTimer()
    }
  }

  function createChildLogger(
    ctx: Context<LoggerState>,
    requestId: string,
    start: number,
  ): ChildLogger {
    const req = ctx.req
    const method = req.method
    const path = safePathname(req.url)
    const writeChild = (level: LogLevel, msg: string, fields?: LogFields) => {
      const entry: LogEntry = {
        level,
        msg,
        requestId,
        method,
        path,
        status: 0,
        ms: elapsed(start),
      }
      if (fields !== undefined) entry.fields = fields
      emit(entry)
    }
    return {
      debug: (msg, fields) => writeChild("debug", msg, fields),
      info: (msg, fields) => writeChild("info", msg, fields),
      warn: (msg, fields) => writeChild("warn", msg, fields),
      error: (msg, fields) => writeChild("error", msg, fields),
    }
  }

  const emitEntry = (
    ctx: Context<LoggerState>,
    status: number,
    error: unknown,
    failed: boolean,
    incoming: string,
    start: number,
    sampled: boolean,
  ): boolean => {
    const shouldLog = sampled || (sampleErrors && (status >= 400 || failed))
    if (!shouldLog) return false
    const req = ctx.req
    emit({
      level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
      msg: "request",
      requestId: incoming,
      method: req.method,
      path: safePathname(req.url),
      status,
      ms: elapsed(start),
      error: failed ? describeError(error) : undefined,
    })
    return true
  }

  const finalize = (
    ctx: Context<LoggerState>,
    res: unknown,
    error: unknown,
    failed: boolean,
    incoming: string,
    start: number,
    sampled: boolean,
  ): Response => {
    if (!failed && !(res instanceof Response)) return res as Response
    if (failed) {
      // Rethrow (including falsy thrown values) so the framework error
      // handler owns the error response. Log after the framework maps the
      // error (HttpError/custom onError) so status/level reflect the final
      // response; plain unit-test contexts have no request scope and log
      // the conventional 500 immediately.
      if (hasRequestScope(ctx)) {
        onFinalize(ctx, (_ctx, response) => {
          emitEntry(ctx, response.status, error, true, incoming, start, sampled)
        })
      } else {
        emitEntry(ctx, 500, error, true, incoming, start, sampled)
      }
      throw error
    }
    const status = (res as Response).status
    if (!emitEntry(ctx, status, undefined, false, incoming, start, sampled)) {
      return res as Response
    }
    return withHeader(ctx, res as Response, header, incoming)
  }

  const middleware = markSingleNext((ctx, next) => {
    const sampled = alwaysSample || Math.random() < sample
    // Fast path: unsampled with no error interest — no logging/response header,
    // but still resolve the request id promised by LoggerState.
    if (!child && !sampleErrors && !sampled) {
      ensureRequestId(ctx, header)
      return next(ctx)
    }

    const start = performance.now()
    const incoming = ensureRequestId(ctx, header)
    if (child) {
      const childLogger = createChildLogger(ctx, incoming, start)
      ;(ctx as any).log = childLogger
      ;(ctx.state as Record<string, unknown>).log = childLogger
    }

    let out: Response | Promise<Response>
    try {
      out = next(ctx)
    } catch (error) {
      try {
        return finalize(ctx, undefined, error, true, incoming, start, sampled)
      } catch (thrown) {
        return Promise.reject(thrown)
      }
    }

    if (out instanceof Promise) {
      return out.then(
        (res) => finalize(ctx, res, undefined, false, incoming, start, sampled),
        (error) => finalize(ctx, undefined, error, true, incoming, start, sampled),
      )
    }

    try {
      return finalize(ctx, out, undefined, false, incoming, start, sampled)
    } catch (error) {
      return Promise.reject(error)
    }
  }) as Middleware<any> & { flush: () => void }
  middleware.flush = flush
  return middleware
}

function elapsed(start: number): number {
  return Math.round((performance.now() - start) * 100) / 100
}

function describeError(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return "[unserializable error]"
  }
}

function safePathname(url: string): string {
  const scheme = url.indexOf("://")
  if (scheme !== -1) {
    const start = url.indexOf("/", scheme + 3)
    if (start === -1) return "/"
    let end = url.length
    const q = url.indexOf("?", start)
    if (q !== -1) end = q
    const h = url.indexOf("#", start)
    if (h !== -1 && h < end) end = h
    const path = url.slice(start, end)
    if (!/\/\.|\\|%2e/i.test(path)) return path
  }
  try {
    return new URL(url).pathname
  } catch {
    return url.split("?")[0] ?? ""
  }
}

function withHeader(
  ctx: Context<LoggerState>,
  response: Response,
  name: string,
  value: string,
): Response {
  if (hasRequestScope(ctx)) {
    // Fresh request-scoped responses are owned by the chain; mutate in place
    // instead of copying headers on every request.
    try {
      response.headers.set(name, value)
      return response
    } catch {
      // Immutable headers: fall through to the clone path.
    }
  }
  if (response.status < 200 || response.status > 599) {
    response.headers.set(name, value)
    return response
  }
  // Passing `response` as init copies headers once; mutating the clone
  // leaves the downstream Response object untouched.
  const out = new Response(response.body, response)
  out.headers.set(name, value)
  return out
}
