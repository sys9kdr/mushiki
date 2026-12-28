import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import {
  CronScheduler,
  cron,
  parseCron,
  type CronContext,
  type CronScheduleFn,
} from "./cron.ts"
import { definePlugin } from "./plugin.ts"

type FakeJob = Bun.CronJob & {
  handler: () => unknown
  stopped: number
  refCalls: number
  unrefCalls: number
  throwOnStop?: Error
}

function createFakeBackend() {
  const calls: Array<{
    schedule: string
    handler: () => unknown
    options?: { tz?: string }
    job: FakeJob
  }> = []
  const active = new Set<FakeJob>()
  const scheduleFn: CronScheduleFn = (schedule, handler, options) => {
    const job: FakeJob = {
      cron: schedule,
      handler,
      stopped: 0,
      refCalls: 0,
      unrefCalls: 0,
      stop() {
        const removed = active.delete(job)
        if (removed) job.stopped++
        if (job.throwOnStop) {
          const error = job.throwOnStop
          job.throwOnStop = undefined
          throw error
        }
        return job
      },
      ref() {
        job.refCalls++
        return job
      },
      unref() {
        job.unrefCalls++
        return job
      },
      [Symbol.dispose]() {
        job.stop()
      },
    }
    calls.push({ schedule, handler, options, job })
    active.add(job)
    return job
  }
  return { calls, active, scheduleFn }
}

function installFakeCron() {
  const original = Bun.cron
  const backend = createFakeBackend()
  ;(Bun as any).cron = Object.assign(
    (schedule: string, handler: () => unknown, options?: { tz?: string }) =>
      backend.scheduleFn(schedule, handler, options),
    { parse: original.parse },
  )
  return {
    ...backend,
    restore: () => {
      ;(Bun as any).cron = original
    },
  }
}

async function withFakeCron<T>(fn: (backend: ReturnType<typeof installFakeCron>) => Promise<T>) {
  const backend = installFakeCron()
  try {
    return await fn(backend)
  } finally {
    backend.restore()
  }
}

function captureConsoleError(): { calls: unknown[][]; restore: () => void } {
  const original = console.error
  const calls: unknown[][] = []
  console.error = (...args: unknown[]) => {
    calls.push(args)
  }
  return {
    calls,
    restore: () => {
      console.error = original
    },
  }
}

describe("cron validation and parsing", () => {
  test("parseCron and cron.parse preview next runs, including timezones", () => {
    const from = Date.UTC(2026, 0, 1, 0, 0, 0)
    const local = parseCron("0 9 * * *", from, { tz: "America/New_York" })
    expect(local).toBeInstanceOf(Date)
    expect(local?.toISOString()).toBe("2026-01-01T14:00:00.000Z")
    expect(cron.parse("0 9 * * *", from, { tz: "America/New_York" })?.getTime()).toBe(
      local?.getTime(),
    )
    expect(parseCron("0 9 * * *", from, { tz: "UTC" })?.toISOString()).toBe(
      "2026-01-01T09:00:00.000Z",
    )
    expect(parseCron("@hourly", from, { tz: "UTC" })?.toISOString()).toBe(
      "2026-01-01T01:00:00.000Z",
    )
    expect(parseCron("0 0 30 2 *", from)).toBeNull()
    expect(() => parseCron("not a cron", from)).toThrow(TypeError)
    expect(() => parseCron("0 9 * * *", from, { tz: "Not/AZone" })).toThrow(TypeError)
  })

  test("invalid schedules, timezones, handlers, and options fail fast at plugin application", async () => {
    const app = createApp()
    // Creating a plugin is lazy; validation runs when it is applied to an app.
    expect(() => cron("bad schedule", () => {})).not.toThrow()
    expect(() => app.plugin(cron("bad schedule", () => {}))).toThrow(TypeError)
    expect(() => app.plugin(cron("0 9 * * *", () => {}, { tz: "Not/AZone" }))).toThrow(
      TypeError,
    )
    expect(() => app.plugin(cron("0 0 30 2 *", () => {}))).toThrow(TypeError)
    expect(() => app.plugin(cron("", () => {}))).toThrow(TypeError)
    expect(() => app.plugin(cron(123 as any, () => {}))).toThrow(TypeError)
    expect(() => app.plugin(cron("* * * * *", "nope" as any))).toThrow(TypeError)
    expect(() => app.plugin(cron("* * * * *", () => {}, null as any))).toThrow(TypeError)
    expect(() => app.plugin(cron("* * * * *", () => {}, { tz: 123 as any }))).toThrow(TypeError)
    expect(() => app.plugin(cron("* * * * *", () => {}, { unref: "yes" as any }))).toThrow(
      TypeError,
    )
    expect(() => app.plugin(cron("* * * * *", () => {}, { name: "" }))).toThrow(TypeError)
    expect(() => app.plugin(cron("* * * * *", () => {}, { onError: "no" as any }))).toThrow(
      TypeError,
    )
    expect(() => app.plugin(cron.onError("no" as any))).toThrow(TypeError)
    // Failed registrations do not install cron lifecycle hooks.
    expect((app as any).startHooks).toHaveLength(0)
    expect((app as any).shutdownHooks).toHaveLength(0)
    // Valid registration with tz does not throw and does not start a timer.
    await withFakeCron(async (backend) => {
      expect(() =>
        app.plugin(cron("* * * * *", () => {}, { tz: "UTC", name: "ok" })),
      ).not.toThrow()
      expect(backend.calls).toHaveLength(0)
    })
  })
})

describe("CronScheduler", () => {
  test("starts, stops, restarts, and applies unref/ref and tz options", () => {
    const backend = createFakeBackend()
    const scheduler = new CronScheduler(backend.scheduleFn)
    const job = scheduler.add(
      "*/5 * * * *",
      () => "done",
      { tz: "UTC", name: "cleanup", unref: true },
    )
    expect(job.cron).toBe("*/5 * * * *")
    expect(job.tz).toBe("UTC")
    expect(job.name).toBe("cleanup")
    expect(job.running).toBe(false)

    scheduler.start()
    expect(job.running).toBe(true)
    expect(backend.active.size).toBe(1)
    expect(backend.calls).toHaveLength(1)
    expect(backend.calls[0]!.options).toEqual({ tz: "UTC" })
    expect(backend.calls[0]!.job.unrefCalls).toBe(1)

    job.ref()
    expect(backend.calls[0]!.job.refCalls).toBe(1)
    job.unref()
    expect(backend.calls[0]!.job.unrefCalls).toBe(2)

    scheduler.stop()
    expect(job.running).toBe(false)
    expect(backend.active.size).toBe(0)
    expect(backend.calls[0]!.job.stopped).toBe(1)

    // Repeated start/stop re-registers cleanly without leaking old jobs.
    scheduler.start()
    scheduler.start()
    expect(backend.active.size).toBe(1)
    expect(backend.calls).toHaveLength(2)
    expect(job.running).toBe(true)
    scheduler.stop()
    scheduler.stop()
    expect(backend.active.size).toBe(0)
    expect(backend.calls[1]!.job.stopped).toBe(1)
  })

  test("unref/ref before start update the desired state; job.stop is idempotent", () => {
    const backend = createFakeBackend()
    const scheduler = new CronScheduler(backend.scheduleFn)
    const job = scheduler.add("* * * * *", () => {})
    job.unref()
    scheduler.start()
    expect(backend.calls[0]!.job.unrefCalls).toBe(1)
    job.stop()
    job.stop()
    expect(job.running).toBe(false)
    expect(backend.active.size).toBe(0)
    expect(backend.calls[0]!.job.stopped).toBe(1)
    job.ref()
    job.unref()
    expect(backend.calls[0]!.job.refCalls).toBe(0)
    expect(backend.calls[0]!.job.unrefCalls).toBe(1)
    scheduler.stop()
  })

  test("handler receives a typed context and job handle", () => {
    const backend = createFakeBackend()
    const scheduler = new CronScheduler(backend.scheduleFn)
    const seen: CronContext[] = []
    const job = scheduler.add(
      "@hourly",
      (ctx) => {
        seen.push(ctx)
        return "sync-result"
      },
      { tz: "UTC", name: "hourly" },
    )
    scheduler.start()
    const before = Date.now()
    const result = backend.calls[0]!.handler()
    const after = Date.now()
    expect(result).toBe("sync-result")
    expect(seen).toHaveLength(1)
    const ctx = seen[0]!
    expect(ctx.cron).toBe("@hourly")
    expect(ctx.tz).toBe("UTC")
    expect(ctx.name).toBe("hourly")
    expect(ctx.job).toBe(job)
    expect(ctx.job.running).toBe(true)
    expect(ctx.scheduledTime).toBeGreaterThanOrEqual(before)
    expect(ctx.scheduledTime).toBeLessThanOrEqual(after)
    // Stopping from inside the handler cancels the job.
    ctx.job.stop()
    expect(job.running).toBe(false)
    expect(backend.active.size).toBe(0)
    scheduler.stop()
  })

  test("async handlers preserve no-overlap semantics", async () => {
    const backend = createFakeBackend()
    const scheduler = new CronScheduler(backend.scheduleFn)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered = false
    scheduler.add("* * * * *", async () => {
      entered = true
      await gate
      return "finished"
    })
    scheduler.start()
    const pending = backend.calls[0]!.handler()
    expect(pending).toBeInstanceOf(Promise)
    let settled = false
    void Promise.resolve(pending).then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(entered).toBe(true)
    expect(settled).toBe(false)
    release()
    await pending
    expect(settled).toBe(true)
    scheduler.stop()
  })

  test("non-Promise thenable handler results are awaited", async () => {
    const backend = createFakeBackend()
    const scheduler = new CronScheduler(backend.scheduleFn)
    let settled = false
    scheduler.add("* * * * *", () => ({
      then(resolve: (value: unknown) => void) {
        resolve("thenable")
        return undefined
      },
    }))
    scheduler.start()
    const pending = backend.calls[0]!.handler()
    expect(pending).toBeInstanceOf(Promise)
    await pending
    settled = true
    expect(settled).toBe(true)
    scheduler.stop()
  })

  test("async rejection is reported and swallowed, and the next fire still works", async () => {
    const backend = createFakeBackend()
    const scheduler = new CronScheduler(backend.scheduleFn)
    const errors: unknown[] = []
    scheduler.onError((error) => {
      errors.push(error)
    })
    let runs = 0
    scheduler.add("* * * * *", async () => {
      runs++
      throw new Error(`boom-${runs}`)
    })
    scheduler.start()
    const first = backend.calls[0]!.handler()
    expect(first).toBeInstanceOf(Promise)
    await first
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe("boom-1")
    await backend.calls[0]!.handler()
    expect(runs).toBe(2)
    expect(errors).toHaveLength(2)
    expect((errors[1] as Error).message).toBe("boom-2")
    scheduler.stop()
  })

  test("a failing stop is isolated and remaining jobs still stop", () => {
    const backend = createFakeBackend()
    const scheduler = new CronScheduler(backend.scheduleFn)
    scheduler.add("* * * * *", () => {})
    scheduler.add("* * * * *", () => {})
    scheduler.start()
    backend.calls[0]!.job.throwOnStop = new Error("stop failed")
    const logs = captureConsoleError()
    try {
      scheduler.stop()
    } finally {
      logs.restore()
    }
    expect(logs.calls.some((args) => String(args[0]).includes("cron job stop failed"))).toBe(true)
    expect(backend.active.size).toBe(0)
  })

  test("a failed start rolls back jobs registered so far", () => {
    const backend = createFakeBackend()
    let calls = 0
    let failSecond = true
    const scheduleFn: CronScheduleFn = (schedule, handler, options) => {
      calls++
      if (failSecond && calls === 2) throw new Error("registration failed")
      return backend.scheduleFn(schedule, handler, options)
    }
    const scheduler = new CronScheduler(scheduleFn)
    const first = scheduler.add("* * * * *", () => {})
    scheduler.add("* * * * *", () => {})
    expect(() => scheduler.start()).toThrow("registration failed")
    expect(first.running).toBe(false)
    expect(backend.active.size).toBe(0)
    expect(backend.calls[0]!.job.stopped).toBe(1)
    // A later start can try again cleanly.
    failSecond = false
    scheduler.start()
    expect(backend.active.size).toBe(2)
    scheduler.stop()
  })
})

describe("cron plugin lifecycle and error handling", () => {
  test("toBun() and app.request() do not start timers; start/stop/restart manage jobs", async () => {
    await withFakeCron(async (backend) => {
      const app = createApp()
        .plugin(cron("* * * * *", () => {}, { tz: "UTC", name: "tick", unref: true }))
        .get("/", () => new Response("ok"))

      app.toBun()
      expect((await app.request("/")).status).toBe(200)
      expect(backend.calls).toHaveLength(0)
      expect(backend.active.size).toBe(0)

      const server = await app.start({ port: 0, handleSignals: false })
      try {
        expect(backend.calls).toHaveLength(1)
        expect(backend.calls[0]!.schedule).toBe("* * * * *")
        expect(backend.calls[0]!.options).toEqual({ tz: "UTC" })
        expect(backend.calls[0]!.job.unrefCalls).toBe(1)
        expect(backend.active.size).toBe(1)
        expect(await (await fetch(`http://localhost:${server.port}/`)).text()).toBe("ok")
      } finally {
        await app.stop({ force: true })
      }
      expect(backend.active.size).toBe(0)
      expect(backend.calls[0]!.job.stopped).toBe(1)

      const restarted = await app.start({ port: 0, handleSignals: false })
      try {
        expect(backend.calls).toHaveLength(2)
        expect(backend.active.size).toBe(1)
      } finally {
        await app.stop({ force: true })
      }
      expect(backend.active.size).toBe(0)
      expect(backend.calls[1]!.job.stopped).toBe(1)

      // Repeated start/stop cycles do not leak old handles.
      for (let i = 0; i < 3; i++) {
        await app.start({ port: 0, handleSignals: false })
        expect(backend.active.size).toBe(1)
        await app.stop({ force: true })
        expect(backend.active.size).toBe(0)
      }
      expect(backend.calls).toHaveLength(5)
      for (const call of backend.calls) expect(call.job.stopped).toBe(1)
    })
  })

  test("multiple cron plugins share one scheduler and lifecycle hooks", async () => {
    await withFakeCron(async (backend) => {
      const app = createApp()
        .plugin(cron("* * * * *", () => {}, { name: "first" }))
        .plugin(cron("@hourly", () => {}, { name: "second", tz: "UTC" }))
      expect((app as any).startHooks).toHaveLength(1)
      expect((app as any).shutdownHooks).toHaveLength(1)
      const server = await app.start({ port: 0, handleSignals: false })
      try {
        expect(backend.calls).toHaveLength(2)
        expect(backend.calls.map((call) => call.schedule)).toEqual(["* * * * *", "@hourly"])
        expect(backend.active.size).toBe(2)
        expect(server.port).toBeGreaterThan(0)
      } finally {
        await app.stop({ force: true })
      }
      expect(backend.active.size).toBe(0)
      for (const call of backend.calls) expect(call.job.stopped).toBe(1)
    })
  })

  test("a failing onStart hook prevents cron registration and cleans up", async () => {
    await withFakeCron(async (backend) => {
      const app = createApp()
        .onStart(() => {
          throw new Error("hook failed")
        })
        .plugin(cron("* * * * *", () => {}))
      await expect(app.start({ port: 0, handleSignals: false })).rejects.toThrow("hook failed")
      expect(backend.calls).toHaveLength(0)
      expect(backend.active.size).toBe(0)
    })
  })

  test("a failing cron registration during start rolls back the server", async () => {
    await withFakeCron(async (backend) => {
      const originalSchedule = Bun.cron
      const app = createApp().plugin(cron("* * * * *", () => {}))
      ;(Bun as any).cron = Object.assign(
        () => {
          throw new Error("bun cron failed")
        },
        { parse: originalSchedule.parse },
      )
      try {
        await expect(app.start({ port: 0, handleSignals: false })).rejects.toThrow(
          "bun cron failed",
        )
      } finally {
        ;(Bun as any).cron = originalSchedule
      }
      expect(backend.active.size).toBe(0)
      // The failed start leaves the app startable.
      await app.start({ port: 0, handleSignals: false })
      expect(backend.active.size).toBe(1)
      await app.stop({ force: true })
      expect(backend.active.size).toBe(0)
    })
  })

  test("cron.onError receives sync and async errors without unhandled rejections", async () => {
    await withFakeCron(async (backend) => {
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason)
      }
      process.on("unhandledRejection", onUnhandled)
      const errors: Array<{ error: unknown; ctx: CronContext }> = []
      const app = createApp()
        .plugin(cron("* * * * *", () => {
          throw new Error("sync boom")
        }, { name: "sync-job" }))
        .plugin(cron("* * * * *", async () => {
          throw new Error("async boom")
        }, { name: "async-job" }))
        .plugin(cron.onError((error, ctx) => {
          errors.push({ error, ctx })
        }))
      try {
        await app.start({ port: 0, handleSignals: false })
        expect(backend.calls).toHaveLength(2)
        const syncResult = backend.calls[0]!.handler()
        expect(syncResult).toBeUndefined()
        const asyncResult = backend.calls[1]!.handler()
        expect(asyncResult).toBeInstanceOf(Promise)
        await asyncResult
        await Bun.sleep(1)
        expect(unhandled).toEqual([])
        expect(errors).toHaveLength(2)
        expect((errors[0]!.error as Error).message).toBe("sync boom")
        expect(errors[0]!.ctx.name).toBe("sync-job")
        expect(errors[0]!.ctx.job.running).toBe(true)
        expect((errors[1]!.error as Error).message).toBe("async boom")
        expect(errors[1]!.ctx.name).toBe("async-job")
        // The job still fires after an error.
        await backend.calls[1]!.handler()
        expect(errors).toHaveLength(3)
      } finally {
        process.removeListener("unhandledRejection", onUnhandled)
        await app.stop({ force: true })
      }
    })
  })

  test("per-job onError overrides cron.onError; error handler failures are isolated", async () => {
    await withFakeCron(async (backend) => {
      const appErrors: unknown[] = []
      const jobErrors: unknown[] = []
      const app = createApp()
        .plugin(cron.onError((error) => {
          appErrors.push(error)
        }))
        .plugin(cron("* * * * *", () => {
          throw new Error("per-job")
        }, {
          onError: (error) => {
            jobErrors.push(error)
          },
        }))
      await app.start({ port: 0, handleSignals: false })
      backend.calls[0]!.handler()
      expect(appErrors).toHaveLength(0)
      expect(jobErrors).toHaveLength(1)
      expect((jobErrors[0] as Error).message).toBe("per-job")
      await app.stop({ force: true })

      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason)
      }
      process.on("unhandledRejection", onUnhandled)
      const logs = captureConsoleError()
      const broken = createApp()
        .plugin(cron.onError(() => {
          throw new Error("sync handler failure")
        }))
        .plugin(cron("* * * * *", () => {
          throw new Error("handler")
        }))
        .plugin(cron("* * * * *", () => {
          throw new Error("handler2")
        }, {
          onError: async () => {
            throw new Error("async handler failure")
          },
        }))
      try {
        await broken.start({ port: 0, handleSignals: false })
        backend.calls[1]!.handler()
        const pending = backend.calls[2]!.handler()
        await pending
        await Bun.sleep(1)
        expect(unhandled).toEqual([])
        const messages = logs.calls.map((args) => String(args[0]))
        expect(messages.filter((m) => m.includes("cron error handler failed")).length).toBe(2)
      } finally {
        logs.restore()
        process.removeListener("unhandledRejection", onUnhandled)
        await broken.stop({ force: true })
      }
    })
  })

  test("default error handling logs instead of throwing", async () => {
    await withFakeCron(async (backend) => {
      const logs = captureConsoleError()
      const app = createApp().plugin(cron("* * * * *", () => {
        throw new Error("default")
      }))
      try {
        await app.start({ port: 0, handleSignals: false })
        expect(() => backend.calls[0]!.handler()).not.toThrow()
        expect(logs.calls).toHaveLength(1)
        expect(String(logs.calls[0]![0])).toContain("cron job failed")
        expect((logs.calls[0]![1] as Error).message).toBe("default")
      } finally {
        logs.restore()
        await app.stop({ force: true })
      }
    })
  })

  test("plugin failure restores existing cron entries, error handler, and hooksInstalled", async () => {
    await withFakeCron(async (backend) => {
      const errors: Array<{ error: unknown; ctx: CronContext }> = []
      const app = createApp()
        .plugin(
          cron(
            "* * * * *",
            () => {
              throw new Error("existing-boom")
            },
            { unref: true, name: "existing" },
          ),
        )
        .plugin(
          cron.onError((error, ctx) => {
            errors.push({ error, ctx })
          }),
        )
      expect((app as any).startHooks).toHaveLength(1)
      expect((app as any).shutdownHooks).toHaveLength(1)

      let attempts = 0
      const flaky = definePlugin({
        id: "cron-state-flaky",
        fn: (pluginApp) => {
          attempts++
          pluginApp.plugin(cron("* * * * *", () => {}, { unref: true, name: "extra" }))
          pluginApp.plugin(
            cron.onError((error, ctx) => {
              errors.push({ error, ctx })
            }),
          )
          pluginApp.onStart(() => {})
          if (attempts === 1) throw new Error("cron-state-boom")
        },
      })
      expect(() => app.plugin(flaky)).toThrow("cron-state-boom")
      expect((app as any).startHooks).toHaveLength(1)
      expect((app as any).shutdownHooks).toHaveLength(1)

      await app.start({ port: 0, handleSignals: false })
      expect(backend.calls).toHaveLength(1)
      backend.calls[0]!.handler()
      expect(errors).toHaveLength(1)
      expect((errors[0]!.error as Error).message).toBe("existing-boom")
      await app.stop({ force: true })

      app.plugin(flaky)
      expect(attempts).toBe(2)
      expect((app as any).startHooks).toHaveLength(2)
      expect((app as any).shutdownHooks).toHaveLength(1)
      await app.start({ port: 0, handleSignals: false })
      expect(backend.calls).toHaveLength(3)
      expect(backend.calls.slice(1).map((call) => call.schedule)).toEqual([
        "* * * * *",
        "* * * * *",
      ])
      await app.stop({ force: true })
    })
  })

  test("outer plugin catching a nested cron failure keeps only outer cron state", async () => {
    await withFakeCron(async (backend) => {
      let innerAttempts = 0
      const inner = definePlugin({
        id: "nested-cron-fail",
        fn: (pluginApp) => {
          innerAttempts++
          pluginApp.plugin(cron("* * * * *", () => {}, { unref: true, name: "inner" }))
          pluginApp.plugin(cron.onError(() => {}))
          pluginApp.get("/inner-fail", () => new Response("inner"))
          pluginApp.onStart(() => {})
          if (innerAttempts === 1) throw new Error("inner-cron-boom")
        },
      })
      const outer = definePlugin({
        id: "outer-catches-cron",
        fn: (pluginApp) => {
          pluginApp.get("/outer-ok", () => new Response("outer"))
          try {
            pluginApp.plugin(inner)
          } catch {}
          pluginApp.plugin(cron("* * * * *", () => {}, { unref: true, name: "outer" }))
          pluginApp.onStart(() => {})
        },
      })
      const app = createApp().plugin(outer)
      expect(innerAttempts).toBe(1)
      expect(app.inspect().map((route) => route.path)).toEqual(["/outer-ok"])
      expect((app as any).startHooks).toHaveLength(2)
      expect((app as any).shutdownHooks).toHaveLength(1)

      await app.start({ port: 0, handleSignals: false })
      expect(backend.calls).toHaveLength(1)
      await app.stop({ force: true })

      app.plugin(inner)
      expect(innerAttempts).toBe(2)
      expect(app.inspect().map((route) => route.path)).toEqual([
        "/outer-ok",
        "/inner-fail",
      ])
      expect((app as any).startHooks).toHaveLength(3)
      expect((app as any).shutdownHooks).toHaveLength(1)
      await app.start({ port: 0, handleSignals: false })
      expect(backend.calls).toHaveLength(3)
      await app.stop({ force: true })
    })
  })

  test("cron() plugin registers a job and real Bun.cron jobs start and stop", async () => {
    const app = createApp()
      .plugin(cron("* * * * *", () => {}, { tz: "UTC", unref: true }))
      .get("/", () => new Response("ok"))
    const server = await app.start({ port: 0, handleSignals: false })
    try {
      expect(server.port).toBeGreaterThan(0)
      expect((await app.request("/")).status).toBe(200)
    } finally {
      await app.stop({ force: true })
    }
  })

  test("CronScheduler works with the real Bun.cron backend", () => {
    const scheduler = new CronScheduler()
    const job = scheduler.add("* * * * *", () => {}, { unref: true })
    scheduler.start()
    expect(job.running).toBe(true)
    scheduler.stop()
    expect(job.running).toBe(false)
  })
})
