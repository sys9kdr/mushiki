// Oracle tests for middleware/auth.ts, generated with ds4
// (deepseek-v4p1-flash-1214-ultrafast) in two waves, verified by
// execution against the implementation, then pruned for
// duplicates/low value. See ../RESULT.md if present.
import { describe, expect, test } from "bun:test"
import { authenticate, authorize } from "../index.ts"

// ---- oracle wave gen1 ----
{

const ok = () => new Response("ok", { status: 200 })

function makeCtx(headers: Record<string, string> = {}, state: any = {}) {
  return {
    req: new Request("http://localhost/test", { headers }),
    params: {},
    state,
  }
}

describe("authenticate boundary and spec compliance", () => {
  test("default 401 carries a Bearer WWW-Authenticate challenge", async () => {
    const mw = authenticate(() => ({ id: 1 }))
    const res = await mw(makeCtx() as any, ok)
    expect(res.status).toBe(401)
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer")
    expect(await res.json()).toEqual({
      error: { code: "unauthorized", message: "Unauthorized" },
    })
  })

  test("does not call verify when the token is missing", async () => {
    let called = 0
    const mw = authenticate(() => {
      called++
      return { id: 1 }
    })
    await mw(makeCtx() as any, ok)
    expect(called).toBe(0)
  })



  test("passes a whitespace-only custom token through to verify", async () => {
    let seen: string | undefined
    const mw = authenticate(
      (token) => {
        seen = token
        return { id: 1 }
      },
      { getToken: () => "   " },
    )
    const res = await mw(makeCtx() as any, ok)
    expect(res.status).toBe(200)
    expect(seen).toBe("   ")
  })

  test("returns unauthorized when verify returns undefined", async () => {
    const mw = authenticate(() => undefined)
    const res = await mw(makeCtx({ authorization: "Bearer x" }) as any, ok)
    expect(res.status).toBe(401)
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer")
  })

  test("accepts a falsy non-null user value", async () => {
    const mw = authenticate(() => false as any)
    const ctx = makeCtx({ authorization: "Bearer x" })
    const res = await mw(ctx as any, ok)
    expect(res.status).toBe(200)
    expect(ctx.state.user).toBe(false)
  })


  test("passes the extracted token and original request to verify", async () => {
    let seenToken: string | undefined
    let seenReq: Request | undefined
    const mw = authenticate((token, req) => {
      seenToken = token
      seenReq = req
      return { id: 1 }
    })
    const ctx = makeCtx({ authorization: "Bearer exact-token" })
    await mw(ctx as any, ok)
    expect(seenToken).toBe("exact-token")
    expect(seenReq).toBe(ctx.req)
  })

  test("sets state.user before calling next and returns next's response", async () => {
    const mw = authenticate(() => ({ id: 42 }))
    const ctx = makeCtx({ authorization: "Bearer x" })
    const expected = new Response("next", { status: 201 })
    const res = await mw(ctx as any, async (c: any) => {
      expect(c).toBe(ctx)
      expect(c.state.user).toEqual({ id: 42 })
      return expected
    })
    expect(res).toBe(expected)
  })

  test("uses a custom unauthorized response for a missing token", async () => {
    const mw = authenticate(() => ({ id: 1 }), {
      unauthorized: () =>
        new Response("custom-unauthorized", {
          status: 418,
          headers: { "x-test": "yes" },
        }),
    })
    const res = await mw(makeCtx() as any, ok)
    expect(res.status).toBe(418)
    expect(res.headers.get("x-test")).toBe("yes")
    expect(await res.text()).toBe("custom-unauthorized")
  })





  test("rejects a tab separator after the bearer scheme", async () => {
    let called = 0
    const mw = authenticate(() => {
      called++
      return { id: 1 }
    })
    const res = await mw(makeCtx({ authorization: "Bearer\ttok" }) as any, ok)
    expect(res.status).toBe(401)
    expect(called).toBe(0)
  })

  test("rejects a bearer credential containing whitespace", async () => {
    let called = 0
    const mw = authenticate(() => {
      called++
      return { id: 1 }
    })
    const res = await mw(makeCtx({ authorization: "Bearer tok en" }) as any, ok)
    expect(res.status).toBe(401)
    expect(called).toBe(0)
  })

  test("rejects a bearer scheme with no credential", async () => {
    let called = 0
    const mw = authenticate(() => {
      called++
      return { id: 1 }
    })
    const res = await mw(makeCtx({ authorization: "Bearer" }) as any, ok)
    expect(res.status).toBe(401)
    expect(called).toBe(0)
  })


  test("rejects non-bearer authorization schemes", async () => {
    let called = 0
    const mw = authenticate(() => {
      called++
      return { id: 1 }
    })
    const res = await mw(makeCtx({ authorization: "Basic tok" }) as any, ok)
    expect(res.status).toBe(401)
    expect(called).toBe(0)
  })

  test("accepts punctuation characters in a bearer credential", async () => {
    let seen: string | undefined
    const mw = authenticate((token) => {
      seen = token
      return { id: 1 }
    })
    const token = "a.b-c_d~+/="
    const res = await mw(
      makeCtx({ authorization: `Bearer ${token}` }) as any,
      ok,
    )
    expect(res.status).toBe(200)
    expect(seen).toBe(token)
  })
})

describe("authorize boundary and spec compliance", () => {

  test("treats a null user as unauthenticated and skips check", async () => {
    let called = 0
    const mw = authorize(() => {
      called++
      return true
    })
    const ctx = makeCtx({}, { user: null })
    const res = await mw(ctx as any, ok)
    expect(res.status).toBe(401)
    expect(called).toBe(0)
  })



  test("returns default 403 Forbidden when check is false", async () => {
    let nextCalled = 0
    const mw = authorize(() => false)
    const res = await mw(
      makeCtx({}, { user: { id: 1 } }) as any,
      async () => {
        nextCalled++
        return new Response("ok")
      },
    )
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: { code: "forbidden", message: "Forbidden" },
    })
    expect(nextCalled).toBe(0)
  })

  test("calls next and returns its response when check is true", async () => {
    const mw = authorize(() => true)
    const ctx = makeCtx({}, { user: { id: 1 } })
    const expected = new Response("allowed", { status: 201 })
    const res = await mw(ctx as any, async (c: any) => {
      expect(c).toBe(ctx)
      return expected
    })
    expect(res).toBe(expected)
  })

  test("awaits an async check that resolves false", async () => {
    const mw = authorize(async () => false)
    const res = await mw(makeCtx({}, { user: { id: 1 } }) as any, ok)
    expect(res.status).toBe(403)
  })


  test("uses a custom unauthorized response for a missing user", async () => {
    const mw = authorize(() => true, {
      unauthorized: () => new Response("auth-required", { status: 401 }),
    })
    const res = await mw(makeCtx() as any, ok)
    expect(res.status).toBe(401)
    expect(await res.text()).toBe("auth-required")
  })

  test("uses a custom forbidden response when check is false", async () => {
    const mw = authorize(() => false, {
      forbidden: () =>
        new Response("nope", {
          status: 403,
          headers: { "x-forbidden": "yes" },
        }),
    })
    const res = await mw(makeCtx({}, { user: { id: 1 } }) as any, ok)
    expect(res.status).toBe(403)
    expect(res.headers.get("x-forbidden")).toBe("yes")
    expect(await res.text()).toBe("nope")
  })


})

}

// ---- oracle wave gen2 ----
{

function fakeRequest(authorization: string | null): Request {
  return {
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "authorization" ? authorization : null,
    },
  } as unknown as Request
}

function makeCtx(
  authorization: string | null = null,
  state: Record<string, any> = {},
): any {
  return { req: fakeRequest(authorization), params: {}, state }
}

async function invoke(
  mw: any,
  ctx: any,
  next: (ctx: any) => Response | Promise<Response>,
): Promise<Response> {
  return await mw(ctx, next)
}

describe("authenticate adversarial and failure paths", () => {

  test("rejects malformed raw Authorization header values", async () => {
    const malformed = [
      "Basic abc",
      "Bearer abc def",
      " Bearer abc",
      "Bearer abc ",
      "Bearer a, Bearer b",
    ]
    for (const header of malformed) {
      let verifyCalls = 0
      const mw = authenticate(() => {
        verifyCalls++
        return { id: 1 }
      })
      const res = await invoke(mw, makeCtx(header), async () => new Response("ok"))
      expect(res.status).toBe(401)
      expect(verifyCalls).toBe(0)
    }
  })

  test("accepts a case-insensitive scheme and multiple spaces before the credential", async () => {
    let seenToken: string | undefined
    let nextCalls = 0
    const mw = authenticate((token) => {
      seenToken = token
      return { id: 9 }
    })
    const ctx = makeCtx("bEaReR    tok.en+/=")
    const res = await invoke(mw, ctx, async () => {
      nextCalls++
      return new Response("ok")
    })
    expect(seenToken).toBe("tok.en+/=")
    expect(ctx.state.user).toEqual({ id: 9 })
    expect(nextCalls).toBe(1)
    expect(res.status).toBe(200)
  })

  test("treats falsy custom extractor results as a missing token", async () => {
    const values: any[] = [null, undefined, "", 0, false]
    for (const value of values) {
      let verifyCalls = 0
      const mw = authenticate(
        () => {
          verifyCalls++
          return { id: 1 }
        },
        { getToken: () => value },
      )
      const res = await invoke(mw, makeCtx("Bearer ignored"), async () => new Response("ok"))
      expect(res.status).toBe(401)
      expect(verifyCalls).toBe(0)
    }
  })


  test("passes the same request object to getToken and verify", async () => {
    const ctx = makeCtx("ignored")
    let extractReq: Request | undefined
    let verifyReq: Request | undefined
    const mw = authenticate(
      (token, req) => {
        verifyReq = req
        expect(token).toBe("t")
        return { id: 3 }
      },
      {
        getToken: (req) => {
          extractReq = req
          return "t"
        },
      },
    )
    const res = await invoke(mw, ctx, async () => new Response("ok"))
    expect(res.status).toBe(200)
    expect(extractReq).toBe(ctx.req)
    expect(verifyReq).toBe(ctx.req)
  })


  test("leaves a pre-existing state.user untouched when verify returns undefined", async () => {
    let nextCalls = 0
    const ctx = makeCtx("Bearer t", { user: "sentinel" })
    const mw = authenticate(() => undefined)
    const res = await invoke(mw, ctx, async () => {
      nextCalls++
      return new Response("ok")
    })
    expect(res.status).toBe(401)
    expect(ctx.state.user).toBe("sentinel")
    expect(nextCalls).toBe(0)
  })

  test("propagates a synchronous throw from verify", async () => {
    const mw = authenticate(() => {
      throw new Error("verify boom")
    })
    await expect(
      invoke(mw, makeCtx("Bearer t"), async () => new Response("ok")),
    ).rejects.toThrow("verify boom")
  })

  test("propagates a rejected promise from verify", async () => {
    const mw = authenticate(async () => {
      throw new Error("verify async boom")
    })
    await expect(
      invoke(mw, makeCtx("Bearer t"), async () => new Response("ok")),
    ).rejects.toThrow("verify async boom")
  })

  test("propagates a synchronous throw from getToken", async () => {
    const mw = authenticate(() => ({ id: 1 }), {
      getToken: () => {
        throw new Error("extract boom")
      },
    })
    await expect(
      invoke(mw, makeCtx("Bearer t"), async () => new Response("ok")),
    ).rejects.toThrow("extract boom")
  })





  test("awaits and returns an async custom unauthorized response", async () => {
    let nextCalls = 0
    const mw = authenticate(() => ({ id: 1 }), {
      unauthorized: async () =>
        new Response("custom", { status: 418, headers: { "x-custom": "yes" } }),
    })
    const res = await invoke(mw, makeCtx(null), async () => {
      nextCalls++
      return new Response("ok")
    })
    expect(res.status).toBe(418)
    expect(res.headers.get("x-custom")).toBe("yes")
    expect(await res.text()).toBe("custom")
    expect(nextCalls).toBe(0)
  })



})

describe("authorize adversarial and failure paths", () => {
  test("returns the default 401 challenge when state.user is null", async () => {
    let checkCalls = 0
    let nextCalls = 0
    const mw = authorize(() => {
      checkCalls++
      return true
    })
    const res = await invoke(mw, makeCtx(null, { user: null }), async () => {
      nextCalls++
      return new Response("ok")
    })
    expect(res.status).toBe(401)
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer")
    expect(await res.json()).toEqual({
      error: { code: "unauthorized", message: "Unauthorized" },
    })
    expect(checkCalls).toBe(0)
    expect(nextCalls).toBe(0)
  })


  test("treats a false state.user as authenticated and passes it to check", async () => {
    let seenUser: any
    let nextCalls = 0
    const mw = authorize((user) => {
      seenUser = user
      return true
    })
    const res = await invoke(mw, makeCtx(null, { user: false }), async () => {
      nextCalls++
      return new Response("ok")
    })
    expect(seenUser).toBe(false)
    expect(res.status).toBe(200)
    expect(nextCalls).toBe(1)
  })



  test("propagates a synchronous throw from check", async () => {
    const mw = authorize(() => {
      throw new Error("check boom")
    })
    await expect(
      invoke(mw, makeCtx(null, { user: { id: 1 } }), async () => new Response("ok")),
    ).rejects.toThrow("check boom")
  })

  test("propagates a rejected promise from check", async () => {
    const mw = authorize(async () => {
      throw new Error("check async boom")
    })
    await expect(
      invoke(mw, makeCtx(null, { user: { id: 1 } }), async () => new Response("ok")),
    ).rejects.toThrow("check async boom")
  })

  test("awaits and returns an async custom forbidden response", async () => {
    let nextCalls = 0
    const mw = authorize(async () => false, {
      forbidden: async () =>
        new Response("nope", { status: 418, headers: { "x-forbidden": "yes" } }),
    })
    const res = await invoke(mw, makeCtx(null, { user: { id: 1 } }), async () => {
      nextCalls++
      return new Response("ok")
    })
    expect(res.status).toBe(418)
    expect(res.headers.get("x-forbidden")).toBe("yes")
    expect(await res.text()).toBe("nope")
    expect(nextCalls).toBe(0)
  })





})

describe("authenticate and authorize composition failure paths", () => {
  test("authorize before authenticate returns 401 before token extraction", async () => {
    let getTokenCalls = 0
    const authn = authenticate(() => ({ id: 1 }), {
      getToken: () => {
        getTokenCalls++
        return "t"
      },
    })
    const authz = authorize(() => true)
    const ctx = makeCtx(null, {})
    const res = await invoke(authz, ctx, (c) => invoke(authn, c, async () => new Response("ok")))
    expect(res.status).toBe(401)
    expect(getTokenCalls).toBe(0)
  })

  test("two authenticate middlewares keep the outer user when the inner fails", async () => {
    const outer = authenticate(() => ({ id: "outer" }))
    const inner = authenticate(() => null)
    const ctx = makeCtx("Bearer outer")
    let finalCalls = 0
    const res = await invoke(outer, ctx, (c) =>
      invoke(inner, c, async () => {
        finalCalls++
        return new Response("ok")
      }),
    )
    expect(res.status).toBe(401)
    expect(ctx.state.user).toEqual({ id: "outer" })
    expect(finalCalls).toBe(0)
  })

})

}
