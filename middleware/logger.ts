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
}

export function logger(options: LoggerOptions = {}): Middleware<LoggerState> {
  const {
    header = "x-request-id",
    sink = (entry) => console.log(JSON.stringify(entry)),
  } = options

  return async (ctx, next) => {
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
    sink(entry)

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
