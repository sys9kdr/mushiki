/**
 * Shared test helpers built on `app.request()` (in-process dispatch), plus
 * an ephemeral-port server for the cases that must agree with a real
 * `Bun.serve()`, a seeded PRNG, and a deterministic clock.
 */
import { expect } from "bun:test"
import type { App, Context, Middleware } from "../index.ts"

/** Cross-platform temp path without Node's `os.tmpdir()` (Bun/Web-only repo). */
export function tempPath(prefix: string): string {
  const base = (
    process.env.TMPDIR ??
    process.env.TMP ??
    process.env.TEMP ??
    "/tmp"
  ).replace(/[\\/]+$/, "")
  return `${base}/${prefix}-${crypto.randomUUID()}`
}

export type RequestOptions = {
  method?: string
  headers?: Record<string, string>
  /** Sent as a `Cookie` header; a record is serialized as `name=value; ...`. */
  cookies?: Record<string, string> | string
  /** Serialized with JSON.stringify and `content-type: application/json`. */
  json?: unknown
  body?: RequestInit["body"]
}

/** Dispatch through `app.request()` with cookie/JSON conveniences. */
export function send<State>(
  app: App<State>,
  path: string,
  options: RequestOptions = {},
): Promise<Response> {
  const headers = new Headers(options.headers)
  if (options.cookies !== undefined && !headers.has("cookie")) {
    headers.set("cookie", cookieHeader(options.cookies))
  }
  let body = options.body
  if (options.json !== undefined) {
    body = JSON.stringify(options.json)
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json")
    }
  }
  return app.request(path, {
    method: options.method ?? (body !== undefined ? "POST" : "GET"),
    headers,
    body,
  })
}

/** POST a JSON body (override the method via options). */
export function sendJson<State>(
  app: App<State>,
  path: string,
  json: unknown,
  options: Omit<RequestOptions, "json" | "body"> = {},
): Promise<Response> {
  return send(app, path, { ...options, json })
}

export function cookieHeader(
  cookies: Record<string, string> | string,
): string {
  if (typeof cookies === "string") return cookies
  return Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ")
}

/** Assert the status and return the response for chaining. */
export function expectStatus(response: Response, status: number): Response {
  expect(response.status).toBe(status)
  return response
}

/** Assert a header value (`null` asserts absence); returns the response. */
export function expectHeader(
  response: Response,
  name: string,
  value: string | null,
): Response {
  expect(response.headers.get(name)).toBe(value)
  return response
}

/** Parse the JSON body, optionally asserting deep equality with `expected`. */
export async function expectJson<T = any>(
  response: Response,
  expected?: T,
): Promise<T> {
  const body = (await response.json()) as T
  if (expected !== undefined) expect(body).toEqual(expected)
  return body
}

/** Read the text body, optionally asserting equality with `expected`. */
export async function expectText(
  response: Response,
  expected?: string,
): Promise<string> {
  const body = await response.text()
  if (expected !== undefined) expect(body).toBe(expected)
  return body
}

export type SetCookie = {
  name: string
  value: string
  /** Attribute map with lowercased names; flag attributes map to `true`. */
  attrs: Record<string, string | true>
}

/** All `Set-Cookie` headers of a response, parsed. */
export function setCookies(response: Response): SetCookie[] {
  return response.headers.getSetCookie().map((header) => {
    const [pair, ...attributes] = header.split(";")
    const eq = pair!.indexOf("=")
    const attrs: Record<string, string | true> = {}
    for (const attribute of attributes) {
      const trimmed = attribute.trim()
      if (!trimmed) continue
      const attrEq = trimmed.indexOf("=")
      if (attrEq === -1) {
        attrs[trimmed.toLowerCase()] = true
      } else {
        attrs[trimmed.slice(0, attrEq).toLowerCase()] =
          trimmed.slice(attrEq + 1)
      }
    }
    return {
      name: pair!.slice(0, eq).trim(),
      value: pair!.slice(eq + 1).trim(),
      attrs,
    }
  })
}

/** The `Set-Cookie` for `name`, or undefined when the response sets none. */
export function setCookie(
  response: Response,
  name: string,
): SetCookie | undefined {
  return setCookies(response).find((cookie) => cookie.name === name)
}

export type TestContextOptions<State = Record<string, unknown>> = {
  req?: Request
  params?: Record<string, string>
  state?: State
  route?: string
  clientIp?: string
  server?: Bun.Server<any>
  signal?: AbortSignal
}

/**
 * Minimal Context for unit-testing middleware directly (without an app or
 * server). `state` defaults to `{}`; `signal` defaults to a fresh
 * non-aborted AbortSignal. Prefer `app.request()` / `serveEphemeral()` for
 * integration tests that need the full lifecycle and routing pipeline.
 */
export function testContext<State = Record<string, unknown>>(
  options: TestContextOptions<State> = {},
): Context<State> {
  const req = options.req ?? new Request("http://test.local/")
  let path = "/"
  let query = new URLSearchParams()
  try {
    const url = new URL(req.url)
    path = url.pathname
    query = url.searchParams
  } catch {
    path = req.url
  }
  const ctx: Record<string, unknown> = {
    req,
    params: options.params ?? {},
    state: (options.state ?? {}) as State,
    signal: options.signal ?? new AbortController().signal,
    path,
    query,
  }
  if (options.route !== undefined) ctx.route = options.route
  if (options.clientIp !== undefined) ctx.clientIp = options.clientIp
  if (options.server !== undefined) ctx.server = options.server
  return ctx as unknown as Context<State>
}

/**
 * Invoke a middleware with a test context and a terminal responder.
 * Returns both the response and the (possibly state-mutated) context.
 */
export async function runMiddleware<State = Record<string, unknown>>(
  middleware: Middleware<State>,
  options: TestContextOptions<State> & {
    terminal?: (ctx?: Context<State>) => Response | Promise<Response>
  } = {},
): Promise<{ ctx: Context<State>; response: Response }> {
  const ctx = testContext(options)
  const terminal = options.terminal ?? (() => new Response("ok"))
  const response = await middleware(ctx, terminal)
  return { ctx, response }
}

export type EphemeralServer = {
  server: Bun.Server<any>
  port: number
  /** e.g. `http://127.0.0.1:54321` */
  baseUrl: string
  /** fetch() against the server; `path` is appended to `baseUrl`. */
  fetch: (path: string, init?: RequestInit) => Promise<Response>
  stop: () => void
}

/**
 * Serve the app on an ephemeral loopback port (port 0) for tests that must
 * observe real `Bun.serve()` behavior. This bypasses `app.start()`, so
 * lifecycle hooks and signal handlers are not installed; always `stop()`
 * (or use `withServer`).
 */
export function serveEphemeral<State>(
  app: App<State>,
  options: Omit<Parameters<typeof Bun.serve>[0], "routes" | "fetch" | "error"> = {},
): EphemeralServer {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    ...options,
    port: 0,
    ...app.toBun(),
  } as Parameters<typeof Bun.serve>[0])
  const port = server.port!
  const baseUrl = `http://127.0.0.1:${port}`
  return {
    server,
    port,
    baseUrl,
    fetch: (path, init) => fetch(baseUrl + path, init),
    stop: () => server.stop(true),
  }
}

/** Run `fn` against an ephemeral server, always stopping it afterwards. */
export async function withServer<State, T>(
  app: App<State>,
  fn: (server: EphemeralServer) => Promise<T>,
): Promise<T> {
  const server = serveEphemeral(app)
  try {
    return await fn(server)
  } finally {
    server.stop()
  }
}

/**
 * mulberry32: a tiny seeded PRNG returning floats in [0, 1). Same seed,
 * same sequence — for reproducible randomized tests.
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type FakeClock = {
  /** Current fake time in epoch milliseconds. */
  now: () => number
  /** Move the clock forward (or backward, with a negative delta). */
  advance: (ms: number) => number
  /** Jump to an absolute epoch-millisecond time. */
  set: (ms: number) => number
  /**
   * Monkeypatch `Date.now` to read this clock; returns a restore function.
   * Timers (`setTimeout` etc.) are not affected.
   */
  install: () => () => void
}

/** A deterministic clock starting at `start` (epoch ms, default 0). */
export function createClock(start = 0): FakeClock {
  let current = start
  return {
    now: () => current,
    advance: (ms) => (current += ms),
    set: (ms) => (current = ms),
    install: () => {
      const original = Date.now
      Date.now = () => current
      return () => {
        Date.now = original
      }
    },
  }
}
