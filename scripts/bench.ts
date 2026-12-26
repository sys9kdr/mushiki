/**
 * In-process dispatch benchmarks (no dependencies).
 *
 * Scenarios intentionally dispatch through the compiled route table returned
 * by app.toBun() directly (not app.request()), without a socket, so the
 * numbers isolate route-handler + middleware overhead from loopback
 * networking and from app.request()'s in-process matcher. The harness does
 * the pattern matching Bun.serve() would normally do (exact, :param, trailing
 * *) and attaches req.params the same way. Cross-framework comparisons with
 * direct-vs-routed separation live in bench/compare.ts.
 * Each iteration builds a fresh Request and consumes the response
 * body, so Request construction is included in every measurement.
 *
 * The 20 scenarios were seeded from generated proposals and adapted
 * to the real API (authenticate() instead of auth(), session secret
 * is required, csrf() takes allowedOrigins, scope is "/api" not
 * "/api/*", setCookie() takes a Response, ...). Several scenarios
 * double as safety probes: they assert the expected status (401 on
 * auto-HEAD, 403 on Origin: null, 500 on double-next/undefined
 * return) on every iteration, so a fast-but-wrong path fails loudly
 * instead of benchmarking well.
 *
 * Usage:
 *   bun scripts/bench.ts [--list] [--only <id>[,<id>...]] [--scale <n>]
 *                        [--baseline <path>] [--update-baseline]
 *                        [--threshold <percent>] [--no-fail] [--json <path>]
 *
 * When a baseline exists (default bench/baseline.json), each scenario
 * is compared against it; a regression beyond --threshold percent
 * (default $BENCH_THRESHOLD or 40) exits 1 unless --no-fail is given.
 * Absolute numbers are machine-specific: regenerate the baseline on
 * the machine class you compare against with --update-baseline.
 */
import {
  authenticate,
  body,
  cache,
  clientIp,
  compress,
  cors,
  createApp,
  csrf,
  derive,
  etag,
  helmet,
  ipRestriction,
  memorySessionStore,
  memoryStore,
  rateLimit,
  serverTiming,
  session,
  setCookie,
  setMetric,
  validate,
  validateResponse,
  withHeaders,
  type RouteHandler,
  type ServeConfig,
  type StandardSchemaV1,
} from "../index.ts"

const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")
const BASE = "http://bench.local"

// --- in-process dispatch over toBun() -------------------------------------

type Dispatch = (req: Request) => Response | Promise<Response>

const BENCH_SERVER = { requestIP: () => undefined } as unknown as Bun.Server<any>

type SegmentKind = 0 | 1 | 2 // exact, param, wildcard

function decodeParam(segment: string): string {
  if (!segment.includes("%")) return segment
  try {
    return decodeURIComponent(segment)
  } catch {
    const bytes: number[] = []
    const encoder = new TextEncoder()
    for (let i = 0; i < segment.length; ) {
      const char = segment.charCodeAt(i)
      if (char === 0x25) {
        const hex = segment.slice(i + 1, i + 3)
        if (hex.length === 2 && /^[0-9a-fA-F]{2}$/.test(hex)) {
          bytes.push(parseInt(hex, 16))
          i += 3
          continue
        }
        bytes.push(0x25)
        i += 1
        continue
      }
      const codePoint = segment.codePointAt(i)!
      const literal = String.fromCodePoint(codePoint)
      for (const byte of encoder.encode(literal)) bytes.push(byte)
      i += literal.length
    }
    return new TextDecoder().decode(new Uint8Array(bytes))
  }
}

function matchSegments(
  patternSegments: string[],
  pathSegments: string[],
): { params: Record<string, string>; kinds: SegmentKind[] } | undefined {
  const params: Record<string, string> = {}
  const kinds: SegmentKind[] = []
  for (let i = 0; i < patternSegments.length; i++) {
    const segment = patternSegments[i]!
    if (segment === "*" && i === patternSegments.length - 1) {
      if (pathSegments.length <= i) return undefined
      kinds.push(2)
      return { params, kinds }
    }
    const actual = pathSegments[i]
    if (actual === undefined) return undefined
    if (segment.startsWith(":")) {
      if (actual === "") return undefined
      const name = segment.slice(1)
      if (name !== "") params[name] = decodeParam(actual)
      kinds.push(1)
    } else {
      if (segment !== actual) return undefined
      kinds.push(0)
    }
  }
  if (pathSegments.length !== patternSegments.length) return undefined
  return { params, kinds }
}

function compareKinds(a: SegmentKind[], b: SegmentKind[]): number {
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!
  }
  return a.length - b.length
}

function fastPathname(url: string): string {
  const scheme = url.indexOf("://")
  if (scheme !== -1) {
    const start = url.indexOf("/", scheme + 3)
    if (start === -1) return "/"
    let end = url.length
    const q = url.indexOf("?", start)
    if (q !== -1) end = q
    const h = url.indexOf("#", start)
    if (h !== -1 && h < end) end = h
    const path = url.slice(start, end)
    if (
      !path.includes("/.") &&
      !path.includes("\\") &&
      !path.includes("%2e") &&
      !path.includes("%2E")
    ) {
      return path
    }
  }
  try {
    return new URL(url).pathname
  } catch {
    return url
  }
}

function dispatchFor(
  app: { toBun(): ServeConfig },
  server: Bun.Server<any> = BENCH_SERVER,
): Dispatch {
  const { routes, fetch: fallback } = app.toBun()
  const compiled = Object.entries(routes).map(([pattern, handlers]) => ({
    pattern,
    handlers,
    segments: pattern.split("/"),
  }))
  return (req) => {
    const pathSegments = fastPathname(req.url).split("/")
    let bestHandler: RouteHandler | Response | Bun.BunFile | Bun.HTMLBundle | undefined
    let bestParams: Record<string, string> | undefined
    let bestKinds: SegmentKind[] | undefined
    for (const route of compiled) {
      const handler = route.handlers[req.method as keyof typeof route.handlers]
      if (!handler) continue
      const matched = matchSegments(route.segments, pathSegments)
      if (!matched) continue
      // Later registration wins on an identical shape, matching Bun.
      if (!bestKinds || compareKinds(matched.kinds, bestKinds) <= 0) {
        bestHandler = handler
        bestParams = matched.params
        bestKinds = matched.kinds
      }
    }
    ;(req as Request & { params: Record<string, string> }).params = bestParams ?? {}
    if (bestHandler !== undefined) {
      if (typeof bestHandler === "function") return bestHandler(req, server)
      if (bestHandler instanceof Response) return bestHandler.clone() as Response
      return new Response(bestHandler as Bun.BunFile)
    }
    return fallback(req, server)
  }
}

const req = (path: string, init?: RequestInit) => new Request(BASE + path, init)

// --- scenarios --------------------------------------------------------------

type Scenario = {
  id: string
  name: string
  expectStatus: number
  setup: () => Promise<{
    dispatch: Dispatch
    makeRequest: () => Request
    /** Extra one-off correctness assertions, run before timing. */
    verify?: (dispatch: Dispatch) => Promise<void>
  }>
}

const passthrough = () => (_ctx: unknown, next: () => Promise<Response>) => next()

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`bench verify failed: ${message}`)
}

const SCENARIOS: Scenario[] = [
  {
    id: "dispatch-bare-route",
    name: "Bare route dispatch overhead",
    expectStatus: 200,
    setup: async () => {
      const app = createApp().get("/bare", () => new Response("ok"))
      return { dispatch: dispatchFor(app), makeRequest: () => req("/bare") }
    },
  },
  {
    id: "dispatch-param-route",
    name: "Param route dispatch overhead",
    expectStatus: 200,
    setup: async () => {
      const app = createApp().get("/users/:id", (ctx) => new Response(ctx.params.id))
      return { dispatch: dispatchFor(app), makeRequest: () => req("/users/123") }
    },
  },
  {
    id: "dispatch-wildcard-route",
    name: "Wildcard route dispatch overhead",
    expectStatus: 200,
    setup: async () => {
      const app = createApp().get("/files/*", () => new Response("wild"))
      return { dispatch: dispatchFor(app), makeRequest: () => req("/files/a/b/c.txt") }
    },
  },
  ...[1, 5, 20].map(
    (count): Scenario => ({
      id: `dispatch-${count}-middleware`,
      name: `${count} global middleware dispatch overhead`,
      expectStatus: 200,
      setup: async () => {
        const app = createApp()
        for (let i = 0; i < count; i++) app.use(passthrough() as never)
        app.get("/mw", () => new Response("ok"))
        return { dispatch: dispatchFor(app), makeRequest: () => req("/mw") }
      },
    }),
  ),
  {
    id: "dispatch-scoped-mw-hit",
    name: "Scoped middleware hit dispatch overhead",
    expectStatus: 200,
    setup: async () => {
      const app = createApp()
        .use("/api", passthrough() as never)
        .get("/api/ping", () => new Response("ok"))
      return { dispatch: dispatchFor(app), makeRequest: () => req("/api/ping") }
    },
  },
  {
    id: "dispatch-scoped-mw-miss",
    name: "Scoped middleware miss dispatch overhead",
    expectStatus: 200,
    setup: async () => {
      // The scoped entry is pruned from this route's chain at toBun()
      // time (pattern cannot match the scope), so this measures the
      // pruned path, not a per-request scope check.
      const app = createApp()
        .use("/api", passthrough() as never)
        .get("/public/ping", () => new Response("ok"))
      return { dispatch: dispatchFor(app), makeRequest: () => req("/public/ping") }
    },
  },
  {
    id: "dispatch-fallback-404",
    name: "Fallback 404 dispatch overhead",
    expectStatus: 404,
    setup: async () => {
      const app = createApp()
        .use(passthrough() as never)
        .use("/api", passthrough() as never)
        .get("/known", () => new Response("ok"))
      return { dispatch: dispatchFor(app), makeRequest: () => req("/missing/path") }
    },
  },
  {
    id: "dispatch-method-not-allowed-405",
    name: "Fallback 405 dispatch overhead",
    expectStatus: 405,
    setup: async () => {
      const app = createApp()
        .use(passthrough() as never)
        .use("/api", passthrough() as never)
        .get("/known", () => new Response("ok"))
      const makeRequest = () => req("/known", { method: "POST" })
      return {
        dispatch: dispatchFor(app),
        makeRequest,
        verify: async (dispatch) => {
          const res = await dispatch(makeRequest())
          assert(
            res.headers.get("allow") === "GET, HEAD, OPTIONS",
            "405 Allow lists effective methods",
          )
        },
      }
    },
  },
  {
    id: "middleware-helmet",
    name: "Helmet middleware dispatch overhead",
    expectStatus: 200,
    setup: async () => {
      const app = createApp().use(helmet()).get("/helmet", () => new Response("ok"))
      return {
        dispatch: dispatchFor(app),
        makeRequest: () => req("/helmet"),
        verify: async (dispatch) => {
          const res = await dispatch(req("/helmet"))
          assert(res.headers.get("content-security-policy"), "helmet sets a CSP")
          assert(!res.headers.has("x-powered-by"), "helmet removes X-Powered-By")
        },
      }
    },
  },
  {
    id: "finalize-response-headers",
    name: "Response finalize + withHeaders dispatch overhead",
    expectStatus: 200,
    setup: async () => {
      const app = createApp()
        .finalize((_ctx, res) => withHeaders(res, { "x-finalized": "1" }))
        .get("/finalized", () => new Response("ok"))
      return {
        dispatch: dispatchFor(app),
        makeRequest: () => req("/finalized"),
        verify: async (dispatch) => {
          const res = await dispatch(req("/finalized"))
          assert(res.headers.get("x-finalized") === "1", "finalize header is present")
        },
      }
    },
  },
  {
    id: "middleware-cors-preflight",
    name: "CORS preflight dispatch overhead",
    expectStatus: 204,
    setup: async () => {
      const app = createApp()
        .use(cors({ origin: "https://example.test", credentials: true }))
        .get("/cors", () => new Response("ok"))
      const makeRequest = () =>
        req("/cors", {
          method: "OPTIONS",
          headers: {
            origin: "https://example.test",
            "access-control-request-method": "GET",
          },
        })
      return {
        dispatch: dispatchFor(app),
        makeRequest,
        verify: async (dispatch) => {
          const res = await dispatch(makeRequest())
          assert(
            res.headers.get("access-control-allow-origin") === "https://example.test",
            "credentialed preflight reflects the allowlisted origin, never *",
          )
        },
      }
    },
  },
  {
    id: "middleware-ip-restriction-allow",
    name: "IP restriction allowlist fast path",
    expectStatus: 200,
    setup: async () => {
      const ipServer = {
        requestIP: () => ({ address: "10.1.2.3" }),
      } as unknown as Bun.Server<any>
      const app = createApp()
        .use(ipRestriction({ allowList: ["10.0.0.0/8", "2001:db8::/32"] }))
        .get("/ip", () => new Response("ok"))
      return {
        dispatch: dispatchFor(app, ipServer),
        makeRequest: () => req("/ip"),
        verify: async (dispatch) => {
          const res = await dispatch(req("/ip"))
          assert(res.status === 200, "allowlisted IP reaches the handler")
        },
      }
    },
  },
  {
    id: "middleware-body-json-parse",
    name: "JSON body parsing overhead",
    expectStatus: 200,
    setup: async () => {
      const app = createApp()
        .use(body())
        .post("/json", (ctx) => new Response(String((ctx.state as { body?: { a: number } }).body?.a)))
      return {
        dispatch: dispatchFor(app),
        makeRequest: () =>
          req("/json", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: '{"a":1}',
          }),
      }
    },
  },
  {
    id: "middleware-server-timing-disabled",
    name: "Server-Timing disabled dispatch overhead",
    expectStatus: 200,
    setup: async () => {
      const app = createApp()
        .use(serverTiming({ enabled: false }))
        .get("/timing", () => new Response("ok"))
      return {
        dispatch: dispatchFor(app),
        makeRequest: () => req("/timing"),
        verify: async (dispatch) => {
          const res = await dispatch(req("/timing"))
          assert(!res.headers.has("server-timing"), "disabled serverTiming adds no header")
        },
      }
    },
  },
  {
    id: "middleware-server-timing-enabled",
    name: "Server-Timing enabled dispatch overhead",
    expectStatus: 200,
    setup: async () => {
      const app = createApp()
        .use(serverTiming())
        .get("/timing", (ctx) => {
          setMetric(ctx, "work", 1.25, "work")
          return new Response("ok")
        })
      return {
        dispatch: dispatchFor(app),
        makeRequest: () => req("/timing"),
        verify: async (dispatch) => {
          const res = await dispatch(req("/timing"))
          const header = res.headers.get("server-timing") ?? ""
          assert(header.includes("work;dur=1.25;desc=\"work\""), "custom metric is emitted")
          assert(/total;dur=/.test(header), "total metric is emitted")
        },
      }
    },
  },
  {
    id: "middleware-session-verify",
    name: "Session verification overhead",
    expectStatus: 200,
    setup: async () => {
      // Bench-only secret (>= 32 bytes as required); never a real one.
      const app = createApp()
        .use(session({ store: memorySessionStore(), secret: "bench-only-secret-0123456789abcdef" }))
        .get("/login", (ctx) => {
          ctx.state.session!.data = { user: "bench" }
          return new Response("ok")
        })
        .get("/me", (ctx) => new Response(String(ctx.state.session?.data.user ?? "anon")))
      const dispatch = dispatchFor(app)
      const login = await dispatch(req("/login"))
      const setCookieHeader = login.headers.get("set-cookie") ?? ""
      const cookie = setCookieHeader.split(";")[0] ?? ""
      assert(cookie.startsWith("sid="), "login issues a session cookie")
      return {
        dispatch,
        makeRequest: () => req("/me", { headers: { cookie } }),
        verify: async (d) => {
          const res = await d(req("/me", { headers: { cookie } }))
          assert((await res.text()) === "bench", "session cookie verifies and loads data")
        },
      }
    },
  },
  {
    id: "auto-head-auth",
    name: "Auto HEAD mirrors GET auth chain",
    expectStatus: 401,
    setup: async () => {
      const app = createApp()
        .use("/admin", authenticate(async () => null))
        .get("/admin/data", () => new Response("secret"))
      return {
        dispatch: dispatchFor(app),
        makeRequest: () => req("/admin/data", { method: "HEAD" }),
      }
    },
  },
  {
    id: "next-double-call",
    name: "Middleware next() double call safety",
    expectStatus: 500,
    setup: async () => {
      let handlerCalls = 0
      const app = createApp()
        .onError(() => new Response("error", { status: 500 }))
        .use(async (_ctx, next) => {
          await next()
          return next()
        })
        .get("/double", () => {
          handlerCalls++
          return new Response("ok")
        })
      return {
        dispatch: dispatchFor(app),
        makeRequest: () => req("/double"),
        verify: async (dispatch) => {
          handlerCalls = 0
          await dispatch(req("/double"))
          assert(handlerCalls === 1, "double next() runs the handler exactly once")
        },
      }
    },
  },
  {
    id: "undefined-return",
    name: "Undefined handler return handling",
    expectStatus: 500,
    setup: async () => {
      const app = createApp()
        .onError(() => new Response("error", { status: 500 }))
        .get("/undef", () => undefined as unknown as Response)
      return { dispatch: dispatchFor(app), makeRequest: () => req("/undef") }
    },
  },
  {
    id: "compress-stream-and-body",
    name: "Compress body and SSE streaming",
    expectStatus: 200,
    setup: async () => {
      const payload = "x".repeat(4096)
      const app = createApp()
        .use(compress())
        .get("/big", () => new Response(payload, { headers: { "content-type": "text/plain" } }))
        .get(
          "/sse",
          () =>
            new Response("data: x\n\n", {
              headers: { "content-type": "text/event-stream" },
            }),
        )
      const makeRequest = () => req("/big", { headers: { "accept-encoding": "gzip" } })
      return {
        dispatch: dispatchFor(app),
        makeRequest,
        verify: async (dispatch) => {
          const res = await dispatch(makeRequest())
          assert(res.headers.get("content-encoding") === "gzip", "large text body is gzipped")
          const sse = await dispatch(req("/sse", { headers: { "accept-encoding": "gzip" } }))
          assert(!sse.headers.has("content-encoding"), "SSE passes through uncompressed")
          await sse.text()
        },
      }
    },
  },
  {
    id: "middleware-etag",
    name: "ETag middleware (200 response + 304 hit)",
    expectStatus: 200,
    setup: async () => {
      const app = createApp().use(etag()).get("/etag", () => new Response("etag-payload"))
      const makeRequest = () => req("/etag")
      return {
        dispatch: dispatchFor(app),
        makeRequest,
        verify: async (dispatch) => {
          const first = await dispatch(makeRequest())
          const tag = first.headers.get("etag")
          assert(tag, "etag is generated")
          await first.text()
          const hit = await dispatch(req("/etag", { headers: { "if-none-match": tag! } }))
          assert(hit.status === 304, "matching If-None-Match returns 304")
          assert((await hit.text()) === "", "304 has no body")
        },
      }
    },
  },
  {
    id: "middleware-cache-hit",
    name: "Response cache hit dispatch overhead",
    expectStatus: 200,
    setup: async () => {
      let handlerCalls = 0
      const app = createApp()
        .use(cache({ ttlMs: 60_000 }))
        .get("/cached", () => {
          handlerCalls++
          return new Response("cached-payload", {
            headers: { "content-type": "text/plain" },
          })
        })
      const dispatch = dispatchFor(app)
      const warm = await dispatch(req("/cached"))
      await warm.text()
      assert(handlerCalls === 1, "cache warmup invoked the handler once")
      return {
        dispatch,
        makeRequest: () => req("/cached"),
        verify: async (d) => {
          const before = handlerCalls
          const hit = await d(req("/cached"))
          assert((await hit.text()) === "cached-payload", "cache hit returns stored body")
          assert(handlerCalls === before, "cache hit does not invoke the handler")
        },
      }
    },
  },
  {
    id: "middleware-cache-miss-store",
    name: "Response cache miss + store dispatch overhead",
    expectStatus: 200,
    setup: async () => {
      let n = 0
      const app = createApp()
        .use(cache({ ttlMs: 60_000, maxEntries: 128 }))
        .get("/cached-miss", () => new Response("miss-payload"))
      return {
        dispatch: dispatchFor(app),
        makeRequest: () => req(`/cached-miss?i=${n++}`),
      }
    },
  },
  {
    id: "cookie-host-injection",
    name: "Cookie __Host- and attribute injection safety",
    expectStatus: 400,
    setup: async () => {
      const app = createApp().get("/set", () => {
        try {
          return setCookie(new Response("ok"), "__Host-sid", "v", {
            path: "/; Domain=evil.test",
            secure: true,
          })
        } catch {
          return new Response("rejected", { status: 400 })
        }
      })
      return { dispatch: dispatchFor(app), makeRequest: () => req("/set") }
    },
  },
  {
    id: "rate-limit-xff-store",
    name: "Rate limit XFF spoof and store bounds",
    expectStatus: 200,
    setup: async () => {
      let n = 0
      const app = createApp()
        .use(clientIp())
        .use(rateLimit({ windowMs: 60_000, limit: 1_000_000, store: memoryStore() }))
        .get("/rl", () => new Response("ok"))
      return {
        dispatch: dispatchFor(app),
        // Rotating spoofed XFF must not rotate buckets; with no socket
        // IP in-process every request shares the "unknown" bucket.
        makeRequest: () => req("/rl", { headers: { "x-forwarded-for": `203.0.113.${n++ % 250}` } }),
        verify: async () => {
          const limited = createApp()
            .use(rateLimit({ windowMs: 60_000, limit: 2, store: memoryStore() }))
            .get("/rl", () => new Response("ok"))
          const dispatch = dispatchFor(limited)
          const statuses: number[] = []
          for (let i = 0; i < 3; i++) {
            const res = await dispatch(req("/rl", { headers: { "x-forwarded-for": `198.51.100.${i}` } }))
            statuses.push(res.status)
            await res.text()
          }
          assert(
            statuses.join(",") === "200,200,429",
            `rotating XFF shares one bucket (got ${statuses.join(",")})`,
          )
        },
      }
    },
  },
  {
    id: "csrf-origin-null",
    name: "CSRF Origin null rejection",
    expectStatus: 403,
    setup: async () => {
      const app = createApp()
        .use(csrf())
        .post("/mutate", () => new Response("ok"))
      return {
        dispatch: dispatchFor(app),
        makeRequest: () => req("/mutate", { method: "POST", headers: { origin: "null" } }),
      }
    },
  },
  {
    id: "csrf-token-header",
    name: "CSRF token header verification",
    expectStatus: 200,
    setup: async () => {
      // Bench-only secret (never a real one); one token is reused across the
      // batch so the measurement isolates middleware verification overhead.
      const secret = "bench-csrf-secret-0123456789-abcdef"
      const token = Bun.CSRF.generate(secret)
      const app = createApp()
        .use(csrf({ mode: "token", secret }))
        .post("/mutate", () => new Response("ok"))
      return {
        dispatch: dispatchFor(app),
        makeRequest: () =>
          req("/mutate", { method: "POST", headers: { "x-csrf-token": token } }),
      }
    },
  },
  {
    id: "middleware-validate-query",
    name: "Query validation middleware overhead",
    expectStatus: 200,
    setup: async () => {
      const schema: StandardSchemaV1<unknown, { q: string }> = {
        "~standard": {
          version: 1,
          vendor: "bench",
          validate: (value) => {
            const record = value as { q?: unknown } | null
            if (record !== null && typeof record === "object" && typeof record.q === "string") {
              return { value: { q: record.q } }
            }
            return { issues: [{ message: "Invalid q", path: ["q"] }] }
          },
        },
      }
      const app = createApp<{ query?: { q: string } }>()
        .use(validate(schema, { source: "query", stateKey: "query" }))
        .get("/search", ({ state }) => new Response(state.query?.q ?? ""))
      return {
        dispatch: dispatchFor(app),
        makeRequest: () => req("/search?q=bench"),
        verify: async (dispatch) => {
          const res = await dispatch(req("/search?q=bench"))
          assert((await res.text()) === "bench", "validated query reaches handler")
        },
      }
    },
  },
  {
    id: "middleware-derive-state",
    name: "Derive state middleware overhead",
    expectStatus: 200,
    setup: async () => {
      const app = createApp<{ user?: string }>()
        .use(derive(({ req }) => ({ user: req.headers.get("x-user") ?? "anonymous" })))
        .get("/me", ({ state }) => new Response(state.user ?? ""))
      return {
        dispatch: dispatchFor(app),
        makeRequest: () => req("/me", { headers: { "x-user": "bench" } }),
        verify: async (dispatch) => {
          const res = await dispatch(req("/me", { headers: { "x-user": "bench" } }))
          assert((await res.text()) === "bench", "derived state reaches handler")
        },
      }
    },
  },
  {
    id: "middleware-validate-response-json",
    name: "Response validation middleware overhead",
    expectStatus: 200,
    setup: async () => {
      const schema: StandardSchemaV1<unknown, { ok: boolean }> = {
        "~standard": {
          version: 1,
          vendor: "bench",
          validate: (value) => {
            const record = value as { ok?: unknown } | null
            if (record !== null && typeof record === "object" && typeof record.ok === "boolean") {
              return { value: { ok: record.ok } }
            }
            return { issues: [{ message: "Invalid ok", path: ["ok"] }] }
          },
        },
      }
      const app = createApp()
        .use(validateResponse(schema))
        .get("/validated", () => Response.json({ ok: true }))
      return {
        dispatch: dispatchFor(app),
        makeRequest: () => req("/validated"),
        verify: async (dispatch) => {
          const res = await dispatch(req("/validated"))
          const body = (await res.json()) as { ok?: boolean }
          assert(body.ok === true, "validated response body is preserved")
        },
      }
    },
  },
]

// --- measurement --------------------------------------------------------------

type Result = { id: string; name: string; nsPerOp: number; opsPerSec: number; iterations: number }

async function runBatch(
  dispatch: Dispatch,
  makeRequest: () => Request,
  expectStatus: number,
  iterations: number,
): Promise<number> {
  const started = performance.now()
  for (let i = 0; i < iterations; i++) {
    const res = await dispatch(makeRequest())
    if (res.status !== expectStatus) {
      throw new Error(`expected status ${expectStatus}, got ${res.status}`)
    }
    await res.text()
  }
  return performance.now() - started
}

async function measure(scenario: Scenario, scale: number): Promise<Result> {
  const { dispatch, makeRequest, verify } = await scenario.setup()
  if (verify) await verify(dispatch)

  // Warmup, then calibrate a batch size targeting ~80ms per batch so
  // short scenarios are less sensitive to scheduler jitter.
  await runBatch(dispatch, makeRequest, scenario.expectStatus, 200)
  const calibrationMs = await runBatch(dispatch, makeRequest, scenario.expectStatus, 200)
  const targetMs = 80 * scale
  const iterations = Math.min(
    200_000,
    Math.max(500, Math.round((200 * targetMs) / Math.max(calibrationMs, 0.01))),
  )

  const samples: number[] = []
  for (let batch = 0; batch < 5; batch++) {
    const ms = await runBatch(dispatch, makeRequest, scenario.expectStatus, iterations)
    samples.push((ms * 1e6) / iterations)
  }
  samples.sort((a, b) => a - b)
  const nsPerOp = samples[Math.floor(samples.length / 2)]!
  return {
    id: scenario.id,
    name: scenario.name,
    nsPerOp: Math.round(nsPerOp),
    opsPerSec: Math.round(1e9 / nsPerOp),
    iterations,
  }
}

// --- baseline -----------------------------------------------------------------

type Baseline = {
  generatedAt: string
  bun: string
  scenarios: Record<string, { nsPerOp: number; opsPerSec: number }>
}

async function readBaseline(path: string): Promise<Baseline | null> {
  const file = Bun.file(path)
  if (!(await file.exists())) return null
  return JSON.parse(await file.text()) as Baseline
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  let only: string[] | null = null
  let scale = 1
  let baselinePath = `${ROOT}/bench/baseline.json`
  let updateBaseline = false
  let threshold = Number(process.env.BENCH_THRESHOLD ?? 40)
  let noFail = false
  let jsonPath: string | null = null

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const next = () => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      return value
    }
    if (arg === "--list") {
      for (const s of SCENARIOS) console.log(`${s.id}\t${s.name}`)
      console.log(`\n${SCENARIOS.length} scenarios`)
      return
    } else if (arg === "--only") (only ??= []).push(...next().split(","))
    else if (arg === "--scale") scale = Number(next())
    else if (arg === "--baseline") baselinePath = next()
    else if (arg === "--update-baseline") updateBaseline = true
    else if (arg === "--threshold") threshold = Number(next())
    else if (arg === "--no-fail") noFail = true
    else if (arg === "--json") jsonPath = next()
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: bun scripts/bench.ts [--list] [--only id,...] [--scale n] " +
          "[--baseline path] [--update-baseline] [--threshold percent] [--no-fail] [--json path]",
      )
      return
    } else throw new Error(`unknown argument: ${arg}`)
  }

  let selected = SCENARIOS
  if (only) {
    selected = SCENARIOS.filter((s) => only!.some((w) => s.id === w || s.id.includes(w)))
    if (selected.length === 0) throw new Error(`--only matched no scenarios: ${only.join(",")}`)
  }

  const baseline = updateBaseline ? null : await readBaseline(baselinePath)
  const results: Result[] = []
  console.log(
    `${"scenario".padEnd(28)} ${"ns/op".padStart(10)} ${"ops/sec".padStart(12)}  vs baseline`,
  )
  let regressions = 0
  for (const scenario of selected) {
    const result = await measure(scenario, scale)
    results.push(result)
    let delta = "—"
    const base = baseline?.scenarios[result.id]
    if (base) {
      const pct = ((result.nsPerOp - base.nsPerOp) / base.nsPerOp) * 100
      delta = `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`
      if (pct > threshold) {
        delta += "  REGRESSION"
        regressions++
      }
    } else if (baseline) {
      delta = "new"
    }
    console.log(
      `${result.id.padEnd(28)} ${String(result.nsPerOp).padStart(10)} ` +
        `${String(result.opsPerSec).padStart(12)}  ${delta}`,
    )
  }

  if (jsonPath) {
    await Bun.write(jsonPath, JSON.stringify({ bun: Bun.version, results }, null, 2) + "\n")
    console.log(`\nwrote ${jsonPath}`)
  }

  if (updateBaseline) {
    if (only) throw new Error("--update-baseline requires a full run (no --only)")
    const next: Baseline = {
      generatedAt: new Date().toISOString(),
      bun: Bun.version,
      scenarios: Object.fromEntries(
        results.map((r) => [r.id, { nsPerOp: r.nsPerOp, opsPerSec: r.opsPerSec }]),
      ),
    }
    await Bun.write(baselinePath, JSON.stringify(next, null, 2) + "\n")
    console.log(`\nbaseline written to ${baselinePath} (bun ${Bun.version})`)
    return
  }

  if (!baseline) {
    console.log(`\nno baseline at ${baselinePath}; run with --update-baseline to create one`)
  } else if (regressions > 0) {
    console.error(
      `\n${regressions} scenario(s) regressed more than ${threshold}% vs baseline` +
        (baseline.bun !== Bun.version ? ` (baseline bun ${baseline.bun}, current ${Bun.version})` : ""),
    )
    if (!noFail) process.exit(1)
  } else {
    console.log(`\nno regressions beyond ${threshold}% vs baseline (bun ${baseline.bun})`)
  }
}

await main()
