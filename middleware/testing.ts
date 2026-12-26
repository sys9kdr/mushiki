/**
 * In-memory test client built on `app.request()`.
 *
 * No server or socket is started: requests are dispatched through the app's
 * in-process matcher with the same path-literal API, query/body handling,
 * parsing helpers, and typed route-map support as `mushiki/client`.
 *
 * The test client also keeps a per-client cookie jar (enabled by default) and
 * can follow redirects with browser-like method semantics.
 */
import type {
  Client,
  ClientOptions,
  ClientRoutes,
  FetchLike,
  RoutesOf,
} from "./client.ts"
import { createClient } from "./client.ts"
import type { SetCookieOptions } from "./cookie.ts"

/** Minimal app surface required by the in-memory test client. */
export type TestableApp = {
  request(input: string | Request, init?: RequestInit): Promise<Response>
  /** Optional `inspect()` surface (root and tiny apps both provide it). */
  inspect?: () => unknown[]
}

export type FollowRedirectsOptions = {
  /** Maximum redirect hops to follow (default 20). */
  maxHops?: number
}

export type TestClientOptions = Omit<ClientOptions, "fetch" | "routes"> & {
  /** Override the in-process fetch implementation (defaults to `app.request`). */
  fetch?: FetchLike
  /**
   * Cookie jar behavior. Enabled by default: `true`/omitted creates a jar per
   * client, `false` disables it, and a `CookieJar` instance shares/lets you
   * inspect cookies. Set-Cookie responses are stored and sent on matching
   * requests.
   */
  cookies?: boolean | CookieJar
  /**
   * Follow 3xx redirects in-memory. `true` uses the default hop cap (20),
   * a number sets the hop cap, and `{ maxHops }` sets it explicitly.
   * `301`/`302` turn `POST` into `GET`, `303` turns non-`HEAD` into `GET`,
   * and `307`/`308` preserve method and body.
   */
  followRedirects?: boolean | number | FollowRedirectsOptions
}

/** Test client returned by `createTestClient()`/`testClient()`. */
export type TestClient<
  Routes extends ClientRoutes = {},
  Cookies extends TestClientOptions["cookies"] = boolean | CookieJar | undefined,
> = Client<Routes> & TestClientCookieAccess<Cookies>

type TestClientCookieAccess<Cookies> = [Cookies] extends [false]
  ? { readonly cookies?: undefined; readonly jar?: undefined }
  : [Cookies] extends [true | CookieJar | undefined]
    ? { readonly cookies: CookieJar; readonly jar: CookieJar }
    : { readonly cookies?: CookieJar; readonly jar?: CookieJar }

type StoredCookie = {
  name: string
  value: string
  domain: string
  path: string
  hostOnly: boolean
  secure: boolean
  httpOnly: boolean
  sameSite?: string
  expiresAt?: number
  createdAt: number
}

type CookieSetOptions = SetCookieOptions & { url?: string }

const CLIENT_ROUTES_BRAND = Symbol.for("mushiki.routes")
const NATIVE_GET_SET_COOKIE =
  typeof (Headers.prototype as Headers & { getSetCookie?: unknown }).getSetCookie ===
  "function"
const SET_COOKIE_SPLIT_RE = /,(?=\s*[^;,=\s]+=)/

function hasClientRoutesBrand(value: object): boolean {
  return Boolean((value as any)[CLIENT_ROUTES_BRAND])
}

function readSetCookieHeaders(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] }
  if (NATIVE_GET_SET_COOKIE && headers instanceof Headers) {
    return headers.getSetCookie()
  }
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie()
  }
  const raw = headers.get("set-cookie")
  if (!raw) return []
  return raw.split(SET_COOKIE_SPLIT_RE)
}

function defaultCookiePath(pathname: string): string {
  if (!pathname.startsWith("/")) return "/"
  const last = pathname.lastIndexOf("/")
  if (last <= 0) return "/"
  return pathname.slice(0, last)
}

function domainMatches(hostname: string, domain: string, hostOnly: boolean): boolean {
  const host = hostname.toLowerCase()
  const target = domain.toLowerCase()
  if (host === target) return true
  return !hostOnly && host.endsWith("." + target)
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true
  if (!requestPath.startsWith(cookiePath)) return false
  return cookiePath.endsWith("/") || requestPath.charCodeAt(cookiePath.length) === 47
}

function decodeCookieValue(value: string): string {
  let raw = value.trim()
  if (raw.length >= 2 && raw.charCodeAt(0) === 34 && raw.charCodeAt(raw.length - 1) === 34) {
    raw = raw.slice(1, -1)
  }
  if (!raw.includes("%")) return raw
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function safeUrl(input: string): URL {
  return new URL(input, "http://localhost")
}

/**
 * Small RFC-6265-lite cookie jar for the in-memory test client. Stores cookies
 * per name/domain/path, honors expiry, path/domain matching, and Secure.
 */
export class CookieJar {
  private cookies: StoredCookie[] = []
  private sequence = 0

  /** Parse and store all `Set-Cookie` headers from a response. */
  addFromResponse(response: Response, requestUrl: string): void {
    const url = safeUrl(requestUrl)
    const values = readSetCookieHeaders(response)
    for (const value of values) this.addSetCookie(value, url)
  }

  private addSetCookie(header: string, url: URL): void {
    const parts = header.split(";")
    const pair = parts.shift() ?? ""
    const eq = pair.indexOf("=")
    if (eq <= 0) return
    const name = pair.slice(0, eq).trim()
    if (!name) return
    const value = pair.slice(eq + 1).trim()

    let path = defaultCookiePath(url.pathname)
    let domain = url.hostname.toLowerCase()
    let hostOnly = true
    let secure = false
    let httpOnly = false
    let sameSite: string | undefined
    let maxAge: number | undefined
    let expiresAt: number | undefined
    for (const part of parts) {
      const index = part.indexOf("=")
      const key = (index === -1 ? part : part.slice(0, index)).trim().toLowerCase()
      const attr = index === -1 ? "" : part.slice(index + 1).trim()
      if (key === "path" && attr.startsWith("/")) {
        path = attr
      } else if (key === "domain" && attr) {
        domain = attr.replace(/^\./, "").toLowerCase()
        hostOnly = false
      } else if (key === "secure") {
        secure = true
      } else if (key === "httponly") {
        httpOnly = true
      } else if (key === "samesite" && attr) {
        sameSite = attr
      } else if (key === "max-age") {
        const parsed = Number(attr)
        if (Number.isFinite(parsed)) maxAge = parsed
      } else if (key === "expires") {
        const parsed = Date.parse(attr)
        if (!Number.isNaN(parsed)) expiresAt = parsed
      }
    }
    if (maxAge !== undefined) {
      expiresAt = maxAge <= 0 ? 0 : Date.now() + maxAge * 1000
    }
    if (!domainMatches(url.hostname, domain, hostOnly)) return

    const keyMatches = (cookie: StoredCookie) =>
      cookie.name === name && cookie.domain === domain && cookie.path === path
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      this.cookies = this.cookies.filter((cookie) => !keyMatches(cookie))
      return
    }
    this.cookies = this.cookies.filter((cookie) => !keyMatches(cookie))
    this.cookies.push({
      name,
      value,
      domain,
      path,
      hostOnly,
      secure,
      httpOnly,
      sameSite,
      expiresAt,
      createdAt: this.sequence++,
    })
  }

  /** Build the `Cookie` request header for a URL (empty string when none). */
  headerFor(url: string): string {
    const target = safeUrl(url)
    const now = Date.now()
    this.cookies = this.cookies.filter(
      (cookie) => cookie.expiresAt === undefined || cookie.expiresAt > now,
    )
    const matching = this.cookies.filter((cookie) => {
      if (!domainMatches(target.hostname, cookie.domain, cookie.hostOnly)) return false
      if (!pathMatches(target.pathname, cookie.path)) return false
      if (
        cookie.secure &&
        target.protocol !== "https:" &&
        target.hostname !== "localhost" &&
        target.hostname !== "127.0.0.1"
      ) {
        return false
      }
      return true
    })
    if (matching.length === 0) return ""
    matching.sort((a, b) => b.path.length - a.path.length || a.createdAt - b.createdAt)
    return matching.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ")
  }

  /** Read a stored cookie value (decoded) by name, optionally scoped to a URL. */
  get(name: string, url?: string): string | undefined {
    const now = Date.now()
    let candidates = this.cookies.filter(
      (cookie) =>
        cookie.name === name && (cookie.expiresAt === undefined || cookie.expiresAt > now),
    )
    if (url !== undefined) {
      const target = safeUrl(url)
      candidates = candidates.filter(
        (cookie) =>
          domainMatches(target.hostname, cookie.domain, cookie.hostOnly) &&
          pathMatches(target.pathname, cookie.path),
      )
    }
    const found = candidates.sort((a, b) => b.path.length - a.path.length)[0]
    return found ? decodeCookieValue(found.value) : undefined
  }

  /** Store a cookie directly, matching `setCookie()` option semantics. */
  set(name: string, value: string, options: CookieSetOptions = {}): void {
    const url = safeUrl(options.url ?? "http://localhost/")
    const domain = (options.domain ?? url.hostname).replace(/^\./, "").toLowerCase()
    const hostOnly = options.domain === undefined
    const path = options.path ?? defaultCookiePath(url.pathname)
    const expiresAt =
      options.maxAge !== undefined
        ? options.maxAge <= 0
          ? 0
          : Date.now() + options.maxAge * 1000
        : options.expires?.getTime()
    const existing = this.cookies.find(
      (cookie) => cookie.name === name && cookie.domain === domain && cookie.path === path,
    )
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      this.cookies = this.cookies.filter(
        (cookie) => !(cookie.name === name && cookie.domain === domain && cookie.path === path),
      )
      return
    }
    const next: StoredCookie = {
      name,
      value,
      domain,
      path,
      hostOnly,
      secure: options.secure === true,
      httpOnly: options.httpOnly === true,
      sameSite: options.sameSite,
      expiresAt,
      createdAt: existing?.createdAt ?? this.sequence++,
    }
    this.cookies = this.cookies.filter(
      (cookie) => !(cookie.name === name && cookie.domain === domain && cookie.path === path),
    )
    this.cookies.push(next)
  }

  /** Remove cookies with this name (optionally only matching a URL). */
  delete(name: string, url?: string): boolean {
    const before = this.cookies.length
    if (url === undefined) {
      this.cookies = this.cookies.filter((cookie) => cookie.name !== name)
    } else {
      const target = safeUrl(url)
      this.cookies = this.cookies.filter(
        (cookie) =>
          !(
            cookie.name === name &&
            domainMatches(target.hostname, cookie.domain, cookie.hostOnly) &&
            pathMatches(target.pathname, cookie.path)
          ),
      )
    }
    return this.cookies.length !== before
  }

  /** Remove all stored cookies. */
  clear(): void {
    this.cookies = []
  }

  /** Number of non-expired stored cookies. */
  get size(): number {
    const now = Date.now()
    this.cookies = this.cookies.filter(
      (cookie) => cookie.expiresAt === undefined || cookie.expiresAt > now,
    )
    return this.cookies.length
  }
}

export function createCookieJar(): CookieJar {
  return new CookieJar()
}

function resolveJar(option: TestClientOptions["cookies"]): CookieJar | undefined {
  if (option === false) return undefined
  if (option === undefined || option === true) return new CookieJar()
  if (option instanceof CookieJar) return option
  throw new TypeError("createTestClient cookies must be a boolean or CookieJar")
}

function resolveRedirectLimit(option: TestClientOptions["followRedirects"]): number {
  if (option === undefined || option === false) return 0
  if (option === true) return 20
  if (typeof option === "number") {
    if (!Number.isInteger(option) || option < 0) {
      throw new TypeError("createTestClient followRedirects must be a non-negative integer")
    }
    return option
  }
  if (option === null || typeof option !== "object" || Array.isArray(option)) {
    throw new TypeError("createTestClient followRedirects must be a boolean, number, or object")
  }
  const maxHops = option.maxHops ?? 20
  if (!Number.isInteger(maxHops) || maxHops < 0) {
    throw new TypeError("createTestClient followRedirects.maxHops must be a non-negative integer")
  }
  return maxHops
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

function dropBodyHeaders(init: RequestInit): void {
  const headers = new Headers(init.headers as Bun.HeadersInit | undefined)
  headers.delete("content-type")
  headers.delete("content-length")
  headers.delete("transfer-encoding")
  init.headers = headers
}

function wrapTestFetch(
  baseFetch: FetchLike,
  jar: CookieJar | undefined,
  maxHops: number,
): FetchLike {
  return async (input, init) => {
    let url = input
    let baseInit: RequestInit = init ? { ...init } : {}
    let method = (baseInit.method ?? "GET").toUpperCase()
    let hops = 0

    while (true) {
      let requestInit = baseInit
      if (jar !== undefined) {
        const cookie = jar.headerFor(url)
        if (cookie) {
          const headers = new Headers(baseInit.headers as Bun.HeadersInit | undefined)
          const existing = headers.get("cookie")
          headers.set("cookie", existing ? `${existing}; ${cookie}` : cookie)
          requestInit = { ...baseInit, headers }
        }
      }

      const response = await baseFetch(url, requestInit)
      if (jar !== undefined) jar.addFromResponse(response, url)

      if (
        maxHops > 0 &&
        REDIRECT_STATUSES.has(response.status) &&
        requestInit.redirect !== "manual"
      ) {
        const location = response.headers.get("location")
        if (location) {
          if (hops >= maxHops) {
            response.body?.cancel().catch(() => {})
            throw new Error(`createTestClient exceeded ${maxHops} redirect hops`)
          }
          hops++
          const nextUrl = new URL(location, safeUrl(url)).href
          const nextInit: RequestInit = { ...baseInit }
          let nextMethod = method
          if (response.status === 303 && method !== "HEAD") {
            nextMethod = "GET"
          } else if ((response.status === 301 || response.status === 302) && method === "POST") {
            nextMethod = "GET"
          }
          if (nextMethod !== method) {
            delete nextInit.body
            dropBodyHeaders(nextInit)
          }
          nextInit.method = nextMethod
          if (nextMethod === "GET" || nextMethod === "HEAD") delete nextInit.body
          response.body?.cancel().catch(() => {})
          url = nextUrl
          baseInit = nextInit
          method = nextMethod
          continue
        }
      }
      return response
    }
  }
}

type CookieOptionOf<Options> = "cookies" extends keyof Options
  ? Options extends { cookies?: infer Cookies }
    ? Cookies
    : TestClientOptions["cookies"]
  : undefined

export function createTestClient<
  AppLike extends TestableApp,
  Routes extends ClientRoutes = never,
  Options extends TestClientOptions = {},
>(
  app: AppLike,
  options?: Options & { routes?: Routes },
): TestClient<
  [Routes] extends [never] ? RoutesOf<AppLike> : Routes,
  CookieOptionOf<Options>
>
export function createTestClient<Routes extends ClientRoutes = {}>(
  app: TestableApp,
  options: TestClientOptions & { cookies: false; routes?: Routes },
): TestClient<Routes, false>
export function createTestClient<Routes extends ClientRoutes = {}>(
  app: TestableApp,
  options: TestClientOptions & { cookies: CookieJar; routes?: Routes },
): TestClient<Routes, CookieJar>
export function createTestClient<Routes extends ClientRoutes = {}>(
  app: TestableApp,
  options?: TestClientOptions & { cookies?: true | undefined; routes?: Routes },
): TestClient<Routes, true>
export function createTestClient<Routes extends ClientRoutes = {}>(
  app: TestableApp,
  options?: TestClientOptions & { routes?: Routes },
): TestClient<Routes, boolean | CookieJar | undefined>
export function createTestClient<Routes extends ClientRoutes>(
  app: TestableApp,
  routes: Routes,
  options: TestClientOptions & { cookies: false },
): TestClient<Routes, false>
export function createTestClient<Routes extends ClientRoutes>(
  app: TestableApp,
  routes: Routes,
  options: TestClientOptions & { cookies: CookieJar },
): TestClient<Routes, CookieJar>
export function createTestClient<Routes extends ClientRoutes>(
  app: TestableApp,
  routes: Routes,
  options?: TestClientOptions & { cookies?: true | undefined },
): TestClient<Routes, true>
export function createTestClient<Routes extends ClientRoutes>(
  app: TestableApp,
  routes: Routes,
  options?: TestClientOptions,
): TestClient<Routes, boolean | CookieJar | undefined>
export function createTestClient(
  app: TestableApp,
  optionsOrRoutes?: (TestClientOptions & { routes?: ClientRoutes }) | ClientRoutes,
  maybeOptions?: TestClientOptions,
): Client<any> {
  if (
    app === null ||
    typeof app !== "object" ||
    typeof (app as TestableApp).request !== "function"
  ) {
    throw new TypeError("createTestClient requires an app with request()")
  }
  let options: TestClientOptions
  if (maybeOptions !== undefined) {
    if (
      optionsOrRoutes === null ||
      typeof optionsOrRoutes !== "object" ||
      Array.isArray(optionsOrRoutes)
    ) {
      throw new TypeError("createTestClient routes must be an object")
    }
    if (
      maybeOptions === null ||
      typeof maybeOptions !== "object" ||
      Array.isArray(maybeOptions)
    ) {
      throw new TypeError("createTestClient options must be an object")
    }
    validateTestClientOptions(maybeOptions)
    options = maybeOptions
  } else if (optionsOrRoutes === undefined || optionsOrRoutes === null) {
    options = {}
  } else if (typeof optionsOrRoutes !== "object" || Array.isArray(optionsOrRoutes)) {
    throw new TypeError("createTestClient options must be an object")
  } else if (hasClientRoutesBrand(optionsOrRoutes) || looksLikeRoutes(optionsOrRoutes)) {
    options = {}
  } else {
    validateTestClientOptions(optionsOrRoutes)
    options = optionsOrRoutes as TestClientOptions
  }
  const jar = resolveJar(options.cookies)
  const maxHops = resolveRedirectLimit(options.followRedirects)
  const baseFetch: FetchLike =
    options.fetch ??
    ((input, init) => app.request(input, init))
  const fetchImpl =
    jar !== undefined || maxHops > 0
      ? wrapTestFetch(baseFetch, jar, maxHops)
      : baseFetch
  const {
    cookies: _cookies,
    followRedirects: _followRedirects,
    fetch: _fetch,
    ...baseOptions
  } = options
  const clientOptions: ClientOptions = {
    ...baseOptions,
    fetch: fetchImpl,
  }
  if (optionsOrRoutes !== undefined && maybeOptions !== undefined) {
    clientOptions.routes = optionsOrRoutes as ClientRoutes
  }
  const client = createClient(clientOptions)
  if (jar !== undefined) {
    Object.defineProperty(client, "cookies", { value: jar, enumerable: true })
    Object.defineProperty(client, "jar", { value: jar, enumerable: true })
  }
  return client
}

export function testClient<
  AppLike extends TestableApp,
  Routes extends ClientRoutes = never,
  Options extends TestClientOptions = {},
>(
  app: AppLike,
  options?: Options & { routes?: Routes },
): TestClient<
  [Routes] extends [never] ? RoutesOf<AppLike> : Routes,
  CookieOptionOf<Options>
>
export function testClient<Routes extends ClientRoutes = {}>(
  app: TestableApp,
  options: TestClientOptions & { cookies: false; routes?: Routes },
): TestClient<Routes, false>
export function testClient<Routes extends ClientRoutes = {}>(
  app: TestableApp,
  options: TestClientOptions & { cookies: CookieJar; routes?: Routes },
): TestClient<Routes, CookieJar>
export function testClient<Routes extends ClientRoutes = {}>(
  app: TestableApp,
  options?: TestClientOptions & { cookies?: true | undefined; routes?: Routes },
): TestClient<Routes, true>
export function testClient<Routes extends ClientRoutes = {}>(
  app: TestableApp,
  options?: TestClientOptions & { routes?: Routes },
): TestClient<Routes, boolean | CookieJar | undefined>
export function testClient<Routes extends ClientRoutes>(
  app: TestableApp,
  routes: Routes,
  options: TestClientOptions & { cookies: false },
): TestClient<Routes, false>
export function testClient<Routes extends ClientRoutes>(
  app: TestableApp,
  routes: Routes,
  options: TestClientOptions & { cookies: CookieJar },
): TestClient<Routes, CookieJar>
export function testClient<Routes extends ClientRoutes>(
  app: TestableApp,
  routes: Routes,
  options?: TestClientOptions & { cookies?: true | undefined },
): TestClient<Routes, true>
export function testClient<Routes extends ClientRoutes>(
  app: TestableApp,
  routes: Routes,
  options?: TestClientOptions,
): TestClient<Routes, boolean | CookieJar | undefined>
export function testClient(
  app: TestableApp,
  optionsOrRoutes?: (TestClientOptions & { routes?: ClientRoutes }) | ClientRoutes,
  maybeOptions?: TestClientOptions,
): Client<any> {
  if (maybeOptions !== undefined) {
    return createTestClient(app, optionsOrRoutes as ClientRoutes, maybeOptions)
  }
  return createTestClient(app, optionsOrRoutes as TestClientOptions & { routes?: ClientRoutes })
}

function looksLikeRoutes(value: object): boolean {
  const keys = Object.keys(value)
  if (keys.length === 0) return false
  return keys.every((key) => key.startsWith("/"))
}

const TEST_CLIENT_OPTION_KEYS = [
  "baseUrl",
  "fetch",
  "headers",
  "credentials",
  "throwOnError",
  "routes",
  "cookies",
  "followRedirects",
] as const satisfies readonly (keyof TestClientOptions | "routes")[]

type _ExpectTrue<T extends true> = T
type _TestClientOptionKeysCovered = _ExpectTrue<
  Exclude<keyof TestClientOptions | "routes", (typeof TEST_CLIENT_OPTION_KEYS)[number]> extends never
    ? true
    : false
>

function validateTestClientOptions(value: object): void {
  for (const key of Object.keys(value)) {
    if (!(TEST_CLIENT_OPTION_KEYS as readonly string[]).includes(key)) {
      throw new TypeError(`unknown createTestClient option "${key}"`)
    }
  }
}
