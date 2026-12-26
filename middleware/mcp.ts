import type {
  JsonSchema,
  RouteInspection,
  RouteOperationMeta,
} from "./route-meta.ts"
import { resolveOperationMeta } from "./route-meta.ts"
import type {
  PathParamInfo,
  ResponseValidationSchemaEntry,
  ValidationBuckets,
} from "./openapi-shared.ts"
import {
  FALLBACK_OBJECT_SCHEMA,
  collectResponseValidationSchemas,
  indexValidations,
  mergeValidationProperties,
  operationIdFor,
  pathParamDetails,
  resolveRequestBody,
  resolveResponseSchema,
  schemaProperties,
  toJsonSchema,
  validationJsonSchema,
} from "./openapi-shared.ts"

export type InspectableApp = {
  inspect(): RouteInspection[]
}

export type McpTool = {
  name: string
  description: string
  inputSchema: {
    type: "object"
    properties?: Record<string, JsonSchema>
    required?: string[]
  }
  /** Success response schema derived from route/response validation metadata. */
  outputSchema?: JsonSchema
}

export type McpToolsOptions = {
  includeHidden?: boolean
  /** Literal prefix prepended to each generated tool name. */
  namePrefix?: string
  filter?: (
    inspection: RouteInspection,
    method: string,
    meta: RouteOperationMeta | undefined,
  ) => boolean
}

function sanitizeToolName(value: string): string {
  const name = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "")
  return (name || "tool").replace(/^[0-9]/, "_$&")
}

function uniqueToolName(name: string, seen: Set<string>): string {
  if (!seen.has(name)) {
    seen.add(name)
    return name
  }
  let suffix = 2
  while (seen.has(`${name}_${suffix}`)) suffix++
  const unique = `${name}_${suffix}`
  seen.add(unique)
  return unique
}

function setOwn(target: Record<string, JsonSchema>, key: string, value: JsonSchema): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function mergeProperties(
  target: Record<string, JsonSchema>,
  required: Set<string>,
  schema: JsonSchema,
): boolean {
  const extracted = schemaProperties(schema)
  const names = Object.keys(extracted.properties)
  for (const name of names) {
    setOwn(target, name, extracted.properties[name]!)
    if (extracted.required.includes(name)) required.add(name)
  }
  return names.length === 0
}

function buildInputSchema(
  meta: RouteOperationMeta | undefined,
  pathParams: readonly PathParamInfo[],
  indexed: ValidationBuckets,
): McpTool["inputSchema"] {
  const properties: Record<string, JsonSchema> = {}
  const required = new Set<string>()

  const paramProperties = mergeValidationProperties(indexed.params)
  for (const param of pathParams) {
    setOwn(
      properties,
      param.name,
      paramProperties.properties[param.name] ?? { type: "string" },
    )
    if (!param.optional) required.add(param.name)
  }

  for (const source of ["query", "headers", "cookie"] as const) {
    for (const validation of indexed[source]) {
      const schema = validationJsonSchema(validation, FALLBACK_OBJECT_SCHEMA)
      if (mergeProperties(properties, required, schema)) {
        setOwn(properties, source, schema)
      }
    }
  }

  const body = resolveRequestBody(meta, indexed.body)
  if (body !== undefined && mergeProperties(properties, required, body.schema)) {
    setOwn(properties, "body", body.schema)
    required.add("body")
  }

  const inputSchema: McpTool["inputSchema"] = { type: "object" }
  if (Object.keys(properties).length) inputSchema.properties = properties
  if (required.size) inputSchema.required = [...required]
  return inputSchema
}

function pickSuccessKey(keys: Iterable<string>): string | undefined {
  let cls: string | undefined
  let other: string | undefined
  let def: string | undefined
  for (const key of keys) {
    if (key === "200") return key
    if (/^2xx$/i.test(key)) cls ??= key
    else if (/^2\d\d$/.test(key)) other ??= key
    else if (/^default$/i.test(key)) def = key
  }
  return cls ?? other ?? def
}

function resolveOutputSchema(
  meta: RouteOperationMeta | undefined,
  derived: ReadonlyMap<string, ResponseValidationSchemaEntry>,
  responseSchema: Parameters<typeof toJsonSchema>[0],
): JsonSchema | undefined {
  const responses = meta?.responses
  const key = responses && pickSuccessKey(Object.keys(responses))
  if (key) {
    let value: unknown = Object.hasOwn(responses!, key) ? responses![key] : undefined
    if (
      value &&
      typeof value === "object" &&
      (Object.hasOwn(value, "schema") ||
        Object.hasOwn(value, "description") ||
        Object.hasOwn(value, "headers"))
    ) {
      value = Object.hasOwn(value, "schema")
        ? (value as { schema?: unknown }).schema
        : undefined
    }
    if (value !== undefined) return toJsonSchema(value as JsonSchema, {})
  }
  const derivedKey = pickSuccessKey(derived.keys())
  if (derivedKey !== undefined) {
    const entry = derived.get(derivedKey)!
    return entry.jsonSchema ?? toJsonSchema(entry.schema, {})
  }
  if (responseSchema !== undefined) return toJsonSchema(responseSchema, {})
}

/**
 * Generate MCP tool definitions from route metadata and validation metadata.
 * Tool names prefer `meta.mcp.name`, then `meta.operationId`, then a stable
 * method/path-derived name. Duplicate names receive a numeric suffix.
 */
export function generateMcpTools(
  app: InspectableApp,
  options: McpToolsOptions = {},
): McpTool[] {
  const tools: McpTool[] = []
  const seen = new Set<string>()

  for (const inspection of app.inspect()) {
    const pathParams = pathParamDetails(inspection.path)
    const indexed = indexValidations(inspection.validations)
    const derived = collectResponseValidationSchemas(inspection.responseValidations)
    const responseSchema = resolveResponseSchema(inspection.validations)
    for (const method of inspection.methods) {
      const meta = resolveOperationMeta(inspection.meta, method)
      if (
        (meta?.hidden && !options.includeHidden) ||
        meta?.mcp?.enabled === false
      ) continue
      if (options.filter && !options.filter(inspection, method, meta)) continue

      const rawName =
        meta?.mcp?.name ||
        meta?.operationId ||
        operationIdFor(method, inspection.path)
      const baseName = sanitizeToolName(rawName)
      const name = uniqueToolName(
        sanitizeToolName(options.namePrefix ? `${options.namePrefix}${baseName}` : baseName),
        seen,
      )
      const description =
        meta?.mcp?.description ??
        meta?.description ??
        meta?.summary ??
        `${method} ${inspection.path}`
      const rawSchema = meta?.mcp?.inputSchema
      const inputSchema: McpTool["inputSchema"] =
        rawSchema !== undefined
          ? rawSchema && typeof rawSchema === "object" && !Array.isArray(rawSchema)
            ? (rawSchema as McpTool["inputSchema"])
            : { type: "object" }
          : buildInputSchema(meta, pathParams, indexed)
      const tool: McpTool = { name, description, inputSchema }
      const outputSchema = resolveOutputSchema(meta, derived, responseSchema)
      if (outputSchema !== undefined) tool.outputSchema = outputSchema
      tools.push(tool)
    }
  }

  return tools
}
