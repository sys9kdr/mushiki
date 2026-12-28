import type { Context, Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { onFinalize } from "./lifecycle.ts"

/**
 * A single Server-Timing metric. `duration` is in milliseconds and is only
 * emitted when it is finite and non-negative.
 */
export type TimingMetric = {
  name: string
  duration: number
  description?: string
}

/**
 * Per-request timing state stored under the reserved `state.timing` key.
 * Helpers create it lazily; the middleware only touches it when metrics are
 * recorded.
 */
export type TimingData = {
  metrics?: TimingMetric[]
  marks?: Record<string, number>
}

/** State shape added by `serverTiming()`; `timing` is a reserved state key. */
export type TimingState = { timing?: TimingData }

export type ServerTimingCrossOrigin = boolean | string | string[]

export type ServerTimingOptions = {
  /**
   * Enable emission for this request. `false` is a zero-allocation
   * passthrough; a predicate is evaluated once per request.
   */
  enabled?: boolean | ((ctx: Context<any>) => boolean)
  /** Emit the total response duration metric. Default `true`. */
  total?: boolean
  /** Metric name for the total duration. Default `"total"`. */
  totalName?: string
  /** Optional description for the total duration metric. */
  description?: string
  /**
   * Value for `Timing-Allow-Origin`: `true` emits `*`, a string/list emits
   * that origin list. Also available as `timingAllowOrigin`.
   */
  crossOrigin?: ServerTimingCrossOrigin
  /** Alias for `crossOrigin`. */
  timingAllowOrigin?: ServerTimingCrossOrigin
}

const HEADER_VALUE_CHAR = /^[\x21-\x7e]+$/

function isTokenChar(code: number): boolean {
  if (code >= 48 && code <= 57) return true
  if (code >= 65 && code <= 90) return true
  if (code >= 97 && code <= 122) return true
  switch (code) {
    case 33: // !
    case 35: // #
    case 36: // $
    case 37: // %
    case 38: // &
    case 39: // '
    case 42: // *
    case 43: // +
    case 45: // -
    case 46: // .
    case 94: // ^
    case 95: // _
    case 96: // `
    case 124: // |
    case 126: // ~
      return true
    default:
      return false
  }
}

function sanitizeMetricName(value: unknown): string {
  if (typeof value !== "string") return ""
  const length = value.length
  let i = 0
  while (i < length && isTokenChar(value.charCodeAt(i))) i++
  if (i === length) return value
  let out = value.slice(0, i)
  for (; i < length; i++) {
    if (isTokenChar(value.charCodeAt(i))) out += value[i]
  }
  return out
}

function sanitizeDescription(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const length = value.length
  if (length === 0) return undefined
  let out = ""
  let changed = false
  for (let i = 0; i < length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0x20 && code <= 0x7e && code !== 0x22 && code !== 0x5c) {
      if (changed) out += value[i]
      continue
    }
    if (!changed) {
      changed = true
      out = value.slice(0, i)
    }
    if (code === 0x22 || code === 0x5c) {
      // Escape `"` and `\` for the quoted-string parameter.
      out += `\\${value[i]}`
    } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " "
    }
    // Other control characters and non-ASCII bytes are dropped.
  }
  if (!changed) return value
  return out.length === 0 ? undefined : out
}

function formatDuration(value: number): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  if (value >= 1e21) return BigInt(value).toString()
  const rounded = Math.round(value * 1000) / 1000
  return String(rounded === 0 ? 0 : rounded)
}

function formatMetricFields(
  rawName: string,
  rawDuration: number,
  rawDescription: string | undefined,
): string | undefined {
  const name = sanitizeMetricName(rawName)
  if (name.length === 0) return undefined
  const duration = formatDuration(rawDuration)
  if (duration === undefined) return undefined
  const description = sanitizeDescription(rawDescription)
  return description === undefined
    ? `${name};dur=${duration}`
    : `${name};dur=${duration};desc="${description}"`
}

function formatPreparedMetricFields(
  name: string,
  rawDuration: number,
  description: string | undefined,
): string | undefined {
  const duration = formatDuration(rawDuration)
  if (duration === undefined) return undefined
  return description === undefined
    ? `${name};dur=${duration}`
    : `${name};dur=${duration};desc="${description}"`
}

function formatMetric(metric: TimingMetric): string | undefined {
  return formatMetricFields(metric.name, metric.duration, metric.description)
}

function getTiming<State>(ctx: Context<State>, create: boolean): TimingData | undefined {
  const state = ctx.state as TimingState
  const existing = state.timing
  if (existing !== undefined && existing !== null && typeof existing === "object") {
    return existing
  }
  if (!create) return undefined
  const created: TimingData = {}
  state.timing = created
  return created
}

function setMetricEntry(
  timing: TimingData,
  name: string,
  duration: number,
  description: string | undefined,
): void {
  const metrics = (timing.metrics ??= [])
  const metric: TimingMetric = { name, duration }
  if (description !== undefined) metric.description = description
  for (let i = 0; i < metrics.length; i++) {
    if (metrics[i]!.name === name) {
      metrics[i] = metric
      return
    }
  }
  metrics.push(metric)
}

/**
 * Start a named timer in `state.timing.marks` and return the start timestamp
 * from `performance.now()`. Call `endTime(ctx, name)` to record the duration.
 */
export function startTime<State>(ctx: Context<State>, name: string): number {
  const now = performance.now()
  const safeName = sanitizeMetricName(name)
  if (safeName.length === 0) return now
  const timing = getTiming(ctx, true)!
  const marks = (timing.marks ??= {})
  marks[safeName] = now
  return now
}

/**
 * Stop a timer started with `startTime(ctx, name)`, record its duration in
 * milliseconds, and return that duration (or `undefined` when no timer is
 * active). Negative elapsed values from a non-monotonic clock are clamped to
 * zero; non-finite values are ignored.
 */
export function endTime<State>(ctx: Context<State>, name: string): number | undefined {
  const safeName = sanitizeMetricName(name)
  if (safeName.length === 0) return undefined
  const timing = getTiming(ctx, false)
  const marks = timing?.marks
  if (timing === undefined || marks === undefined) return undefined
  const start = marks[safeName]
  if (typeof start !== "number") return undefined
  delete marks[safeName]
  const elapsed = performance.now() - start
  if (!Number.isFinite(elapsed)) return undefined
  const duration = elapsed < 0 ? 0 : elapsed
  setMetricEntry(timing, safeName, duration, undefined)
  return duration
}

/**
 * Record a custom metric in milliseconds under the reserved `state.timing`
 * key. Non-finite or negative values are ignored; metric names and
 * descriptions are sanitized for the Server-Timing header syntax.
 */
export function setMetric<State>(
  ctx: Context<State>,
  name: string,
  value: number,
  description?: string,
): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return
  const safeName = sanitizeMetricName(name)
  if (safeName.length === 0) return
  const timing = getTiming(ctx, true)!
  setMetricEntry(timing, safeName, value, description)
}

/**
 * Time `fn` and record its duration under `name`. Works for sync and async
 * results; a thrown error or rejected promise is still timed before being
 * rethrown.
 */
export function wrapTime<State, T>(ctx: Context<State>, name: string, fn: () => T): T {
  if (typeof fn !== "function") {
    throw new TypeError("wrapTime fn must be a function")
  }
  const safeName = sanitizeMetricName(name)
  const start = performance.now()
  const record = (): void => {
    if (safeName.length === 0) return
    const elapsed = performance.now() - start
    if (!Number.isFinite(elapsed)) return
    const duration = elapsed < 0 ? 0 : elapsed
    const timing = getTiming(ctx, true)!
    setMetricEntry(timing, safeName, duration, undefined)
  }

  let result: T
  try {
    result = fn()
  } catch (error) {
    record()
    throw error
  }
  if (
    result !== null &&
    (typeof result === "object" || typeof result === "function") &&
    typeof (result as { then?: unknown }).then === "function"
  ) {
    return Promise.resolve(result).then(
      (value) => {
        record()
        return value
      },
      (error) => {
        record()
        throw error
      },
    ) as T
  }
  record()
  return result
}

function resolveCrossOrigin(value: ServerTimingCrossOrigin | undefined): string | undefined {
  if (value === undefined || value === false) return undefined
  if (value === true) return "*"
  let rawParts: string[]
  if (typeof value === "string") {
    rawParts = value.split(",")
  } else if (Array.isArray(value)) {
    rawParts = []
    for (const entry of value) {
      if (typeof entry !== "string") {
        throw new TypeError("serverTiming crossOrigin entries must be strings")
      }
      rawParts.push(...entry.split(","))
    }
  } else {
    throw new TypeError(
      "serverTiming crossOrigin must be a boolean, string, or array of strings",
    )
  }
  const parts: string[] = []
  for (const raw of rawParts) {
    const entry = raw.trim()
    if (entry.length === 0) {
      throw new TypeError("serverTiming crossOrigin must not contain an empty origin")
    }
    if (!HEADER_VALUE_CHAR.test(entry)) {
      throw new TypeError(
        `serverTiming crossOrigin contains an invalid value: ${JSON.stringify(entry)}`,
      )
    }
    parts.push(entry)
  }
  if (parts.length === 0) {
    throw new TypeError("serverTiming crossOrigin must not be empty")
  }
  return parts.join(", ")
}

function buildTimingValue(
  ctx: Context<any>,
  start: number | undefined,
  total: boolean,
  totalName: string,
  description: string | undefined,
): string | undefined {
  let out = ""
  const metrics = (ctx.state as TimingState).timing?.metrics
  if (metrics !== undefined) {
    for (const metric of metrics) {
      const formatted = formatMetric(metric)
      if (formatted !== undefined) out = out.length === 0 ? formatted : `${out}, ${formatted}`
    }
  }
  if (total && start !== undefined) {
    const elapsed = performance.now() - start
    if (Number.isFinite(elapsed)) {
      const duration = elapsed < 0 ? 0 : elapsed
      const formatted = formatPreparedMetricFields(totalName, duration, description)
      if (formatted !== undefined) out = out.length === 0 ? formatted : `${out}, ${formatted}`
    }
  }
  return out.length === 0 ? undefined : out
}

function mergeServerTiming(existing: string | null, value: string): string {
  return existing !== null && existing.trim().length > 0 ? `${existing}, ${value}` : value
}

function applyTimingHeaders(
  response: Response,
  value: string,
  crossOrigin: string | undefined,
): Response {
  const source = response.headers
  const merged = mergeServerTiming(source.get("server-timing"), value)
  try {
    source.set("server-timing", merged)
    if (crossOrigin !== undefined) source.set("timing-allow-origin", crossOrigin)
    return response
  } catch {
    try {
      const headers = new Headers(source)
      headers.set("server-timing", merged)
      if (crossOrigin !== undefined) headers.set("timing-allow-origin", crossOrigin)
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    } catch {
      return response
    }
  }
}

function hasMetrics(ctx: Context<any>): boolean {
  const metrics = (ctx.state as TimingState).timing?.metrics
  return metrics !== undefined && metrics.length > 0
}

function registerErrorTiming(
  ctx: Context<any>,
  start: number | undefined,
  total: boolean,
  totalName: string,
  description: string | undefined,
  crossOrigin: string | undefined,
): void {
  try {
    onFinalize(ctx, (_finalCtx, response) => {
      if (!(response instanceof Response)) return
      const value = buildTimingValue(ctx, start, total, totalName, description)
      if (value === undefined) return
      const merged = mergeServerTiming(response.headers.get("server-timing"), value)
      try {
        response.headers.set("server-timing", merged)
        if (crossOrigin !== undefined) response.headers.set("timing-allow-origin", crossOrigin)
      } catch {
        // Error responses are normally fresh and mutable; an immutable one
        // cannot be replaced from a finalizer, so skip rather than fail.
      }
    })
  } catch {
    // A lifecycle registration failure must not mask the original error.
  }
}

/**
 * Add a `Server-Timing` response header with the total response duration
 * (`total` by default) and any metrics recorded through `startTime`/
 * `endTime`/`setMetric`/`wrapTime` under the reserved `state.timing` key.
 *
 * Existing `Server-Timing` headers are preserved and merged. Header values
 * are sanitized for the Server-Timing syntax so metric names/descriptions
 * cannot inject headers. Timing ends when the downstream chain returns the
 * `Response` (for streaming bodies, before the stream finishes). Disabled
 * requests pay no allocation cost. Errors thrown by the chain still get a
 * header when the app's error handler produces the final response.
 */
export function serverTiming(options: ServerTimingOptions = {}): Middleware<TimingState> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("serverTiming options must be an object")
  }
  const enabled = options.enabled ?? true
  if (typeof enabled !== "boolean" && typeof enabled !== "function") {
    throw new TypeError("serverTiming enabled must be a boolean or function")
  }
  const total = options.total ?? true
  if (typeof total !== "boolean") {
    throw new TypeError("serverTiming total must be a boolean")
  }
  const rawTotalName = options.totalName ?? "total"
  if (typeof rawTotalName !== "string") {
    throw new TypeError("serverTiming totalName must be a string")
  }
  const totalName = sanitizeMetricName(rawTotalName)
  if (totalName.length === 0) {
    throw new TypeError(
      `serverTiming totalName is not a valid metric name: ${JSON.stringify(rawTotalName)}`,
    )
  }
  const rawDescription = options.description
  if (rawDescription !== undefined && typeof rawDescription !== "string") {
    throw new TypeError("serverTiming description must be a string")
  }
  const description = sanitizeDescription(rawDescription)
  const crossOrigin = resolveCrossOrigin(options.crossOrigin ?? options.timingAllowOrigin)

  const finalize = (ctx: Context<any>, response: Response, start: number | undefined): Response => {
    if (!(response instanceof Response)) return response
    const value = buildTimingValue(ctx, start, total, totalName, description)
    if (value === undefined) return response
    return applyTimingHeaders(response, value, crossOrigin)
  }

  const middleware = markSingleNext((ctx: Context<any>, next) => {
    if (enabled === false || (typeof enabled === "function" && !enabled(ctx))) {
      return next(ctx)
    }
    const start = total ? performance.now() : undefined
    let out: Response | Promise<Response>
    try {
      out = next(ctx)
    } catch (error) {
      if (total || hasMetrics(ctx)) {
        registerErrorTiming(ctx, start, total, totalName, description, crossOrigin)
      }
      throw error
    }
    if (out instanceof Promise) {
      return out.then(
        (response) => finalize(ctx, response, start),
        (error) => {
          if (total || hasMetrics(ctx)) {
            registerErrorTiming(ctx, start, total, totalName, description, crossOrigin)
          }
          throw error
        },
      )
    }
    return finalize(ctx, out, start)
  })
  return middleware as Middleware<TimingState>
}
