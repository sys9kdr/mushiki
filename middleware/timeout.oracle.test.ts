import { describe, expect, test } from "bun:test"
import { timeout } from "./timeout.ts"

type TestCtx = {
  req: Request
  params: Record<string, string>
  state: { signal?: AbortSignal }
  path: string
  query: URLSearchParams
}

function makeCtx(req: Request = new Request("http://x/")): TestCtx {
  return { req, params: {}, state: {}, path: "/", query: new URLSearchParams() }
}

const never = (): Promise<Response> => new Promise<Response>(() => {})
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("timeout oracle", () => {

  test("accepts ms=0 and times out a never-resolving handler with 408", async () => {
    expect(() => timeout(0)).not.toThrow()
    const ctx = makeCtx()
    const res = await timeout(0)(ctx, () => never())
    expect(res.status).toBe(408)
  })

  test("accepts ms=2^31-1 without clamping it to 1ms", async () => {
    const ctx = makeCtx()
    const mw = timeout(2_147_483_647)
    const res = await mw(ctx, async () => {
      await sleep(10)
      return new Response("ok")
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("ok")
  })

  test("rejects with the error thrown by onTimeout and aborts the signal", async () => {
    const boom = new Error("boom")
    const ctx = makeCtx()
    const mw = timeout(10, () => {
      throw boom
    })
    let caught: unknown
    try {
      await mw(ctx, () => never())
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(boom)
    expect(ctx.state.signal?.aborted).toBe(true)
  })

  test("rejects with a non-Error value thrown by onTimeout without wrapping it", async () => {
    const thrown = "timeout-boom"
    const ctx = makeCtx()
    const mw = timeout(10, () => {
      throw thrown
    })
    let caught: unknown
    try {
      await mw(ctx, () => never())
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(thrown)
    expect(ctx.state.signal?.aborted).toBe(true)
  })

  test("rejects with TypeError when onTimeout returns a non-Response string and aborts", async () => {
    const ctx = makeCtx()
    const mw = timeout(10, () => "nope" as unknown as Response)
    let caught: unknown
    try {
      await mw(ctx, () => never())
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TypeError)
    expect(ctx.state.signal?.aborted).toBe(true)
  })

  test("uses the Response returned by onTimeout", async () => {
    const ctx = makeCtx()
    const mw = timeout(
      10,
      () =>
        new Response("custom timeout", {
          status: 503,
          headers: { "x-timeout": "yes" },
        }),
    )
    const res = await mw(ctx, () => never())
    expect(res.status).toBe(503)
    expect(res.headers.get("x-timeout")).toBe("yes")
    expect(await res.text()).toBe("custom timeout")
  })

  test("returns 408 even when the handler rejects synchronously from its abort listener", async () => {
    const ctx = makeCtx()
    const mw = timeout(10)
    const next = () =>
      new Promise<Response>((_, reject) => {
        ctx.state.signal?.addEventListener("abort", () => {
          reject(new Error("aborted synchronously"))
        })
      })
    const res = await mw(ctx, next)
    expect(res.status).toBe(408)
  })

  test("does not abort the signal for a fast response even after the timeout window passes", async () => {
    const ctx = makeCtx()
    let signal: AbortSignal | undefined
    const mw = timeout(10)
    const res = await mw(ctx, async () => {
      signal = ctx.state.signal
      return new Response("fast")
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("fast")
    await sleep(30)
    expect(signal).toBeDefined()
    expect(signal?.aborted).toBe(false)
  })

  test("sets signal.reason to a DOMException named TimeoutError", async () => {
    const ctx = makeCtx()
    let signal: AbortSignal | undefined
    const mw = timeout(10)
    const res = await mw(ctx, () => {
      signal = ctx.state.signal
      return never()
    })
    expect(res.status).toBe(408)
    expect(signal?.aborted).toBe(true)
    expect(signal?.reason).toBeInstanceOf(DOMException)
    expect((signal?.reason as DOMException).name).toBe("TimeoutError")
  })

  test("fires the handler's abort event once when the timeout elapses", async () => {
    const ctx = makeCtx()
    let calls = 0
    let signal: AbortSignal | undefined
    const mw = timeout(10)
    const res = await mw(ctx, () => {
      signal = ctx.state.signal
      signal?.addEventListener("abort", () => {
        calls += 1
      })
      return never()
    })
    expect(res.status).toBe(408)
    expect(signal?.aborted).toBe(true)
    expect(calls).toBe(1)
  })

  test("propagates a pre-aborted state.signal to the handler while returning a fast response", async () => {
    const ctx = makeCtx()
    const stateAc = new AbortController()
    stateAc.abort("already-aborted")
    ctx.state.signal = stateAc.signal
    let observedAborted: boolean | undefined
    const mw = timeout(50)
    const res = await mw(ctx, async () => {
      observedAborted = ctx.state.signal?.aborted
      return new Response("ok")
    })
    expect(res.status).toBe(200)
    expect(observedAborted).toBe(true)
  })

  test("propagates state.signal abort to the handler even when req.signal is also composed", async () => {
    const reqAc = new AbortController()
    const ctx = makeCtx(new Request("http://x/", { signal: reqAc.signal }))
    const stateAc = new AbortController()
    ctx.state.signal = stateAc.signal
    let observed: AbortSignal | undefined
    const mw = timeout(50)
    const promise = mw(
      ctx,
      () =>
        new Promise<Response>((resolve) => {
          observed = ctx.state.signal
          observed?.addEventListener("abort", () => {
            resolve(new Response("aborted-by-state"))
          })
        }),
    )
    await sleep(5)
    stateAc.abort()
    const res = await promise
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("aborted-by-state")
    expect(observed?.aborted).toBe(true)
  })

  test("propagates req.signal abort to the handler even when state.signal is also composed", async () => {
    const reqAc = new AbortController()
    const ctx = makeCtx(new Request("http://x/", { signal: reqAc.signal }))
    const stateAc = new AbortController()
    ctx.state.signal = stateAc.signal
    let observed: AbortSignal | undefined
    const mw = timeout(50)
    const promise = mw(
      ctx,
      () =>
        new Promise<Response>((resolve) => {
          observed = ctx.state.signal
          observed?.addEventListener("abort", () => {
            resolve(new Response("aborted-by-req"))
          })
        }),
    )
    await sleep(5)
    reqAc.abort()
    const res = await promise
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("aborted-by-req")
    expect(observed?.aborted).toBe(true)
  })

  test("timeout abort propagates through the composed signal when an earlier state.signal exists", async () => {
    const ctx = makeCtx()
    const stateAc = new AbortController()
    ctx.state.signal = stateAc.signal
    let observed: AbortSignal | undefined
    const mw = timeout(10)
    const res = await mw(ctx, () => {
      observed = ctx.state.signal
      return never()
    })
    expect(res.status).toBe(408)
    expect(observed?.aborted).toBe(true)
  })

  test("propagates a pre-aborted req.signal to the handler", async () => {
    const reqAc = new AbortController()
    reqAc.abort()
    const ctx = makeCtx(new Request("http://x/", { signal: reqAc.signal }))
    let observedAborted: boolean | undefined
    const mw = timeout(50)
    const res = await mw(ctx, async () => {
      observedAborted = ctx.state.signal?.aborted
      return new Response("ok")
    })
    expect(res.status).toBe(200)
    expect(observedAborted).toBe(true)
  })

  test("nested timeout: outer abort propagates to the handler through the inner timeout signal", async () => {
    const ctx = makeCtx()
    const outer = timeout(10)
    const inner = timeout(100)
    let innerSignal: AbortSignal | undefined
    let handlerAborted = false
    const handler = () =>
      new Promise<Response>((_, reject) => {
        innerSignal = ctx.state.signal
        ctx.state.signal?.addEventListener("abort", () => {
          handlerAborted = true
          reject(new Error("inner aborted by outer"))
        })
      })
    const res = await outer(ctx, () => inner(ctx, handler))
    expect(res.status).toBe(408)
    expect(innerSignal?.aborted).toBe(true)
    expect(handlerAborted).toBe(true)
    expect((innerSignal?.reason as DOMException).name).toBe("TimeoutError")
  })
  test("rejects invalid ms and onTimeout at construction", () => {
    for (const ms of [NaN, -1, -Infinity, Infinity, 2 ** 31, "100", null, undefined, {}, 10n]) {
      expect(() => timeout(ms as any)).toThrow(TypeError)
    }
    for (const onTimeout of ["x", null, 42, {}]) {
      expect(() => timeout(10, onTimeout as any)).toThrow(TypeError)
    }
  })

})
