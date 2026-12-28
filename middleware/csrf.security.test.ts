import { describe, expect, test } from "bun:test"
import { createApp } from "../index.ts"
import { body } from "./body.ts"
import { csrf, csrfToken } from "./csrf.ts"
import { runMiddleware, send, testContext } from "../test/helpers.ts"

const SECRET = "csrf-security-test-secret-0123456789-abcdef"
const OTHER_SECRET = "csrf-security-other-secret-0123456789-abcdef"
const ENCODER = new TextEncoder()

function trackedBody(
  chunkCount: number,
  makeChunk: (index: number) => Uint8Array,
): {
  stream: ReadableStream<Uint8Array>
  stats: () => { pulls: number; canceled: boolean; enqueued: number; closed: boolean }
} {
  let pulls = 0
  let canceled = false
  let enqueued = 0
  let closed = false
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++
        if (pulls > chunkCount) {
          closed = true
          controller.close()
          return
        }
        const chunk = makeChunk(pulls - 1)
        enqueued += chunk.byteLength
        controller.enqueue(chunk)
        if (pulls === chunkCount) {
          closed = true
          controller.close()
        }
      },
      cancel() {
        canceled = true
      },
    },
    { highWaterMark: 0 },
  )
  return {
    stream,
    stats: () => ({ pulls, canceled, enqueued, closed }),
  }
}

describe("csrf security hardening", () => {
  test("rejects oversize content-length form bodies without reading them", async () => {
    const token = Bun.CSRF.generate(SECRET)
    const tracked = trackedBody(1024, () => ENCODER.encode("x".repeat(1024)))
    const req = new Request("http://test.local/submit", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(1024 * 1024),
        "x-csrf-token": token,
      },
      body: tracked.stream,
    })
    const { response } = await runMiddleware(
      csrf({
        mode: "token",
        secret: SECRET,
        tokenSource: "body",
        tokenBodyLimit: 256,
      }),
      { req, state: {} },
    )
    expect(response.status).toBe(403)
    expect(tracked.stats().pulls).toBe(0)
    expect(req.bodyUsed).toBe(false)
  })

  test("rejects chunked oversize form and multipart bodies after bounded reads and cancels", async () => {
    const token = Bun.CSRF.generate(SECRET)
    const cases = [
      {
        contentType: "application/x-www-form-urlencoded",
        first: `_csrf=${encodeURIComponent(token)}&pad=`,
      },
      {
        contentType: "multipart/form-data; boundary=boundary",
        first:
          `--boundary\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${token}\r\n` +
          '--boundary\r\nContent-Disposition: form-data; name="pad"\r\n\r\n',
      },
    ]
    for (const { contentType, first } of cases) {
      const tracked = trackedBody(4096, (index) =>
        index === 0 ? ENCODER.encode(first) : ENCODER.encode("x".repeat(256)),
      )
      const req = new Request("http://test.local/submit", {
        method: "POST",
        headers: { "content-type": contentType },
        body: tracked.stream,
      })
      const { response } = await runMiddleware(
        csrf({
          mode: "token",
          secret: SECRET,
          tokenSource: "body",
          tokenBodyLimit: 512,
        }),
        { req, state: {} },
      )
      expect(response.status).toBe(403)
      const stats = tracked.stats()
      expect(stats.canceled).toBe(true)
      expect(stats.closed).toBe(false)
      expect(stats.pulls).toBeLessThan(16)
      expect(stats.enqueued).toBeLessThan(2048)
    }
  })

  test("accepts in-limit chunked form tokens and preserves the downstream body", async () => {
    const token = Bun.CSRF.generate(SECRET)
    const payload = `_csrf=${encodeURIComponent(token)}&name=alice`
    const half = Math.floor(payload.length / 2)
    const chunks = [ENCODER.encode(payload.slice(0, half)), ENCODER.encode(payload.slice(half))]
    const tracked = trackedBody(chunks.length, (index) => chunks[index]!)
    const req = new Request("http://test.local/submit", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: tracked.stream,
    })
    const { response, ctx } = await runMiddleware(
      csrf({
        mode: "token",
        secret: SECRET,
        tokenSource: "body",
        tokenBodyLimit: 512,
      }),
      {
        req,
        state: {},
        terminal: async (current) => new Response(await current!.req.text()),
      },
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(payload)
    expect(ctx.req).not.toBe(req)
    expect(tracked.stats().canceled).toBe(false)
  })

  test("accepts header tokens without reading an oversize form body", async () => {
    const token = Bun.CSRF.generate(SECRET)
    const variants: Array<{ headers: Record<string, string> }> = [
      {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(1024 * 1024),
          "x-csrf-token": token,
        },
      },
      {
        headers: {
          "content-type": "multipart/form-data; boundary=boundary",
          "x-csrf-token": token,
        },
      },
    ]
    for (const variant of variants) {
      const tracked = trackedBody(1024, () => ENCODER.encode("x".repeat(1024)))
      const req = new Request("http://test.local/submit", {
        method: "POST",
        headers: variant.headers,
        body: tracked.stream,
      })
      const { response, ctx } = await runMiddleware(
        csrf({ mode: "token", secret: SECRET, tokenBodyLimit: 64 }),
        { req, state: {} },
      )
      expect(response.status).toBe(200)
      expect(tracked.stats().pulls).toBe(0)
      expect(ctx.req).toBe(req)
      expect(req.bodyUsed).toBe(false)
    }
  })

  test("reuses parsed body state without reading the raw request or applying the token body cap", async () => {
    const token = Bun.CSRF.generate(SECRET)
    const tracked = trackedBody(1024, () => ENCODER.encode("x".repeat(1024)))
    const req = new Request("http://test.local/submit", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: tracked.stream,
    })
    const { response, ctx } = await runMiddleware(
      csrf({
        mode: "token",
        secret: SECRET,
        tokenSource: "body",
        tokenBodyLimit: 1,
      }),
      { req, state: { body: { _csrf: token } } },
    )
    expect(response.status).toBe(200)
    expect(tracked.stats().pulls).toBe(0)
    expect(ctx.req).toBe(req)

    const app = createApp<any>()
      .use(body())
      .use(
        csrf({
          mode: "token",
          secret: SECRET,
          tokenSource: "body",
          tokenBodyLimit: 1,
        }),
      )
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", (ctx) => Response.json(ctx.state.body))
    const formToken = await (await send(app, "/form")).text()
    const res = await send(app, "/submit", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `_csrf=${encodeURIComponent(formToken)}&name=alice`,
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ _csrf: formToken, name: "alice" })
  })

  test("missing sessionId fails closed for verification and generation", async () => {
    const unbound = Bun.CSRF.generate(SECRET)
    const bound = Bun.CSRF.generate(SECRET, { sessionId: "session-a" })
    for (const missing of [undefined, null, ""] as const) {
      const middleware = csrf({
        mode: "token",
        secret: SECRET,
        sessionId: () => missing as any,
      })
      for (const token of [unbound, bound]) {
        const { response } = await runMiddleware(middleware, {
          req: new Request("http://test.local/submit", {
            method: "POST",
            headers: { "x-csrf-token": token },
          }),
          state: {},
        })
        expect(response.status).toBe(403)
      }
      expect(() =>
        csrfToken(testContext(), {
          secret: SECRET,
          sessionId: () => missing as any,
        }),
      ).toThrow(/sessionId/)
    }

    await expect(
      runMiddleware(
        csrf({
          mode: "token",
          secret: SECRET,
          sessionId: () => undefined,
        }),
        {
          req: new Request("http://test.local/form"),
          state: {},
          terminal: (ctx) => new Response(csrfToken(ctx!)),
        },
      ),
    ).rejects.toThrow(/sessionId/)

    const unconfigured = await runMiddleware(
      csrf({ mode: "token", secret: SECRET }),
      {
        req: new Request("http://test.local/submit", {
          method: "POST",
          headers: { "x-csrf-token": unbound },
        }),
        state: {},
      },
    )
    expect(unconfigured.response.status).toBe(200)
  })

  test("allowMissingSessionId explicitly restores unbound fallback", async () => {
    const app = createApp<any>()
      .use(
        csrf({
          mode: "token",
          secret: SECRET,
          sessionId: () => undefined,
          allowMissingSessionId: true,
        }),
      )
      .get("/form", (ctx) => new Response(csrfToken(ctx)))
      .post("/submit", () => new Response("ok"))
    const token = await (await send(app, "/form")).text()
    expect(Bun.CSRF.verify(token, { secret: SECRET })).toBe(true)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": token },
        })
      ).status,
    ).toBe(200)

    const explicit = csrfToken(testContext(), {
      secret: SECRET,
      sessionId: () => null as any,
      allowMissingSessionId: true,
    })
    expect(Bun.CSRF.verify(explicit, { secret: SECRET })).toBe(true)
  })

  test("verifies rotated secrets with dynamic session binding without leaking it", async () => {
    const token = Bun.CSRF.generate(OTHER_SECRET, { sessionId: "session-a" })
    const app = createApp<{ sid?: string }>()
      .use((ctx, next) => {
        const sid = ctx.req.headers.get("x-sid")
        if (sid !== null) ctx.state.sid = sid
        return next()
      })
      .use(
        csrf({
          mode: "token",
          secret: [SECRET, OTHER_SECRET],
          sessionId: (ctx) => ctx.state.sid,
        }),
      )
      .post("/submit", () => new Response("ok"))

    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-sid": "session-a", "x-csrf-token": token },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-sid": "session-b", "x-csrf-token": token },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await send(app, "/submit", {
          method: "POST",
          headers: { "x-csrf-token": token },
        })
      ).status,
    ).toBe(403)
  })

  test("validates tokenBodyLimit and allowMissingSessionId options", () => {
    for (const bad of [-1, 1.5, Infinity, NaN, "10", null]) {
      expect(() =>
        csrf({ mode: "token", secret: SECRET, tokenBodyLimit: bad as any }),
      ).toThrow(TypeError)
    }
    for (const bad of [1, "yes", null]) {
      expect(() =>
        csrf({ mode: "token", secret: SECRET, allowMissingSessionId: bad as any }),
      ).toThrow(TypeError)
      expect(() =>
        csrfToken(testContext(), { secret: SECRET, allowMissingSessionId: bad as any }),
      ).toThrow(TypeError)
    }
    expect(() => csrf({ mode: "token", secret: SECRET, tokenBodyLimit: 0 })).not.toThrow()
  })

  test("safe method check only accepts exact uppercase safe method tokens", async () => {
    const headers = new Headers({ origin: "https://evil.example" })
    for (const method of ["get", "head", "options", "Get"]) {
      const ctx: any = {
        req: { method, headers, url: "https://example.com/x" },
        state: {},
      }
      expect((await csrf()(ctx, async () => new Response("ok"))).status).toBe(403)
    }
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const ctx: any = {
        req: { method, headers, url: "https://example.com/x" },
        state: {},
      }
      expect((await csrf()(ctx, async () => new Response("ok"))).status).toBe(200)
    }
  })
})
