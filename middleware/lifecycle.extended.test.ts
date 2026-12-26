import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import {
  LIFECYCLE_EPOCH,
  LIFECYCLE_RUNTIME,
  abortableStream,
  attachResponseBoundary,
  cancelScope,
  createRequestScope,
  failRouteRequest,
  finishRouteResponse,
  getScopeForRequest,
  onCancel,
  onFinish,
  onFinalize,
  runAppFinalizers,
  settleScope,
  signalForContext,
  waitUntil,
  type LifecycleRuntime,
  type RequestScope,
} from "./lifecycle.ts"

const enc = new TextEncoder()

function makeRuntime(options: {
  shutdown?: AbortSignal | undefined
  reportError?: (error: unknown, ctx: unknown) => void
} = {}) {
  let draining = false
  const scopes = new Set<RequestScope>()
  const tracked: Promise<unknown>[] = []
  const ends: number[] = []
  const runtime: LifecycleRuntime = {
    draining: () => draining,
    rejecting: () => false,
    shutdownSignal: () => options.shutdown as AbortSignal,
    beginRequest: () => 0,
    endRequest: (epoch) => {
      ends.push(epoch)
    },
    addScope: (scope) => {
      scopes.add(scope)
    },
    removeScope: (scope) => {
      scopes.delete(scope)
    },
    trackWaitUntil: (promise) => {
      tracked.push(promise)
    },
    reportWaitUntilError: (error, ctx) => {
      options.reportError?.(error, ctx)
    },
  }
  return {
    runtime,
    scopes,
    tracked,
    ends,
    setDraining(value: boolean) {
      draining = value
    },
  }
}

function makeCtx(req: Request, runtime: LifecycleRuntime, route = "/x") {
  return {
    req,
    params: {},
    state: {},
    route,
    signal: req.signal,
    [LIFECYCLE_RUNTIME]: runtime,
    [LIFECYCLE_EPOCH]: 0,
  } as any
}

describe("lifecycle runtime internals", () => {
  test("request scopes resolve signals and can be looked up by request", () => {
    const req = new Request("http://localhost/x")
    const rt = makeRuntime({ shutdown: undefined })
    const scope = createRequestScope(req, rt.runtime, "/x", 7)
    expect(scope.signal).toBe(req.signal)
    expect(scope.route).toBe("/x")
    expect(scope.epoch).toBe(7)
    expect(getScopeForRequest(req)).toBe(scope)
    expect(rt.scopes.has(scope)).toBe(true)
    settleScope(scope, "finish", new Response("ok"))
    expect(getScopeForRequest(req)).toBeUndefined()
    expect(rt.scopes.has(scope)).toBe(false)
    expect(getScopeForRequest(new Request("http://localhost/other"))).toBeUndefined()

    const shutdown = new AbortController()
    const rt2 = makeRuntime({ shutdown: shutdown.signal })
    const req2 = new Request("http://localhost/y")
    const scope2 = createRequestScope(req2, rt2.runtime, "/y")
    expect(scope2.signal).not.toBe(req2.signal)
    shutdown.abort("bye")
    expect(scope2.signal.aborted).toBe(true)

    const fakeReq = { signal: undefined } as unknown as Request
    const rt3 = makeRuntime({ shutdown: undefined })
    const scope3 = createRequestScope(fakeReq, rt3.runtime, undefined)
    expect(scope3.signal).toBeInstanceOf(AbortSignal)
    settleScope(scope3, "finish")

    const req4 = new Request("http://localhost/overwrite")
    const first = createRequestScope(req4, rt.runtime, "/first")
    const second = createRequestScope(req4, rt.runtime, "/second")
    settleScope(first, "finish")
    expect(getScopeForRequest(req4)).toBe(second)
    settleScope(second, "finish")
  })

  test("signalForContext falls back when a scope cannot be materialized", () => {
    const shutdown = new AbortController()
    const rt = makeRuntime({ shutdown: shutdown.signal })
    const req = new Request("http://localhost/x")
    const plainCtx = { req, params: {}, state: {}, signal: req.signal } as any
    expect(signalForContext(plainCtx)).toBe(req.signal)

    const missingReqCtx = { [LIFECYCLE_RUNTIME]: rt.runtime } as any
    expect(signalForContext(missingReqCtx)).toBe(shutdown.signal)

    const scope = createRequestScope(req, rt.runtime, "/x")
    const ctx = makeCtx(req, rt.runtime)
    expect(signalForContext(ctx)).toBe(scope.signal)
    settleScope(scope, "finish")
    const combined = signalForContext(ctx)
    expect(combined).not.toBe(req.signal)
    shutdown.abort("stop")
    expect(combined.aborted).toBe(true)
  })

  test("cancelScope handles throwing and self-settling cancel streams", () => {
    const rt = makeRuntime({ shutdown: undefined })
    const req = new Request("http://localhost/a")
    const scope = createRequestScope(req, rt.runtime, "/a")
    const ctx = makeCtx(req, rt.runtime, "/a")
    let cancelInfo: { cancelled: boolean; error?: unknown } | undefined
    onCancel(ctx, (_ctx, info) => {
      cancelInfo = info
    })
    scope.cancelStream = () => {
      throw new Error("stream gone")
    }
    cancelScope(scope, "reason")
    expect(scope.settled).toBe(true)
    expect(cancelInfo?.cancelled).toBe(true)
    expect(cancelInfo?.error).toBe("reason")
    expect(rt.scopes.size).toBe(0)

    const req2 = new Request("http://localhost/b")
    const scope2 = createRequestScope(req2, rt.runtime, "/b")
    let finishRan = false
    const ctx2 = makeCtx(req2, rt.runtime, "/b")
    onFinish(ctx2, () => {
      finishRan = true
    })
    onCancel(ctx2, () => {
      throw new Error("should not cancel")
    })
    scope2.cancelStream = () => {
      settleScope(scope2, "finish", new Response("self"))
    }
    cancelScope(scope2, "ignored")
    expect(finishRan).toBe(true)
    expect(scope2.response?.status).toBe(200)
  })

  test("onFinalize runs LIFO, replaces responses, and isolates failures", async () => {
    const errors: unknown[] = []
    const original = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args[0])
    }
    try {
      const app = createApp()
        .use((ctx, next) => {
          onFinalize(ctx, (_finalCtx, response) => {
            response.headers.set("x-first", "1")
          })
          onFinalize(ctx, () => {
            throw new Error("finalize boom")
          })
          onFinalize(ctx, () => new Response("replaced", { status: 201 }))
          return next()
        })
        .get("/x", () => new Response("ok"))
      const res = await app.request("/x")
      expect(res.status).toBe(201)
      expect(res.headers.get("x-first")).toBe("1")
      expect(await res.text()).toBe("replaced")
      expect(errors.length).toBe(1)
    } finally {
      console.error = original
    }
  })

  test("runAppFinalizers covers single and multi-handler failure paths", async () => {
    const ctx = {
      req: new Request("http://localhost/"),
      params: {},
      state: {},
      signal: new AbortController().signal,
    } as any
    const base = () => new Response("base")
    const errors: unknown[] = []
    const original = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args[0])
    }
    try {
      const throwing = runAppFinalizers(
        [
          () => {
            throw new Error("single throw")
          },
        ],
        ctx,
        base(),
      )
      expect((throwing as Response).status).toBe(500)

      const originalResponse = base()
      const asyncUndefined = await runAppFinalizers([async () => undefined], ctx, originalResponse)
      expect(asyncUndefined).toBe(originalResponse)

      const asyncReplacement = await runAppFinalizers(
        [async () => new Response("async")],
        ctx,
        base(),
      )
      expect(await asyncReplacement.text()).toBe("async")

      const asyncInvalid = await runAppFinalizers([async () => "bad" as any], ctx, base())
      expect(asyncInvalid.status).toBe(500)

      const asyncReject = await runAppFinalizers(
        [
          async () => {
            throw new Error("reject")
          },
        ],
        ctx,
        base(),
      )
      expect(asyncReject.status).toBe(500)

      const syncInvalid = runAppFinalizers([() => "bad" as any], ctx, base()) as Response
      expect(syncInvalid.status).toBe(500)

      const multiInvalid = await runAppFinalizers(
        [() => undefined, async () => "bad" as any],
        ctx,
        base(),
      )
      expect(multiInvalid.status).toBe(500)

      const multiAsync = await runAppFinalizers(
        [async () => undefined, async () => new Response("multi")],
        ctx,
        base(),
      )
      expect(await multiAsync.text()).toBe("multi")

      const multiReject = await runAppFinalizers(
        [
          async () => {
            throw new Error("multi reject")
          },
          () => undefined,
        ],
        ctx,
        base(),
      )
      expect(multiReject.status).toBe(500)

      const multiSync = runAppFinalizers(
        [() => new Response("one"), () => undefined],
        ctx,
        base(),
      ) as Response
      expect(await multiSync.text()).toBe("one")
    } finally {
      console.error = original
    }
    expect(errors.length).toBeGreaterThanOrEqual(5)
  })

  test("finishRouteResponse builds fallback contexts and awaits async finalizers", async () => {
    const rt = makeRuntime({ shutdown: undefined })
    const req = new Request("http://localhost/users/7") as Request & {
      params?: Record<string, string>
    }
    req.params = { id: "7" }
    let seen: any
    const finalizers = [
      (ctx: any, _res: Response) => {
        seen = {
          params: ctx.params,
          route: ctx.route,
          state: ctx.state,
          signal: ctx.signal,
        }
      },
    ]
    const res = finishRouteResponse(
      req,
      rt.runtime,
      "/users/:id",
      0,
      new Response("ok"),
      undefined,
      finalizers,
      () => ({ count: 5 }),
    ) as Response
    expect(await res.text()).toBe("ok")
    expect(seen.params).toEqual({ id: "7" })
    expect(seen.route).toBe("/users/:id")
    expect(seen.state).toEqual({ count: 5 })
    expect(seen.signal).toBe(req.signal)
    expect(rt.ends).toContain(0)

    const req2 = new Request("http://localhost/a")
    const pending = finishRouteResponse(
      req2,
      rt.runtime,
      "/a",
      1,
      new Response("base"),
      undefined,
      [async (_ctx, response) => new Response(`${await response.text()}-async`)],
      () => ({}),
    )
    expect(pending).toBeInstanceOf(Promise)
    const out = await pending
    expect(await out.text()).toBe("base-async")
  })

  test("failRouteRequest cancels live scopes and ends only unended requests", () => {
    const rt = makeRuntime({ shutdown: undefined })
    const req = new Request("http://localhost/fail")
    const scope = createRequestScope(req, rt.runtime, "/fail")
    const ctx = makeCtx(req, rt.runtime, "/fail")
    let cancelledError: unknown
    onCancel(ctx, (_ctx, info) => {
      cancelledError = info.error
    })
    failRouteRequest(req, rt.runtime, 3, new Error("boom"))
    expect(scope.settled).toBe(true)
    expect((cancelledError as Error).message).toBe("boom")
    expect(rt.ends).not.toContain(3)

    const req2 = new Request("http://localhost/bare")
    failRouteRequest(req2, rt.runtime, 4, new Error("bare"))
    expect(rt.ends).toContain(4)

    const req3 = new Request("http://localhost/ended")
    const scope3 = createRequestScope(req3, rt.runtime, "/ended")
    settleScope(scope3, "finish")
    failRouteRequest(req3, rt.runtime, 5, new Error("ended"))
    expect(rt.ends).not.toContain(5)
  })

  test("attachResponseBoundary handles non-responses, unreadable bodies, and bad statuses", async () => {
    const rt = makeRuntime({ shutdown: undefined })

    const req = new Request("http://localhost/non")
    const scope = createRequestScope(req, rt.runtime, "/non")
    const ctx = makeCtx(req, rt.runtime, "/non")
    let finished = 0
    onFinish(ctx, () => {
      finished++
    })
    const nonResponse = attachResponseBoundary(scope, undefined as any)
    expect(nonResponse).toBeUndefined()
    expect(finished).toBe(1)
    expect(scope.settled).toBe(true)

    const req2 = new Request("http://localhost/noreader")
    const scope2 = createRequestScope(req2, rt.runtime, "/noreader")
    const ctx2 = makeCtx(req2, rt.runtime, "/noreader")
    let finished2 = 0
    onFinish(ctx2, () => {
      finished2++
    })
    const res = new Response("ok")
    Object.defineProperty(res, "body", {
      value: {
        getReader() {
          throw new Error("no reader")
        },
      },
      configurable: true,
    })
    expect(attachResponseBoundary(scope2, res)).toBe(res)
    expect(finished2).toBe(1)

    const req3 = new Request("http://localhost/status0")
    const scope3 = createRequestScope(req3, rt.runtime, "/status0")
    const ctx3 = makeCtx(req3, rt.runtime, "/status0")
    onFinish(ctx3, () => {})
    const errorRes = Response.error()
    const reader = {
      read: () => Promise.resolve({ done: true }),
      cancel: () => Promise.resolve(),
      releaseLock() {},
    }
    Object.defineProperty(errorRes, "body", {
      value: { getReader: () => reader },
      configurable: true,
    })
    expect(attachResponseBoundary(scope3, errorRes)).toBe(errorRes)
    expect(scope3.settled).toBe(true)

    const req4 = new Request("http://localhost/readfail")
    const scope4 = createRequestScope(req4, rt.runtime, "/readfail")
    const ctx4 = makeCtx(req4, rt.runtime, "/readfail")
    let cancelled4 = 0
    onCancel(ctx4, () => {
      cancelled4++
    })
    const res4 = new Response("placeholder")
    const reader4 = {
      read: () => Promise.reject(new Error("read boom")),
      cancel: () => {
        throw new Error("cancel boom")
      },
      releaseLock() {},
    }
    Object.defineProperty(res4, "body", {
      value: { getReader: () => reader4 },
      configurable: true,
    })
    const out4 = attachResponseBoundary(scope4, res4)
    await expect(out4.text()).rejects.toThrow("read boom")
    expect(cancelled4).toBe(1)

    const req5 = new Request("http://localhost/cancelfail")
    const scope5 = createRequestScope(req5, rt.runtime, "/cancelfail")
    const ctx5 = makeCtx(req5, rt.runtime, "/cancelfail")
    let cancelled5 = 0
    onCancel(ctx5, () => {
      cancelled5++
    })
    const res5 = new Response("placeholder")
    const reader5 = {
      read: () => Promise.resolve({ done: false, value: new Uint8Array([1]) }),
      cancel: () => {
        throw new Error("cancel boom")
      },
      releaseLock() {},
    }
    Object.defineProperty(res5, "body", {
      value: { getReader: () => reader5 },
      configurable: true,
    })
    const out5 = attachResponseBoundary(scope5, res5)
    await out5.body!.cancel("stop")
    expect(cancelled5).toBe(1)
  })

  test("withErrorNoStore rebuilds immutable error headers and tolerates rebuild failures", () => {
    const rt = makeRuntime({ shutdown: undefined })
    const res = new Response("nope", { status: 404 })
    const real = res.headers
    Object.defineProperty(res, "headers", {
      value: {
        has: (name: string) => real.has(name),
        set: () => {
          throw new TypeError("immutable")
        },
        [Symbol.iterator]: () => real[Symbol.iterator](),
      },
    })
    const out = finishRouteResponse(
      new Request("http://localhost/err"),
      rt.runtime,
      undefined,
      0,
      res,
    ) as Response
    expect(out).not.toBe(res)
    expect(out.status).toBe(404)
    expect(out.headers.get("cache-control")).toBe("no-store")

    const res2 = new Response("nope", { status: 500 })
    const real2 = res2.headers
    Object.defineProperty(res2, "headers", {
      value: {
        has: () => false,
        set: () => {
          throw new TypeError("immutable")
        },
        [Symbol.iterator]: () => {
          throw new Error("cannot iterate")
        },
      },
    })
    const out2 = finishRouteResponse(
      new Request("http://localhost/err2"),
      rt.runtime,
      undefined,
      0,
      res2,
    )
    expect(out2).toBe(res2)
  })

  test("waitUntil isolates errors thrown by the error reporter", async () => {
    const logs: unknown[] = []
    const original = console.error
    console.error = (...args: unknown[]) => {
      logs.push(args[0])
    }
    try {
      const rt = makeRuntime({
        shutdown: undefined,
        reportError: () => {
          throw new Error("report failed")
        },
      })
      const req = new Request("http://localhost/w")
      const scope = createRequestScope(req, rt.runtime, "/w")
      const ctx = makeCtx(req, rt.runtime, "/w")
      waitUntil(ctx, () => {
        throw new Error("sync work")
      })
      expect(logs.length).toBe(1)
      waitUntil(ctx, Promise.reject(new Error("async work")))
      expect(rt.tracked.length).toBe(1)
      await rt.tracked[0]
      expect(logs.length).toBe(2)
      settleScope(scope, "finish")
    } finally {
      console.error = original
    }
  })

  test("abortableStream handles pre-aborted locked sources and iterator cleanup failures", async () => {
    const pre = new AbortController()
    pre.abort("stop")
    const lockedSource = new ReadableStream<Uint8Array>()
    const lock = lockedSource.getReader()
    const preStream = abortableStream(lockedSource, pre.signal)
    await expect(preStream.getReader().read()).rejects.toBeDefined()
    lock.releaseLock()

    const fakeSignal = { aborted: true, reason: undefined } as unknown as AbortSignal
    const errored = abortableStream(new ReadableStream<Uint8Array>(), fakeSignal)
    await expect(errored.getReader().read()).rejects.toMatchObject({ name: "AbortError" })

    const iterableThrowReturn = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => ({ done: false, value: enc.encode("a") }),
          return() {
            throw new Error("return boom")
          },
        }
      },
    }
    const stream = abortableStream(iterableThrowReturn as AsyncIterable<Uint8Array>)
    await expect(stream.cancel("stop")).resolves.toBeUndefined()

    const iterableNoReturn = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => ({ done: true, value: undefined }),
        }
      },
    }
    const stream2 = abortableStream(iterableNoReturn as AsyncIterable<Uint8Array>)
    await expect(stream2.cancel()).resolves.toBeUndefined()
  })
})
