import type {
  JsonSchema,
  RouteOperationMeta,
  RouteRequestBodyMeta,
  RouteResponseMeta,
  RouteResponseValidation,
  RouteValidation,
} from "./route-meta.ts"
import type { StandardSchemaV1 } from "./validate.ts"

export const FALLBACK_OBJECT_SCHEMA: JsonSchema = { type: "object" }
export const FALLBACK_RESPONSE_SCHEMA: JsonSchema = {}

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  return typeof (value as StandardSchemaV1 | undefined)?.["~standard"]?.validate === "function"
}

export function isJsonSchema(value: unknown): value is JsonSchema {
  return (
    typeof value === "boolean" ||
    (!!value && typeof value === "object" && !Array.isArray(value))
  )
}

export function toJsonSchema(
  value: StandardSchemaV1 | JsonSchema | undefined,
  fallback: JsonSchema,
): JsonSchema {
  return value === undefined || isStandardSchema(value) || !isJsonSchema(value)
    ? fallback
    : value
}

export type SchemaProperties = {
  properties: Record<string, JsonSchema>
  required: string[]
}

const SCHEMA_PROPERTIES_CACHE = new WeakMap<object, SchemaProperties>()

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
      if (isJsonSchema(value)) properties[name] = value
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

export function pathParamNames(path: string): string[] {
  const names: string[] = []
  const segments = path.split("/")
  for (const [i, segment] of segments.entries()) {
    const name =
      segment[0] === ":"
        ? segment.slice(1)
        : segment === "*" && i === segments.length - 1
          ? "wildcard"
          : ""
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}

export function pathTemplate(path: string): string {
  return path
    .split("/")
    .map((segment, index, segments) => {
      if (segment.startsWith(":") && segment.length > 1) {
        return `{${segment.slice(1)}}`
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
    name +=
      segment === "*"
        ? "Wildcard"
        : segment[0] === ":" && segment.length > 1
          ? `By${capitalize(segment.slice(1))}`
          : capitalize(segment)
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
    const extracted = schemaProperties(validation.jsonSchema ?? FALLBACK_OBJECT_SCHEMA)
    Object.assign(properties, extracted.properties)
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

const INSPECTION_REVISION = Symbol.for("mushiki.r")

/** Read the inspection revision token stamped by `inspectRoutes()`. */
export function inspectionRevision(inspections: unknown): string | undefined {
  const revision = (inspections as Record<PropertyKey, unknown>)[INSPECTION_REVISION]
  return typeof revision === "string" ? revision : undefined
}

const JSON_SCHEMA_KEYWORDS =
  /^(?:type|properties|items|prefixItems|anyOf|oneOf|allOf|not|enum|const|\$ref|\$defs|additionalProperties)$/

function hasJsonSchemaKeyword(value: Record<string, unknown>): boolean {
  for (const key in value) if (JSON_SCHEMA_KEYWORDS.test(key)) return true
  return false
}

export function isRequestBodyMeta(value: unknown): value is RouteRequestBodyMeta {
  if (!isJsonSchema(value) || typeof value !== "object" || isStandardSchema(value)) {
    return false
  }
  const record = value as Record<string, unknown>
  if ("schema" in record || "contentType" in record) return true
  if (hasJsonSchemaKeyword(record)) return false
  return (
    typeof record.required === "boolean" ||
    (typeof record.description === "string" && Object.keys(record).length === 1)
  )
}

export function isResponseMeta(value: unknown): value is RouteResponseMeta {
  if (!isJsonSchema(value) || typeof value !== "object" || isStandardSchema(value)) {
    return false
  }
  const record = value as Record<string, unknown>
  return (
    "schema" in record ||
    "content" in record ||
    "headers" in record ||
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
  schema ??= body?.jsonSchema ?? FALLBACK_OBJECT_SCHEMA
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
export function openApiResponseStatusKey(status: string): string {
  const lower = status.toLowerCase()
  return lower === "default" ? lower : /^[1-5]xx$/.test(lower) ? lower.toUpperCase() : status
}

export type ResponseValidationSchemaEntry = {
  schema: StandardSchemaV1
  jsonSchema?: JsonSchema
  parse: RouteResponseValidation["parse"]
}

/**
 * Merge `validateResponse()` metadata into canonical OpenAPI response keys.
 * Later middleware entries override earlier ones for the same canonical key.
 */
export function collectResponseValidationSchemas(
  validations: readonly RouteResponseValidation[],
): Map<string, ResponseValidationSchemaEntry> {
  const derived = new Map<string, ResponseValidationSchemaEntry>()
  for (const validation of validations) {
    for (const [status, schema] of Object.entries(validation.responses)) {
      const jsonSchema = validation.jsonSchema?.[status]
      const entry: ResponseValidationSchemaEntry = { schema, parse: validation.parse }
      if (jsonSchema !== undefined) entry.jsonSchema = jsonSchema
      derived.set(openApiResponseStatusKey(status), entry)
    }
  }
  return derived
}
