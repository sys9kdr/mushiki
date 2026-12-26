/**
 * Type-safe RPC-style HTTP client for Mushiki routes.
 *
 * This module is intentionally standalone: it has no runtime imports from the
 * server entry or middleware modules (only type-only imports), so importing
 * `mushiki/client` never pulls the server runtime into a client bundle.
 *
 * Primary API: explicit path-literal methods (`client.get("/users/:id", {
 * params: { id } })`) plus a generic `call(method, path, options)`. Route
 * types can be supplied with an explicit `ClientRoutes` map, either as a type
 * argument or as a phantom route map value.
 */
import type {
  CanonicalResponseStatusKey,
  JsonSchema,
  RouteMeta,
  RouteOperationMeta,
} from "./route-meta.ts"
import type { TypedResponse } from "./response.ts"
import type { OutputOf, StandardSchemaV1 } from "./validate.ts"

export type { TypedResponse } from "./response.ts"

/**
 * Extracts whole-segment `:name` path parameters from a route path. Supports
 * multiple parameters, optional `:name?` segments, trailing slashes, repeated
 * names, and wildcard `*` segments (which contribute no parameters). Static
 * percent-encoded segments are left untouched; runtime substitution encodes
 * parameter values with `encodeURIComponent`.
 */
export type PathParams<P extends string> = Simplify<
  P extends `/${infer Rest}` ? PathParamsSegments<Rest> : PathParamsSegments<P>
>

/** Alias for {@link PathParams}. */
export type ExtractParams<P extends string> = PathParams<P>

type Simplify<T> = { [K in keyof T]: T[K] }

type MergeParams<A, B> = keyof A extends never
  ? B
  : keyof B extends never
    ? A
    : A & B

type PathParamsSegments<P extends string> = P extends `${infer Segment}/${infer Rest}`
  ? MergeParams<SegmentParam<Segment>, PathParamsSegments<Rest>>
  : SegmentParam<P>

type SegmentParam<S extends string> = S extends `:${infer Name}?`
  ? Name extends ""
    ? {}
    : { [K in Name]?: string }
  : S extends `:${infer Name}`
    ? Name extends ""
      ? {}
      : { [K in Name]: string }
    : {}

/**
 * Extracts the request input type of a Standard Schema V1 schema. Prefers
 * `~standard.types.input`, falling back to the declared `validate` output.
 */
export type InputOf<S> = S extends {
  readonly "~standard": { readonly types?: infer Types }
}
  ? NonNullable<Types> extends { readonly input: infer Input }
    ? Input
    : S extends StandardSchemaV1<any, infer Output>
      ? Output
      : never
  : S extends StandardSchemaV1<any, infer Output>
    ? Output
    : never

/** Output type of a response schema (Standard Schema output, otherwise unknown). */
export type ResponseOfSchema<S> = S extends StandardSchemaV1<any, any>
  ? OutputOf<S>
  : unknown

type ResponseEntrySchema<V> = V extends { schema?: infer S } ? S : V

type StatusDigit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"

type IsSuccessResponseKey<K extends PropertyKey> =
  CanonicalResponseStatusKey<K> extends "2XX"
    ? true
    : CanonicalResponseStatusKey<K> extends `2${StatusDigit}${StatusDigit}`
      ? true
      : false

type SuccessResponseSchemas<M> = M extends { responses?: infer R }
  ? R extends Record<string, unknown>
    ? {
        [K in keyof R]: IsSuccessResponseKey<K> extends true
          ? ResponseEntrySchema<R[K]>
          : never
      }[keyof R]
    : never
  : never

/** Response output inferred from a `RouteOperationMeta`/`RouteMeta` 2xx schema. */
export type ResponseOfRouteMeta<M> = [SuccessResponseSchemas<M>] extends [never]
  ? unknown
  : ResponseOfSchema<SuccessResponseSchemas<M>>

/** Response output inferred from a validation metadata object's `responseSchema`. */
export type ResponseOfValidation<V> = V extends { responseSchema?: infer S }
  ? ResponseOfSchema<S>
  : unknown

export type ClientMethod =
  | "get"
  | "post"
  | "put"
  | "patch"
  | "delete"
  | "head"
  | "options"

export type ClientMethodInput = ClientMethod | Uppercase<ClientMethod>

type MethodName<M extends ClientMethodInput> = Lowercase<M> extends ClientMethod
  ? Lowercase<M>
  : never

/**
 * Per-operation description in a route map. Request schemas are Standard
 * Schema V1 schemas; the response schema may also be a JSON Schema (typed as
 * `unknown` at the type level, matching `RouteMeta`).
 *
 * The `pathParams`, `handler`, `responseBody`, `state`, and `params` fields
 * are phantom metadata populated by `App` route registration (and ignored by
 * the client runtime). Explicit `defineClientRoutes()` maps may also provide
 * a `params` Standard Schema to refine path parameter inputs. Path-scoped
 * WebSocket routes use the separate `ws` entry ({@link ClientWsRouteSpec}).
 */
export type ClientRouteSpec = {
  query?: StandardSchemaV1
  body?: StandardSchemaV1
  headers?: StandardSchemaV1
  params?: StandardSchemaV1
  response?: StandardSchemaV1 | JsonSchema
  meta?: RouteOperationMeta | RouteMeta
  /** Path parameter keys/optionality accumulated from the route path. */
  pathParams?: object
  /** Raw handler/static return type accumulated from route registration. */
  handler?: unknown
  /** Response body inferred from a typed handler response, when available. */
  responseBody?: unknown
  /** Route handler state after route-level middleware composition. */
  state?: unknown
}

/**
 * Per-path metadata for a path-scoped WebSocket route (`wsRoute`/`ws`/
 * `websocket` with a path). WebSocket routes are not HTTP client methods, so
 * they live under `ws` instead of widening {@link ClientMethod}.
 */
export type ClientWsRouteSpec = {
  /** Path parameter keys/optionality accumulated from the route path. */
  pathParams?: object
  /** Route handler state after route-level middleware composition. */
  state?: unknown
  /** The registered WebSocket handlers object type. */
  handler?: unknown
  /** Per-connection `ws.data.data` type inferred from the route's `data`. */
  data?: unknown
  meta?: RouteOperationMeta | RouteMeta
}

/** Per-path route entry (methods plus optional path-level metadata). */
export type ClientPathRoutes = Partial<Record<ClientMethod, ClientRouteSpec>> & {
  meta?: RouteOperationMeta | RouteMeta
  ws?: ClientWsRouteSpec
}

/** Explicit route map for `createClient<Routes>()` / `createTestClient<Routes>()`. */
export type ClientRoutes = Record<string, ClientPathRoutes>

/** Anything accepted as a route-map source: a route map or an App-like type. */
export type ClientRouteSource =
  | ClientRoutes
  | { readonly __mushikiRoutes?: (route: any) => void }

/** Extracts the phantom route map from an `App` type (or returns a route map). */
export type RoutesOf<T> = T extends {
  readonly __mushikiRoutes?: (route: infer R) => void
}
  ? R extends ClientRoutes
    ? R
    : {}
  : T extends ClientRoutes
    ? T
    : {}

/** The typed client for an `App` type or explicit route map. */
export type ClientOf<T> = Client<RoutesOf<T>>

/** Extracts a typed response body from a handler or static route value. */
export type HandlerResponseBody<H> = H extends (...args: any[]) => infer R
  ? Awaited<R> extends infer V
    ? V extends { readonly __mushikiResponse?: infer T }
      ? T
      : never
    : never
  : H extends { readonly __mushikiResponse?: infer T }
    ? T
    : never

const CLIENT_ROUTES_BRAND = Symbol.for("mushiki.routes")

/**
 * Identity helper for declaring a phantom client route map. The returned map
 * is the same object and type, tagged with a non-enumerable symbol brand so
 * runtime route-map/options discrimination is unambiguous.
 */
export const defineClientRoutes = <const Routes extends ClientRoutes>(
  routes: Routes,
): Routes => {
  Object.defineProperty(routes, CLIENT_ROUTES_BRAND, { value: true })
  return routes
}

type RouteSpecOf<
  Routes extends ClientRoutes,
  P extends string,
  M extends ClientMethod,
> = P extends keyof Routes
  ? M extends keyof Routes[P]
    ? NonNullable<Routes[P][M]>
    : {}
  : {}

type SpecSchema<S, K extends string> = K extends keyof S ? NonNullable<S[K]> : never

type HasMetaResponse<M> = [SuccessResponseSchemas<M>] extends [never] ? false : true

type RouteSpecResponse<S> = "response" extends keyof S
  ? ResponseOfSchema<SpecSchema<S, "response">>
  : "meta" extends keyof S
    ? HasMetaResponse<SpecSchema<S, "meta">> extends true
      ? ResponseOfRouteMeta<SpecSchema<S, "meta">>
      : "responseBody" extends keyof S
        ? NonNullable<S["responseBody"]>
        : unknown
    : "responseBody" extends keyof S
      ? NonNullable<S["responseBody"]>
      : unknown

type RouteResponse<
  Routes extends ClientRoutes,
  P extends string,
  M extends ClientMethod,
> = RouteSpecResponse<RouteSpecOf<Routes, P, M>>

type MethodPaths<Routes extends ClientRoutes, M extends ClientMethod> = [
  keyof Routes,
] extends [never]
  ? string
  : Extract<
      {
        [P in keyof Routes]: M extends keyof Routes[P] ? P : never
      }[keyof Routes],
      string
    >

/** Value accepted for a path parameter by the runtime client. */
export type PathParamValue = string | number | boolean

type Scalar = PathParamValue

type ParamsForPath<P extends string> = string extends P
  ? Record<string, Scalar | undefined>
  : { [K in keyof PathParams<P>]: Scalar }

type RequiredKeys<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? never : K
}[keyof T]

export type QueryValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | Date
  | readonly (string | number | boolean)[]

export type QueryInput = URLSearchParams | string | Record<string, QueryValue>

export type ClientBody =
  | Bun.BodyInit
  | Record<string, unknown>
  | readonly unknown[]
  | number
  | boolean
  | null

type ParamsForSpec<S, P extends string> = "params" extends keyof S
  ? SchemaInputOr<SpecSchema<S, "params">, ParamsForPath<P>>
  : ParamsForPath<P>

type ParamsForRoute<
  Routes extends ClientRoutes,
  P extends string,
  M extends ClientMethod,
> = ParamsForSpec<RouteSpecOf<Routes, P, M>, P>

type HasRequiredRouteParams<
  Routes extends ClientRoutes,
  P extends string,
  M extends ClientMethod,
> = string extends P
  ? false
  : [RequiredKeys<ParamsForRoute<Routes, P, M>>] extends [never]
    ? false
    : true

type SchemaInputOr<S, Fallback> = [S] extends [never]
  ? Fallback
  : S extends StandardSchemaV1<any, any>
    ? InputOf<S>
    : Fallback

type QueryFor<S> = SchemaInputOr<SpecSchema<S, "query">, QueryInput>
type BodyFor<S> = SchemaInputOr<SpecSchema<S, "body">, ClientBody>
type HeadersFor<S> = SchemaInputOr<SpecSchema<S, "headers">, Bun.HeadersInit>

export type ParseMode = "json" | "text" | "blob" | "arrayBuffer" | "raw"

export type ClientRequestOptions<
  Params = Record<string, Scalar | undefined>,
  Query = QueryInput,
  Body = ClientBody,
  Headers = Bun.HeadersInit,
> = {
  params?: Params
  query?: Query
  body?: Body
  headers?: Headers
  signal?: AbortSignal
  credentials?: RequestInit["credentials"]
  mode?: RequestInit["mode"]
  redirect?: RequestInit["redirect"]
  cache?: RequestInit["cache"]
  referrer?: string
  referrerPolicy?: RequestInit["referrerPolicy"]
  integrity?: string
  keepalive?: boolean
  /** Response parsing mode; omitted returns a typed `ClientResponse`. */
  parse?: ParseMode
  /** Throw `ClientError` for HTTP 4xx/5xx responses. Defaults to true. */
  throwOnError?: boolean
}

export type ClientRequestOptionsFor<
  Routes extends ClientRoutes,
  P extends string,
  M extends ClientMethod,
> = ClientRequestOptions<
  ParamsForRoute<Routes, P, M>,
  QueryFor<RouteSpecOf<Routes, P, M>>,
  BodyFor<RouteSpecOf<Routes, P, M>>,
  HeadersFor<RouteSpecOf<Routes, P, M>>
>

/** Parsed Server-Sent Events frame yielded by `client.sse()`. */
export type ClientSseEvent = {
  event?: string
  data: string
  id?: string
  retry?: number
}

/** Options for `client.sse()`: request options plus an optional `Last-Event-ID`. */
export type ClientSseRequestOptionsFor<
  Routes extends ClientRoutes,
  P extends string,
> = ClientRequestOptionsFor<Routes, P, "get"> & { lastEventId?: string }

type ParamsKeys<
  Routes extends ClientRoutes,
  P extends string,
  M extends ClientMethod,
> = string extends P ? string : keyof ParamsForRoute<Routes, P, M>

type HasExtraParams<
  O,
  Routes extends ClientRoutes,
  P extends string,
  M extends ClientMethod,
> = O extends { params: infer Params }
  ? Params extends object
    ? Exclude<keyof Params, ParamsKeys<Routes, P, M>> extends never
      ? false
      : true
    : false
  : false

type ExactOptions<
  O,
  Routes extends ClientRoutes,
  P extends string,
  M extends ClientMethod,
> = HasExtraParams<O, Routes, P, M> extends true ? never : O

type ArgsFor<
  O,
  Routes extends ClientRoutes,
  P extends string,
  M extends ClientMethod,
> = HasRequiredRouteParams<Routes, P, M> extends true
  ? [options: ExactOptions<O, Routes, P, M>]
  : [options?: ExactOptions<O, Routes, P, M>]

type ParseOption<O> = O extends { parse: infer P } ? P : undefined

export type ParseResult<Mode, T> = Mode extends "json"
  ? T
  : Mode extends "text"
    ? string
    : Mode extends "blob"
      ? Blob
      : Mode extends "arrayBuffer"
        ? ArrayBuffer
        : Mode extends "raw"
          ? Response
          : ClientResponse<T>

type MethodResult<O, T> = ParseResult<ParseOption<O>, T>

/** A real `Response` whose `json()` is typed as the route's response body. */
export type ClientResponse<T = unknown> = Omit<Response, "json"> & {
  json<U = T>(): Promise<U>
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type ClientOptions = {
  /** Base URL. May include a path prefix (e.g. `https://api.test/api`). */
  baseUrl?: string
  /** Fetch implementation override (defaults to the global `fetch`). */
  fetch?: FetchLike
  /** Default headers merged into every request. */
  headers?: Bun.HeadersInit
  credentials?: RequestInit["credentials"]
  /** Default for `throwOnError` (true). */
  throwOnError?: boolean
  /** Phantom route map or App-like source (also accepted as the first argument). */
  routes?: ClientRouteSource
}

export type Client<Routes extends ClientRoutes = {}> = {
  call<
    M extends ClientMethodInput,
    P extends MethodPaths<Routes, MethodName<M>>,
    O extends ClientRequestOptionsFor<Routes, P, MethodName<M>> = ClientRequestOptionsFor<
      Routes,
      P,
      MethodName<M>
    >,
  >(
    method: M,
    path: P,
    ...args: ArgsFor<O, Routes, P, MethodName<M>>
  ): Promise<MethodResult<O, RouteResponse<Routes, P, MethodName<M>>>>
  get<
    P extends MethodPaths<Routes, "get">,
    O extends ClientRequestOptionsFor<Routes, P, "get"> = ClientRequestOptionsFor<
      Routes,
      P,
      "get"
    >,
  >(
    path: P,
    ...args: ArgsFor<O, Routes, P, "get">
  ): Promise<MethodResult<O, RouteResponse<Routes, P, "get">>>
  post<
    P extends MethodPaths<Routes, "post">,
    O extends ClientRequestOptionsFor<Routes, P, "post"> = ClientRequestOptionsFor<
      Routes,
      P,
      "post"
    >,
  >(
    path: P,
    ...args: ArgsFor<O, Routes, P, "post">
  ): Promise<MethodResult<O, RouteResponse<Routes, P, "post">>>
  put<
    P extends MethodPaths<Routes, "put">,
    O extends ClientRequestOptionsFor<Routes, P, "put"> = ClientRequestOptionsFor<
      Routes,
      P,
      "put"
    >,
  >(
    path: P,
    ...args: ArgsFor<O, Routes, P, "put">
  ): Promise<MethodResult<O, RouteResponse<Routes, P, "put">>>
  patch<
    P extends MethodPaths<Routes, "patch">,
    O extends ClientRequestOptionsFor<Routes, P, "patch"> = ClientRequestOptionsFor<
      Routes,
      P,
      "patch"
    >,
  >(
    path: P,
    ...args: ArgsFor<O, Routes, P, "patch">
  ): Promise<MethodResult<O, RouteResponse<Routes, P, "patch">>>
  delete<
    P extends MethodPaths<Routes, "delete">,
    O extends ClientRequestOptionsFor<Routes, P, "delete"> = ClientRequestOptionsFor<
      Routes,
      P,
      "delete"
    >,
  >(
    path: P,
    ...args: ArgsFor<O, Routes, P, "delete">
  ): Promise<MethodResult<O, RouteResponse<Routes, P, "delete">>>
  head<
    P extends MethodPaths<Routes, "head">,
    O extends ClientRequestOptionsFor<Routes, P, "head"> = ClientRequestOptionsFor<
      Routes,
      P,
      "head"
    >,
  >(
    path: P,
    ...args: ArgsFor<O, Routes, P, "head">
  ): Promise<MethodResult<O, RouteResponse<Routes, P, "head">>>
  options<
    P extends MethodPaths<Routes, "options">,
    O extends ClientRequestOptionsFor<Routes, P, "options"> = ClientRequestOptionsFor<
      Routes,
      P,
      "options"
    >,
  >(
    path: P,
    ...args: ArgsFor<O, Routes, P, "options">
  ): Promise<MethodResult<O, RouteResponse<Routes, P, "options">>>
  /** Consume a GET `text/event-stream` response as parsed SSE events. */
  sse<
    P extends MethodPaths<Routes, "get">,
    O extends ClientSseRequestOptionsFor<Routes, P> = ClientSseRequestOptionsFor<Routes, P>,
  >(
    path: P,
    ...args: ArgsFor<O, Routes, P, "get">
  ): AsyncIterable<ClientSseEvent>
  /** Consume a GET response body as raw `Uint8Array` chunks. */
  stream<
    P extends MethodPaths<Routes, "get">,
    O extends ClientRequestOptionsFor<Routes, P, "get"> = ClientRequestOptionsFor<
      Routes,
      P,
      "get"
    >,
  >(
    path: P,
    ...args: ArgsFor<O, Routes, P, "get">
  ): AsyncIterable<Uint8Array>
}

export type ClientErrorInit = {
  status: number
  code: string
  message: string
  issues?: unknown
  body?: unknown
  response: Response
  cause?: unknown
}

/** Structured HTTP error parsed from Mushiki's unified error envelope. */
export class ClientError extends Error {
  readonly status: number
  readonly code: string
  readonly issues: unknown
  readonly body: unknown
  readonly response: Response

  constructor(init: ClientErrorInit) {
    super(init.message, init.cause !== undefined ? { cause: init.cause } : undefined)
    this.name = "ClientError"
    this.status = init.status
    this.code = init.code
    this.issues = init.issues
    this.body = init.body
    this.response = init.response
  }
}

export function isClientError(error: unknown): error is ClientError {
  return error instanceof ClientError
}

function isObj(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(message: string): never {
  throw new TypeError(message)
}

const CLIENT_OPTION_KEYS = [
  "baseUrl",
  "fetch",
  "headers",
  "credentials",
  "throwOnError",
  "routes",
] as const satisfies readonly (keyof ClientOptions)[]

type _ExpectTrue<T extends true> = T
type _ClientOptionKeysCovered = _ExpectTrue<
  Exclude<keyof ClientOptions, (typeof CLIENT_OPTION_KEYS)[number]> extends never
    ? true
    : false
>

function looksLikeRouteMap(value: Record<string, any>): boolean {
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every((key) => key.startsWith("/"))
}

function parseClientOptions(value: Record<string, any>): ClientOptions {
  for (const key of Object.keys(value)) {
    if (!(CLIENT_OPTION_KEYS as readonly string[]).includes(key)) {
      fail(`unknown client option "${key}"`)
    }
  }
  return value as ClientOptions
}

export function createClient<Source extends ClientRouteSource = {}>(
  options?: Omit<ClientOptions, "routes"> & { routes?: Source },
): Client<RoutesOf<Source>>
export function createClient<Source extends ClientRouteSource>(
  routes: Source,
  options?: ClientOptions,
): Client<RoutesOf<Source>>
export function createClient(
  optionsOrRoutes?: ClientOptions | ClientRouteSource,
  maybeOptions?: ClientOptions,
): Client<any> {
  let options: ClientOptions
  if (maybeOptions !== undefined) {
    if (!isObj(optionsOrRoutes)) fail("createClient routes must be an object")
    if (!isObj(maybeOptions)) fail("client options must be an object")
    options = parseClientOptions(maybeOptions)
  } else if (optionsOrRoutes === undefined) {
    options = {}
  } else if (isObj(optionsOrRoutes)) {
    options = (optionsOrRoutes as any)[CLIENT_ROUTES_BRAND]
      ? {}
      : looksLikeRouteMap(optionsOrRoutes)
        ? {}
        : parseClientOptions(optionsOrRoutes)
  } else {
    fail("createClient options must be an object")
  }
  return buildClient(options)
}

const REQUEST_INIT_KEYS = [
  "signal",
  "mode",
  "redirect",
  "cache",
  "referrer",
  "referrerPolicy",
  "integrity",
  "keepalive",
] as const satisfies readonly (keyof ClientRequestOptions)[]

const RESPONSE_PARSE_MODES = [
  "json",
  "text",
  "blob",
  "arrayBuffer",
] as const satisfies readonly Exclude<ParseMode, "raw">[]

function buildClient(options: ClientOptions): Client<any> {
  const rawBaseUrl = options.baseUrl ?? "http://localhost"
  if (typeof rawBaseUrl !== "string") {
    fail("client baseUrl must be a string")
  }
  const baseUrl = rawBaseUrl.trim()
  let basePrefix = ""
  let baseQuery = ""
  let baseHash = ""
  if (baseUrl !== "") {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(baseUrl)) {
      const url = new URL(baseUrl)
      const basePath = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "")
      const auth =
        url.username || url.password
          ? `${url.username}${url.password ? `:${url.password}` : ""}@`
          : ""
      basePrefix = `${url.protocol}//${auth}${url.host}${basePath}`
      baseQuery = url.search.slice(1)
      baseHash = url.hash
    } else {
      const hashIndex = baseUrl.indexOf("#")
      baseHash = hashIndex === -1 ? "" : baseUrl.slice(hashIndex)
      const [basePathPart, query = ""] = (
        hashIndex === -1 ? baseUrl : baseUrl.slice(0, hashIndex)
      ).split("?", 2)
      basePrefix = basePathPart === "/" ? "" : basePathPart!.replace(/\/+$/, "")
      baseQuery = query
    }
  }
  if (options.fetch !== undefined && typeof options.fetch !== "function") {
    fail("client fetch must be a function")
  }
  const fetchImpl: FetchLike =
    options.fetch ?? ((input, init) => fetch(input, init))
  const defaultHeaders = new Headers(options.headers)
  const defaultThrowOnError = options.throwOnError ?? true
  if (typeof defaultThrowOnError !== "boolean") {
    fail("client throwOnError must be a boolean")
  }
  const credentials = options.credentials

  const prepare = (method: string, path: string, requestOptions?: unknown) => {
    if (typeof path !== "string" || !path.startsWith("/")) {
      fail(`client path must start with "/"`)
    }
    if (path.includes("#")) {
      fail(
        `client path must not contain a hash`,
      )
    }
    const segments = path.split("/")
    for (const segment of segments) {
      if (segment.includes("?") && !/^:[^/?]+\?$/.test(segment)) {
        fail(
          `client path must not contain a query`,
        )
      }
    }
    if (requestOptions !== undefined && !isObj(requestOptions)) {
      fail("client request options must be an object")
    }
    const opts = (requestOptions ?? {}) as ClientRequestOptions<any, any, any, any> & {
      lastEventId?: unknown
    }
    const urlPath = substitutePath(segments, opts.params)
    const query = buildQuery(opts.query)
    const fullQuery = baseQuery && query ? `${baseQuery}&${query}` : baseQuery || query
    const url = `${basePrefix}${urlPath}${fullQuery ? `?${fullQuery}` : ""}${baseHash}`
    const headers = mergeHeaders(defaultHeaders, opts.headers)
    let body: Bun.BodyInit | undefined
    if (opts.body !== undefined) {
      if (method === "GET" || method === "HEAD") {
        fail(`${method} requests cannot have a body`)
      }
      body = prepareBody(opts.body, headers)
    }
    const init: RequestInit = { method, headers }
    if (body !== undefined) init.body = body
    const resolvedCredentials = opts.credentials ?? credentials
    if (resolvedCredentials !== undefined) init.credentials = resolvedCredentials
    for (const key of REQUEST_INIT_KEYS) {
      if (opts[key] !== undefined) (init as any)[key] = opts[key]
    }
    return { url, init, opts }
  }

  const open = async (url: string, init: RequestInit, opts: { throwOnError?: boolean }) => {
    const response = await fetchImpl(url, init)
    if (response.status >= 400 && (opts.throwOnError ?? defaultThrowOnError)) {
      throw await createClientError(response)
    }
    return response
  }

  const consume = (
    path: string,
    requestOptions: unknown,
    isSse: boolean,
  ): AsyncIterable<any> => {
    const { url, init, opts } = prepare("GET", path, requestOptions)
    if (isSse && opts.lastEventId !== undefined) {
      if (typeof opts.lastEventId !== "string") {
        fail("client lastEventId must be a string")
      }
      (init.headers as Headers).set("last-event-id", opts.lastEventId)
    }
    const signal = init.signal as AbortSignal | undefined
    return (async function* () {
      const response = await open(url, init, opts)
      if (!isSse) {
        yield* bodyChunks(response, signal)
        return
      }
      const type = (response.headers.get("content-type") ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase()
      if (type !== "text/event-stream") {
        response.body?.cancel().catch(() => {})
        fail("client.sse expected text/event-stream")
      }
      yield* parseSse(bodyChunks(response, signal))
    })()
  }

  const request = (
    method: string,
    path: string,
    requestOptions?: unknown,
  ): Promise<unknown> => {
    const { url, init, opts } = prepare(method, path, requestOptions)
    return open(url, init, opts).then((response) => {
      if (opts.parse === undefined) {
        return response as ClientResponse<unknown>
      }
      return parseResponse(response, opts.parse)
    })
  }

  const client: Record<string, any> = {
    call(method: string, path: string, ...rest: unknown[]) {
      const normalized = typeof method === "string" ? method.toUpperCase() : ""
      if (!(METHODS as readonly string[]).includes(normalized)) {
        fail(
          `client method must be one of ${METHODS.join(", ")}`,
        )
      }
      return request(normalized, path, rest[0])
    },
    sse(path: string, ...rest: unknown[]) {
      return consume(path, rest[0], true)
    },
    stream(path: string, ...rest: unknown[]) {
      return consume(path, rest[0], false)
    },
  }
  for (const method of METHODS) {
    client[method.toLowerCase()] = (path: string, ...rest: unknown[]) =>
      request(method, path, rest[0])
  }
  return client as unknown as Client<any>
}

const METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const satisfies readonly Uppercase<ClientMethod>[]

type _MethodsCovered = _ExpectTrue<
  Exclude<Uppercase<ClientMethod>, (typeof METHODS)[number]> extends never ? true : false
>

function substitutePath(segments: readonly string[], params: unknown): string {
  if (params != null && !isObj(params)) {
    fail("client path params must be an object")
  }
  const values = (params ?? {}) as Record<string, unknown>
  const output: string[] = []
  const names = new Set<string>()
  for (const segment of segments) {
    if (!segment.startsWith(":") || segment.length < 2) {
      output.push(segment)
      continue
    }
    let name = segment.slice(1)
    let optional = false
    if (name.endsWith("?")) {
      optional = true
      name = name.slice(0, -1)
    }
    if (name === "") {
      fail(`invalid path parameter ${JSON.stringify(segment)}`)
    }
    names.add(name)
    const value = Object.hasOwn(values, name) ? values[name] : undefined
    if (value == null) {
      if (optional) continue
      fail(`missing path parameter "${name}"`)
    }
    if (!["string", "number", "boolean"].includes(typeof value)) {
      fail(`path parameter "${name}" must be a string, number, or boolean`)
    }
    const text = String(value)
    if (text === "." || text === "..") {
      fail(
        `path parameter "${name}" cannot be "." or ".."`,
      )
    }
    output.push(encodeURIComponent(text))
  }
  for (const key of Object.keys(values)) {
    if (!names.has(key)) {
      fail(`unexpected path parameter "${key}"`)
    }
  }
  return output.join("/") || "/"
}

function buildQuery(query: unknown): string {
  if (query == null) return ""
  if (query instanceof URLSearchParams) return query.toString()
  if (typeof query === "string") {
    return query.startsWith("?") ? query.slice(1) : query
  }
  if (!isObj(query)) {
    fail("client query must be an object")
  }
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item != null) {
        params.append(key, serializeQueryValue(item))
      }
    }
  }
  return params.toString()
}

function serializeQueryValue(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value)
  }
  fail("unsupported query value")
}

function mergeHeaders(base: Headers, extra: unknown): Headers {
  const headers = new Headers(base)
  if (extra == null) return headers
  if (extra instanceof Headers) {
    extra.forEach((value, key) => headers.set(key, value))
    return headers
  }
  if (Array.isArray(extra)) {
    const seen = new Set<string>()
    for (const pair of extra) {
      if (Array.isArray(pair) && pair.length > 1) {
        const key = String(pair[0])
        const normalized = key.toLowerCase()
        if (!seen.has(normalized)) {
          seen.add(normalized)
          headers.delete(key)
        }
        headers.append(key, String(pair[1]))
      }
    }
    return headers
  }
  if (!isObj(extra)) fail("client headers must be HeadersInit or an object")
  for (const [key, value] of Object.entries(extra)) {
    if (value == null) continue
    headers.delete(key)
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item != null) headers.append(key, String(item))
    }
  }
  return headers
}

function prepareBody(body: unknown, headers: Headers): Bun.BodyInit {
  const setType = (type: string) => {
    if (!headers.has("content-type")) headers.set("content-type", type)
  }
  if (typeof body === "string" || body instanceof Blob) {
    const type = typeof body === "string" ? "text/plain;charset=UTF-8" : body.type
    if (type) setType(type)
    return body
  }
  if (body instanceof FormData) return body
  if (body instanceof URLSearchParams) {
    setType("application/x-www-form-urlencoded;charset=UTF-8")
    return body
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    setType("application/octet-stream")
    return body as Bun.BodyInit
  }
  if (body instanceof ReadableStream) return body as Bun.BodyInit
  setType("application/json; charset=utf-8")
  const text = JSON.stringify(body)
  if (text === undefined) fail("client body is not JSON-serializable")
  return text
}

async function createClientError(response: Response): Promise<ClientError> {
  const contentType = response.headers.get("content-type") ?? ""
  let text = ""
  try {
    text = await response.text()
  } catch {}
  let body: unknown = text
  let parsed: any
  if (text) {
    const trimmed = text.trimStart()
    const first = trimmed[0]
    if (
      contentType.toLowerCase().includes("json") ||
      first === "{" ||
      first === "["
    ) {
      try {
        parsed = JSON.parse(text)
        body = parsed
      } catch {}
    }
  }
  let code = `http_${response.status}`
  let message = text || response.statusText || `HTTP ${response.status}`
  let issues: unknown
  const envelope = parsed?.error
  if (envelope && typeof envelope === "object") {
    if (typeof envelope.code === "string" && envelope.code) code = envelope.code
    if (typeof envelope.message === "string" && envelope.message) message = envelope.message
    if (envelope.issues !== undefined) issues = envelope.issues
  }
  return new ClientError({
    status: response.status,
    code,
    message,
    issues,
    body,
    response,
  })
}

async function* bodyChunks(
  response: Response,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = response.body?.getReader()
  if (!reader) return
  let aborted = false
  const onAbort = () => {
    aborted = true
    reader.cancel(signal!.reason).catch(() => {})
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  if (signal?.aborted) onAbort()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (aborted) throw signal!.reason
      if (done) return
      yield value
    }
  } finally {
    signal?.removeEventListener("abort", onAbort)
    try {
      await reader.cancel()
    } catch {}
    reader.releaseLock()
  }
}

async function* parseSse(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<ClientSseEvent> {
  const decoder = new TextDecoder()
  let buffer = ""
  let data: string | null = null
  let fields: Partial<ClientSseEvent> = {}
  const events = (eof: boolean): ClientSseEvent[] => {
    const out: ClientSseEvent[] = []
    for (;;) {
      const index = buffer.search(/[\r\n]/)
      if (index < 0) break
      const cr = buffer[index] === "\r"
      if (cr && index === buffer.length - 1 && !eof) break
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + (cr && buffer[index + 1] === "\n" ? 2 : 1))
      if (line === "") {
        if (data !== null) out.push({ data, ...fields })
        data = null
        fields = {}
      } else {
        const colon = line.indexOf(":")
        const field = colon < 0 ? line : line.slice(0, colon)
        let value = colon < 0 ? "" : line.slice(colon + 1)
        if (value[0] === " ") value = value.slice(1)
        if (field === "data") data = data === null ? value : `${data}\n${value}`
        else if (field === "event") fields.event = value
        else if (field === "id") {
          if (!value.includes("\0")) fields.id = value
        } else if (field === "retry" && /^\d{1,15}$/.test(value)) {
          fields.retry = Number(value)
        }
      }
    }
    return out
  }
  for await (const chunk of chunks) {
    buffer += decoder.decode(chunk, { stream: true })
    yield* events(false)
  }
  buffer += decoder.decode()
  yield* events(true)
}

export function parseJson<T = unknown>(response: Response): Promise<T> {
  return response.json() as Promise<T>
}

export function parseText(response: Response): Promise<string> {
  return response.text()
}

export function parseBlob(response: Response): Promise<Blob> {
  return response.blob()
}

export function parseArrayBuffer(response: Response): Promise<ArrayBuffer> {
  return response.arrayBuffer()
}

export function parseResponse<T = unknown>(
  response: Response,
  mode: "json",
): Promise<T>
export function parseResponse(response: Response, mode: "text"): Promise<string>
export function parseResponse(response: Response, mode: "blob"): Promise<Blob>
export function parseResponse(response: Response, mode: "arrayBuffer"): Promise<ArrayBuffer>
export function parseResponse(response: Response, mode: "raw"): Promise<Response>
export function parseResponse<T = unknown>(
  response: Response,
  mode: ParseMode,
): Promise<T | string | Blob | ArrayBuffer | Response>
export async function parseResponse(
  response: Response,
  mode: ParseMode,
): Promise<unknown> {
  if (mode === "raw") return response
  if (!(RESPONSE_PARSE_MODES as readonly string[]).includes(mode)) {
    fail("unsupported client parse mode")
  }
  return (response as any)[mode]()
}
