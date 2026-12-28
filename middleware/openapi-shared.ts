import {
  appInspectionRevision,
  canonicalResponseStatusKey,
  type JsonSchema,
  type RouteOperationMeta,
  type RouteRequestBodyMeta,
  type RouteResponseMeta,
  type RouteResponseValidation,
  type RouteValidation,
} from "./route-meta.ts"
import { isJsonSchema } from "./json-schema.ts"
import {
  getAttachedJsonSchema,
  isStandardSchema,
  type StandardSchemaV1,
} from "./validate.ts"

export const FALLBACK_OBJECT_SCHEMA: JsonSchema = { type: "object" }
export const FALLBACK_RESPONSE_SCHEMA: JsonSchema = {}

export { isStandardSchema }

export function toJsonSchema(
  value: StandardSchemaV1 | JsonSchema | undefined,
  fallback: JsonSchema,
): JsonSchema {
  if (value === undefined) return fallback
  const attached = getAttachedJsonSchema(value)
  if (attached !== undefined && isJsonSchema(attached)) return attached
  return isStandardSchema(value) || !isJsonSchema(value) ? fallback : value
}

/** Resolve a validation's JSON Schema, preferring explicit metadata over attached metadata. */
export function validationJsonSchema(
  validation: RouteValidation,
  fallback: JsonSchema,
): JsonSchema {
  if (validation.jsonSchema !== undefined && isJsonSchema(validation.jsonSchema)) {
    return validation.jsonSchema
  }
  return toJsonSchema(validation.schema, fallback)
}

export type SchemaProperties = {
  properties: Record<string, JsonSchema>
  required: string[]
}

const SCHEMA_PROPERTIES_CACHE = new WeakMap<object, SchemaProperties>()

export function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

export function schemaProperties(schema: JsonSchema): SchemaProperties {
  if (typeof schema !== "object" || !schema) {
    return { properties: {}, required: [] }
  }
  let result = SCHEMA_PROPERTIES_CACHE.get(schema)
  if (result) return result
  const properties: Record<string, JsonSchema> = {}
  const required: string[] = []
  const raw = schema.properties
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      if (isJsonSchema(value)) defineOwn(properties, name, value)
    }
  }
  if (Array.isArray(schema.required)) {
    for (const name of schema.required) {
      if (typeof name === "string" && !required.includes(name)) required.push(name)
    }
  }
  result = { properties, required }
  SCHEMA_PROPERTIES_CACHE.set(schema, result)
  return result
}

export type PathParamInfo = {
  name: string
  optional: boolean
}

export function pathParamDetails(path: string): PathParamInfo[] {
  const params: PathParamInfo[] = []
  const segments = path.split("/")
  for (const [i, segment] of segments.entries()) {
    let name = ""
    let optional = false
    if (segment[0] === ":") {
      name = segment.slice(1)
      if (name.endsWith("?")) {
        name = name.slice(0, -1)
        optional = true
      }
    } else if (segment === "*" && i === segments.length - 1) {
      name = "wildcard"
    }
    if (name && !params.some((param) => param.name === name)) {
      params.push({ name, optional })
    }
  }
  return params
}

export function pathParamNames(path: string): string[] {
  return pathParamDetails(path).map((param) => param.name)
}

export function pathTemplate(path: string): string {
  return path
    .split("/")
    .map((segment, index, segments) => {
      if (segment.startsWith(":") && segment.length > 1) {
        const name = segment.slice(1)
        return `{${name.endsWith("?") ? name.slice(0, -1) : name}}`
      }
      if (segment === "*" && index === segments.length - 1) {
        return "{wildcard}"
      }
      return segment
    })
    .join("/")
}

export function applyPathPrefix(prefix: string | undefined, path: string): string {
  if (!prefix || prefix === "/") return path
  const normalized = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix
  return path.startsWith("/") ? `${normalized}${path}` : `${normalized}/${path}`
}

export function operationIdFor(method: string, path: string): string {
  const segments = path.split("/").filter(Boolean)
  let name = method.toLowerCase()
  if (!segments.length) return `${name}Root`
  for (const segment of segments) {
    if (segment === "*") {
      name += "Wildcard"
    } else if (segment[0] === ":" && segment.length > 1) {
      const raw = segment.slice(1)
      name += `By${capitalize(raw.endsWith("?") ? raw.slice(0, -1) : raw)}`
    } else {
      name += capitalize(segment)
    }
  }
  return name
}

function capitalize(value: string): string {
  return value
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .replace(/(?:^|\s)(\S)/g, (_, character: string) => character.toUpperCase())
}

export function mergeValidationProperties(
  validations: readonly RouteValidation[],
): SchemaProperties {
  const properties: Record<string, JsonSchema> = {}
  const required: string[] = []
  for (const validation of validations) {
    const extracted = schemaProperties(
      validationJsonSchema(validation, FALLBACK_OBJECT_SCHEMA),
    )
    for (const [name, value] of Object.entries(extracted.properties)) {
      defineOwn(properties, name, value)
    }
    for (const name of extracted.required) {
      if (!required.includes(name)) required.push(name)
    }
  }
  return { properties, required }
}

export type ValidationBuckets = {
  params: RouteValidation[]
  query: RouteValidation[]
  headers: RouteValidation[]
  cookie: RouteValidation[]
  body: RouteValidation[]
}

/** Group route validations by source once for repeated metadata scans. */
export function indexValidations(validations: readonly RouteValidation[]): ValidationBuckets {
  const buckets: ValidationBuckets = {
    params: [],
    query: [],
    headers: [],
    cookie: [],
    body: [],
  }
  for (const validation of validations) buckets[validation.source].push(validation)
  return buckets
}

export { appInspectionRevision }

const INSPECTION_REVISION = Symbol.for("mushiki.r")

/** Read the inspection revision token from inspections or a cheap app token. */
export function inspectionRevision(inspections: unknown): string | undefined {
  if (!inspections || typeof inspections !== "object") return undefined
  const revision = (inspections as Record<PropertyKey, unknown>)[INSPECTION_REVISION]
  if (typeof revision === "string") return revision
  return appInspectionRevision(inspections)
}

const JSON_SCHEMA_KEYWORDS =
  /^(?:type|properties|items|prefixItems|anyOf|oneOf|allOf|not|enum|const|\$ref|\$defs|additionalProperties)$/

function hasJsonSchemaKeyword(value: Record<string, unknown>): boolean {
  for (const key of Object.keys(value)) {
    if (JSON_SCHEMA_KEYWORDS.test(key)) return true
  }
  return false
}

// Keep in sync with the metadata brand symbol in route-meta.ts.
const ROUTE_META_BRAND = Symbol.for("mushiki.b")

function hasMetaBrand(value: object, brand: number): boolean {
  return (
    Object.hasOwn(value, ROUTE_META_BRAND) &&
    (value as Record<PropertyKey, unknown>)[ROUTE_META_BRAND] === brand
  )
}

/**
 * Recognize request-body metadata. Branded objects from
 * `defineRequestBodyMeta()` win before the legacy key-shape heuristic, and
 * Standard Schema V1 values are never treated as metadata.
 */
export function isRequestBodyMeta(value: unknown): value is RouteRequestBodyMeta {
  if (!isJsonSchema(value) || typeof value !== "object") return false
  if (hasMetaBrand(value, 2)) return true
  if (isStandardSchema(value)) return false
  const record = value as Record<string, unknown>
  if (Object.hasOwn(record, "schema") || Object.hasOwn(record, "contentType")) return true
  if (hasJsonSchemaKeyword(record)) return false
  return (
    typeof record.required === "boolean" ||
    (typeof record.description === "string" && Object.keys(record).length === 1)
  )
}

/**
 * Recognize response metadata. Branded objects from `defineResponseMeta()`
 * win before the legacy key-shape heuristic, and Standard Schema V1 values
 * are never treated as metadata.
 */
export function isResponseMeta(value: unknown): value is RouteResponseMeta {
  if (!isJsonSchema(value) || typeof value !== "object") return false
  if (hasMetaBrand(value, 1)) return true
  if (isStandardSchema(value)) return false
  const record = value as Record<string, unknown>
  return (
    Object.hasOwn(record, "schema") ||
    Object.hasOwn(record, "content") ||
    Object.hasOwn(record, "headers") ||
    (typeof record.description === "string" && !hasJsonSchemaKeyword(record))
  )
}

export type ResolvedRequestBody = {
  description?: string
  required: boolean
  contentType: string
  schema: JsonSchema
}

export function resolveRequestBody(
  meta: RouteOperationMeta | undefined,
  validations: readonly RouteValidation[],
): ResolvedRequestBody | undefined {
  let body: RouteValidation | undefined
  for (let i = validations.length; i--; ) {
    if (validations[i]!.source === "body") {
      body = validations[i]
      break
    }
  }
  const requestBody = meta?.requestBody
  if (requestBody === undefined && body === undefined) return undefined
  let description: string | undefined
  let required: boolean | undefined
  let contentType: string | undefined
  let schema: JsonSchema | undefined
  if (requestBody !== undefined) {
    if (isRequestBodyMeta(requestBody)) {
      ;({ description, required, contentType } = requestBody)
      if (requestBody.schema !== undefined) {
        schema = toJsonSchema(requestBody.schema, FALLBACK_OBJECT_SCHEMA)
      }
    } else {
      schema = toJsonSchema(requestBody, FALLBACK_OBJECT_SCHEMA)
    }
  }
  if (schema === undefined && body !== undefined) {
    schema = validationJsonSchema(body, FALLBACK_OBJECT_SCHEMA)
  }
  schema ??= FALLBACK_OBJECT_SCHEMA
  const resolved: ResolvedRequestBody = {
    required: required ?? true,
    contentType: contentType ?? "application/json",
    schema,
  }
  if (description !== undefined) resolved.description = description
  return resolved
}

export function normalizeResponseMeta(
  value: RouteResponseMeta | JsonSchema,
  contentType = "application/json",
): {
  description: string
  content?: Record<string, { schema: JsonSchema }>
  headers?: Record<string, unknown>
} {
  if (isResponseMeta(value)) {
    const response: {
      description: string
      content?: Record<string, { schema: JsonSchema }>
      headers?: Record<string, unknown>
    } = { description: value.description ?? "OK" }
    if (value.contentType !== undefined) contentType = value.contentType
    if (value.schema !== undefined) {
      response.content = {
        [contentType]: {
          schema: toJsonSchema(value.schema, FALLBACK_RESPONSE_SCHEMA),
        },
      }
    }
    if (value.headers !== undefined) response.headers = { ...value.headers }
    return response
  }
  const schema = toJsonSchema(value, FALLBACK_RESPONSE_SCHEMA)
  const description =
    typeof schema === "object" &&
    schema !== null &&
    typeof schema.description === "string"
      ? schema.description
      : "OK"
  return {
    description,
    content: { [contentType]: { schema } },
  }
}

export function resolveResponseSchema(
  validations: readonly RouteValidation[],
): StandardSchemaV1 | JsonSchema | undefined {
  for (let i = validations.length - 1; i >= 0; i--) {
    const responseSchema = validations[i]!.responseSchema
    if (responseSchema !== undefined) return responseSchema
  }
  return undefined
}

/** Canonical OpenAPI response key: exact status, `1XX`-`5XX`, or `default`. */
export const openApiResponseStatusKey = canonicalResponseStatusKey

export type ResponseValidationSchemaEntry = {
  schema: StandardSchemaV1
  jsonSchema?: JsonSchema
  parse: RouteResponseValidation["parse"]
}

/**
 * Merge `validateResponse()` metadata into canonical OpenAPI response keys.
 * Later middleware entries override earlier ones for the same canonical key.
 */
function responseJsonSchema(
  map: Readonly<Record<string, JsonSchema>> | undefined,
  status: string,
): JsonSchema | undefined {
  if (!map) return undefined
  if (Object.hasOwn(map, status)) return map[status]
  const canonical = canonicalResponseStatusKey(status)
  for (const [key, value] of Object.entries(map)) {
    if (canonicalResponseStatusKey(key) === canonical) return value
  }
  return undefined
}

export function collectResponseValidationSchemas(
  validations: readonly RouteResponseValidation[],
): Map<string, ResponseValidationSchemaEntry> {
  const derived = new Map<string, ResponseValidationSchemaEntry>()
  for (const validation of validations) {
    for (const [status, schema] of Object.entries(validation.responses)) {
      let jsonSchema = responseJsonSchema(validation.jsonSchema, status)
      if (jsonSchema === undefined) {
        const attached = getAttachedJsonSchema(schema)
        if (attached !== undefined && isJsonSchema(attached)) jsonSchema = attached
      }
      const entry: ResponseValidationSchemaEntry = { schema, parse: validation.parse }
      if (jsonSchema !== undefined) entry.jsonSchema = jsonSchema
      derived.set(openApiResponseStatusKey(status), entry)
    }
  }
  return derived
}
