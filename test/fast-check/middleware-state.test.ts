import { describe, expect, test, beforeAll, afterAll } from "bun:test"
import fc from "fast-check"
import { createApp, type Middleware, type SessionStore } from "../../index.ts"
import { body } from "../../middleware/body.ts"
import { compress } from "../../middleware/compress.ts"
import { cookie, setCookie } from "../../middleware/cookie.ts"
import { cors } from "../../middleware/cors.ts"
import { helmet } from "../../middleware/helmet.ts"
import { memoryStore, rateLimit } from "../../middleware/rate-limit.ts"
import { memorySessionStore, session } from "../../middleware/session.ts"
import { FC, check } from "./support.ts"

const SECRET = "test-secret-with-plenty-of-entropy-0123456789"


// ---- 1. fastPathname vs new URL via scoped middleware ----
describe("fastPathname differential", () => {
  const trickyPaths = [
    "/api",
    "/api/",
    "/api/x",
    "/api/x/y",
    "/apix",
    "/api?q=1",
    "/api#frag",
    "/api/x?q=1#f",
    "/a/../api/ok",
    "/a/./api/ok",
    "/api/../other",
    "/api/%2e%2e/other",
    "/api/%2E./other",
    "/api/%2e/ok",
    "/api\\foo",
    "/api\\..\\other",
    "/api//x",
    "/",
    "",
    "/api%2Fx",
    "/api/%2F",
    "/api/x%20y",
    "/api/é",
  ]
  const urlArb = fc.oneof(
    fc.constantFrom(...trickyPaths).map((p) => `http://x${p}`),
    fc.constantFrom("http:", "https:").chain((scheme) =>
      fc.constantFrom("x", "api.example:8080", "user:pw@host").chain((host) =>
        fc.constantFrom(...trickyPaths).map((p) => `${scheme}//${host}${p}`),
      ),
    ),
    fc.webUrl(),
    fc.string({ maxLength: 40 }),
  )

  test("scope middleware decision matches new URL pathname", async () => {
    let hits = 0
    const app = createApp()
    app.use("/api", (_ctx, next) => {
      hits++
      return next()
    })
    app.get("/*", () => new Response("ok"))
    const handler = app.toBun().routes["/*"]!.GET! as any
    const server = { requestIP: () => undefined } as any
    await fc.assert(
      fc.asyncProperty(urlArb, async (url) => {
        let pathname: string
        try {
          pathname = new URL(url).pathname
        } catch {
          pathname = url
        }
        const expected = pathname === "/api" || pathname.startsWith("/api/")
        hits = 0
        const res = await handler({ url, method: "GET", headers: new Headers() }, server)
        check(res.status === 200, `status ${res.status} for ${url}`)
        check(
          (hits === 1) === expected,
          `scope mismatch for ${JSON.stringify(url)}: new URL pathname=${JSON.stringify(pathname)}, expected=${expected}, hits=${hits}`,
        )
      }),
      { ...FC, numRuns: 200 },
    )
  })
})

// ---- 2. CORS exact allowlist reference ----
describe("CORS allowlist reference", () => {
  const originArb = fc
    .tuple(
      fc.constantFrom("http", "https"),
      fc.stringMatching(/^[a-z0-9-]{1,12}\.[a-z]{2,6}$/),
      fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
    )
    .map(([scheme, host, port]) => `${scheme}://${host}${port ? `:${port}` : ""}`)

  test("ACAO/ACAC/Vary/preflight match exact allowlist policy", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(originArb, { minLength: 1, maxLength: 4 }),
        fc.option(originArb, { nil: undefined }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (allowlist, reqOrigin, credentials, preflight, injectHeader) => {
          const mw = cors({ origin: allowlist, credentials })
          const headers = new Headers()
          if (reqOrigin !== undefined) headers.set("origin", reqOrigin)
          if (preflight) headers.set("access-control-request-method", "POST")
          if (injectHeader) headers.set("access-control-allow-origin", "https://evil.example")
          const req = { method: preflight ? "OPTIONS" : "GET", headers }
          const ctx: any = { req, params: {}, state: {} }
          let nextCalls = 0
          const next = () => {
            nextCalls++
            return new Response("ok", { headers: injectHeader ? { "access-control-allow-origin": "https://evil.example" } : undefined })
          }
          const res = await mw(ctx, next as any)
          const allowed = reqOrigin !== undefined && allowlist.includes(reqOrigin)
          check(res.headers.get("access-control-allow-origin") === (allowed ? reqOrigin! : null), `ACAO for ${reqOrigin} in ${allowlist}`)
          check(res.headers.get("access-control-allow-credentials") === (credentials && allowed ? "true" : null), `ACAC`)
          check((res.headers.get("vary") ?? "").toLowerCase().includes("origin"), `Vary Origin`)
          const isPreflight = preflight && reqOrigin !== undefined
          if (isPreflight) {
            check(res.status === 204 && nextCalls === 0, `preflight handled`)
            check(res.headers.get("access-control-allow-methods") === (allowed ? "GET,HEAD,PUT,PATCH,POST,DELETE" : null), `allow methods`)
          } else {
            check(res.status === 200 && nextCalls === 1, `simple passes through`)
          }
          await res.text()
        },
      ),
      { ...FC, numRuns: 120 },
    )
  })
})

// ---- 3. cookie roundtrip / injection safety ----
describe("cookie fast-check", () => {
  const nameArb = fc.stringMatching(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/).filter((n) => n.length <= 40)
  const valueArb = fc.oneof(
    fc.string({ maxLength: 40 }),
    fc.array(fc.integer({ min: 0, max: 0xffff }), { maxLength: 20 }).map((cs) => String.fromCharCode(...cs)),
  )
  test("setCookie/parse roundtrip, single line, first-wins", async () => {
    await fc.assert(
      fc.asyncProperty(nameArb, valueArb, valueArb, async (name, value, decoy) => {
        const res = setCookie(new Response("ok"), name, value, { path: "/" })
        const header = res.headers.get("set-cookie")!
        check(!/[\r\n]/.test(header), `single-line Set-Cookie: ${JSON.stringify(header)}`)
        const pair = header.split(";")[0]!
        const cookieHeader = `${pair}; ${name}=${encodeURIComponent(decoy.toWellFormed())}`
        const ctx: any = { req: new Request("http://x/", { headers: { cookie: cookieHeader } }), params: {}, state: {} }
        await cookie()(ctx, () => new Response("ok"))
        const parsed = ctx.state.cookies
        check(Object.getPrototypeOf(parsed) === null, "null-prototype map")
        check(Object.hasOwn(parsed, name), `own property ${name}`)
        check(parsed[name] === value.toWellFormed(), `roundtrip ${JSON.stringify(value)} -> ${JSON.stringify(parsed[name])}`)
      }),
      { ...FC, numRuns: 150 },
    )
  })
})

// ---- 4. body urlencoded incl __proto__ ----
describe("body urlencoded fast-check", () => {
  const keyArb = fc.oneof(
    fc.constantFrom("__proto__", "constructor", "prototype", "toString", "hasOwnProperty", ""),
    fc.string({ maxLength: 10 }),
  )
  const pairArb = fc.tuple(keyArb, fc.string({ maxLength: 12 }))
  test("parsed body matches aggregation reference and never pollutes", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(pairArb, { minLength: 1, maxLength: 12 }), async (pairs) => {
        const raw = new URLSearchParams(pairs as [string, string][]).toString()
        const expected: Record<string, unknown> = {}
        for (const [k, v] of new URLSearchParams(raw)) {
          const existing = Object.hasOwn(expected, k) ? expected[k] : undefined
          if (existing === undefined) {
            if (k === "__proto__") {
              Object.defineProperty(expected, k, { value: v, enumerable: true, writable: true, configurable: true })
            } else expected[k] = v
          } else if (Array.isArray(existing)) existing.push(v)
          else expected[k] = [existing, v]
        }
        const ctx: any = {
          req: new Request("http://x/", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: raw,
          }),
          params: {},
          state: {},
        }
        const res = await body({ limit: 10_000 })(ctx, () => new Response("ok"))
        check(res.status === 200, `status ${res.status}`)
        const parsed = ctx.state.body
        check(Object.getPrototypeOf(parsed) === Object.prototype, "prototype unchanged")
        check(!("polluted" in Object.prototype), "Object.prototype not polluted")
        check(Bun.deepEquals(parsed, expected), `parsed mismatch for ${raw}: ${JSON.stringify(parsed)} vs ${JSON.stringify(expected)}`)
      }),
      { ...FC, numRuns: 120 },
    )
  })
})

// ---- 5. rate-limit memoryStore model ----
describe("rate-limit memoryStore model", () => {
  test("window counts, resets, cap eviction, snapshot isolation", async () => {
    let now = 100_000
    const realNow = Date.now
    Date.now = () => now
    try {
      await fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 5 }),
          fc.integer({ min: 10, max: 200 }),
          fc.array(
            fc.tuple(
              fc.constantFrom("a", "b", "c", "d", "e", "f", "g"),
              fc.integer({ min: 0, max: 250 }),
            ),
            { minLength: 5, maxLength: 40 },
          ),
          (maxEntries, windowMs, ops) => {
            now = 100_000
            const store = memoryStore({ maxEntries })
            const model = new Map<string, { count: number; resetAt: number }>()
            let calls = 0
            const sweep = (t: number) => {
              for (const [k, b] of model) if (b.resetAt <= t) model.delete(k)
            }
            for (const [key, advance] of ops) {
              now += advance
              if (++calls >= 1024) { calls = 0; sweep(now) }
              let b = model.get(key)
              if (!b || b.resetAt <= now) {
                if (!b && model.size >= maxEntries) {
                  sweep(now)
                  if (model.size >= maxEntries) {
                    const evictCount = Math.max(1, Math.floor(maxEntries / 10))
                    const oldest = [...model.entries()]
                      .sort((x, y) => x[1].resetAt - y[1].resetAt)
                      .slice(0, evictCount)
                    for (const [oldKey] of oldest) model.delete(oldKey)
                  }
                }
                b = { count: 0, resetAt: now + windowMs }
                model.set(key, b)
              }
              b.count++
              const out = store.incr(key, windowMs)
              const expected = { count: b.count, resetAt: b.resetAt }
              check(Bun.deepEquals(out, expected), `incr(${key}) expected ${JSON.stringify(expected)} got ${JSON.stringify(out)}`)
              ;(out as any).count = 999
            }
          },
        ),
        { ...FC, numRuns: 100 },
      )
    } finally {
      Date.now = realNow
    }
  })
})

// ---- 6. compress gzip/identity invariants ----
describe("compress fast-check", () => {
  test("arbitrary bodies/chunks around threshold and maxSize", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ maxLength: 300 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 200 }),
        fc.integer({ min: 1, max: 64 }),
        fc.boolean(),
        async (bytes, threshold, extraMax, chunkSize, knownLength) => {
          const maxSize = threshold + extraMax
          const chunks: Uint8Array[] = []
          for (let i = 0; i < bytes.length; i += chunkSize) chunks.push(bytes.slice(i, i + chunkSize))
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              for (const ch of chunks) c.enqueue(ch)
              c.close()
            },
          })
          const headers: Record<string, string> = { "content-type": "text/plain" }
          if (knownLength) headers["content-length"] = String(bytes.length)
          const res = new Response(stream, { status: 201, headers })
          const mw = compress({ threshold, maxSize })
          const ctx: any = { req: new Request("http://x/", { headers: { "accept-encoding": "gzip" } }), params: {}, state: {} }
          const out = await mw(ctx, () => res)
          check(out.status === 201, "status preserved")
          const outBytes = new Uint8Array(await out.arrayBuffer())
          if (bytes.length <= maxSize && bytes.length >= threshold && !(knownLength && bytes.length > maxSize)) {
            check(out.headers.get("content-encoding") === "gzip", `expected gzip len=${bytes.length} threshold=${threshold} max=${maxSize}`)
            const decoded = Bun.gunzipSync(outBytes)
            check(Bun.deepEquals(new Uint8Array(decoded), bytes), "gunzip roundtrip")
            check(out.headers.get("content-length") === null, "gzip drops content-length")
          } else {
            check(out.headers.get("content-encoding") === null, `expected identity len=${bytes.length} threshold=${threshold} max=${maxSize}`)
            check(Bun.deepEquals(outBytes, bytes), "identity body preserved")
          }
        },
      ),
      { ...FC, numRuns: 60 },
    )
  })
})

// ---- 7. session dirty detection / deepEqual ----
describe("session dirty detection fast-check", () => {
  test("no-op/equal-clone does not save; mutation saves; nested values preserved", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), fc.jsonValue(), { maxKeys: 6 }),
        fc.string({ maxLength: 20 }),
        async (initial, token) => {
          let sets = 0
          const getSets = () => sets
          const inner = memorySessionStore()
          const store: SessionStore = {
            get: (id) => inner.get(id),
            set: (id, rec) => { sets++; return inner.set(id, rec) },
            destroy: (id) => inner.destroy(id),
          }
          const mw = session({ secret: SECRET, store, cookie: { secure: false } })
          const run = async (cookie: string | undefined, fn: (s: any) => void) => {
            const headers: Record<string, string> = cookie ? { cookie } : {}
            const ctx: any = { req: new Request("http://x/", { headers }), params: {}, state: {} }
            const res = await mw(ctx, async () => {
              fn(ctx.state.session)
              return new Response("ok")
            })
            return { res, session: ctx.state.session }
          }
          const first = await run(undefined, (s) => {
            s.data = structuredClone(initial)
            s.data["__token__"] = token
          })
          check(getSets() === 1, "initial save")
          const cookie = first.res.headers.getSetCookie()[0]!.split(";")[0]!
          const noop = await run(cookie, (s) => { s.data = structuredClone(s.data) })
          check(getSets() === 1, "equal clone must not save")
          check(noop.res.headers.getSetCookie().length === 0, "no cookie on clean request")
          const nextToken = token + "!"
          const mutated = await run(cookie, (s) => { s.data["__token__"] = nextToken })
          check(getSets() === 2, "mutation saves")
          const reloaded = await run(cookie, () => {})
          check(reloaded.session.data["__token__"] === nextToken, "mutation persisted")
          for (const [k, v] of Object.entries(initial)) {
            check(Bun.deepEquals(reloaded.session.data[k], v), `value preserved for ${k}`)
          }
        },
      ),
      { ...FC, numRuns: 50 },
    )
  })
})

// ---- 8. static response / middleware header immutability ----
describe("response header immutability fast-check", () => {
  test("static Response is cloned; middleware headers do not leak or mutate original", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ maxLength: 60 }),
        fc.constantFrom(200, 201, 404, 500),
        fc.constantFrom("https://app.example", "https://evil.example", undefined),
        fc.boolean(),
        async (text, status, origin, acceptGzip) => {
          const originalHeaders = { "content-type": "text/plain", "x-app": "keep", etag: '"abc"' }
          const shared = new Response(text, { status, headers: originalHeaders })
          const app = createApp()
          app.use(helmet())
          app.use(cors({ origin: ["https://app.example"], credentials: true }))
          app.use(rateLimit({ limit: 100, windowMs: 60_000, store: memoryStore() }))
          app.use(compress({ threshold: 0 }))
          app.get("/static", shared)
          const headers: Record<string, string> = {}
          if (origin !== undefined) headers.origin = origin
          if (acceptGzip) headers["accept-encoding"] = "gzip"
          const res = await app.request("/static", { headers })
          check(res.headers.get("x-app") === "keep", "custom header preserved")
          check(shared.headers.get("x-app") === "keep", "original header untouched")
          check(shared.headers.get("content-security-policy") === null, "original not mutated by helmet")
          check(shared.headers.get("access-control-allow-origin") === null, "original not mutated by cors")
          check(shared.headers.get("x-ratelimit-limit") === null, "original not mutated by rate-limit")
          check(shared.headers.get("vary") === null, "original not mutated by compress")
          const allowed = origin === "https://app.example"
          check(res.headers.get("access-control-allow-origin") === (allowed ? origin! : null), "cors decision")
          check(res.headers.get("x-content-type-options") === "nosniff", "helmet applied")
          check(res.headers.get("x-ratelimit-limit") === "100", "rate-limit applied")
          const raw = new Uint8Array(await res.arrayBuffer())
          if (acceptGzip && text.length >= 0) {
            check(res.headers.get("content-encoding") === "gzip", "gzip when accepted")
            check(new TextDecoder().decode(Bun.gunzipSync(raw)) === text, "gzip roundtrip")
          } else {
            check(res.headers.get("content-encoding") === null, "identity when not accepted")
            check(new TextDecoder().decode(raw) === text, "identity body")
          }
          // original body remains readable after request
          check((await shared.text()) === text, "original body untouched")
        },
      ),
      { ...FC, numRuns: 40 },
    )
  })
})
