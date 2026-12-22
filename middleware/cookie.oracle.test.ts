// Oracle tests for middleware/cookie.ts, generated with ds4
// (deepseek-v4p1-flash-1214-ultrafast) in two waves, verified by
// execution against the implementation, then pruned for
// duplicates/low value. See ../RESULT.md if present.
import { describe, expect, test } from "bun:test"
import { cookie, setCookie } from "../index.ts"

// ---- oracle wave gen1 ----
{

async function invokeCookie(header: string | null) {
  const req = header === null
    ? new Request("http://example.test/")
    : new Request("http://example.test/", { headers: { cookie: header } })
  const ctx: any = { req, params: {}, state: {} }
  let nextCtx: any
  const response = await cookie()(ctx, (c: any) => {
    nextCtx = c
    return new Response("next")
  })
  return { ctx, nextCtx, response }
}

describe("cookie middleware boundaries", () => {

  test("cookie parser returns a null-prototype map and stores prototype-named cookies as data", async () => {
    const { ctx } = await invokeCookie("__proto__=x; hasOwnProperty=y; constructor=z")
    const cookies = ctx.state.cookies
    expect(Object.getPrototypeOf(cookies)).toBeNull()
    expect(Object.hasOwn(cookies, "__proto__")).toBe(true)
    expect(cookies["__proto__"]).toBe("x")
    expect(cookies.hasOwnProperty).toBe("y")
    expect(cookies.constructor).toBe("z")
  })

  test("cookie parser skips segments without an equals sign and empty names", async () => {
    const { ctx } = await invokeCookie("flag; =ignored; ; a=1; b")
    expect(Object.keys(ctx.state.cookies)).toEqual(["a"])
    expect(ctx.state.cookies.a).toBe("1")
  })



  test("cookie parser splits values at only the first equals sign", async () => {
    const { ctx } = await invokeCookie("token=a=b=c")
    expect(ctx.state.cookies.token).toBe("a=b=c")
  })

  test("cookie parser strips surrounding double quotes before decoding", async () => {
    const { ctx } = await invokeCookie('a="hello%20world"; b=""')
    expect(ctx.state.cookies.a).toBe("hello world")
    expect(ctx.state.cookies.b).toBe("")
  })






  test("cookie parser does not strip a lone quote", async () => {
    const { ctx } = await invokeCookie('q="')
    expect(ctx.state.cookies.q).toBe('"')
  })
})

describe("setCookie boundaries", () => {
  test("setCookie accepts every RFC 6265 token character in a cookie name", () => {
    const name = "!#$%&'*+-.^_`|~09AZaz"
    const out = setCookie(new Response("ok"), name, "v")
    expect(out.headers.get("set-cookie")).toBe(`${name}=v`)
  })

  test("setCookie rejects an empty cookie name", () => {
    expect(() => setCookie(new Response("ok"), "", "v")).toThrow(TypeError)
  })




  test("setCookie accepts __Host- when secure and path / are set and domain is absent", () => {
    const out = setCookie(new Response("ok"), "__Host-a", "v", { secure: true, path: "/" })
    expect(out.headers.get("set-cookie")).toBe("__Host-a=v; Path=/; Secure")
  })



  test("setCookie allows path punctuation at the U+0021 boundary but rejects space, semicolon, and DEL", () => {
    const allowed = setCookie(new Response("ok"), "a", "b", { path: "/a!b" })
    expect(allowed.headers.get("set-cookie")).toBe("a=b; Path=/a!b")

    for (const path of ["/a b", "/a;b", "/a\u007fb", "/a\u0000b"]) {
      expect(() => setCookie(new Response("ok"), "a", "b", { path })).toThrow(TypeError)
    }
  })

  test("setCookie accepts single-label and internal-hyphen domains", () => {
    const single = setCookie(new Response("ok"), "a", "b", { domain: "localhost" })
    expect(single.headers.get("set-cookie")).toBe("a=b; Domain=localhost")

    const hyphen = setCookie(new Response("ok"), "a", "b", { domain: "a--b" })
    expect(hyphen.headers.get("set-cookie")).toBe("a=b; Domain=a--b")
  })

  test("setCookie rejects invalid cookie domains", () => {
    for (const domain of [
      "",
      "-a.com",
      "a-.com",
      "a..b",
      "a_b.com",
      "example.com.",
      "..example.com",
    ]) {
      expect(() => setCookie(new Response("ok"), "a", "b", { domain })).toThrow(TypeError)
    }
  })


  test("setCookie accepts maxAge at MAX_SAFE_INTEGER and rejects one above it", () => {
    const ok = setCookie(new Response("ok"), "a", "b", {
      maxAge: Number.MAX_SAFE_INTEGER,
    })
    expect(ok.headers.get("set-cookie")).toBe("a=b; Max-Age=9007199254740991")

    expect(() =>
      setCookie(new Response("ok"), "a", "b", {
        maxAge: Number.MAX_SAFE_INTEGER + 1,
      })
    ).toThrow(TypeError)
    expect(() =>
      setCookie(new Response("ok"), "a", "b", {
        maxAge: -Number.MAX_SAFE_INTEGER - 1,
      })
    ).toThrow(TypeError)
  })


  test("setCookie rejects an invalid expires Date", () => {
    expect(() =>
      setCookie(new Response("ok"), "a", "b", { expires: new Date(Number.NaN) })
    ).toThrow(TypeError)
  })

  test("setCookie rejects SameSite=None without Secure", () => {
    expect(() =>
      setCookie(new Response("ok"), "a", "b", { sameSite: "none" })
    ).toThrow(TypeError)
  })

  test("setCookie serializes SameSite=None when Secure is set", () => {
    const out = setCookie(new Response("ok"), "a", "b", {
      sameSite: "none",
      secure: true,
    })
    expect(out.headers.get("set-cookie")).toBe("a=b; Secure; SameSite=None")
  })




  test("setCookie rebuilds the response when headers are immutable", async () => {
    const headers = {
      append() {
        throw new Error("immutable")
      },
      *[Symbol.iterator]() {
        yield ["x-test", "1"] as [string, string]
      },
    }
    const fake = {
      headers,
      body: "hello",
      status: 201,
      statusText: "Created",
    } as unknown as Response

    const out = setCookie(fake, "a", "b")
    expect(out).toBeInstanceOf(Response)
    expect(out.status).toBe(201)
    expect(out.statusText).toBe("Created")
    expect(out.headers.get("x-test")).toBe("1")
    expect(out.headers.get("set-cookie")).toBe("a=b")
    expect(await out.text()).toBe("hello")
  })
})

}

// ---- oracle wave gen2 ----
{

function makeCtx(cookieHeader?: string, state: any = {}) {
  const headers = new Headers()
  if (cookieHeader !== undefined) headers.set("cookie", cookieHeader)
  return {
    req: new Request("http://localhost/test", { headers }),
    params: {},
    state,
  } as any
}

const okNext = () => new Response("ok")

describe("cookie middleware adversarial parsing", () => {

  test("keeps an empty first duplicate value instead of a later non-empty value", async () => {
    const ctx = makeCtx("a=; a=2")
    await cookie()(ctx, okNext)
    expect(Object.hasOwn(ctx.state.cookies, "a")).toBe(true)
    expect(ctx.state.cookies.a).toBe("")
  })


  test("trims whitespace around names and values", async () => {
    const ctx = makeCtx("  a =  spaced value  ; b= 2 ")
    await cookie()(ctx, okNext)
    expect(ctx.state.cookies.a).toBe("spaced value")
    expect(ctx.state.cookies.b).toBe("2")
  })


  test("decodes percent-encoded values but not cookie names", async () => {
    const ctx = makeCtx("%5F%5FHost-sid=abc; sid=hello%20world; __Host-real=def")
    await cookie()(ctx, okNext)
    expect(ctx.state.cookies["%5F%5FHost-sid"]).toBe("abc")
    expect(Object.hasOwn(ctx.state.cookies, "__Host-sid")).toBe(false)
    expect(ctx.state.cookies.sid).toBe("hello world")
    expect(ctx.state.cookies["__Host-real"]).toBe("def")
  })

  test("preserves malformed percent-encoding and plus signs literally", async () => {
    const ctx = makeCtx("bad=%E0%A4%A; plus=a+b; ok=%E2%9C%93")
    await cookie()(ctx, okNext)
    expect(ctx.state.cookies.bad).toBe("%E0%A4%A")
    expect(ctx.state.cookies.plus).toBe("a+b")
    expect(ctx.state.cookies.ok).toBe("✓")
  })


  test("replaces stale pre-existing state.cookies with a freshly parsed map", async () => {
    const ctx = makeCtx("fresh=1", { cookies: { stale: "yes" } })
    await cookie()(ctx, okNext)
    expect(Object.hasOwn(ctx.state.cookies, "stale")).toBe(false)
    expect(ctx.state.cookies.fresh).toBe("1")
    expect(Object.getPrototypeOf(ctx.state.cookies)).toBeNull()
  })

  test("passes the same ctx to next and propagates its return value", async () => {
    const ctx = makeCtx("a=1")
    let received: any
    const downstream = new Response("downstream")
    const result = await cookie()(ctx, (c: any) => {
      received = c
      return downstream
    })
    expect(received).toBe(ctx)
    expect(result).toBe(downstream)
    expect(ctx.state.cookies.a).toBe("1")
  })


  test("propagates a rejected promise from next", async () => {
    const ctx = makeCtx("a=1")
    await expect(
      cookie()(ctx, () => Promise.reject(new Error("downstream"))),
    ).rejects.toThrow("downstream")
  })

})

describe("setCookie adversarial validation and formatting", () => {
  test("rejects malformed cookie names with TypeError", () => {
    const names = [
      "",
      "bad name",
      "bad;name",
      "bad=name",
      "bad,name",
      "bad/name",
      "bad\nname",
      "bad\u0000name",
      "é",
    ]
    for (const name of names) {
      expect(() => setCookie(new Response("ok"), name, "v")).toThrow(TypeError)
    }
  })



  test("accepts valid domain forms including leading dot, localhost, and IPv4", () => {
    for (const domain of [".example.com", "localhost", "127.0.0.1"]) {
      const res = new Response("ok")
      setCookie(res, "sid", "v", { domain })
      expect(res.headers.get("set-cookie")).toBe(`sid=v; Domain=${domain}`)
    }
  })

  test("rejects non-finite or unsafe maxAge values with TypeError", () => {
    const values = [
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      -(Number.MAX_SAFE_INTEGER + 1),
    ]
    for (const maxAge of values) {
      expect(() =>
        setCookie(new Response("ok"), "sid", "v", { maxAge }),
      ).toThrow(TypeError)
    }
  })

  test("floors maxAge and allows zero and safe negative values", () => {
    let res = new Response("ok")
    setCookie(res, "a", "v", { maxAge: 1.9 })
    expect(res.headers.get("set-cookie")).toBe("a=v; Max-Age=1")

    res = new Response("ok")
    setCookie(res, "b", "v", { maxAge: -1.2 })
    expect(res.headers.get("set-cookie")).toBe("b=v; Max-Age=-2")

    res = new Response("ok")
    setCookie(res, "c", "v", { maxAge: 0 })
    expect(res.headers.get("set-cookie")).toBe("c=v; Max-Age=0")
  })


  test("formats a valid expires Date as UTC", () => {
    const res = new Response("ok")
    setCookie(res, "sid", "v", {
      expires: new Date(Date.UTC(2030, 0, 2, 3, 4, 5)),
    })
    expect(res.headers.get("set-cookie")).toBe(
      "sid=v; Expires=Wed, 02 Jan 2030 03:04:05 GMT",
    )
  })


  test("capitalizes SameSite values correctly", () => {
    const strictRes = new Response("ok")
    setCookie(strictRes, "a", "v", { sameSite: "strict" })
    expect(strictRes.headers.get("set-cookie")).toBe("a=v; SameSite=Strict")

    const laxRes = new Response("ok")
    setCookie(laxRes, "b", "v", { sameSite: "lax" })
    expect(laxRes.headers.get("set-cookie")).toBe("b=v; SameSite=Lax")
  })

  test("enforces __Secure- prefix requires Secure", () => {
    expect(() =>
      setCookie(new Response("ok"), "__Secure-sid", "v"),
    ).toThrow(TypeError)

    const res = new Response("ok")
    setCookie(res, "__Secure-sid", "v", { secure: true })
    expect(res.headers.get("set-cookie")).toBe("__Secure-sid=v; Secure")
  })

  test("enforces all __Host- prefix requirements", () => {
    const invalidOptions = [
      { secure: true, path: "/", domain: "example.com" },
      { secure: true, path: "/app" },
      { secure: true },
      { path: "/" },
    ]
    for (const options of invalidOptions) {
      expect(() =>
        setCookie(new Response("ok"), "__Host-sid", "v", options),
      ).toThrow(TypeError)
    }

    const res = new Response("ok")
    setCookie(res, "__Host-sid", "v", { secure: true, path: "/" })
    expect(res.headers.get("set-cookie")).toBe(
      "__Host-sid=v; Path=/; Secure",
    )
  })

  test("treats cookie prefix checks as case-sensitive", () => {
    const lowerSecure = new Response("ok")
    setCookie(lowerSecure, "__secure-sid", "v")
    expect(lowerSecure.headers.get("set-cookie")).toBe("__secure-sid=v")

    const lowerHost = new Response("ok")
    setCookie(lowerHost, "__host-sid", "v")
    expect(lowerHost.headers.get("set-cookie")).toBe("__host-sid=v")
  })

  test("percent-encodes values so semicolons and CRLF cannot inject attributes", () => {
    const res = new Response("ok")
    setCookie(res, "sid", "x; Domain=evil\r\nX: y")
    expect(res.headers.get("set-cookie")).toBe(
      "sid=x%3B%20Domain%3Devil%0D%0AX%3A%20y",
    )
  })

  test("replaces lone surrogates with U+FFFD before encoding", () => {
    const res = new Response("ok")
    setCookie(res, "sid", "\uD800")
    expect(res.headers.get("set-cookie")).toBe("sid=%EF%BF%BD")
  })

  test("omits falsy optional attributes and empty paths", () => {
    const res = new Response("ok")
    setCookie(res, "sid", "xyz", {
      path: "",
      httpOnly: false,
      secure: false,
    })
    expect(res.headers.get("set-cookie")).toBe("sid=xyz")
  })

  test("appends to existing set-cookie while preserving status and other headers", () => {
    const res = new Response("body", {
      status: 201,
      statusText: "Created",
      headers: {
        "x-test": "yes",
        "set-cookie": "pre=1; Path=/",
      },
    })
    const returned = setCookie(res, "sid", "2")
    expect(returned).toBe(res)
    expect(res.status).toBe(201)
    expect(res.statusText).toBe("Created")
    expect(res.headers.get("x-test")).toBe("yes")
    expect(res.headers.getSetCookie()).toEqual([
      "pre=1; Path=/",
      "sid=2",
    ])
  })

  test("allows duplicate cookie names as separate set-cookie headers", () => {
    const res = new Response("ok")
    setCookie(res, "sid", "1")
    setCookie(res, "sid", "2")
    expect(res.headers.getSetCookie()).toEqual(["sid=1", "sid=2"])
  })

  test("emits all attributes in the specified order", () => {
    const res = new Response("ok")
    setCookie(res, "sid", "abc", {
      path: "/app",
      domain: "example.com",
      maxAge: 60,
      expires: new Date(Date.UTC(2030, 0, 2, 3, 4, 5)),
      httpOnly: true,
      secure: true,
      sameSite: "none",
    })
    expect(res.headers.get("set-cookie")).toBe(
      "sid=abc; Path=/app; Domain=example.com; Max-Age=60; Expires=Wed, 02 Jan 2030 03:04:05 GMT; HttpOnly; Secure; SameSite=None",
    )
  })

  test("allows prototype-ish cookie names because they are valid tokens", () => {
    for (const name of ["__proto__", "constructor", "toString"]) {
      const res = new Response("ok")
      setCookie(res, name, "v")
      expect(res.headers.get("set-cookie")).toBe(`${name}=v`)
    }
  })
})

}
