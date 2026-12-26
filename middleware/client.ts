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

/** Identity helper for declaring a phantom client route map. */
export function defineClientRoutes<const Routes extends ClientRoutes>(
  routes: Routes,
): Routes {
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

const CLIENT_OPTION_KEYS = new Set([
  "baseUrl",
  "fetch",
  "headers",
  "credentials",
  "throwOnError",
  "routes",
])

function looksLikeRoutes(value: object): boolean {
  const keys = Object.keys(value)
  if (keys.length === 0) return false
  return keys.every((key) => key.startsWith("/"))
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
    if (
      optionsOrRoutes === null ||
      typeof optionsOrRoutes !== "object" ||
      Array.isArray(optionsOrRoutes)
    ) {
      throw new TypeError("createClient routes must be an object")
    }
    options = maybeOptions
  } else if (
    optionsOrRoutes !== null &&
    typeof optionsOrRoutes === "object" &&
    !Array.isArray(optionsOrRoutes) &&
    looksLikeRoutes(optionsOrRoutes)
  ) {
    options = {}
  } else if (optionsOrRoutes === undefined) {
    options = {}
  } else if (
    optionsOrRoutes !== null &&
    typeof optionsOrRoutes === "object" &&
    !Array.isArray(optionsOrRoutes)
  ) {
    const candidate = optionsOrRoutes as ClientOptions
    const keys = Object.keys(candidate)
    if (keys.length > 0 && !keys.some((key) => CLIENT_OPTION_KEYS.has(key))) {
      options = {}
    } else {
      options = candidate
    }
  } else {
    throw new TypeError("createClient options must be an object")
  }
  return buildClient(options)
}

function buildClient(options: ClientOptions): Client<any> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("client options must be an object")
  }
  const baseUrl = options.baseUrl ?? "http://localhost"
  if (typeof baseUrl !== "string") {
    throw new TypeError("client baseUrl must be a string")
  }
  if (options.fetch !== undefined && typeof options.fetch !== "function") {
    throw new TypeError("client fetch must be a function")
  }
  const fetchImpl: FetchLike =
    options.fetch ?? ((input, init) => fetch(input, init))
  const defaultHeaders = options.headers
  const defaultThrowOnError = options.throwOnError ?? true
  if (typeof defaultThrowOnError !== "boolean") {
    throw new TypeError("client throwOnError must be a boolean")
  }
  const credentials = options.credentials

  const request = (
    method: string,
    path: string,
    requestOptions?: unknown,
  ): Promise<unknown> => {
    if (typeof path !== "string" || !path.startsWith("/")) {
      throw new TypeError(`client path must start with "/": ${JSON.stringify(path)}`)
    }
    if (path.includes("#")) {
      throw new TypeError(
        `client path must not contain a hash; use the query option for query parameters: ${JSON.stringify(path)}`,
      )
    }
    for (const segment of path.split("/")) {
      if (!segment.includes("?")) continue
      if (/^:[^/?]+\?$/.test(segment)) continue
      throw new TypeError(
        `client path must not contain a query; use the query option: ${JSON.stringify(path)}`,
      )
    }
    if (
      requestOptions !== undefined &&
      (requestOptions === null || typeof requestOptions !== "object" || Array.isArray(requestOptions))
    ) {
      throw new TypeError("client request options must be an object")
    }
    const opts = (requestOptions ?? {}) as ClientRequestOptions<any, any, any, any>
    const urlPath = substitutePath(path, opts.params)
    const query = buildQuery(opts.query)
    const url = joinBaseUrl(baseUrl, urlPath, query)
    const headers = mergeHeaders(defaultHeaders, opts.headers)
    let body: Bun.BodyInit | undefined
    if (opts.body !== undefined) {
      if (method === "GET" || method === "HEAD") {
        throw new TypeError(`${method} requests cannot have a body`)
      }
      body = prepareBody(opts.body, headers)
    }
    const init: RequestInit = { method, headers }
    if (body !== undefined) init.body = body
    if (opts.signal !== undefined) init.signal = opts.signal
    const resolvedCredentials = opts.credentials ?? credentials
    if (resolvedCredentials !== undefined) init.credentials = resolvedCredentials
    if (opts.mode !== undefined) init.mode = opts.mode
    if (opts.redirect !== undefined) init.redirect = opts.redirect
    if (opts.cache !== undefined) init.cache = opts.cache
    if (opts.referrer !== undefined) init.referrer = opts.referrer
    if (opts.referrerPolicy !== undefined) init.referrerPolicy = opts.referrerPolicy
    if (opts.integrity !== undefined) init.integrity = opts.integrity
    if (opts.keepalive !== undefined) init.keepalive = opts.keepalive

    return fetchImpl(url, init).then(async (response) => {
      const throwOnError = opts.throwOnError ?? defaultThrowOnError
      if (response.status >= 400 && throwOnError) {
        throw await createClientError(response)
      }
      if (opts.parse === undefined) {
        return response as ClientResponse<unknown>
      }
      return parseResponse(response, opts.parse)
    })
  }

  const client = {
    call(method: string, path: string, ...rest: unknown[]) {
      const normalized = typeof method === "string" ? method.toUpperCase() : ""
      if (!VALID_METHODS.has(normalized)) {
        throw new TypeError(
          `client method must be one of GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS (got ${JSON.stringify(method)})`,
        )
      }
      return request(normalized, path, rest[0])
    },
    get(path: string, ...rest: unknown[]) {
      return request("GET", path, rest[0])
    },
    post(path: string, ...rest: unknown[]) {
      return request("POST", path, rest[0])
    },
    put(path: string, ...rest: unknown[]) {
      return request("PUT", path, rest[0])
    },
    patch(path: string, ...rest: unknown[]) {
      return request("PATCH", path, rest[0])
    },
    delete(path: string, ...rest: unknown[]) {
      return request("DELETE", path, rest[0])
    },
    head(path: string, ...rest: unknown[]) {
      return request("HEAD", path, rest[0])
    },
    options(path: string, ...rest: unknown[]) {
      return request("OPTIONS", path, rest[0])
    },
  }
  return client as unknown as Client<any>
}

const VALID_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])

function substitutePath(path: string, params: unknown): string {
  if (params !== undefined && params !== null) {
    if (typeof params !== "object" || Array.isArray(params)) {
      throw new TypeError("client path params must be an object")
    }
  }
  const values = (params ?? {}) as Record<string, unknown>
  const segments = path.split("/")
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
      throw new TypeError(`invalid path parameter segment ${JSON.stringify(segment)} in ${path}`)
    }
    names.add(name)
    const value = Object.hasOwn(values, name) ? values[name] : undefined
    if (value === undefined || value === null) {
      if (optional) continue
      throw new TypeError(`missing path parameter "${name}" for ${path}`)
    }
    if (
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    ) {
      throw new TypeError(`path parameter "${name}" must be a string, number, or boolean`)
    }
    const text = String(value)
    if (text === "." || text === "..") {
      throw new TypeError(
        `path parameter "${name}" cannot be "." or ".." because URL normalization removes dot segments`,
      )
    }
    output.push(encodeURIComponent(text))
  }
  for (const key of Object.keys(values)) {
    if (!names.has(key)) {
      throw new TypeError(`unexpected path parameter "${key}" for ${path}`)
    }
  }
  const result = output.join("/")
  return result === "" ? "/" : result
}

function buildQuery(query: unknown): string {
  if (query === undefined || query === null) return ""
  if (query instanceof URLSearchParams) return query.toString()
  if (typeof query === "string") {
    return query.startsWith("?") ? query.slice(1) : query
  }
  if (typeof query !== "object" || Array.isArray(query)) {
    throw new TypeError("client query must be an object, URLSearchParams, or string")
  }
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined || item === null) continue
        params.append(key, serializeQueryValue(item))
      }
      continue
    }
    params.append(key, serializeQueryValue(value))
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
  throw new TypeError(`unsupported query value for key (got ${typeof value})`)
}

function joinBaseUrl(baseUrl: string, path: string, query: string): string {
  const base = baseUrl.trim()
  if (base === "") return query ? `${path}?${query}` : path
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(base)) {
    const url = new URL(base)
    const basePath = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "")
    const joinedPath = `${basePath}${path}`
    const baseQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search
    const fullQuery = [baseQuery, query].filter((part) => part.length > 0).join("&")
    const credentials =
      url.username !== "" || url.password !== ""
        ? `${url.username}${url.password !== "" ? `:${url.password}` : ""}@`
        : ""
    return `${url.protocol}//${credentials}${url.host}${joinedPath}${
      fullQuery ? `?${fullQuery}` : ""
    }${url.hash}`
  }
  const hashIndex = base.indexOf("#")
  const hash = hashIndex === -1 ? "" : base.slice(hashIndex)
  const withoutHash = hashIndex === -1 ? base : base.slice(0, hashIndex)
  const queryIndex = withoutHash.indexOf("?")
  const basePathPart = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex)
  const baseQueryPart = queryIndex === -1 ? "" : withoutHash.slice(queryIndex + 1)
  const normalizedBase = basePathPart === "/" ? "" : basePathPart.replace(/\/+$/, "")
  const joinedPath = normalizedBase === "" ? path : `${normalizedBase}${path}`
  const fullQuery = [baseQueryPart, query].filter((part) => part.length > 0).join("&")
  return `${joinedPath}${fullQuery ? `?${fullQuery}` : ""}${hash}`
}

function mergeHeaders(base: Bun.HeadersInit | undefined, extra: unknown): Headers {
  const headers = new Headers(base)
  if (extra === undefined || extra === null) return headers
  if (extra instanceof Headers) {
    for (const [key, value] of extra) headers.set(key, value)
    return headers
  }
  if (Array.isArray(extra)) {
    for (const pair of extra) {
      if (!Array.isArray(pair) || pair.length < 2) continue
      headers.append(String(pair[0]), String(pair[1]))
    }
    return headers
  }
  if (typeof extra !== "object") {
    throw new TypeError("client headers must be HeadersInit or an object")
  }
  for (const [key, value] of Object.entries(extra as Record<string, unknown>)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      headers.delete(key)
      for (const item of value) {
        if (item !== undefined && item !== null) headers.append(key, String(item))
      }
    } else {
      headers.set(key, String(value))
    }
  }
  return headers
}

function prepareBody(body: unknown, headers: Headers): Bun.BodyInit {
  if (typeof body === "string") {
    if (!headers.has("content-type")) {
      headers.set("content-type", "text/plain;charset=UTF-8")
    }
    return body
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    return body
  }
  if (body instanceof URLSearchParams) {
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8")
    }
    return body
  }
  if (body instanceof Blob) {
    if (body.type && !headers.has("content-type")) {
      headers.set("content-type", body.type)
    }
    return body
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/octet-stream")
    }
    return body as Bun.BodyInit
  }
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
    return body as Bun.BodyInit
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json; charset=utf-8")
  }
  const text = JSON.stringify(body)
  if (text === undefined) {
    throw new TypeError("client body is not JSON-serializable")
  }
  return text
}

async function createClientError(response: Response): Promise<ClientError> {
  const contentType = response.headers.get("content-type") ?? ""
  let text = ""
  try {
    text = await response.text()
  } catch {
    // Body already consumed or unreadable; still surface status/headers.
  }
  let body: unknown = text
  let parsed: unknown
  let isJson = false
  if (text !== "") {
    const trimmed = text.trimStart()
    if (contentType.toLowerCase().includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        parsed = JSON.parse(text)
        body = parsed
        isJson = true
      } catch {
        // Leave the raw text as the body.
      }
    }
  }
  let code = `http_${response.status}`
  let message = text !== "" ? text : response.statusText || `HTTP ${response.status}`
  let issues: unknown
  if (
    isJson &&
    parsed !== null &&
    typeof parsed === "object" &&
    "error" in (parsed as Record<string, unknown>)
  ) {
    const envelope = (parsed as { error?: unknown }).error
    if (envelope !== null && typeof envelope === "object") {
      const record = envelope as Record<string, unknown>
      if (typeof record.code === "string" && record.code.length > 0) {
        code = record.code
      }
      if (typeof record.message === "string" && record.message.length > 0) {
        message = record.message
      }
      if (record.issues !== undefined) issues = record.issues
    }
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
  switch (mode) {
    case "json":
      return response.json()
    case "text":
      return response.text()
    case "blob":
      return response.blob()
    case "arrayBuffer":
      return response.arrayBuffer()
    case "raw":
      return response
    default:
      throw new TypeError(`unsupported client parse mode: ${JSON.stringify(mode)}`)
  }
}
