/**
 * Cross-framework benchmark: Mushiki vs raw Bun.serve vs Hono vs Elysia.
 *
 *   bun run bench:compare [options]
 *
 * Options:
 *   --inprocess-only         Skip real HTTP servers
 *   --http-only              Skip in-process dispatch
 *   --rounds <n>             Rounds per mode (default 3)
 *   --requests <n>           HTTP requests per round (default 10000)
 *   --concurrency <n>        HTTP concurrency (default 64)
 *   --only <id[,id...]>      Run only matching scenario ids
 *   --list                   List scenarios and exit
 *   --gate                   Exit 1 on a catastrophic regression on the core
 *                            json-param scenario (historical --gate behavior)
 *   --gate-ratio <n>         Max Mushiki in-process ns/op vs fastest (default 2.5)
 *   --gate-rps-ratio <n>     Min Mushiki HTTP req/s vs raw Bun.serve (default 0.5)
 *   --gate-frameworks        Gate Mushiki against Hono/Elysia: real HTTP is the
 *                            primary production-path criterion; in-process
 *                            direct/routed dispatch are separately bounded
 *                            secondary diagnostics
 *   --gate-http-ratio <n>    Min Mushiki HTTP req/s / fastest framework req/s
 *                            for --gate-frameworks (default 0.85)
 *   --gate-direct-ratio <n>  Max Mushiki direct ns/op / Elysia direct ns/op
 *                            for --gate-frameworks (default 2.5)
 *   --gate-routed-ratio <n>  Max Mushiki routed ns/op / fastest framework
 *                            routed ns/op for --gate-frameworks (default 2.5)
 *   --gate-framework-ratio <n>
 *                            Legacy shorthand: allowed slower factor applied to
 *                            HTTP and in-process latency (overrides the three
 *                            mode-specific ratios above when passed)
 *   --json <path>            Write machine-readable results
 *
 * Gate contract (`--gate-frameworks`):
 * - Correctness: every measured implementation must complete all real HTTP
 *   requests with the scenario's expected status (zero failures).
 * - Production path (primary): in every HTTP scenario Mushiki's req/s must be
 *   at least `--gate-http-ratio` (default 0.85) of the fastest of Hono and
 *   Elysia. This is the path users actually serve; a small tolerance absorbs
 *   loopback/measurement noise while still catching real throughput drops.
 * - Direct handler overhead (secondary): where both expose a direct route
 *   handler, Mushiki's ns/op must be at most `--gate-direct-ratio` (default
 *   2.5) times Elysia's. Mushiki dispatches through a prebuilt closure while
 *   Elysia compiles per-route code, so this is a catastrophic-regression
 *   guard rather than a parity claim.
 * - In-process routed overhead (secondary): Mushiki's ns/op must be at most
 *   `--gate-routed-ratio` (default 2.5) times the fastest of Hono/Elysia.
 *   Mushiki's routed mode uses the `app.request()` test-client matcher, not
 *   the native Bun.serve router used in production, so this guards the test
 *   client without pretending it measures production routing.
 * `--gate` keeps its historical json-param contract unchanged.
 *
 * Fairness notes:
 * - Real HTTP uses each framework's native Bun path. Mushiki and raw use
 *   Bun.serve routes; Elysia uses its official Bun adapter via app.listen()
 *   (which compiles routes directly into Bun.serve routes); Hono has no Bun
 *   route adapter and uses fetch as the fallback (a disadvantage for Hono).
 * - In-process results are split into `direct` (route handler called directly,
 *   routing bypassed) and `routed` (framework router: Mushiki app.request(),
 *   Hono fetch(), Elysia fetch()). Direct dispatch sets req.params on every
 *   Request, matching Bun's route-handler contract. Hono does not expose a
 *   standalone compiled route handler, so it only appears in routed mode.
 *   Mushiki's direct mode uses its compiled route-handler closure; Elysia's
 *   direct mode uses `createBunRouteHandler` (codegen).
 * - Elysia returns plain objects for JSON (its native serializer); Mushiki and
 *   Hono use Response.json() / c.json(). Both are idiomatic for each framework.
 * - HTTP reports mean measured per-request latency (`avg latency`), not
 *   wall-clock time divided by request count.
 *
 * Hono and Elysia are devDependencies used only by this benchmark; they are
 * never imported by the published package.
 */
import { Elysia, type AnyElysia } from "elysia"
import { createBunRouteHandler } from "elysia/adapter/bun/compose"
import { Hono } from "hono"
import { bearerAuth } from "hono/bearer-auth"
import { cors as honoCors } from "hono/cors"
import { methodNotAllowed } from "hono/method-not-allowed"
import { requestId as honoRequestId } from "hono/request-id"
import { serveStatic as honoServeStatic } from "hono/serve-static"
import { createApp, type RouteHandler, type ServeConfig, type StaticRouteValue } from "../index.ts"
import { authenticate } from "../middleware/auth.ts"
import { body } from "../middleware/body.ts"
import { cors } from "../middleware/cors.ts"
import { logger } from "../middleware/logger.ts"
import { staticDir } from "../middleware/static-dir.ts"
import {
  formatNs,
  formatPercentDelta,
  formatRps,
  measureAsync,
  median,
  runHttpLoad,
  type HttpLoadResult,
} from "./harness.ts"

const BASE = "http://bench.local"
const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")
const STATIC_DIR = `${ROOT}/bench`
const STATIC_FILE = `${ROOT}/bench/baseline.json`

type Handler = (req: Request) => Response | Promise<Response>

type ServerHandle = {
  port: number
  stop: () => void | Promise<void>
}

type Impl = {
  name: string
  direct?: Handler
  routed?: Handler
  serve?: (port: number) => ServerHandle
}

type Scenario = {
  id: string
  name: string
  method: string
  path: string
  params: Record<string, string>
  headers?: Record<string, string>
  body?: string
  expectStatus: number
  /** Optional substring expected in the response body (in-process check). */
  expectText?: string
  /** Bun.serve directory routes are HTTP-only (no in-process equivalent). */
  httpOnly?: boolean
  /** Covered by the historical raw/fastest --gate (kept backward compatible). */
  legacyGate?: boolean
  notes?: string
  build: () => Impl[]
}

type InProcessMode = "direct" | "routed"

type InProcessResult = {
  scenario: string
  mode: InProcessMode
  name: string
  nsPerOp: number
  opsPerSec: number
  rounds: number[]
}

type HttpResult = {
  scenario: string
  name: string
  rps: number
  ms: number
  avgMs: number
  ok: number
  failed: number
  rounds: number[]
}

type ScenarioReport = {
  id: string
  name: string
  method: string
  path: string
  legacyGate?: boolean
  notes?: string
  inprocess?: {
    direct?: InProcessResult[]
    routed?: InProcessResult[]
  }
  http?: HttpResult[]
}

type HonoLike = { fetch: (req: Request) => Response | Promise<Response> }

type MushikiLike = {
  toBun: () => ServeConfig
  request: (input: string | Request, init?: RequestInit) => Promise<Response>
}

const BENCH_SERVER = { requestIP: () => undefined } as unknown as Bun.Server<any>

function makeRequest(scenario: Scenario, mode: InProcessMode): Request {
  const init: RequestInit = {}
  if (scenario.method !== "GET") init.method = scenario.method
  if (scenario.headers !== undefined) init.headers = scenario.headers
  if (scenario.body !== undefined) init.body = scenario.body
  const req = new Request(`${BASE}${scenario.path}`, init)
  if (mode === "direct") {
    // Direct dispatch bypasses routing, matching Bun's route-handler contract
    // where the router has already populated req.params. Routed dispatch must
    // leave params unset so each framework's own URL parser does the work.
    ;(req as Request & { params?: Record<string, string> }).params = scenario.params
  }
  return req
}

function requestParam(req: Request, name: string): string {
  return (req as Request & { params?: Record<string, string> }).params?.[name] ?? ""
}

/**
 * Minimal raw router for raw routed mode: raw Bun.serve has no framework
 * router in-process, so parse path params from the URL instead of receiving
 * precomputed params from the harness.
 */
function rawRoutedRoute(pattern: string, handler: Handler): Handler {
  const segments = pattern.split("/")
  return (req) => {
    const pathSegments = new URL(req.url).pathname.split("/")
    const params: Record<string, string> = {}
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!
      if (!segment.startsWith(":")) continue
      const value = pathSegments[i]
      if (value === undefined || value === "") continue
      params[segment.slice(1)] = decodeURIComponent(value)
    }
    ;(req as Request & { params?: Record<string, string> }).params = params
    return handler(req)
  }
}

function parseItemBody(value: unknown): { name: string } | null {
  if (typeof value !== "object" || value === null) return null
  const name = (value as { name?: unknown }).name
  return typeof name === "string" && name.length > 0 ? { name } : null
}

function bunServer(options: Record<string, unknown>): (port: number) => ServerHandle {
  return (port) => {
    const server = Bun.serve({ port, ...options } as unknown as Parameters<typeof Bun.serve>[0])
    const boundPort = server.port
    if (boundPort === undefined) throw new Error("Bun.serve failed to bind a port")
    return { port: boundPort, stop: () => server.stop(true) }
  }
}

function rawImpl(options: {
  direct?: Handler
  routed?: Handler
  serve: (port: number) => ServerHandle
}): Impl {
  return { name: "raw Bun.serve", ...options }
}

function directRouteValue(value: RouteHandler | StaticRouteValue): Handler {
  if (typeof value === "function") {
    return (req) => value(req, BENCH_SERVER)
  }
  if (value instanceof Response) {
    return () => value.clone() as unknown as Response
  }
  if (value instanceof Blob) {
    return () => new Response(value)
  }
  throw new Error("staticDir routes do not support direct in-process dispatch")
}

function mushikiImpl(
  app: MushikiLike,
  routePath: string,
  method: string,
  options: { direct?: boolean; routed?: boolean } = {},
): Impl {
  const config = app.toBun()
  const routeValue = config.routes[routePath]?.[method] as
    | RouteHandler
    | StaticRouteValue
    | undefined
  return {
    name: "mushiki",
    direct:
      options.direct !== false && routeValue !== undefined
        ? directRouteValue(routeValue)
        : undefined,
    routed: options.routed === false ? undefined : (req) => app.request(req),
    serve: bunServer(config as unknown as Record<string, unknown>),
  }
}

function honoImpl(app: HonoLike): Impl {
  return {
    name: "hono",
    routed: (req) => app.fetch(req),
    serve: bunServer({ fetch: (req: Request) => app.fetch(req) }),
  }
}

function elysiaDirect(app: AnyElysia, routePath: string, method: string): Handler | undefined {
  app.compile()
  const route = app.routes.find((r) => r.path === routePath && r.method === method)
  if (!route) return undefined
  if (typeof route.handler === "function") {
    const handler = createBunRouteHandler(app, route) as Handler
    return (req) => handler(req)
  }
  const handlerValue = route.handler as unknown
  if (handlerValue instanceof Response) {
    const response = handlerValue as Response
    return () => response.clone() as unknown as Response
  }
  return undefined
}

function elysiaImpl(
  app: AnyElysia,
  options: { direct?: Handler; routed?: boolean } = {},
): Impl {
  app.compile()
  const fetch = app.fetch
  return {
    name: "elysia",
    direct: options.direct,
    routed: options.routed === false ? undefined : (req) => fetch(req),
    serve: (port) => {
      // Official Elysia Bun adapter: compiles routes into Bun.serve routes
      // and uses fetch only as the fallback.
      app.listen({ port })
      const server = app.server
      if (!server) throw new Error("Elysia failed to start")
      const boundPort = server.port
      if (boundPort === undefined) throw new Error("Elysia failed to bind a port")
      return {
        port: boundPort,
        stop: async () => {
          await app.stop(true)
        },
      }
    },
  }
}

const SCENARIOS: Scenario[] = [
  {
    id: "bare-get",
    name: "Bare GET (text response)",
    method: "GET",
    path: "/bare",
    params: {},
    expectStatus: 200,
    build: () => {
      const raw = () => new Response("ok")
      const mushiki = createApp().get("/bare", () => new Response("ok"))
      const hono = new Hono().get("/bare", (c) => c.text("ok"))
      const elysia = new Elysia().get("/bare", () => "ok")
      return [
        rawImpl({
          direct: raw,
          routed: raw,
          serve: bunServer({ routes: { "/bare": { GET: raw } } }),
        }),
        mushikiImpl(mushiki, "/bare", "GET"),
        honoImpl(hono),
        elysiaImpl(elysia, { direct: elysiaDirect(elysia, "/bare", "GET") }),
      ]
    },
  },
  {
    id: "param-get",
    name: "Param GET (text response)",
    method: "GET",
    path: "/users/42",
    params: { id: "42" },
    expectStatus: 200,
    expectText: "42",
    build: () => {
      const raw = (req: Request) => new Response(requestParam(req, "id"))
      const mushiki = createApp().get(
        "/users/:id",
        ({ params }) => new Response(params.id),
      )
      const hono = new Hono().get("/users/:id", (c) => c.text(c.req.param("id")))
      const elysia = new Elysia().get("/users/:id", ({ params }) => params.id)
      return [
        rawImpl({
          direct: raw,
          routed: rawRoutedRoute("/users/:id", raw),
          serve: bunServer({ routes: { "/users/:id": { GET: raw } } }),
        }),
        mushikiImpl(mushiki, "/users/:id", "GET"),
        honoImpl(hono),
        elysiaImpl(elysia, { direct: elysiaDirect(elysia, "/users/:id", "GET") }),
      ]
    },
  },
  {
    id: "json-param",
    name: "Param GET (JSON response)",
    method: "GET",
    path: "/users/42",
    params: { id: "42" },
    expectStatus: 200,
    expectText: "42",
    legacyGate: true,
    notes:
      "Elysia returns a plain object (native JSON serializer); Mushiki/Hono use Response.json/c.json.",
    build: () => {
      const raw = (req: Request) => Response.json({ id: requestParam(req, "id") })
      const mushiki = createApp().get("/users/:id", ({ params }) =>
        Response.json({ id: params.id }),
      )
      const hono = new Hono().get("/users/:id", (c) => c.json({ id: c.req.param("id") }))
      const elysia = new Elysia().get("/users/:id", ({ params }) => ({ id: params.id }))
      return [
        rawImpl({
          direct: raw,
          routed: rawRoutedRoute("/users/:id", raw),
          serve: bunServer({ routes: { "/users/:id": { GET: raw } } }),
        }),
        mushikiImpl(mushiki, "/users/:id", "GET"),
        honoImpl(hono),
        elysiaImpl(elysia, { direct: elysiaDirect(elysia, "/users/:id", "GET") }),
      ]
    },
  },
  {
    id: "post-json",
    name: "POST JSON parse + light validation",
    method: "POST",
    path: "/items",
    params: {},
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "widget" }),
    expectStatus: 200,
    build: () => {
      const raw = async (req: Request) => {
        const data = parseItemBody(await req.json().catch(() => null))
        return data
          ? Response.json({ ok: true, name: data.name })
          : Response.json({ error: "invalid" }, { status: 400 })
      }
      const mushiki = createApp()
        .use(body())
        .post("/items", (ctx) => {
          const data = parseItemBody((ctx.state as { body?: unknown }).body)
          return data
            ? Response.json({ ok: true, name: data.name })
            : Response.json({ error: "invalid" }, { status: 400 })
        })
      const hono = new Hono().post("/items", async (c) => {
        const data = parseItemBody(await c.req.json().catch(() => null))
        return data
          ? c.json({ ok: true, name: data.name })
          : c.json({ error: "invalid" }, 400)
      })
      const elysia = new Elysia().post("/items", ({ body: parsed }) => {
        const data = parseItemBody(parsed)
        return data
          ? { ok: true, name: data.name }
          : new Response(JSON.stringify({ error: "invalid" }), {
              status: 400,
              headers: { "content-type": "application/json" },
            })
      })
      return [
        rawImpl({
          direct: raw,
          routed: raw,
          serve: bunServer({ routes: { "/items": { POST: raw } } }),
        }),
        mushikiImpl(mushiki, "/items", "POST"),
        honoImpl(hono),
        elysiaImpl(elysia, { direct: elysiaDirect(elysia, "/items", "POST") }),
      ]
    },
  },
  {
    id: "middleware-1-auth",
    name: "1 middleware stage (bearer auth)",
    method: "GET",
    path: "/secure",
    params: {},
    headers: { authorization: "Bearer bench-token" },
    expectStatus: 200,
    build: () => {
      const raw = (req: Request) => {
        if (req.headers.get("authorization") !== "Bearer bench-token") {
          return new Response("Unauthorized", {
            status: 401,
            headers: { "www-authenticate": "Bearer" },
          })
        }
        return new Response("ok")
      }
      const mushiki = createApp()
        .use(authenticate(() => ({ id: "bench" })))
        .get("/secure", () => new Response("ok"))
      const hono = new Hono()
      hono.use(bearerAuth({ token: "bench-token" }))
      hono.get("/secure", (c) => c.text("ok"))
      const elysia = new Elysia()
        .onBeforeHandle(({ headers, status }) => {
          if (headers.authorization !== "Bearer bench-token") return status(401)
        })
        .get("/secure", () => "ok")
      return [
        rawImpl({
          direct: raw,
          routed: raw,
          serve: bunServer({ routes: { "/secure": { GET: raw } } }),
        }),
        mushikiImpl(mushiki, "/secure", "GET"),
        honoImpl(hono),
        elysiaImpl(elysia, { direct: elysiaDirect(elysia, "/secure", "GET") }),
      ]
    },
  },
  {
    id: "middleware-3-chain",
    name: "3 middleware stages (auth + request id/logger + CORS)",
    method: "GET",
    path: "/mw",
    params: {},
    headers: { authorization: "Bearer bench-token", origin: "https://example.test" },
    expectStatus: 200,
    notes:
      "Mushiki: authenticate()+logger()+cors(); Hono: bearerAuth()+requestId()+cors(); Elysia: onRequest()+onBeforeHandle()+onAfterHandle() equivalents.",
    build: () => {
      const raw = (req: Request) => {
        if (req.headers.get("authorization") !== "Bearer bench-token") {
          return new Response("Unauthorized", {
            status: 401,
            headers: { "www-authenticate": "Bearer" },
          })
        }
        return new Response("ok", {
          headers: {
            "x-request-id": crypto.randomUUID(),
            "access-control-allow-origin": "*",
          },
        })
      }
      const mushiki = createApp()
        .use(authenticate(() => ({ id: "bench" })))
        .use(logger({ sink: () => {} }))
        .use(cors())
        .get("/mw", () => new Response("ok"))
      const hono = new Hono()
      hono.use(bearerAuth({ token: "bench-token" }))
      hono.use(honoRequestId())
      hono.use(honoCors())
      hono.get("/mw", (c) => c.text("ok"))
      const elysia = new Elysia()
        .onRequest(() => {})
        .onBeforeHandle(({ headers, status }) => {
          if (headers.authorization !== "Bearer bench-token") return status(401)
        })
        .onAfterHandle(({ set }) => {
          set.headers["x-request-id"] = crypto.randomUUID()
          set.headers["access-control-allow-origin"] = "*"
        })
        .get("/mw", () => "ok")
      return [
        rawImpl({
          direct: raw,
          routed: raw,
          serve: bunServer({ routes: { "/mw": { GET: raw } } }),
        }),
        mushikiImpl(mushiki, "/mw", "GET"),
        honoImpl(hono),
        elysiaImpl(elysia, { direct: elysiaDirect(elysia, "/mw", "GET") }),
      ]
    },
  },
  {
    id: "static-response",
    name: "Static Response passthrough",
    method: "GET",
    path: "/static",
    params: {},
    expectStatus: 200,
    build: () => {
      const rawDirect = new Response("static-body", {
        headers: { "content-type": "text/plain" },
      })
      const rawServe = new Response("static-body", {
        headers: { "content-type": "text/plain" },
      })
      const mushikiStatic = new Response("static-body", {
        headers: { "content-type": "text/plain" },
      })
      const honoStatic = new Response("static-body", {
        headers: { "content-type": "text/plain" },
      })
      const elysiaStatic = new Response("static-body", {
        headers: { "content-type": "text/plain" },
      })
      const raw = () => rawDirect.clone() as unknown as Response
      const mushiki = createApp().get("/static", mushikiStatic)
      const hono = new Hono().get(
        "/static",
        () => honoStatic.clone() as unknown as Response,
      )
      const elysia = new Elysia().get("/static", elysiaStatic)
      return [
        rawImpl({
          direct: raw,
          routed: raw,
          serve: bunServer({ routes: { "/static": { GET: rawServe } } }),
        }),
        mushikiImpl(mushiki, "/static", "GET"),
        honoImpl(hono),
        elysiaImpl(elysia, { direct: elysiaDirect(elysia, "/static", "GET") }),
      ]
    },
  },
  {
    id: "static-file",
    name: "Bun.file passthrough",
    method: "GET",
    path: "/file",
    params: {},
    expectStatus: 200,
    build: () => {
      const rawFile = Bun.file(STATIC_FILE)
      const raw = () => new Response(Bun.file(STATIC_FILE))
      const mushiki = createApp().get("/file", Bun.file(STATIC_FILE))
      const hono = new Hono().get("/file", () => new Response(Bun.file(STATIC_FILE)))
      const elysia = new Elysia().get("/file", () => Bun.file(STATIC_FILE))
      return [
        rawImpl({
          direct: raw,
          routed: raw,
          serve: bunServer({ routes: { "/file": { GET: rawFile } } }),
        }),
        mushikiImpl(mushiki, "/file", "GET"),
        honoImpl(hono),
        elysiaImpl(elysia, { direct: elysiaDirect(elysia, "/file", "GET") }),
      ]
    },
  },
  {
    id: "static-dir",
    name: "staticDir native directory route passthrough",
    method: "GET",
    path: "/assets/baseline.json",
    params: {},
    expectStatus: 200,
    httpOnly: true,
    notes:
      "Bun.serve directory routes are native HTTP-only. Elysia uses its Bun adapter serve.routes config; Hono uses its serveStatic() middleware adapter.",
    build: () => {
      const raw = rawImpl({
        serve: bunServer({ routes: { "/assets/*": { dir: STATIC_DIR } } }),
      })
      const mushiki = mushikiImpl(
        createApp().get("/assets/*", staticDir(STATIC_DIR)),
        "/assets/*",
        "GET",
        { direct: false, routed: false },
      )
      const elysia = new Elysia({
        serve: { routes: { "/assets/*": { dir: STATIC_DIR } } },
      } as any)
      const hono = new Hono()
      hono.get(
        "/assets/*",
        honoServeStatic({
          root: STATIC_DIR,
          rewriteRequestPath: (path) => path.replace(/^\/assets/, ""),
          getContent: async (path) => {
            const file = Bun.file(path)
            return (await file.exists()) ? file : null
          },
          isDir: async (path) => {
            try {
              return (await Bun.file(path).stat()).isDirectory()
            } catch {
              return false
            }
          },
        }),
      )
      return [
        raw,
        mushiki,
        honoImpl(hono),
        elysiaImpl(elysia, { routed: false }),
      ]
    },
  },
  {
    id: "not-found-404",
    name: "404 fallback",
    method: "GET",
    path: "/missing",
    params: {},
    expectStatus: 404,
    build: () => {
      const rawKnown = () => new Response("ok")
      const rawFallback = (req: Request) =>
        new URL(req.url).pathname === "/known"
          ? rawKnown()
          : new Response("Not Found", { status: 404 })
      const mushiki = createApp().get("/known", () => new Response("ok"))
      const hono = new Hono().get("/known", (c) => c.text("ok"))
      const elysia = new Elysia().get("/known", () => "ok")
      return [
        rawImpl({
          routed: rawFallback,
          serve: bunServer({
            routes: { "/known": { GET: rawKnown } },
            fetch: rawFallback,
          }),
        }),
        mushikiImpl(mushiki, "/known", "GET", { direct: false }),
        honoImpl(hono),
        elysiaImpl(elysia),
      ]
    },
  },
  {
    id: "method-not-allowed-405",
    name: "405 fallback",
    method: "POST",
    path: "/known",
    params: {},
    expectStatus: 405,
    build: () => {
      const rawKnown = () => new Response("ok")
      const rawFallback = (req: Request) => {
        const pathname = new URL(req.url).pathname
        if (pathname === "/known") {
          return new Response("Method Not Allowed", {
            status: 405,
            headers: { allow: "GET, HEAD" },
          })
        }
        return new Response("Not Found", { status: 404 })
      }
      const mushiki = createApp().get("/known", () => new Response("ok"))
      const hono = new Hono()
      hono.use(methodNotAllowed({ app: hono }))
      hono.get("/known", (c) => c.text("ok"))
      const elysia = new Elysia()
        .get("/known", () => "ok")
        .onError(({ code, request }) => {
          if (code === "NOT_FOUND" && new URL(request.url).pathname === "/known") {
            return new Response("Method Not Allowed", {
              status: 405,
              headers: { allow: "GET, HEAD" },
            })
          }
        })
      return [
        rawImpl({
          routed: rawFallback,
          serve: bunServer({
            routes: { "/known": { GET: rawKnown } },
            fetch: rawFallback,
          }),
        }),
        mushikiImpl(mushiki, "/known", "GET", { direct: false }),
        honoImpl(hono),
        elysiaImpl(elysia),
      ]
    },
  },
]

async function measureInProcess(
  scenario: Scenario,
  impls: Impl[],
  mode: InProcessMode,
  rounds: number,
): Promise<InProcessResult[]> {
  const selected = impls.filter((impl) => impl[mode] !== undefined)
  if (selected.length === 0) return []

  // One correctness check per impl before timing so a wrong route/method
  // cannot silently benchmark a fast 404.
  for (const impl of selected) {
    const run = impl[mode]!
    const response = await run(makeRequest(scenario, mode))
    if (response.status !== scenario.expectStatus) {
      throw new Error(
        `${scenario.id}/${impl.name}/${mode}: expected status ${scenario.expectStatus}, got ${response.status}`,
      )
    }
    const body = await response.text()
    if (scenario.expectText !== undefined && !body.includes(scenario.expectText)) {
      throw new Error(
        `${scenario.id}/${impl.name}/${mode}: response body missing ${JSON.stringify(scenario.expectText)}`,
      )
    }
  }

  const collected = new Map<string, number[]>()
  for (const impl of selected) collected.set(impl.name, [])

  for (let round = 0; round < rounds; round++) {
    // Rotate order each round so CPU drift does not always favor one impl.
    for (let offset = 0; offset < selected.length; offset++) {
      const impl = selected[(round + offset) % selected.length]!
      const run = impl[mode]!
      const result = await measureAsync(
        async () => {
          const response = await run(makeRequest(scenario, mode))
          await response.text()
        },
        { warmup: 500, samples: 3, targetMs: 50 },
      )
      collected.get(impl.name)!.push(result.nsPerOp)
    }
  }

  return selected.map((impl) => {
    const values = collected.get(impl.name)!
    const nsPerOp = median(values)
    return {
      scenario: scenario.id,
      mode,
      name: impl.name,
      nsPerOp,
      opsPerSec: nsPerOp > 0 ? 1e9 / nsPerOp : Number.POSITIVE_INFINITY,
      rounds: values,
    }
  })
}

async function measureHttp(
  scenario: Scenario,
  impls: Impl[],
  rounds: number,
  requests: number,
  concurrency: number,
): Promise<HttpResult[]> {
  const selected = impls.filter((impl) => impl.serve !== undefined)
  if (selected.length === 0) return []
  const servers = selected.map((impl) => ({
    impl,
    server: impl.serve!(0),
  }))
  const load = (port: number, requestCount: number) =>
    runHttpLoad({
      baseUrl: `http://localhost:${port}`,
      path: scenario.path,
      method: scenario.method,
      headers: scenario.headers,
      body: scenario.body,
      requests: requestCount,
      concurrency: Math.min(concurrency, requestCount),
      expectedStatus: scenario.expectStatus,
    })

  try {
    // Warm every server before measuring; fail fast on wrong status/route.
    // 1000 requests gives the JIT and keep-alive pool time to settle so a
    // single-round gate is not dominated by cold-start noise.
    for (const { impl, server } of servers) {
      const warm = await load(server.port, Math.min(1000, requests))
      if (warm.failed > 0) {
        throw new Error(
          `${scenario.id}/${impl.name}/http: warmup had ${warm.failed} failed request(s)`,
        )
      }
    }

    const collected = new Map<string, HttpLoadResult[]>()
    for (const impl of selected) collected.set(impl.name, [])

    // Split each round into interleaved sub-samples whose counts sum to
    // `requests`. Rotating both the round and sub-sample start order makes
    // each implementation start first once and gives a single-round gate a
    // median over sub-samples, so a short host/CPU spike cannot land only on
    // the first-measured implementation. Total requests per round is unchanged.
    const subSamples = requests >= 300 ? 3 : 1
    const subCounts = Array.from(
      { length: subSamples },
      (_, i) => Math.floor(requests / subSamples) + (i < requests % subSamples ? 1 : 0),
    )

    for (let round = 0; round < rounds; round++) {
      const perImpl = new Map<string, HttpLoadResult[]>(
        selected.map((impl) => [impl.name, []]),
      )
      for (let sub = 0; sub < subSamples; sub++) {
        const count = subCounts[sub]!
        for (let offset = 0; offset < servers.length; offset++) {
          const { impl, server } =
            servers[(round + sub + offset) % servers.length]!
          perImpl.get(impl.name)!.push(await load(server.port, count))
        }
      }
      for (const impl of selected) {
        const subs = perImpl.get(impl.name)!
        const total = subs.reduce((sum, r) => sum + r.requests, 0)
        const ok = subs.reduce((sum, r) => sum + r.ok, 0)
        const failed = subs.reduce((sum, r) => sum + r.failed, 0)
        collected.get(impl.name)!.push({
          requests: total,
          ok,
          failed,
          ms: median(subs.map((r) => r.ms)),
          rps: median(subs.map((r) => r.rps)),
          avgMs: median(subs.map((r) => r.avgMs)),
        })
      }
    }

    return selected.map((impl) => {
      const roundResults = collected.get(impl.name)!
      const rps = median(roundResults.map((r) => r.rps))
      const ms = median(roundResults.map((r) => r.ms))
      const avgMs = median(roundResults.map((r) => r.avgMs))
      return {
        scenario: scenario.id,
        name: impl.name,
        rps,
        ms,
        avgMs,
        ok: roundResults.reduce((sum, r) => sum + r.ok, 0),
        failed: roundResults.reduce((sum, r) => sum + r.failed, 0),
        rounds: roundResults.map((r) => r.rps),
      }
    })
  } finally {
    for (const { server } of servers) await server.stop()
  }
}

function printInProcess(scenarioId: string, mode: InProcessMode, results: InProcessResult[]): void {
  if (results.length === 0) return
  const raw = results.find((r) => r.name === "raw Bun.serve")
  const baseline = raw?.nsPerOp ?? Math.min(...results.map((r) => r.nsPerOp))
  const kind = mode === "direct" ? "handler only, router bypassed" : "framework in-process router"
  console.log(
    `\n  [${scenarioId}] in-process ${mode} dispatch (${kind}; median ns/op; lower is better)`,
  )
  console.log(
    `${"impl".padEnd(16)} ${"ns/op".padStart(10)} ${"ops/sec".padStart(12)}  vs raw`,
  )
  for (const result of results) {
    console.log(
      `${result.name.padEnd(16)} ${String(Math.round(result.nsPerOp)).padStart(10)} ` +
        `${Math.round(result.opsPerSec).toString().padStart(12)}  ${formatPercentDelta(result.nsPerOp, baseline)}`,
    )
  }
}

function printHttp(scenarioId: string, results: HttpResult[]): void {
  if (results.length === 0) return
  const raw = results.find((r) => r.name === "raw Bun.serve")
  const baseline = raw?.rps ?? Math.max(...results.map((r) => r.rps))
  console.log(`\n  [${scenarioId}] real HTTP (median across rounds; higher req/s is better)`)
  console.log(
    `${"impl".padEnd(16)} ${"req/s".padStart(12)} ${"avg latency".padStart(12)}  ` +
      `${"vs raw".padEnd(8)} failures`,
  )
  for (const result of results) {
    console.log(
      `${result.name.padEnd(16)} ${formatRps(result.rps).padStart(12)} ` +
        `${formatNs(result.avgMs * 1e6).padStart(12)}  ` +
        `${formatPercentDelta(result.rps, baseline).padEnd(8)} ${result.failed}`,
    )
  }
}

type GateOptions = {
  gate: boolean
  gateRatio: number
  gateRpsRatio: number
  gateFrameworks: boolean
  gateHttpRatio: number
  gateDirectRatio: number
  gateRoutedRatio: number
}

function evaluateGates(scenarios: ScenarioReport[], options: GateOptions): string[] {
  const failures: string[] = []

  if (options.gate) {
    for (const scenario of scenarios) {
      // Preserve the historical --gate meaning on the original core scenario:
      // Mushiki's compiled route handler vs the fastest in-process result.
      // --gate-frameworks covers the expanded scenario matrix.
      if (!scenario.legacyGate) continue
      const inprocess = scenario.inprocess?.direct ?? scenario.inprocess?.routed
      if (inprocess && inprocess.length > 0) {
        const mushiki = inprocess.find((r) => r.name === "mushiki")
        if (mushiki) {
          const fastest = Math.min(...inprocess.map((r) => r.nsPerOp))
          if (mushiki.nsPerOp > fastest * options.gateRatio) {
            failures.push(
              `in-process ${scenario.id}: mushiki ${formatNs(mushiki.nsPerOp)} > ` +
                `${options.gateRatio}x fastest ${formatNs(fastest)}`,
            )
          }
        }
      }
      if (scenario.http) {
        const mushiki = scenario.http.find((r) => r.name === "mushiki")
        const raw = scenario.http.find((r) => r.name === "raw Bun.serve")
        if (mushiki) {
          if (raw && mushiki.rps < raw.rps * options.gateRpsRatio) {
            failures.push(
              `http ${scenario.id}: mushiki ${formatRps(mushiki.rps)} < ` +
                `${options.gateRpsRatio}x raw ${formatRps(raw.rps)}`,
            )
          }
          if (mushiki.failed > 0) {
            failures.push(`http ${scenario.id}: ${mushiki.failed} requests failed`)
          }
        }
      }
    }
  }

  if (options.gateFrameworks) {
    for (const scenario of scenarios) {
      if (scenario.http) {
        // Correctness first: a comparison against a failing implementation is
        // meaningless, and a fast-but-wrong Mushiki path must never pass.
        for (const result of scenario.http) {
          if (result.failed > 0) {
            failures.push(
              `http ${scenario.id}: ${result.name} had ${result.failed} failed request(s)`,
            )
          }
        }
        const mushiki = scenario.http.find((r) => r.name === "mushiki")
        const competitors = scenario.http.filter(
          (r) => r.name === "hono" || r.name === "elysia",
        )
        if (mushiki && competitors.length > 0) {
          const best = competitors.reduce((a, b) => (a.rps >= b.rps ? a : b))
          if (mushiki.rps < best.rps * options.gateHttpRatio) {
            const detail = competitors
              .map((r) => `${r.name} ${formatRps(r.rps)}`)
              .join(", ")
            failures.push(
              `http ${scenario.id}: mushiki ${formatRps(mushiki.rps)} < ` +
                `${options.gateHttpRatio}x fastest framework (${detail})`,
            )
          }
        }
      }

      const direct = scenario.inprocess?.direct
      if (direct && direct.length > 0) {
        const mushiki = direct.find((r) => r.name === "mushiki")
        const elysia = direct.find((r) => r.name === "elysia")
        if (
          mushiki &&
          elysia &&
          mushiki.nsPerOp > elysia.nsPerOp * options.gateDirectRatio
        ) {
          failures.push(
            `in-process direct ${scenario.id}: mushiki ${formatNs(mushiki.nsPerOp)} > ` +
              `${options.gateDirectRatio}x elysia ${formatNs(elysia.nsPerOp)}`,
          )
        }
      }

      const routed = scenario.inprocess?.routed
      if (routed && routed.length > 0) {
        const mushiki = routed.find((r) => r.name === "mushiki")
        const competitors = routed.filter(
          (r) => r.name === "hono" || r.name === "elysia",
        )
        if (mushiki && competitors.length > 0) {
          const best = competitors.reduce((a, b) => (a.nsPerOp <= b.nsPerOp ? a : b))
          if (mushiki.nsPerOp > best.nsPerOp * options.gateRoutedRatio) {
            const detail = competitors
              .map((r) => `${r.name} ${formatNs(r.nsPerOp)}`)
              .join(", ")
            failures.push(
              `in-process routed ${scenario.id}: mushiki ${formatNs(mushiki.nsPerOp)} > ` +
                `${options.gateRoutedRatio}x fastest framework (${detail})`,
            )
          }
        }
      }
    }
  }

  return failures
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  let inprocessOnly = false
  let httpOnly = false
  let rounds = 3
  let requests = 10_000
  let concurrency = 64
  let gate = false
  let gateRatio = 2.5
  let gateRpsRatio = 0.5
  let gateFrameworks = false
  let gateHttpRatio = 0.85
  let gateDirectRatio = 2.5
  let gateRoutedRatio = 2.5
  let gateFrameworkRatio: number | null = null
  let only: string[] | null = null
  let jsonPath: string | null = null

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const next = () => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      return value
    }
    if (arg === "--inprocess-only") inprocessOnly = true
    else if (arg === "--http-only") httpOnly = true
    else if (arg === "--rounds") rounds = Number(next())
    else if (arg === "--requests") requests = Number(next())
    else if (arg === "--concurrency") concurrency = Number(next())
    else if (arg === "--only") (only ??= []).push(...next().split(","))
    else if (arg === "--list") {
      for (const scenario of SCENARIOS) {
        console.log(`${scenario.id}\t${scenario.name} (${scenario.method} ${scenario.path})`)
      }
      console.log(`\n${SCENARIOS.length} scenarios`)
      return
    } else if (arg === "--gate") gate = true
    else if (arg === "--gate-ratio") gateRatio = Number(next())
    else if (arg === "--gate-rps-ratio") gateRpsRatio = Number(next())
    else if (arg === "--gate-frameworks") gateFrameworks = true
    else if (arg === "--gate-http-ratio") gateHttpRatio = Number(next())
    else if (arg === "--gate-direct-ratio") gateDirectRatio = Number(next())
    else if (arg === "--gate-routed-ratio") gateRoutedRatio = Number(next())
    else if (arg === "--gate-framework-ratio") gateFrameworkRatio = Number(next())
    else if (arg === "--json") jsonPath = next()
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: bun run bench:compare [--inprocess-only|--http-only] [--rounds n] " +
          "[--requests n] [--concurrency n] [--only id,...] [--list] [--gate] " +
          "[--gate-ratio n] [--gate-rps-ratio n] [--gate-frameworks] " +
          "[--gate-http-ratio n] [--gate-direct-ratio n] [--gate-routed-ratio n] " +
          "[--gate-framework-ratio n] [--json path]",
      )
      return
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }

  if (!Number.isInteger(rounds) || rounds <= 0) throw new Error("rounds must be a positive integer")
  if (!Number.isInteger(requests) || requests <= 0) throw new Error("requests must be a positive integer")
  if (!Number.isInteger(concurrency) || concurrency <= 0) {
    throw new Error("concurrency must be a positive integer")
  }
  if (!Number.isFinite(gateRatio) || gateRatio <= 0) throw new Error("gate ratio must be positive")
  if (!Number.isFinite(gateRpsRatio) || gateRpsRatio <= 0) throw new Error("gate rps ratio must be positive")
  if (!Number.isFinite(gateHttpRatio) || gateHttpRatio <= 0) {
    throw new Error("gate http ratio must be positive")
  }
  if (!Number.isFinite(gateDirectRatio) || gateDirectRatio <= 0) {
    throw new Error("gate direct ratio must be positive")
  }
  if (!Number.isFinite(gateRoutedRatio) || gateRoutedRatio <= 0) {
    throw new Error("gate routed ratio must be positive")
  }
  if (
    gateFrameworkRatio !== null &&
    (!Number.isFinite(gateFrameworkRatio) || gateFrameworkRatio <= 0)
  ) {
    throw new Error("gate framework ratio must be positive")
  }
  // Legacy --gate-framework-ratio is an allowed-slower factor: latency is
  // multiplied by it and HTTP req/s is divided by it (ratio > 1 is lenient).
  if (gateFrameworkRatio !== null) {
    gateHttpRatio = 1 / gateFrameworkRatio
    gateDirectRatio = gateFrameworkRatio
    gateRoutedRatio = gateFrameworkRatio
  }
  if (gateFrameworks) {
    console.log(
      `perf gate criteria: http >= ${gateHttpRatio}x fastest framework; ` +
        `in-process direct <= ${gateDirectRatio}x elysia; ` +
        `in-process routed <= ${gateRoutedRatio}x fastest framework (test-client diagnostic)`,
    )
  }

  let scenarios = SCENARIOS
  if (only) {
    scenarios = SCENARIOS.filter((s) => only!.some((w) => s.id === w || s.id.includes(w)))
    if (scenarios.length === 0) throw new Error(`--only matched no scenarios: ${only.join(",")}`)
  }

  const report: {
    generatedAt: string
    bun: string
    platform: string
    arch: string
    scenarios: ScenarioReport[]
    gate?: { passed: boolean; failures: string[] }
  } = {
    generatedAt: new Date().toISOString(),
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    scenarios: [],
  }

  for (const scenario of scenarios) {
    const impls = scenario.build()
    const entry: ScenarioReport = {
      id: scenario.id,
      name: scenario.name,
      method: scenario.method,
      path: scenario.path,
    }
    if (scenario.notes) entry.notes = scenario.notes
    if (scenario.legacyGate) entry.legacyGate = true
    let printedHeader = false
    const printHeader = () => {
      if (printedHeader) return
      printedHeader = true
      console.log(
        `\n== ${scenario.id}: ${scenario.name} (${scenario.method} ${scenario.path}) ==`,
      )
      if (scenario.notes) console.log(`  note: ${scenario.notes}`)
    }

    if (!httpOnly && !scenario.httpOnly) {
      const direct = await measureInProcess(scenario, impls, "direct", rounds)
      const routed = await measureInProcess(scenario, impls, "routed", rounds)
      if (direct.length > 0 || routed.length > 0) {
        entry.inprocess = {
          ...(direct.length > 0 ? { direct } : {}),
          ...(routed.length > 0 ? { routed } : {}),
        }
        printHeader()
        printInProcess(scenario.id, "direct", direct)
        printInProcess(scenario.id, "routed", routed)
      }
    } else if (scenario.httpOnly && !httpOnly && !inprocessOnly) {
      printHeader()
      console.log("  in-process: skipped (native Bun HTTP route only)")
    }

    if (!inprocessOnly) {
      const http = await measureHttp(scenario, impls, rounds, requests, concurrency)
      if (http.length > 0) {
        entry.http = http
        printHeader()
        printHttp(scenario.id, http)
      }
    }

    report.scenarios.push(entry)
  }

  const gateOptions: GateOptions = {
    gate,
    gateRatio,
    gateRpsRatio,
    gateFrameworks,
    gateHttpRatio,
    gateDirectRatio,
    gateRoutedRatio,
  }
  const failures = evaluateGates(report.scenarios, gateOptions)
  if (gate || gateFrameworks) {
    report.gate = { passed: failures.length === 0, failures }
  }

  if (jsonPath) {
    await Bun.write(jsonPath, JSON.stringify(report, null, 2) + "\n")
    console.log(`\nwrote ${jsonPath}`)
  }

  if (gate || gateFrameworks) {
    if (failures.length > 0) {
      console.error("\nperf gate failed:")
      for (const failure of failures) console.error(`  - ${failure}`)
      process.exit(1)
    }
    console.log("\nperf gate: pass")
  }
}

await main()
