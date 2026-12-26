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
  if (lower === "default") return "default"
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

const MIDDLEWARE_META = Symbol.for("mushiki.middlewareMeta")
const APP_ROUTE_META = new WeakMap<object, Map<string, RouteMeta>>()

export function setMiddlewareMeta<T extends Middleware<any>>(
  middleware: T,
  meta: MiddlewareMetadata,
): T {
  Object.defineProperty(middleware, MIDDLEWARE_META, {
    value: meta,
    configurable: true,
  })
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
  return getMiddlewareMeta(middleware)?.validation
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function canonicalizeResponseMap<T>(
  responses: Readonly<Record<string, T>> | undefined,
): Record<string, T> | undefined {
  if (responses === undefined) return undefined
  const normalized: Record<string, T> = {}
  for (const [rawKey, value] of Object.entries(responses)) {
    const key = canonicalResponseStatusKey(rawKey)
    if (key === "__proto__") {
      Object.defineProperty(normalized, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    } else {
      normalized[key] = value
    }
  }
  return normalized
}

function mergeResponseMaps<T>(
  base: Readonly<Record<string, T>> | undefined,
  patch: Readonly<Record<string, T>> | undefined,
): Record<string, T> | undefined {
  if (base === undefined && patch === undefined) return undefined
  const merged: Record<string, T> = {}
  for (const source of [base, patch]) {
    if (source === undefined) continue
    for (const [rawKey, value] of Object.entries(source)) {
      const key = canonicalResponseStatusKey(rawKey)
      if (key === "__proto__") {
        Object.defineProperty(merged, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      } else {
        // Later entries (and the patch) win deterministically for keys that
        // differ only by status-class/default case.
        merged[key] = value
      }
    }
  }
  return merged
}

function cloneOperationMeta(operation: RouteOperationMeta): RouteOperationMeta {
  const copy: RouteOperationMeta = { ...operation }
  if (operation.tags) copy.tags = [...operation.tags]
  if (operation.responses) {
    copy.responses = canonicalizeResponseMap(operation.responses)
  }
  if (operation.extensions) copy.extensions = { ...operation.extensions }
  return copy
}

function cloneMeta(meta: RouteMeta): RouteMeta {
  const copy: RouteMeta = { ...meta }
  if (meta.tags) copy.tags = [...meta.tags]
  if (meta.responses) copy.responses = canonicalizeResponseMap(meta.responses)
  if (meta.extensions) copy.extensions = { ...meta.extensions }
  if (meta.operations) {
    const operations: Partial<Record<Method, RouteOperationMeta>> = {}
    for (const [method, operation] of Object.entries(meta.operations)) {
      if (operation) operations[method as Method] = cloneOperationMeta(operation)
    }
    copy.operations = operations
  }
  return copy
}

export function mergeOperationMeta(
  base: RouteOperationMeta | undefined,
  patch: RouteOperationMeta,
): RouteOperationMeta {
  if (!base) return cloneOperationMeta(patch)
  const merged: RouteOperationMeta = { ...base, ...patch }
  if (base.responses || patch.responses) {
    merged.responses = mergeResponseMaps(base.responses, patch.responses)
  }
  if (base.extensions || patch.extensions) {
    merged.extensions = { ...base.extensions, ...patch.extensions }
  }
  if (patch.tags) merged.tags = [...patch.tags]
  return merged
}

export function mergeRouteMeta(
  base: RouteMeta | undefined,
  patch: RouteMeta,
): RouteMeta {
  if (!base) return cloneMeta(patch)
  const merged: RouteMeta = { ...base, ...patch }
  if (base.responses || patch.responses) {
    merged.responses = mergeResponseMaps(base.responses, patch.responses)
  }
  if (base.extensions || patch.extensions) {
    merged.extensions = { ...base.extensions, ...patch.extensions }
  }
  if (base.operations || patch.operations) {
    const operations: Partial<Record<Method, RouteOperationMeta>> = {}
    for (const [method, operation] of Object.entries(base.operations ?? {})) {
      if (operation) operations[method as Method] = cloneOperationMeta(operation)
    }
    for (const [method, operation] of Object.entries(patch.operations ?? {})) {
      if (operation) {
        const previous = operations[method as Method]
        operations[method as Method] = previous
          ? mergeOperationMeta(previous, operation)
          : cloneOperationMeta(operation)
      }
    }
    merged.operations = operations
  }
  if (patch.tags) merged.tags = [...patch.tags]
  return merged
}

/**
 * Attach metadata to a route path for an app instance. Called by
 * `app.describe()`/`app.routeMeta()`; also usable directly from plugins.
 */
export function setRouteMeta(app: object, path: string, meta: RouteMeta): void {
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new TypeError(`route meta path must start with "/": ${JSON.stringify(path)}`)
  }
  if (!isPlainObject(meta)) {
    throw new TypeError("route meta must be an object")
  }
  let map = APP_ROUTE_META.get(app)
  if (!map) {
    map = new Map()
    APP_ROUTE_META.set(app, map)
  }
  map.set(path, mergeRouteMeta(map.get(path), meta))
}

export function getRouteMeta(app: object, path: string): RouteMeta | undefined {
  const meta = APP_ROUTE_META.get(app)?.get(path)
  return meta ? cloneMeta(meta) : undefined
}

export function getRouteMetaMap(app: object): ReadonlyMap<string, RouteMeta> | undefined {
  return APP_ROUTE_META.get(app)
}

export function resolveOperationMeta(
  meta: RouteMeta | undefined,
  method: Method | string,
): RouteOperationMeta | undefined {
  if (!meta) return undefined
  const { operations, ...base } = meta
  if (base.responses !== undefined) {
    base.responses = canonicalizeResponseMap(base.responses)
  }
  const operation = operations?.[method as Method]
  if (!operation) return base
  return mergeOperationMeta(base, operation)
}

function recordOperationIds(
  meta: RouteMeta,
  methods: readonly Method[],
  inspection: RouteInspection,
  operationIds: Map<string, Array<{ inspection: RouteInspection; method: Method }>>,
): void {
  const base = meta.operationId
  for (const method of methods) {
    const operationId = meta.operations?.[method]?.operationId ?? base
    if (!operationId) continue
    let list = operationIds.get(operationId)
    if (!list) operationIds.set(operationId, (list = []))
    list.push({ inspection, method })
  }
}

function scopeMayMatchRoute(scope: string, routePath: string): boolean {
  if (scope === "/") return true
  const scopeSegments = scope.split("/").filter(Boolean)
  const routeSegments = routePath.split("/").filter(Boolean)
  for (let i = 0; i < scopeSegments.length; i++) {
    const segment = routeSegments[i]
    if (segment === undefined) return false
    if (segment === "*") return true
    if (!segment.startsWith(":") && segment !== scopeSegments[i]) return false
  }
  return true
}

function routeShape(path: string): string {
  return path.replace(/\/:[^/]*/g, "/:")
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
export function inspectRoutes(options: InspectRoutesOptions): RouteInspection[] {
  const { app, routes, middlewares } = options
  const metaMap = APP_ROUTE_META.get(app)
  const inspections: RouteInspection[] = []
  const methodCounts = new Map<string, Map<string, number>>()
  const shapes = new Map<string, Set<string>>()
  const operationIds = new Map<
    string,
    Array<{ inspection: RouteInspection; method: Method }>
  >()

  for (const route of routes) {
    const chain: Array<{
      fn: Middleware<any>
      origin: "global" | "scoped" | "route"
      scope?: string
    }> = []
    for (const entry of middlewares) {
      if (entry.scope === undefined) {
        chain.push({ fn: entry.fn, origin: "global" })
      } else if (scopeMayMatchRoute(entry.scope, route.path)) {
        chain.push({ fn: entry.fn, origin: "scoped", scope: entry.scope })
      }
    }
    for (const fn of route.middlewares) chain.push({ fn, origin: "route" })

    const middlewareInfos: RouteMiddlewareInfo[] = []
    const validations: RouteValidation[] = []
    const responseValidations: RouteResponseValidation[] = []
    for (const entry of chain) {
      const middlewareMeta = getMiddlewareMeta(entry.fn)
      const validationMeta = middlewareMeta?.validation
      const responseMeta = middlewareMeta?.responseValidation
      const info: RouteMiddlewareInfo = {
        name: entry.fn.name || "anonymous",
        origin: entry.origin,
      }
      if (entry.scope !== undefined) info.scope = entry.scope
      if (validationMeta) {
        info.validation = validationMeta
        const validation: RouteValidation = {
          source: validationMeta.source,
          stateKey: validationMeta.stateKey,
          schema: validationMeta.schema,
          origin: entry.origin,
        }
        if (entry.scope !== undefined) validation.scope = entry.scope
        if (validationMeta.jsonSchema !== undefined) {
          validation.jsonSchema = validationMeta.jsonSchema
        }
        if (validationMeta.responseSchema !== undefined) {
          validation.responseSchema = validationMeta.responseSchema
        }
        validations.push(validation)
      }
      if (responseMeta) {
        info.responseValidation = responseMeta
        const responseValidation: RouteResponseValidation = {
          responses: { ...responseMeta.responses },
          parse: responseMeta.parse,
          maxSize: responseMeta.maxSize,
          origin: entry.origin,
        }
        if (responseMeta.jsonSchema !== undefined) {
          responseValidation.jsonSchema = { ...responseMeta.jsonSchema }
        }
        if (entry.scope !== undefined) responseValidation.scope = entry.scope
        responseValidations.push(responseValidation)
      }
      middlewareInfos.push(info)
    }

    const routeMeta = metaMap?.get(route.path)
    const meta = routeMeta ? cloneMeta(routeMeta) : {}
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

    let counts = methodCounts.get(route.path)
    if (!counts) {
      counts = new Map()
      methodCounts.set(route.path, counts)
    }
    for (const method of route.methods) {
      counts.set(method, (counts.get(method) ?? 0) + 1)
    }
    const shape = routeShape(route.path)
    let pathSet = shapes.get(shape)
    if (!pathSet) {
      pathSet = new Set()
      shapes.set(shape, pathSet)
    }
    pathSet.add(route.path)

    recordOperationIds(meta, route.methods, inspection, operationIds)
  }

  for (const inspection of inspections) {
    const counts = methodCounts.get(inspection.path)
    if (counts) {
      const duplicates = inspection.methods.filter(
        (method) => (counts.get(method) ?? 0) > 1,
      )
      if (duplicates.length > 0) {
        pushDiagnostic(
          inspection,
          "duplicate_route",
          `Duplicate route ${duplicates.join(", ")} ${inspection.path}; the later registration wins`,
          { methods: duplicates },
        )
      }
    }

    const pathSet = shapes.get(routeShape(inspection.path))
    if (pathSet && pathSet.size > 1) {
      for (const relatedPath of pathSet) {
        if (relatedPath === inspection.path) continue
        pushDiagnostic(
          inspection,
          "ambiguous_route",
          `Route ${inspection.path} shares its matching shape with ${relatedPath}`,
          { relatedPath },
        )
      }
    }
  }

  for (const [operationId, entries] of operationIds) {
    if (entries.length < 2) continue
    const seen = new Set<RouteInspection>()
    for (const entry of entries) {
      if (seen.has(entry.inspection)) continue
      seen.add(entry.inspection)
      pushDiagnostic(
        entry.inspection,
        "duplicate_operation_id",
        `operationId "${operationId}" is used by multiple operations`,
        {
          methods: entries
            .filter((other) => other.inspection === entry.inspection)
            .map((other) => other.method),
        },
      )
    }
  }

  return inspections
}
