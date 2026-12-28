import type { App, Plugin } from "../index.ts"
import { isThenable } from "./thenable.ts"
import { assertFunction } from "./internal.ts"
import { registerAppFeatureSavepoint } from "./symbols.ts"

/** A cron schedule: a 5-field expression or nickname (e.g. `"@hourly"`). */
export type CronSchedule = Bun.CronWithAutocomplete

/** Options for `parseCron()` / `cron.parse()`. */
export type CronParseOptions = {
  /** IANA time-zone name (e.g. `"UTC"`, `"America/New_York"`). Defaults to local time. */
  tz?: string
}

/**
 * Handle passed to a cron handler/error callback. It is stable across
 * start/stop cycles; `stop()`, `ref()`, and `unref()` act on the active Bun
 * job when the app is running, and update the desired state otherwise.
 */
export type CronJob = {
  /** The schedule expression this job was created with. */
  readonly cron: string
  /** The IANA time zone used to interpret the schedule, if configured. */
  readonly tz?: string
  /** Optional label configured with `options.name`. */
  readonly name?: string
  /** True while the job is registered with Bun's scheduler. */
  readonly running: boolean
  /** Cancel this job. It will not fire again until the app restarts. */
  stop(): CronJob
  /** Keep the process alive while this job is scheduled (the default). */
  ref(): CronJob
  /** Allow the process to exit while this job is scheduled. */
  unref(): CronJob
}

/** Context passed to a cron handler and to cron error handlers. */
export type CronContext = {
  /** The cron expression that triggered this invocation. */
  readonly cron: string
  /** The IANA time zone used to interpret the schedule, if configured. */
  readonly tz?: string
  /** Optional label configured with `options.name`. */
  readonly name?: string
  /** Invocation time in milliseconds since the Unix epoch. */
  readonly scheduledTime: number
  /** The job handle for this schedule. */
  readonly job: CronJob
}

/** A scheduled job callback. May be sync or async; promises delay the next run. */
export type CronHandler = (ctx: CronContext) => unknown

/** Receives errors thrown or rejected by a cron handler. */
export type CronErrorHandler = (error: unknown, ctx: CronContext) => unknown

export type CronOptions = {
  /** IANA time-zone name to interpret the schedule in. Defaults to local time. */
  tz?: string
  /**
   * Call `.unref()` on the underlying Bun job so it does not keep the process
   * alive (useful for tests and CLIs). Default `false` (Bun's ref behavior).
   */
  unref?: boolean
  /** Optional label exposed on the job handle/context and in default logs. */
  name?: string
  /** Per-job error handler; takes precedence over `cron.onError()`. */
  onError?: CronErrorHandler
}

/** A scheduler backend matching `Bun.cron`'s in-process callback overload. */
export type CronScheduleFn = (
  schedule: CronSchedule,
  handler: () => unknown,
  options?: { tz?: string },
) => Bun.CronJob

function defaultScheduleFn(
  schedule: CronSchedule,
  handler: () => unknown,
  options?: { tz?: string },
): Bun.CronJob {
  return Bun.cron(schedule, handler, options)
}

type CronEntry = {
  schedule: CronSchedule
  handler: CronHandler
  options: CronOptions
  unref: boolean
  bunJob: Bun.CronJob | undefined
  job: CronJob
}

/**
 * Owns cron registrations for one app (or direct use). `add()` validates
 * immediately (schedule, timezone, options) so misconfiguration fails fast;
 * `start()` registers the Bun jobs and `stop()` cancels them. Both are
 * idempotent and safe to call repeatedly across start/stop/restart cycles.
 */
const CRON_SAVEPOINT: unique symbol = Symbol("mushiki.cronSavepoint")

export class CronScheduler {
  [CRON_SAVEPOINT](): () => void {
    const entries = this.entries.slice()
    const errorHandler = this.errorHandler
    const active = this.active
    return () => {
      this.entries.length = 0
      this.entries.push(...entries)
      this.errorHandler = errorHandler
      this.active = active
    }
  }

  private readonly entries: CronEntry[] = []
  private errorHandler: CronErrorHandler | undefined
  private active = false

  constructor(private readonly scheduleFn: CronScheduleFn = defaultScheduleFn) {}

  add(schedule: CronSchedule, handler: CronHandler, options: CronOptions = {}): CronJob {
    if (typeof schedule !== "string" || schedule.length === 0) {
      throw new TypeError("cron schedule must be a non-empty string")
    }
    assertFunction(handler, "cron handler")
    if (options === null || typeof options !== "object") {
      throw new TypeError("cron options must be an object")
    }
    if (options.tz !== undefined && typeof options.tz !== "string") {
      throw new TypeError("cron options.tz must be a string")
    }
    if (options.unref !== undefined && typeof options.unref !== "boolean") {
      throw new TypeError("cron options.unref must be a boolean")
    }
    if (options.name !== undefined && (typeof options.name !== "string" || options.name.length === 0)) {
      throw new TypeError("cron options.name must be a non-empty string")
    }
    if (options.onError !== undefined) {
      assertFunction(options.onError, "cron onError handler")
    }
    // Fail fast: Bun's parser validates the expression and IANA timezone, and
    // reports null when the expression has no future occurrence (e.g. Feb 30).
    const next = Bun.cron.parse(
      schedule,
      undefined,
      options.tz === undefined ? undefined : { tz: options.tz },
    )
    if (next === null) {
      throw new TypeError(`cron schedule has no future occurrences: ${JSON.stringify(schedule)}`)
    }

    const entry = {
      schedule,
      handler,
      options,
      unref: options.unref === true,
      bunJob: undefined,
    } as CronEntry
    const job: CronJob = {
      get cron() {
        return entry.schedule
      },
      get tz() {
        return entry.options.tz
      },
      get name() {
        return entry.options.name
      },
      get running() {
        return entry.bunJob !== undefined
      },
      stop: () => {
        this.stopEntry(entry)
        return job
      },
      ref: () => {
        entry.unref = false
        entry.bunJob?.ref()
        return job
      },
      unref: () => {
        entry.unref = true
        entry.bunJob?.unref()
        return job
      },
    }
    entry.job = job
    this.entries.push(entry)
    return job
  }

  onError(handler: CronErrorHandler): void {
    assertFunction(handler, "cron error handler")
    this.errorHandler = handler
  }

  /** Register all jobs with Bun. Idempotent; a failed start rolls back. */
  start(): void {
    if (this.active) return
    this.active = true
    const started: CronEntry[] = []
    try {
      for (const entry of this.entries) {
        const bunJob = this.scheduleFn(
          entry.schedule,
          () => this.invoke(entry),
          entry.options.tz === undefined ? undefined : { tz: entry.options.tz },
        )
        entry.bunJob = bunJob
        started.push(entry)
        if (entry.unref) bunJob.unref()
      }
    } catch (error) {
      this.active = false
      for (const entry of started) this.stopEntry(entry)
      throw error
    }
  }

  /** Stop all active jobs. Idempotent; registrations are kept for restart. */
  stop(): void {
    this.active = false
    for (const entry of this.entries) this.stopEntry(entry)
  }

  private stopEntry(entry: CronEntry): void {
    const bunJob = entry.bunJob
    if (bunJob === undefined) return
    entry.bunJob = undefined
    try {
      bunJob.stop()
    } catch (error) {
      console.error("cron job stop failed", error)
    }
  }

  private invoke(entry: CronEntry): unknown {
    const ctx: CronContext = {
      cron: entry.schedule,
      tz: entry.options.tz,
      name: entry.options.name,
      scheduledTime: Date.now(),
      job: entry.job,
    }
    let result: unknown
    try {
      result = entry.handler(ctx)
    } catch (error) {
      this.reportError(entry, error, ctx)
      return undefined
    }
    if (isThenable(result)) {
      // Preserve the promise so Bun's no-overlap scheduling waits for async
      // handlers, but swallow rejections after reporting so they never become
      // unhandled rejections and the job keeps firing.
      return Promise.resolve(result).then(undefined, (error) => {
        this.reportError(entry, error, ctx)
      })
    }
    return result
  }

  private reportError(entry: CronEntry, error: unknown, ctx: CronContext): void {
    const handler = entry.options.onError ?? this.errorHandler
    if (handler === undefined) {
      console.error(`cron job failed (${entry.schedule})`, error)
      return
    }
    try {
      const result = handler(error, ctx)
      if (isThenable(result)) {
        Promise.resolve(result).catch((handlerError) => {
          console.error("cron error handler failed", handlerError)
        })
      }
    } catch (handlerError) {
      console.error("cron error handler failed", handlerError)
    }
  }
}

/**
 * Preview the next matching `Date` for a cron expression, optionally in an
 * IANA time zone. Wraps `Bun.cron.parse` (same syntax and DST rules).
 */
export function parseCron(
  expression: CronSchedule,
  relativeDate?: Date | number,
  options?: CronParseOptions,
): Date | null {
  return Bun.cron.parse(expression, relativeDate, options)
}

type CronAppState = {
  scheduler: CronScheduler
  hooksInstalled: boolean
}

// One scheduler per App so multiple cron plugins share lifecycle hooks and the
// global error handler without adding cron state to core App.
const cronAppStates = new WeakMap<object, CronAppState>()

function cronStateFor<State>(app: App<State>): CronAppState {
  let state = cronAppStates.get(app)
  if (state === undefined) {
    const created: CronAppState = { scheduler: new CronScheduler(), hooksInstalled: false }
    state = created
    cronAppStates.set(app, created)
    registerAppFeatureSavepoint(app, () => {
      const restoreScheduler = created.scheduler[CRON_SAVEPOINT]()
      const hooksInstalled = created.hooksInstalled
      return () => {
        restoreScheduler()
        created.hooksInstalled = hooksInstalled
      }
    })
  }
  return state
}

function ensureCronHooks<State>(app: App<State>, state: CronAppState): void {
  if (state.hooksInstalled) return
  state.hooksInstalled = true
  app.onStart(() => {
    state.scheduler.start()
  })
  app.onShutdown(() => {
    state.scheduler.stop()
  })
}

const cronPlugin = <State = any>(
  schedule: CronSchedule,
  handler: CronHandler,
  options?: CronOptions,
): Plugin<State> => (app) => {
  const state = cronStateFor(app)
  state.scheduler.add(schedule, handler, options)
  ensureCronHooks(app, state)
}

const cronOnError = <State = any>(handler: CronErrorHandler): Plugin<State> => (app) => {
  const state = cronStateFor(app)
  state.scheduler.onError(handler)
  ensureCronHooks(app, state)
}

/**
 * Plugin helper: `app.plugin(cron("* * * * *", handler, options?))`.
 * Also exposes `cron.parse(expression, relativeDate?, { tz? })` and
 * `cron.onError(handler)` (a plugin routing job failures to a callback).
 */
export const cron: typeof cronPlugin & {
  parse: typeof parseCron
  onError: typeof cronOnError
} = Object.assign(cronPlugin, {
  parse: parseCron,
  onError: cronOnError,
})
