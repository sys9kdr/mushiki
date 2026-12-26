import type {
  JsonSchema,
  RouteInspection,
  RouteOperationMeta,
} from "./route-meta.ts"
import { resolveOperationMeta } from "./route-meta.ts"
import type { StandardSchemaV1 } from "./validate.ts"
import type {
  PathParamInfo,
  ResponseValidationSchemaEntry,
  SchemaProperties,
  ValidationBuckets,
} from "./openapi-shared.ts"
import {
  applyPathPrefix,
  collectResponseValidationSchemas,
  indexValidations,
  mergeValidationProperties,
  normalizeResponseMeta,
  openApiResponseStatusKey,
  operationIdFor,
  pathParamDetails,
  pathTemplate,
  resolveRequestBody,
  resolveResponseSchema,
  FALLBACK_OBJECT_SCHEMA,
  schemaProperties,
  toJsonSchema,
  validationJsonSchema,
} from "./openapi-shared.ts"

export type InspectableApp = {
  inspect(): RouteInspection[]
}

export type OpenApiInfo = {
  title: string
  version: string
  description?: string
  summary?: string
  termsOfService?: string
  contact?: Record<string, unknown>
  license?: Record<string, unknown>
}

export type OpenApiServer = {
  url: string
  description?: string
  variables?: Record<string, unknown>
}

export type OpenApiTag = {
  name: string
  description?: string
  externalDocs?: { url: string; description?: string }
}

export type OpenApiOptions = {
  info?: Partial<OpenApiInfo>
  servers?: readonly OpenApiServer[]
  tags?: readonly OpenApiTag[]
  externalDocs?: { url: string; description?: string }
  includeHidden?: boolean
  pathPrefix?: string
}

export type OpenApiParameter = {
  name: string
  in: "path" | "query" | "header" | "cookie"
  required?: boolean
  description?: string
  schema: JsonSchema
  style?: string
  explode?: boolean
}

export type OpenApiContent = Record<string, { schema: JsonSchema }>

export type OpenApiRequestBody = {
  description?: string
  required?: boolean
  content: OpenApiContent
}

export type OpenApiResponse = {
  description: string
  content?: OpenApiContent
  headers?: Record<string, unknown>
}

export type OpenApiOperation = {
  operationId: string
  summary?: string
  description?: string
  tags?: string[]
  deprecated?: boolean
  parameters?: OpenApiParameter[]
  requestBody?: OpenApiRequestBody
  responses: Record<string, OpenApiResponse>
  security?: ReadonlyArray<Record<string, readonly string[]>>
  externalDocs?: { url: string; description?: string }
  [extension: `x-${string}`]: unknown
}

export type OpenApiDocument = {
  openapi: "3.1.0"
  info: OpenApiInfo
  servers?: OpenApiServer[]
  tags?: OpenApiTag[]
  externalDocs?: { url: string; description?: string }
  paths: Record<string, Record<string, OpenApiOperation>>
}

const ERROR_ENVELOPE_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        issues: {
          type: "array",
          items: {
            type: "object",
            properties: {
              message: { type: "string" },
              path: { type: "array", items: {} },
            },
            required: ["message"],
          },
        },
      },
      required: ["code", "message"],
    },
  },
  required: ["error"],
}

/**
 * Generate an OpenAPI 3.1 document from route definitions, route metadata,
 * and validation metadata. Uses `app.inspect()` so scoped and route-level
 * `validate()` middleware are included in registration order.
 */
export function generateOpenApi(
  app: InspectableApp,
  options: OpenApiOptions = {},
): OpenApiDocument {
  const paths: Record<string, Record<string, OpenApiOperation>> = {}

  for (const inspection of app.inspect()) {
    const template = applyPathPrefix(
      options.pathPrefix,
      pathTemplate(inspection.path),
    )
    const pathParams = pathParamDetails(inspection.path)
    const indexed = indexValidations(inspection.validations)
    const paramProperties = mergeValidationProperties(indexed.params)
    const derivedResponses = collectResponseValidationSchemas(
      inspection.responseValidations,
    )
    const responseSchema = resolveResponseSchema(inspection.validations)
    for (const method of inspection.methods) {
      const meta = resolveOperationMeta(inspection.meta, method)
      if (meta?.hidden && !options.includeHidden) continue
      const operation = buildOperation(
        inspection,
        method,
        meta ?? {},
        pathParams,
        indexed,
        paramProperties,
        derivedResponses,
        responseSchema,
      )
      const pathItem = (paths[template] ??= {})
      pathItem[method.toLowerCase()] = operation
    }
  }

  const info: OpenApiInfo = {
    title: options.info?.title ?? "API",
    version: options.info?.version ?? "1.0.0",
  }
  if (options.info?.description !== undefined) info.description = options.info.description
  if (options.info?.summary !== undefined) info.summary = options.info.summary
  if (options.info?.termsOfService !== undefined) info.termsOfService = options.info.termsOfService
  if (options.info?.contact !== undefined) info.contact = { ...options.info.contact }
  if (options.info?.license !== undefined) info.license = { ...options.info.license }

  const document: OpenApiDocument = {
    openapi: "3.1.0",
    info,
    paths,
  }
  if (options.servers !== undefined) document.servers = [...options.servers]
  if (options.tags !== undefined) document.tags = [...options.tags]
  if (options.externalDocs !== undefined) document.externalDocs = options.externalDocs
  return document
}

const PARAMETER_LOCATIONS = [
  { source: "query", location: "query" },
  { source: "headers", location: "header" },
  { source: "cookie", location: "cookie" },
] as const

function buildOperation(
  inspection: RouteInspection,
  method: string,
  meta: RouteOperationMeta,
  pathParams: readonly PathParamInfo[],
  indexed: ValidationBuckets,
  paramProperties: SchemaProperties,
  derivedResponses: ReadonlyMap<string, ResponseValidationSchemaEntry>,
  responseSchema: StandardSchemaV1 | JsonSchema | undefined,
): OpenApiOperation {
  const parameters: OpenApiParameter[] = []
  const seen = new Set<string>()

  for (const param of pathParams) {
    parameters.push({
      name: param.name,
      in: "path",
      required: !param.optional,
      schema: paramProperties.properties[param.name] ?? { type: "string" },
    })
    seen.add(`path:${param.name}`)
  }

  for (const { source, location } of PARAMETER_LOCATIONS) {
    for (const validation of indexed[source]) {
      const schema = validationJsonSchema(validation, FALLBACK_OBJECT_SCHEMA)
      const extracted = schemaProperties(schema)
      const names = Object.keys(extracted.properties)
      if (names.length === 0) {
        const key = `${location}:${source}`
        if (!seen.has(key)) {
          const parameter: OpenApiParameter = {
            name: source,
            in: location,
            schema,
          }
          if (location === "query" && typeof schema === "object") {
            parameter.style = "deepObject"
            parameter.explode = true
          }
          parameters.push(parameter)
          seen.add(key)
        }
        continue
      }
      for (const name of names) {
        const parameterName = location === "header" ? name.toLowerCase() : name
        const key = `${location}:${parameterName.toLowerCase()}`
        if (seen.has(key)) continue
        const parameter: OpenApiParameter = {
          name: parameterName,
          in: location,
          schema: extracted.properties[name]!,
        }
        if (extracted.required.includes(name)) parameter.required = true
        parameters.push(parameter)
        seen.add(key)
      }
    }
  }

  const operation: OpenApiOperation = {
    operationId: meta.operationId ?? operationIdFor(method, inspection.path),
    responses: buildResponses(inspection, meta, derivedResponses, responseSchema),
  }
  if (meta.summary !== undefined) operation.summary = meta.summary
  if (meta.description !== undefined) operation.description = meta.description
  if (meta.tags !== undefined && meta.tags.length > 0) operation.tags = [...meta.tags]
  if (meta.deprecated === true) operation.deprecated = true
  if (parameters.length > 0) operation.parameters = parameters
  if (meta.security !== undefined) operation.security = meta.security
  if (meta.externalDocs !== undefined) operation.externalDocs = meta.externalDocs
  if (meta.extensions !== undefined) {
    for (const [key, value] of Object.entries(meta.extensions)) {
      if (key.startsWith("x-")) operation[key as `x-${string}`] = value
    }
  }

  const requestBody = resolveRequestBody(meta, indexed.body)
  if (requestBody !== undefined) {
    const body: OpenApiRequestBody = {
      required: requestBody.required,
      content: {
        [requestBody.contentType]: { schema: requestBody.schema },
      },
    }
    if (requestBody.description !== undefined) body.description = requestBody.description
    operation.requestBody = body
  }

  return operation
}

function responseDescription(status: string): string {
  if (status.toLowerCase() === "default") return "Default response"
  switch (status[0]) {
    case "1":
      return "Informational"
    case "2":
      return "OK"
    case "3":
      return "Redirect"
    case "4":
      return "Client error"
    case "5":
      return "Server error"
    default:
      return "Response"
  }
}

function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function getOwn<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

function buildResponses(
  inspection: RouteInspection,
  meta: RouteOperationMeta,
  derived: ReadonlyMap<string, ResponseValidationSchemaEntry>,
  responseSchema: StandardSchemaV1 | JsonSchema | undefined,
): Record<string, OpenApiResponse> {
  const responses: Record<string, OpenApiResponse> = {}
  if (meta.responses !== undefined) {
    for (const [status, value] of Object.entries(meta.responses)) {
      setOwn(responses, openApiResponseStatusKey(status), normalizeResponseMeta(value))
    }
  }

  for (const [key, entry] of derived) {
    const existing = getOwn(responses, key)
    if (existing?.content !== undefined) continue
    const content = {
      [entry.parse === "text" ? "text/plain" : "application/json"]: {
        schema: entry.jsonSchema ?? toJsonSchema(entry.schema, {}),
      },
    }
    setOwn(
      responses,
      key,
      existing
        ? { ...existing, content }
        : { description: responseDescription(key), content },
    )
  }

  const hasSuccess = Object.keys(responses).some(
    (status) => /^2\d\d$/.test(status) || status.toUpperCase() === "2XX",
  )
  const existing200 = getOwn(responses, "200")
  if (!hasSuccess) {
    const response: OpenApiResponse = { description: "OK" }
    if (responseSchema !== undefined) {
      response.content = {
        "application/json": {
          schema: toJsonSchema(responseSchema, {}),
        },
      }
    }
    setOwn(responses, "200", response)
  } else if (responseSchema !== undefined && existing200 !== undefined && existing200.content === undefined) {
    setOwn(responses, "200", {
      ...existing200,
      content: {
        "application/json": {
          schema: toJsonSchema(responseSchema, {}),
        },
      },
    })
  }

  if (
    inspection.validations.length > 0 &&
    getOwn(responses, "400") === undefined &&
    getOwn(responses, "422") === undefined
  ) {
    setOwn(responses, "400", {
      description: "Validation failed",
      content: {
        "application/json": { schema: ERROR_ENVELOPE_SCHEMA },
      },
    })
  }
  return responses
}

/** Re-exported so the openapi subpath can also expose the llms.txt helper. */
export { generateLlmsTxt } from "./llms.ts"
export type { LlmsTxtOptions } from "./llms.ts"
