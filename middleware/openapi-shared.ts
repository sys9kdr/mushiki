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
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as StandardSchemaV1)["~standard"]?.validate === "function"
  )
}

export function isJsonSchema(value: unknown): value is JsonSchema {
  return (
    typeof value === "boolean" ||
    (value !== null && typeof value === "object" && !Array.isArray(value))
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

export function schemaProperties(schema: JsonSchema): SchemaProperties {
  const properties: Record<string, JsonSchema> = {}
  const required: string[] = []
  if (typeof schema === "object" && schema !== null) {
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
  }
  return { properties, required }
}

export function pathParamNames(path: string): string[] {
  const names: string[] = []
  const segments = path.split("/")
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    let name: string | undefined
    if (segment.startsWith(":") && segment.length > 1) name = segment.slice(1)
    else if (segment === "*" && i === segments.length - 1) name = "wildcard"
    if (name !== undefined && !names.includes(name)) names.push(name)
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
  if (segments.length === 0) return `${name}Root`
  for (const segment of segments) {
    if (segment.startsWith(":") && segment.length > 1) {
      name += `By${capitalize(segment.slice(1))}`
    } else if (segment === "*") {
      name += "Wildcard"
    } else {
      name += capitalize(segment)
    }
  }
  return name
}

function capitalize(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9]+/g, " ").trim()
  if (cleaned === "") return ""
  return cleaned
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("")
}

export function validationSchema(
  validation: RouteValidation,
  fallback: JsonSchema = FALLBACK_OBJECT_SCHEMA,
): JsonSchema {
  return validation.jsonSchema ?? fallback
}

export function mergeValidationProperties(
  validations: readonly RouteValidation[],
): SchemaProperties {
  const properties: Record<string, JsonSchema> = {}
  const required: string[] = []
  for (const validation of validations) {
    const extracted = schemaProperties(validationSchema(validation))
    for (const [name, schema] of Object.entries(extracted.properties)) {
      properties[name] = schema
    }
    for (const name of extracted.required) {
      if (!required.includes(name)) required.push(name)
    }
  }
  return { properties, required }
}

const JSON_SCHEMA_KEYWORDS = new Set([
  "type", "properties", "items", "prefixItems", "anyOf", "oneOf", "allOf",
  "not", "enum", "const", "$ref", "$defs", "additionalProperties",
])

function hasJsonSchemaKeyword(value: Record<string, unknown>): boolean {
  for (const key in value) if (JSON_SCHEMA_KEYWORDS.has(key)) return true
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
  const bodyValidations = validations.filter((validation) => validation.source === "body")
  const lastBody = bodyValidations.at(-1)
  const requestBody = meta?.requestBody
  if (requestBody === undefined && lastBody === undefined) return undefined

  let description: string | undefined
  let required = true
  let contentType = "application/json"
  let schema: JsonSchema | undefined

  if (requestBody !== undefined) {
    if (isRequestBodyMeta(requestBody)) {
      description = requestBody.description
      required = requestBody.required ?? true
      contentType = requestBody.contentType ?? "application/json"
      if (requestBody.schema !== undefined) {
        schema = toJsonSchema(requestBody.schema, FALLBACK_OBJECT_SCHEMA)
      }
    } else {
      schema = toJsonSchema(requestBody, FALLBACK_OBJECT_SCHEMA)
    }
  }
  if (schema === undefined && lastBody !== undefined) {
    schema = lastBody.jsonSchema ?? FALLBACK_OBJECT_SCHEMA
  }
  if (schema === undefined) schema = FALLBACK_OBJECT_SCHEMA

  const resolved: ResolvedRequestBody = {
    required,
    contentType,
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
      derived.set(
        openApiResponseStatusKey(status),
        jsonSchema === undefined
          ? { schema, parse: validation.parse }
          : { schema, jsonSchema, parse: validation.parse },
      )
    }
  }
  return derived
}
