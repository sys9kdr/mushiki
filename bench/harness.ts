/**
 * Shared benchmark harness (no dependencies; Bun/Web-standard APIs only).
 *
 * `measureSync` / `measureAsync` calibrate a batch size and take the median
 * of several batches so short operations are not dominated by scheduler
 * jitter. `runHttpLoad` drives loopback HTTP with a fixed request count and
 * concurrency. `bench/compare.ts` uses these to compare Mushiki with raw
 * Bun.serve, Hono, and Elysia under identical conditions.
 */

export type MeasureOptions = {
  /** Warmup iterations before calibration. Default 200. */
  warmup?: number
  /** Number of timed batches; the median is reported. Default 5. */
  samples?: number
  /** Target duration of each timed batch in milliseconds. Default 50. */
  targetMs?: number
  /** Minimum iterations per batch. Default 100. */
  minIterations?: number
  /** Maximum iterations per batch. Default 200_000. */
  maxIterations?: number
}

export type MeasureResult = {
  nsPerOp: number
  opsPerSec: number
  iterations: number
  samples: number[]
}

export type HttpLoadOptions = {
  baseUrl: string
  path?: string
  requests?: number
  concurrency?: number
  method?: string
  headers?: Headers | Record<string, string> | Array<[string, string]>
}

export type HttpLoadResult = {
  requests: number
  ok: number
  failed: number
  ms: number
  rps: number
  avgMs: number
}

/** Cross-platform temp path without Node's `os.tmpdir()` (Bun/Web-only repo). */
export function tempPath(prefix: string): string {
  const base = (
    process.env.TMPDIR ??
    process.env.TMP ??
    process.env.TEMP ??
    "/tmp"
  ).replace(/[\\/]+$/, "")
  return `${base}/${prefix}-${crypto.randomUUID()}`
}

export function median(values: readonly number[]): number {
  if (values.length === 0) throw new RangeError("median requires at least one value")
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function finishResult(iterations: number, samples: number[]): MeasureResult {
  const nsPerOp = median(samples)
  return {
    nsPerOp,
    opsPerSec: nsPerOp > 0 ? 1e9 / nsPerOp : Number.POSITIVE_INFINITY,
    iterations,
    samples,
  }
}

function batchIterations(
  calibrationNs: number,
  calibrationIterations: number,
  options: Required<Pick<MeasureOptions, "targetMs" | "minIterations" | "maxIterations">>,
): number {
  const nsPerOp = calibrationNs / Math.max(1, calibrationIterations)
  const target = Math.round((options.targetMs * 1e6) / Math.max(nsPerOp, 0.01))
  return Math.min(options.maxIterations, Math.max(options.minIterations, target))
}

/** Time a synchronous function returning any value (body consumption is the caller's job). */
export function measureSync(
  fn: () => unknown,
  options: MeasureOptions = {},
): MeasureResult {
  const warmup = options.warmup ?? 200
  const sampleCount = options.samples ?? 5
  const targetMs = options.targetMs ?? 50
  const minIterations = options.minIterations ?? 100
  const maxIterations = options.maxIterations ?? 200_000

  for (let i = 0; i < warmup; i++) fn()

  const calStart = Bun.nanoseconds()
  for (let i = 0; i < minIterations; i++) fn()
  const iterations = batchIterations(
    Bun.nanoseconds() - calStart,
    minIterations,
    { targetMs, minIterations, maxIterations },
  )

  const samples: number[] = []
  for (let sample = 0; sample < sampleCount; sample++) {
    const start = Bun.nanoseconds()
    for (let i = 0; i < iterations; i++) fn()
    samples.push((Bun.nanoseconds() - start) / iterations)
  }
  return finishResult(iterations, samples)
}

/** Time an async function; await it inside `fn` (including reading the response body). */
export async function measureAsync(
  fn: () => unknown | Promise<unknown>,
  options: MeasureOptions = {},
): Promise<MeasureResult> {
  const warmup = options.warmup ?? 200
  const sampleCount = options.samples ?? 5
  const targetMs = options.targetMs ?? 50
  const minIterations = options.minIterations ?? 100
  const maxIterations = options.maxIterations ?? 200_000

  for (let i = 0; i < warmup; i++) await fn()

  const calStart = Bun.nanoseconds()
  for (let i = 0; i < minIterations; i++) await fn()
  const iterations = batchIterations(
    Bun.nanoseconds() - calStart,
    minIterations,
    { targetMs, minIterations, maxIterations },
  )

  const samples: number[] = []
  for (let sample = 0; sample < sampleCount; sample++) {
    const start = Bun.nanoseconds()
    for (let i = 0; i < iterations; i++) await fn()
    samples.push((Bun.nanoseconds() - start) / iterations)
  }
  return finishResult(iterations, samples)
}

/** Drive a fixed number of HTTP requests at a fixed concurrency and consume each body. */
export async function runHttpLoad(options: HttpLoadOptions): Promise<HttpLoadResult> {
  const {
    baseUrl,
    path = "/",
    requests = 10_000,
    concurrency = 64,
    method = "GET",
    headers,
  } = options
  if (!Number.isInteger(requests) || requests <= 0) {
    throw new RangeError("requests must be a positive integer")
  }
  if (!Number.isInteger(concurrency) || concurrency <= 0) {
    throw new RangeError("concurrency must be a positive integer")
  }
  const url = `${baseUrl.replace(/\/$/, "")}${path}`
  let next = requests
  let ok = 0
  let failed = 0
  const start = Bun.nanoseconds()
  await Promise.all(
    Array.from({ length: Math.min(concurrency, requests) }, async () => {
      while (true) {
        const index = next--
        if (index <= 0) return
        try {
          const response = await fetch(url, { method, headers })
          await response.arrayBuffer()
          if (response.ok) ok++
          else failed++
        } catch {
          failed++
        }
      }
    }),
  )
  const ms = (Bun.nanoseconds() - start) / 1e6
  return {
    requests,
    ok,
    failed,
    ms,
    rps: ms > 0 ? requests / (ms / 1000) : Number.POSITIVE_INFINITY,
    avgMs: ms / requests,
  }
}

export function formatNs(ns: number): string {
  if (!Number.isFinite(ns)) return "n/a"
  if (ns >= 1_000_000) return `${(ns / 1_000_000).toFixed(2)} ms`
  if (ns >= 1_000) return `${(ns / 1_000).toFixed(2)} µs`
  return `${ns.toFixed(0)} ns`
}

export function formatRps(rps: number): string {
  if (!Number.isFinite(rps)) return "n/a"
  if (rps >= 1_000_000) return `${(rps / 1_000_000).toFixed(2)}M req/s`
  if (rps >= 1_000) return `${(rps / 1_000).toFixed(1)}k req/s`
  return `${rps.toFixed(0)} req/s`
}

export function formatPercentDelta(value: number, baseline: number): string {
  if (!Number.isFinite(value) || !Number.isFinite(baseline) || baseline === 0) return "n/a"
  const pct = ((value - baseline) / baseline) * 100
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`
}
