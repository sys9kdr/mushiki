import type { Context, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { hasRequestScope, onFinalize, onFinish } from "./lifecycle.ts"

export type MetricsEvent = {
  method: string
  /** Matched route pattern or `"unmatched"` — never a raw request path. */
  route: string
  status: number
  /** Optional duration in milliseconds. */
  durationMs?: number
}

export interface MetricsSink {
  record(event: MetricsEvent): void
  render(): string
}

export type MetricsOptions = {
  /** Metric name prefix. Default `mushiki_http`. */
  prefix?: string
  /** Bucket label for requests with no matched route pattern. Default `unmatched`. */
  unmatchedLabel?: string
  /** Maximum distinct method/route/status series before overflow. Default 1000. */
  maxEntries?: number
}

type Entry = {
  method: string
  route: string
  status: number
  count: number
  durationSum: number
  durationCount: number
}

type MetricsHandler = ((ctx: Context<any>) => Response) &
  (() => (ctx: Context<any>) => Response)

type MetricsMiddleware = Middleware<any> & (() => Middleware<any>)

export type Metrics = MetricsSink &
  Middleware<any> & {
    middleware: MetricsMiddleware
    handler: MetricsHandler
    endpoint: MetricsHandler
    text(): string
    reset(): void
  }

const PREFIX_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/
const DEFAULT_MAX_ENTRIES = 1000
const OTHER_METHOD = "OTHER"
const OVERFLOW_ROUTE = "overflow"
const KNOWN_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "CONNECT",
  "TRACE",
])

function normalizeMethod(value: unknown): string {
  const method = String(value).toUpperCase()
  return KNOWN_METHODS.has(method) ? method : OTHER_METHOD
}

function normalizeStatus(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"')
}

function labelString(method: string, route: string, status: number): string {
  return `method="${escapeLabel(method)}",route="${escapeLabel(route)}",status="${status}"`
}

/**
 * Small dependency-free Prometheus metrics sink. Labels are the matched
 * route pattern (`ctx.route`) or `"unmatched"`; the raw request path is never
 * used as a label. Final status is recorded at the finalize exit so handler
 * throws and custom onError statuses are reflected accurately.
 */
export function createMetrics(options: MetricsOptions = {}): Metrics {
  if (options === null || typeof options !== "object") {
    throw new TypeError("createMetrics options must be an object")
  }
  const prefix = options.prefix ?? "mushiki_http"
  if (typeof prefix !== "string" || !PREFIX_RE.test(prefix)) {
    throw new TypeError(`invalid metrics prefix: ${JSON.stringify(prefix)}`)
  }
  const unmatchedLabel = options.unmatchedLabel ?? "unmatched"
  if (typeof unmatchedLabel !== "string" || unmatchedLabel.length === 0) {
    throw new TypeError("metrics unmatchedLabel must be a non-empty string")
  }
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError("metrics maxEntries must be a positive integer")
  }

  const normalizeRoute = (value: unknown): string =>
    typeof value === "string" && value.length > 0 ? value : unmatchedLabel

  const entries = new Map<string, Entry>()
  let overflow: Entry | undefined

  const entryFor = (method: string, route: string, status: number): Entry => {
    const key = `${method}\u0000${route}\u0000${status}`
    let entry = entries.get(key)
    if (entry) return entry
    if (entries.size >= maxEntries) {
      if (!overflow) {
        overflow = {
          method: OTHER_METHOD,
          route: OVERFLOW_ROUTE,
          status: 0,
          count: 0,
          durationSum: 0,
          durationCount: 0,
        }
      }
      return overflow
    }
    entry = { method, route, status, count: 0, durationSum: 0, durationCount: 0 }
    entries.set(key, entry)
    return entry
  }

  const record = (event: MetricsEvent): void => {
    const route = normalizeRoute(event.route)
    const entry = entryFor(
      normalizeMethod(event.method),
      route,
      normalizeStatus(event.status),
    )
    entry.count += 1
    if (typeof event.durationMs === "number" && Number.isFinite(event.durationMs)) {
      entry.durationSum += Math.max(0, event.durationMs) / 1000
      entry.durationCount += 1
    }
  }

  const middleware = markSingleNext((ctx: Context<any>, next: Next<any>) => {
    const start = performance.now()
    let entry: Entry | undefined
    const hasScope = hasRequestScope(ctx)

    if (hasScope) {
      onFinalize(ctx, (finalCtx, response) => {
        entry = entryFor(
          normalizeMethod(finalCtx.req.method),
          normalizeRoute(finalCtx.route),
          normalizeStatus(response.status),
        )
        entry.count += 1
      })
      onFinish(ctx, () => {
        if (!entry) return
        entry.durationSum += Math.max(0, performance.now() - start) / 1000
        entry.durationCount += 1
      })
    }

    const recordDirect = (response: Response): Response => {
      if (!entry) {
        entry = entryFor(
          normalizeMethod(ctx.req.method),
          normalizeRoute(ctx.route),
          normalizeStatus(response.status),
        )
        entry.count += 1
        entry.durationSum += Math.max(0, performance.now() - start) / 1000
        entry.durationCount += 1
      }
      return response
    }

    let out: Response | Promise<Response>
    try {
      out = next(ctx)
    } catch (error) {
      if (!hasScope) {
        const failure = entryFor(normalizeMethod(ctx.req.method), normalizeRoute(ctx.route), 500)
        failure.count += 1
        failure.durationSum += Math.max(0, performance.now() - start) / 1000
        failure.durationCount += 1
      }
      throw error
    }
    if (!hasScope) {
      if (out instanceof Promise) return out.then(recordDirect)
      return recordDirect(out)
    }
    return out
  })

  const render = (): string => {
    const lines: string[] = []
    const counterName = `${prefix}_requests_total`
    const durationName = `${prefix}_request_duration_seconds`
    lines.push(`# HELP ${counterName} Total HTTP requests by method, route pattern, and final status.`)
    lines.push(`# TYPE ${counterName} counter`)
    const sorted = [...entries.values()]
    if (overflow) sorted.push(overflow)
    sorted.sort((a, b) => {
      if (a.method !== b.method) return a.method < b.method ? -1 : 1
      if (a.route !== b.route) return a.route < b.route ? -1 : 1
      return a.status - b.status
    })
    for (const entry of sorted) {
      lines.push(
        `${counterName}{${labelString(entry.method, entry.route, entry.status)}} ${entry.count}`,
      )
    }
    lines.push(
      `# HELP ${durationName} HTTP request duration in seconds by method, route pattern, and final status.`,
    )
    lines.push(`# TYPE ${durationName} summary`)
    for (const entry of sorted) {
      if (entry.durationCount === 0) continue
      const labels = labelString(entry.method, entry.route, entry.status)
      lines.push(`${durationName}_sum{${labels}} ${entry.durationSum}`)
      lines.push(`${durationName}_count{${labels}} ${entry.durationCount}`)
    }
    return lines.join("\n") + "\n"
  }

  const endpointResponse = (): Response =>
    new Response(render(), {
      status: 200,
      headers: {
        "content-type": "text/plain; version=0.0.4; charset=utf-8",
        "cache-control": "no-store",
      },
    })

  const handler = ((ctx?: Context<any>): Response | MetricsHandler =>
    ctx === undefined ? handler : endpointResponse()) as MetricsHandler

  const middlewareProxy = ((ctx?: Context<any>, next?: Next<any>): Response | Promise<Response> | Middleware<any> => {
    if (ctx === undefined) return middleware
    return middleware(ctx, next!)
  }) as MetricsMiddleware

  const callable = middleware as Metrics
  callable.record = record
  callable.render = render
  callable.text = render
  callable.reset = () => {
    entries.clear()
    overflow = undefined
  }
  callable.middleware = middlewareProxy
  callable.handler = handler
  callable.endpoint = handler
  return callable
}
