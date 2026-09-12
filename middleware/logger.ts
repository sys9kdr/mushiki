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
  sink?: (entry: LogEntry) => void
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
}

export function logger(options: LoggerOptions = {}): Middleware<LoggerState> {
  const {
    header = "x-request-id",
    sink = (entry) => console.log(JSON.stringify(entry)),
    sample = 1,
    sampleErrors = true,
    batch,
    write = (text) => console.log(text),
  } = options

  const batchSize = typeof batch === "object" ? (batch.size ?? 100) : 0
  const flushMs = typeof batch === "object" ? batch.flushMs : undefined
  let buffer: string[] | undefined = batchSize > 0 ? [] : undefined
  if (buffer && flushMs !== undefined) {
    const timer = setInterval(() => flush(), flushMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }

  function flush() {
    if (!buffer || buffer.length === 0) return
    const lines = buffer
    buffer = []
    write(lines.join("\n"))
  }

  function emit(entry: LogEntry) {
    if (!buffer) {
      sink(entry)
      return
    }
    buffer.push(JSON.stringify(entry))
    if (buffer.length >= batchSize) flush()
  }

  return async (ctx, next) => {
    // Fast path: unsampled with no error interest — pure passthrough.
    if (sample < 1 && !sampleErrors && Math.random() >= sample) {
      return next(ctx)
    }

    const start = performance.now()
    const incoming = ctx.req.headers.get(header) ?? crypto.randomUUID()
    ctx.state.requestId = incoming

    let res: Response
    let error: unknown

    try {
      res = await next(ctx)
    } catch (caught) {
      error = caught
      res = new Response(null, { status: 500 })
    }

    const sampled = sample >= 1 || Math.random() < sample
    if (sampled || (sampleErrors && (res.status >= 400 || error !== undefined))) {
      const entry: LogEntry = {
        level: res.status >= 500 ? "error" : res.status >= 400 ? "warn" : "info",
        msg: "request",
        requestId: incoming,
        method: ctx.req.method,
        path: requestPath(ctx.req.url),
        status: res.status,
        ms: Math.round((performance.now() - start) * 100) / 100,
        error: error instanceof Error ? error.message : error === undefined ? undefined : String(error),
      }

      res.headers.set(header, incoming)
      emit(entry)
    }

    if (error) throw error
    return res
  }
}

function requestPath(url: string): string {
  const slash = url.indexOf("/", 8)
  if (slash === -1) return "/"
  let end = url.indexOf("?", slash)
  const hash = url.indexOf("#", slash)
  if (hash !== -1 && (end === -1 || hash < end)) end = hash
  return end === -1 ? url.slice(slash) : url.slice(slash, end)
}
