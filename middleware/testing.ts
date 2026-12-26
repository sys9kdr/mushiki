/**
 * In-memory test client built on `app.request()`.
 *
 * No server or socket is started: requests are dispatched through the app's
 * in-process matcher with the same path-literal API, query/body handling,
 * parsing helpers, and typed route-map support as `mushiki/client`.
 */
import type {
  Client,
  ClientOptions,
  ClientRoutes,
  FetchLike,
  RoutesOf,
} from "./client.ts"
import { createClient } from "./client.ts"

/** Minimal app surface required by the in-memory test client. */
export type TestableApp = {
  request(input: string | Request, init?: RequestInit): Promise<Response>
  /** Optional `inspect()` surface (root and tiny apps both provide it). */
  inspect?: () => unknown[]
}

export type TestClientOptions = Omit<ClientOptions, "fetch" | "routes"> & {
  /** Override the in-process fetch implementation (defaults to `app.request`). */
  fetch?: FetchLike
}

export function createTestClient<
  AppLike extends TestableApp,
  Routes extends ClientRoutes = never,
>(
  app: AppLike,
  options?: TestClientOptions & { routes?: Routes },
): Client<[Routes] extends [never] ? RoutesOf<AppLike> : Routes>
export function createTestClient<Routes extends ClientRoutes = {}>(
  app: TestableApp,
  options?: TestClientOptions & { routes?: Routes },
): Client<Routes>
export function createTestClient<Routes extends ClientRoutes>(
  app: TestableApp,
  routes: Routes,
  options?: TestClientOptions,
): Client<Routes>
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
    options = maybeOptions
  } else if (
    optionsOrRoutes !== null &&
    typeof optionsOrRoutes === "object" &&
    !Array.isArray(optionsOrRoutes) &&
    looksLikeRoutes(optionsOrRoutes)
  ) {
    options = {}
  } else {
    options = (optionsOrRoutes as TestClientOptions | undefined) ?? {}
  }
  const fetchImpl: FetchLike =
    options.fetch ??
    ((input, init) => app.request(input, init))
  const clientOptions: ClientOptions = {
    ...options,
    fetch: fetchImpl,
  }
  if (optionsOrRoutes !== undefined && maybeOptions !== undefined) {
    clientOptions.routes = optionsOrRoutes as ClientRoutes
  }
  return createClient(clientOptions)
}

export function testClient<
  AppLike extends TestableApp,
  Routes extends ClientRoutes = never,
>(
  app: AppLike,
  options?: TestClientOptions & { routes?: Routes },
): Client<[Routes] extends [never] ? RoutesOf<AppLike> : Routes>
export function testClient<Routes extends ClientRoutes = {}>(
  app: TestableApp,
  options?: TestClientOptions & { routes?: Routes },
): Client<Routes>
export function testClient<Routes extends ClientRoutes>(
  app: TestableApp,
  routes: Routes,
  options?: TestClientOptions,
): Client<Routes>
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
