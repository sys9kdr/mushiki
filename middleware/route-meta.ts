import { patternMayMatchScope } from "./scope-match.ts"
import type { Middleware, Method } from "./core.ts"
import type { StandardSchemaV1, ValidationSource } from "./validate.ts"
import type { ValidateResponseParse } from "./validate-response.ts"

/**
 * A JSON Schema value accepted by OpenAPI/MCP metadata. OpenAPI 3.1 uses
 * JSON Schema 2020-12, which allows both object schemas and boolean schemas.
 */
export type JsonSchema = Record<string, unknown> | boolean

/**
 * Canonical OpenAPI response status key type: exact status codes are kept,
 * status classes are uppercase (`2XX`), and `default` is lowercase.
 */
export type CanonicalResponseStatusKey<K extends PropertyKey> = K extends string
  ? Lowercase<K> extends "default"
    ? "default"
    : Lowercase<K> extends `${infer StatusClass}xx`
      ? StatusClass extends "1" | "2" | "3" | "4" | "5"
        ? `${StatusClass}XX`
        : K
      : K
  : K extends number
    ? `${K}`
    : K

/**
 * Canonical OpenAPI response status key: exact status codes are unchanged,
 * status classes are uppercase (`2XX`), and `default` is lowercase.
 */
export function canonicalResponseStatusKey(status: string): string {
  const lower = status.toLowerCase()
  if (lower === "default") return lower
  return /^[1-5]xx$/.test(lower) ? lower.toUpperCase() : status
}

export type RouteResponseHeaderMeta = {
  description?: string
  schema?: JsonSchema
}

export type RouteResponseMeta = {
  description?: string
  schema?: StandardSchemaV1 | JsonSchema
  contentType?: string
  headers?: Record<string, RouteResponseHeaderMeta>
}

export type RouteRequestBodyMeta = {
  description?: string
  required?: boolean
  contentType?: string
  schema?: StandardSchemaV1 | JsonSchema
}

// Non-enumerable symbol carrying an explicit metadata brand value:
// `1` for `defineResponseMeta()` and `2` for `defineRequestBodyMeta()`.
const ROUTE_META_BRAND = Symbol.for("mushiki.b")

declare const RESPONSE_META_TYPE_BRAND: unique symbol
declare const REQUEST_BODY_META_TYPE_BRAND: unique symbol

/** Response metadata explicitly branded by `defineResponseMeta()`. */
export type BrandedRouteResponseMeta = RouteResponseMeta & {
  readonly [RESPONSE_META_TYPE_BRAND]: true
}

/** Request-body metadata explicitly branded by `defineRequestBodyMeta()`. */
export type BrandedRouteRequestBodyMeta = RouteRequestBodyMeta & {
  readonly [REQUEST_BODY_META_TYPE_BRAND]: true
}

function defineMeta(brand: number) {
  return <T extends object>(meta: T): T => {
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
      throw new TypeError("bad meta")
    }
    if (!Object.isExtensible(meta)) meta = { ...meta } as T
    Object.defineProperty(meta, ROUTE_META_BRAND, { value: brand })
    return meta
  }
}

/**
 * Explicitly mark a `RouteResponseMeta` object for OpenAPI/MCP generation.
 * The same object is returned with a non-enumerable symbol brand so
 * `isResponseMeta()` recognizes it before falling back to the legacy
 * key-shape heuristic for plain metadata objects. Nested schema objects keep
 * their identity and are neither cloned nor frozen by this helper.
 */
export const defineResponseMeta = defineMeta(1) as (
  meta: RouteResponseMeta,
) => BrandedRouteResponseMeta

/**
 * Explicitly mark a `RouteRequestBodyMeta` object for OpenAPI/MCP
 * generation. The same object is returned with a non-enumerable symbol brand
 * so `isRequestBodyMeta()` recognizes it before falling back to the legacy
 * key-shape heuristic for plain metadata objects. Nested schema objects keep
 * their identity and are neither cloned nor frozen by this helper.
 */
export const defineRequestBodyMeta = defineMeta(2) as (
  meta: RouteRequestBodyMeta,
) => BrandedRouteRequestBodyMeta

export type RouteMcpMeta = {
  name?: string
  description?: string
  inputSchema?: JsonSchema
  /** Set to false to omit this operation from generated MCP tools. */
  enabled?: boolean
}

export type RouteOperationMeta = {
  summary?: string
  description?: string
  tags?: readonly string[]
  operationId?: string
  deprecated?: boolean
  /** Omit the operation from OpenAPI/MCP/llms output unless explicitly included. */
  hidden?: boolean
  responses?: Record<string, RouteResponseMeta | JsonSchema>
  requestBody?: RouteRequestBodyMeta | JsonSchema
  security?: ReadonlyArray<Record<string, readonly string[]>>
  externalDocs?: { url: string; description?: string }
  mcp?: RouteMcpMeta
  /** Vendor extensions emitted on the operation (keys should start with `x-`). */
  extensions?: Record<string, unknown>
}

export type RouteMeta = RouteOperationMeta & {
  /** Per-method overrides merged over the path-level metadata. */
  operations?: Partial<Record<Method, RouteOperationMeta>>
}

export type ValidationMetadata = {
  source: ValidationSource
  stateKey: string
  schema: StandardSchemaV1
  jsonSchema?: JsonSchema
  responseSchema?: StandardSchemaV1 | JsonSchema
}

/**
 * Response-validation metadata attached by `validateResponse()`. The
 * normalized `responses` map is keyed by exact status code (`"200"`),
 * status class (`"2xx"`), or `"default"`; a single-schema call is stored as
 * `"200"`. `jsonSchema`, when provided, is keyed by the same normalized status
 * keys and holds documentation-only JSON Schema values. `parse` and `maxSize`
 * mirror the middleware options.
 */
export type ResponseValidationMetadata = {
  responses: Readonly<Record<string, StandardSchemaV1>>
  jsonSchema?: Readonly<Record<string, JsonSchema>>
  parse: ValidateResponseParse
  maxSize: number
}

export type MiddlewareMetadata = {
  kind?: string
  validation?: ValidationMetadata
  /** Multiple request validations attached by `validateRequest()`. */
  validations?: ValidationMetadata[]
  responseValidation?: ResponseValidationMetadata
}

export type RouteValidation = ValidationMetadata & {
  /** Where the middleware was attached: global, scoped, or route-level. */
  origin: "global" | "scoped" | "route"
  scope?: string
}

export type RouteResponseValidation = ResponseValidationMetadata & {
  /** Where the middleware was attached: global, scoped, or route-level. */
  origin: "global" | "scoped" | "route"
  scope?: string
}

export type RouteMiddlewareInfo = {
  name: string
  origin: "global" | "scoped" | "route"
  scope?: string
  validation?: ValidationMetadata
  /** Full validation list when the middleware validates multiple sources. */
  validations?: ValidationMetadata[]
  responseValidation?: ResponseValidationMetadata
}

export type RouteDiagnosticCode =
  | "duplicate_route"
  | "ambiguous_route"
  | "duplicate_operation_id"

export type RouteDiagnostic = {
  code: RouteDiagnosticCode
  severity: "warning"
  path: string
  message: string
  methods?: Method[]
  relatedPath?: string
}

export type RouteInspection = {
  path: string
  methods: Method[]
  middlewares: RouteMiddlewareInfo[]
  validations: RouteValidation[]
  /** Effective `validateResponse()` metadata from matching middleware. */
  responseValidations: RouteResponseValidation[]
  meta: RouteMeta
  diagnostics: RouteDiagnostic[]
}

export type InspectableRoute = {
  path: string
  methods: readonly Method[]
  middlewares: readonly Middleware<any>[]
}

export type InspectableMiddleware = {
  scope?: string
  fn: Middleware<any>
}

export type InspectRoutesOptions = {
  app: object
  routes: readonly InspectableRoute[]
  middlewares: readonly InspectableMiddleware[]
}

const MIDDLEWARE_META = Symbol.for("mushiki.m")
const INSPECTION_REVISION = Symbol.for("mushiki.r")
const APP_ROUTE_META = new WeakMap<object, Map<string, RouteMeta>>()
let middlewareMetaVersion = 0
let metaRevision = 0

/** Build the revision token shared by `inspectRoutes()` and app caches. */
export function currentInspectionRevision(routeCount: number, middlewareCount: number): string {
  return `${routeCount}:${middlewareCount}:${metaRevision}:${middlewareMetaVersion}`
}

/** Read a cheap app revision token without running `app.inspect()`. */
export function appInspectionRevision(app: unknown): string | undefined {
  if (!app || typeof app !== "object") return undefined
  const method = (app as { inspectRevision?: unknown }).inspectRevision
  if (typeof method !== "function") return undefined
  const revision = method.call(app)
  return typeof revision === "string" ? revision : undefined
}

export function setMiddlewareMeta<T extends Middleware<any>>(
  middleware: T,
  meta: MiddlewareMetadata,
): T {
  Object.defineProperty(middleware, MIDDLEWARE_META, {
    value: meta,
    configurable: true,
  })
  middlewareMetaVersion++
  return middleware
}

export function getMiddlewareMeta(middleware: unknown): MiddlewareMetadata | undefined {
  if (typeof middleware !== "function") return undefined
  const meta = (middleware as unknown as Record<PropertyKey, unknown>)[MIDDLEWARE_META]
  return meta && typeof meta === "object"
    ? (meta as MiddlewareMetadata)
    : undefined
}

export function markValidationMeta<T extends Middleware<any>>(
  middleware: T,
  meta: ValidationMetadata,
): T {
  return setMiddlewareMeta(middleware, {
    ...getMiddlewareMeta(middleware),
    kind: "validate",
    validation: meta,
  })
}

export function getValidationMeta(middleware: unknown): ValidationMetadata | undefined {
  const meta = getMiddlewareMeta(middleware)
  return meta?.validation ?? meta?.validations?.[0]
}

export function markResponseValidationMeta<T extends Middleware<any>>(
  middleware: T,
  meta: ResponseValidationMetadata,
): T {
  return setMiddlewareMeta(middleware, {
    ...getMiddlewareMeta(middleware),
    kind: "validateResponse",
    responseValidation: meta,
  })
}

export function getResponseValidationMeta(
  middleware: unknown,
): ResponseValidationMetadata | undefined {
  return getMiddlewareMeta(middleware)?.responseValidation
}

const SCHEMA_KEYS = [
  "type",
  "properties",
  "items",
  "prefixItems",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "enum",
  "const",
  "$ref",
  "$defs",
  "additionalProperties",
] as const

function isSchemaValue(value: object): boolean {
  const standard = (value as { "~standard"?: { validate?: unknown } })["~standard"]
  if (standard && typeof standard === "object" && typeof standard.validate === "function") {
    return true
  }
  for (const key of SCHEMA_KEYS) if (Object.hasOwn(value, key)) return true
  return false
}

function defineMetaValue(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function walkMeta(
  value: unknown,
  freeze: boolean,
  canonical = false,
  schemaAware = true,
  responseMap = false,
): unknown {
  if (!value || typeof value !== "object") return value
  const brand = Object.hasOwn(value, ROUTE_META_BRAND)
    ? (value as Record<PropertyKey, unknown>)[ROUTE_META_BRAND]
    : 0
  if (schemaAware && !brand && isSchemaValue(value)) return value
  const copy: Record<string, unknown> | unknown[] | null = freeze
    ? null
    : Array.isArray(value)
      ? []
      : {}
  for (const key of Object.keys(value)) {
    const child = walkMeta(
      (value as Record<string, unknown>)[key],
      freeze,
      canonical,
      schemaAware && key !== "extensions" && key !== "security",
      canonical && schemaAware && key === "responses",
    )
    if (copy) {
      defineMetaValue(copy, responseMap ? canonicalResponseStatusKey(key) : key, child)
    }
  }
  if (copy && brand) {
    Object.defineProperty(copy, ROUTE_META_BRAND, { value: brand })
  }
  return freeze ? Object.freeze(value) : copy
}

function copyMeta(meta: RouteMeta, canonical: boolean): RouteMeta {
  return walkMeta(meta, false, canonical) as RouteMeta
}

function freezeMeta(meta: RouteMeta): RouteMeta {
  return walkMeta(meta, true) as RouteMeta
}

function mergeOperationFields<T extends RouteOperationMeta>(
  base: T,
  patch: RouteOperationMeta,
): T {
  const merged: RouteOperationMeta = { ...base, ...patch }
  if (base.responses || patch.responses) {
    merged.responses = { ...base.responses, ...patch.responses }
  }
  if (base.extensions || patch.extensions) {
    merged.extensions = { ...base.extensions, ...patch.extensions }
  }
  return merged as T
}

export function mergeOperationMeta(
  base: RouteOperationMeta | undefined,
  patch: RouteOperationMeta,
): RouteOperationMeta {
  return mergeRouteMeta(base as RouteMeta | undefined, patch as RouteMeta)
}

function mergeMeta(base: RouteMeta, patch: RouteMeta): RouteMeta {
  const merged = mergeOperationFields(base, patch)
  if (base.operations || patch.operations) {
    const operations: Partial<Record<Method, RouteOperationMeta>> = {
      ...base.operations,
    }
    for (const [method, operation] of Object.entries(patch.operations ?? {})) {
      if (!operation) continue
      const previous = Object.hasOwn(operations, method)
        ? operations[method as Method]
        : undefined
      defineMetaValue(
        operations,
        method,
        previous ? mergeOperationFields(previous, operation) : operation,
      )
    }
    merged.operations = operations
  }
  return merged
}

export function mergeRouteMeta(
  base: RouteMeta | undefined,
  patch: RouteMeta,
): RouteMeta {
  const copy = copyMeta(patch, true)
  return base ? mergeMeta(copyMeta(base, true), copy) : copy
}

/**
 * Attach metadata to a route path for an app instance. Called by
 * `app.describe()`/`app.routeMeta()`; also usable directly from plugins.
 */
export function setRouteMeta(app: object, path: string, meta: RouteMeta): void {
  if (typeof path !== "string" || path[0] !== "/") {
    throw new TypeError("invalid meta path")
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    throw new TypeError("invalid meta")
  }
  const map = getOrSet(APP_ROUTE_META, app, () => new Map())
  const patch = walkMeta(meta, false, true) as RouteMeta
  const previous = map.get(path)
  map.set(path, walkMeta(previous ? mergeMeta(previous, patch) : patch, true) as RouteMeta)
  metaRevision++
}

export function getRouteMeta(app: object, path: string): RouteMeta | undefined {
  const meta = APP_ROUTE_META.get(app)?.get(path)
  return meta ? copyMeta(meta, false) : undefined
}

export function getRouteMetaMap(app: object): ReadonlyMap<string, RouteMeta> | undefined {
  const map = APP_ROUTE_META.get(app)
  if (map) for (const meta of map.values()) freezeMeta(meta)
  return map
}

/**
 * Capture an app's route metadata map and return a rollback callback. Entries
 * are immutable frozen metadata values; the map itself is copied. Restoring
 * bumps the inspection revision so docs/MCP caches see the rollback.
 * @internal
 */
export function pluginRouteMetaSavepoint(app: object): () => void {
  const map = APP_ROUTE_META.get(app)
  const snapshot = map ? new Map(map) : undefined
  return () => {
    if (snapshot === undefined) APP_ROUTE_META.delete(app)
    else APP_ROUTE_META.set(app, snapshot)
    metaRevision += 1
  }
}

export function resolveOperationMeta(
  meta: RouteMeta | undefined,
  method: Method | string,
): RouteOperationMeta | undefined {
  if (!meta) return undefined
  const { operations, ...base } = meta
  const operation = operations?.[method as Method]
  if (!operation) return base
  const resolved = mergeOperationFields(base, operation)
  if (operation.tags) resolved.tags = [...operation.tags]
  return resolved
}

function getOrSet<K, V>(
  map: { get(key: K): V | undefined; set(key: K, value: V): unknown },
  key: K,
  create: () => V,
): V {
  let value = map.get(key)
  if (value === undefined) map.set(key, (value = create()))
  return value
}

/**
 * Build route introspection from an app's route and middleware registrations.
 * Preserves route registration order and collects validation metadata from
 * global, scoped (when potentially matching the route pattern), and
 * route-level middleware. Diagnostics are advisory warnings; runtime behavior
 * is unchanged.
 */
export function inspectRoutes({
  app,
  routes,
  middlewares,
}: InspectRoutesOptions): RouteInspection[] {
  const metaMap = APP_ROUTE_META.get(app)
  const revision = `${routes.length}:${middlewares.length}:${metaRevision}:${middlewareMetaVersion}`
  const inspections: RouteInspection[] = []
  const methodCounts = new Map<string, number>()
  const shapes = new Map<string, Set<string>>()
  const operationIds = new Map<string, Map<RouteInspection, Method[]>>()

  for (const route of routes) {
    const middlewareInfos: RouteMiddlewareInfo[] = []
    const validations: RouteValidation[] = []
    const responseValidations: RouteResponseValidation[] = []
    const add = (
      fn: Middleware<any>,
      origin: "global" | "scoped" | "route",
      scope?: string,
    ) => {
      const middlewareMeta =
        typeof fn === "function"
          ? ((fn as unknown as Record<PropertyKey, unknown>)[MIDDLEWARE_META] as
              | MiddlewareMetadata
              | undefined)
          : undefined
      const validationMeta = middlewareMeta?.validation
      const list = middlewareMeta?.validations
      const responseMeta = middlewareMeta?.responseValidation
      const scopeField = scope === undefined ? {} : { scope }
      const info: RouteMiddlewareInfo = {
        name: fn.name || "anonymous",
        origin,
        ...scopeField,
      }
      const collected = list?.length ? list : validationMeta && [validationMeta]
      if (collected) {
        info.validation = validationMeta ?? collected[0]
        if (list?.length) info.validations = list
        for (const validation of collected) {
          validations.push({ ...validation, origin, ...scopeField })
        }
      }
      if (responseMeta) {
        info.responseValidation = responseMeta
        responseValidations.push({
          ...responseMeta,
          responses: { ...responseMeta.responses },
          ...(responseMeta.jsonSchema === undefined
            ? {}
            : { jsonSchema: { ...responseMeta.jsonSchema } }),
          origin,
          ...scopeField,
        })
      }
      middlewareInfos.push(info)
    }
    for (const entry of middlewares) {
      const scope = entry.scope
      if (scope === undefined || patternMayMatchScope(scope, route.path)) {
        add(entry.fn, scope === undefined ? "global" : "scoped", scope)
      }
    }
    for (const fn of route.middlewares) add(fn, "route")

    const meta = walkMeta(metaMap?.get(route.path) ?? {}, false) as RouteMeta
    const inspection: RouteInspection = {
      path: route.path,
      methods: [...route.methods],
      middlewares: middlewareInfos,
      validations,
      responseValidations,
      meta,
      diagnostics: [],
    }
    inspections.push(inspection)

    getOrSet(shapes, route.path.replace(/\/:[^/]*/g, "/:"), () => new Set()).add(route.path)
    for (const method of route.methods) {
      const key = `${route.path}\0${method}`
      methodCounts.set(key, (methodCounts.get(key) ?? 0) + 1)
      const operationId = meta.operations?.[method]?.operationId ?? meta.operationId
      if (operationId) {
        getOrSet(
          getOrSet(operationIds, operationId, () => new Map()),
          inspection,
          () => [],
        ).push(method)
      }
    }
  }

  for (const inspection of inspections) {
    const duplicates = inspection.methods.filter(
      (method) => methodCounts.get(`${inspection.path}\0${method}`)! > 1,
    )
    if (duplicates.length) {
      inspection.diagnostics.push({
        code: "duplicate_route",
        severity: "warning",
        path: inspection.path,
        message: `duplicate route ${duplicates.join(",")} ${inspection.path}`,
        methods: duplicates,
      })
    }

    const pathSet = shapes.get(inspection.path.replace(/\/:[^/]*/g, "/:"))!
    for (const relatedPath of pathSet) {
      if (relatedPath !== inspection.path) {
        inspection.diagnostics.push({
          code: "ambiguous_route",
          severity: "warning",
          path: inspection.path,
          message: `ambiguous ${inspection.path} ~ ${relatedPath}`,
          relatedPath,
        })
      }
    }
  }

  for (const [operationId, grouped] of operationIds) {
    let count = 0
    for (const methods of grouped.values()) count += methods.length
    if (count < 2) continue
    for (const [inspection, methods] of grouped) {
      inspection.diagnostics.push({
        code: "duplicate_operation_id",
        severity: "warning",
        path: inspection.path,
        message: `duplicate operationId ${operationId}`,
        methods,
      })
    }
  }

  Object.defineProperty(inspections, INSPECTION_REVISION, { value: revision })
  return inspections
}
