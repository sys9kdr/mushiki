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
const RESOLVED_OPERATION_META = new WeakMap<RouteMeta, Map<string, RouteOperationMeta>>()
const ROUTE_SHAPE_CACHE = new Map<string, string>()
let middlewareMetaVersion = 0
let metaRevision = 0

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
  return meta !== null && typeof meta === "object"
    ? (meta as MiddlewareMetadata)
    : undefined
}

function markMeta<T extends Middleware<any>>(
  middleware: T,
  patch: MiddlewareMetadata,
): T {
  return setMiddlewareMeta(middleware, { ...getMiddlewareMeta(middleware), ...patch })
}

export function markValidationMeta<T extends Middleware<any>>(
  middleware: T,
  meta: ValidationMetadata,
): T {
  return markMeta(middleware, { kind: "validate", validation: meta })
}

export function getValidationMeta(middleware: unknown): ValidationMetadata | undefined {
  const meta = getMiddlewareMeta(middleware)
  return meta?.validation ?? meta?.validations?.[0]
}

export function markResponseValidationMeta<T extends Middleware<any>>(
  middleware: T,
  meta: ResponseValidationMetadata,
): T {
  return markMeta(middleware, { kind: "validateResponse", responseValidation: meta })
}

export function getResponseValidationMeta(
  middleware: unknown,
): ResponseValidationMetadata | undefined {
  return getMiddlewareMeta(middleware)?.responseValidation
}

function canonicalizeResponseMap<T>(
  responses: Readonly<Record<string, T>>,
): Record<string, T> {
  const canonical: Record<string, T> = {}
  for (const [key, value] of Object.entries(responses)) {
    canonical[canonicalResponseStatusKey(key)] = value
  }
  return canonical
}

function copyOperation(
  operation: RouteOperationMeta,
  canonical: boolean,
): RouteOperationMeta {
  const copy: RouteOperationMeta = { ...operation }
  if (operation.tags) copy.tags = [...operation.tags]
  if (operation.responses) {
    copy.responses = canonical
      ? canonicalizeResponseMap(operation.responses)
      : { ...operation.responses }
  }
  if (operation.extensions) copy.extensions = { ...operation.extensions }
  return copy
}

function copyMeta(meta: RouteMeta, canonical: boolean): RouteMeta {
  const copy = copyOperation(meta, canonical) as RouteMeta
  if (meta.operations) {
    const operations: Partial<Record<Method, RouteOperationMeta>> = {}
    for (const [method, operation] of Object.entries(meta.operations)) {
      if (operation) operations[method as Method] = copyOperation(operation, canonical)
    }
    copy.operations = operations
  }
  return copy
}

function freezeMeta(meta: RouteMeta): RouteMeta {
  const freeze = Object.freeze
  if (meta.tags) freeze(meta.tags)
  if (meta.responses) freeze(meta.responses)
  if (meta.extensions) freeze(meta.extensions)
  if (meta.operations) {
    for (const operation of Object.values(meta.operations)) {
      if (operation) freezeMeta(operation as RouteMeta)
    }
    freeze(meta.operations)
  }
  return freeze(meta)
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
  return base
    ? mergeOperationFields(copyOperation(base, true), copyOperation(patch, true))
    : copyOperation(patch, true)
}

function mergeMeta(base: RouteMeta | undefined, patch: RouteMeta): RouteMeta {
  if (!base) return patch
  const merged = mergeOperationFields(base, patch)
  if (base.operations || patch.operations) {
    const operations: Partial<Record<Method, RouteOperationMeta>> = {
      ...(base.operations ?? {}),
    }
    for (const [method, operation] of Object.entries(patch.operations ?? {})) {
      if (!operation) continue
      const previous = operations[method as Method]
      operations[method as Method] = previous
        ? mergeOperationFields(previous, operation)
        : operation
    }
    merged.operations = operations
  }
  return merged
}

export function mergeRouteMeta(
  base: RouteMeta | undefined,
  patch: RouteMeta,
): RouteMeta {
  return mergeMeta(
    base ? copyMeta(base, true) : undefined,
    copyMeta(patch, true),
  )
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
  const patch = copyMeta(meta, true)
  const previous = map.get(path)
  map.set(path, previous ? mergeMeta(previous, patch) : patch)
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

export function resolveOperationMeta(
  meta: RouteMeta | undefined,
  method: Method | string,
): RouteOperationMeta | undefined {
  if (!meta) return undefined
  const cache = RESOLVED_OPERATION_META.get(meta) ?? new Map()
  RESOLVED_OPERATION_META.set(meta, cache)
  let resolved = cache.get(method)
  if (resolved) return resolved
  const { operations, ...base } = meta
  const operation = operations?.[method as Method]
  if (!operation) return cache.set(method, base), base
  resolved = { ...base, ...operation }
  if (base.responses || operation.responses) {
    resolved.responses = { ...base.responses, ...operation.responses }
  }
  if (base.extensions || operation.extensions) {
    resolved.extensions = { ...base.extensions, ...operation.extensions }
  }
  if (operation.tags) resolved.tags = [...operation.tags]
  cache.set(method, resolved)
  return resolved
}

function routeShape(path: string): string {
  return getOrSet(ROUTE_SHAPE_CACHE, path, () => path.replace(/\/:[^/]*/g, "/:"))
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

function pushDiagnostic(
  inspection: RouteInspection,
  code: RouteDiagnosticCode,
  message: string,
  extra: Partial<RouteDiagnostic> = {},
): void {
  inspection.diagnostics.push({
    code,
    severity: "warning",
    path: inspection.path,
    message,
    ...extra,
  })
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
  const operationIds = new Map<
    string,
    Array<{ inspection: RouteInspection; method: Method }>
  >()

  for (const route of routes) {
    const middlewareInfos: RouteMiddlewareInfo[] = []
    const validations: RouteValidation[] = []
    const responseValidations: RouteResponseValidation[] = []
    const add = (
      fn: Middleware<any>,
      origin: "global" | "scoped" | "route",
      scope?: string,
    ) => {
      const middlewareMeta = getMiddlewareMeta(fn)
      const validationMeta = middlewareMeta?.validation
      const list = middlewareMeta?.validations
      const responseMeta = middlewareMeta?.responseValidation
      const scopeField = scope === undefined ? {} : { scope }
      const info: RouteMiddlewareInfo = {
        name: fn.name || "anonymous",
        origin,
        ...scopeField,
      }
      const collected = list?.length ? list : validationMeta ? [validationMeta] : undefined
      if (collected) {
        info.validation = validationMeta ?? collected[0]
        if (list?.length) info.validations = list
        for (const validation of collected) {
          validations.push({ ...validation, origin, ...scopeField })
        }
      }
      if (responseMeta) {
        info.responseValidation = responseMeta
        const responseValidation: RouteResponseValidation = {
          ...responseMeta,
          responses: { ...responseMeta.responses },
          origin,
          ...scopeField,
        }
        if (responseMeta.jsonSchema !== undefined) {
          responseValidation.jsonSchema = { ...responseMeta.jsonSchema }
        }
        responseValidations.push(responseValidation)
      }
      middlewareInfos.push(info)
    }
    for (const entry of middlewares) {
      if (entry.scope === undefined) add(entry.fn, "global")
      else if (patternMayMatchScope(entry.scope, route.path)) {
        add(entry.fn, "scoped", entry.scope)
      }
    }
    for (const fn of route.middlewares) add(fn, "route")

    const routeMeta = metaMap?.get(route.path)
    const meta = routeMeta ? copyMeta(routeMeta, false) : {}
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

    for (const method of route.methods) {
      const key = `${route.path}\0${method}`
      methodCounts.set(key, (methodCounts.get(key) ?? 0) + 1)
    }
    getOrSet(shapes, routeShape(route.path), () => new Set()).add(route.path)

    const baseOperationId = meta.operationId
    for (const method of route.methods) {
      const operationId = meta.operations?.[method]?.operationId ?? baseOperationId
      if (!operationId) continue
      getOrSet(operationIds, operationId, () => []).push({ inspection, method })
    }
  }

  for (const inspection of inspections) {
    const duplicates = inspection.methods.filter(
      (method) => (methodCounts.get(`${inspection.path}\0${method}`) ?? 0) > 1,
    )
    if (duplicates.length) {
      pushDiagnostic(
        inspection,
        "duplicate_route",
        `duplicate route ${duplicates.join(",")} ${inspection.path}`,
        { methods: duplicates },
      )
    }

    const pathSet = shapes.get(routeShape(inspection.path))!
    if (pathSet.size > 1) {
      for (const relatedPath of pathSet) {
        if (relatedPath === inspection.path) continue
        pushDiagnostic(
          inspection,
          "ambiguous_route",
          `ambiguous ${inspection.path} ~ ${relatedPath}`,
          { relatedPath },
        )
      }
    }
  }

  for (const [operationId, entries] of operationIds) {
    if (entries.length < 2) continue
    for (const inspection of new Set(entries.map((entry) => entry.inspection))) {
      pushDiagnostic(
        inspection,
        "duplicate_operation_id",
        `duplicate operationId ${operationId}`,
        {
          methods: entries
            .filter((entry) => entry.inspection === inspection)
            .map((entry) => entry.method),
        },
      )
    }
  }

  Object.defineProperty(inspections, INSPECTION_REVISION, { value: revision })
  return inspections
}
