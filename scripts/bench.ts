/**
 * In-process dispatch benchmarks (no dependencies).
 *
 * There is no app.request(); scenarios dispatch through the config
 * returned by app.toBun() directly, without a socket, so the numbers
 * isolate routing + middleware overhead from loopback networking.
 * The harness does the pattern matching Bun.serve() would normally do
 * (exact, :param, trailing *) and attaches req.params the same way.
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
 * (default $BENCH_THRESHOLD or 25) exits 1 unless --no-fail is given.
 * Absolute numbers are machine-specific: regenerate the baseline on
 * the machine class you compare against with --update-baseline.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  authenticate,
  body,
  clientIp,
  compress,
  cors,
  createApp,
  csrf,
  helmet,
  memorySessionStore,
  memoryStore,
  rateLimit,
  session,
  setCookie,
  type RouteHandler,
  type ServeConfig,
} from "../index.ts"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const BASE = "http://bench.local"

// --- in-process dispatch over toBun() -------------------------------------

type Dispatch = (req: Request) => Promise<Response>

function compilePattern(pattern: string): { regex: RegExp; keys: string[] } {
  const keys: string[] = []
  const parts = pattern.split("/").map((segment) => {
    if (segment === "*") {
      keys.push("*")
      return "(.*)"
    }
    if (segment.startsWith(":")) {
      keys.push(segment.slice(1))
      return "([^/]+)"
    }
    return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  })
  return { regex: new RegExp(`^${parts.join("/")}$`), keys }
}

function dispatchFor(app: { toBun(): ServeConfig }): Dispatch {
  const { routes, fetch: fallback } = app.toBun()
  const compiled = Object.entries(routes).map(([pattern, handlers]) => ({
    pattern,
    handlers,
    ...compilePattern(pattern),
  }))
  return async (req) => {
    const pathname = new URL(req.url).pathname
    let handler: RouteHandler | undefined
    for (const route of compiled) {
      const match = route.regex.exec(pathname)
      if (!match) continue
      handler = route.handlers[req.method as keyof typeof route.handlers]
      if (!handler) break
      const params: Record<string, string> = {}
      route.keys.forEach((key, i) => {
        const raw = match[i + 1] ?? ""
        try {
          params[key] = decodeURIComponent(raw)
        } catch {
          params[key] = raw
        }
      })
      ;(req as Request & { params: Record<string, string> }).params = params
      break
    }
    return (handler ?? fallback)(req)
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

  // Warmup, then calibrate a batch size targeting ~40ms per batch.
  await runBatch(dispatch, makeRequest, scenario.expectStatus, 200)
  const calibrationMs = await runBatch(dispatch, makeRequest, scenario.expectStatus, 200)
  const targetMs = 40 * scale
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

function readBaseline(path: string): Baseline | null {
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, "utf8")) as Baseline
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  let only: string[] | null = null
  let scale = 1
  let baselinePath = join(ROOT, "bench", "baseline.json")
  let updateBaseline = false
  let threshold = Number(process.env.BENCH_THRESHOLD ?? 25)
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

  const baseline = updateBaseline ? null : readBaseline(baselinePath)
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
    writeFileSync(jsonPath, JSON.stringify({ bun: Bun.version, results }, null, 2) + "\n")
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
    writeFileSync(baselinePath, JSON.stringify(next, null, 2) + "\n")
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
