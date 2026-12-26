import type {
  JsonSchema,
  RouteInspection,
  RouteOperationMeta,
} from "./route-meta.ts"
import { resolveOperationMeta } from "./route-meta.ts"
import {
  FALLBACK_OBJECT_SCHEMA,
  collectResponseValidationSchemas,
  mergeValidationProperties,
  operationIdFor,
  pathParamNames,
  resolveRequestBody,
  schemaProperties,
  toJsonSchema,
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
  let name = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "")
  if (name === "") name = "tool"
  if (/^[0-9]/.test(name)) name = `_${name}`
  return name
}

function normalizeInputSchema(schema: JsonSchema): McpTool["inputSchema"] {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object" }
  }
  return schema as McpTool["inputSchema"]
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

function buildInputSchema(
  inspection: RouteInspection,
  meta: RouteOperationMeta | undefined,
): McpTool["inputSchema"] {
  const properties: Record<string, JsonSchema> = {}
  const required = new Set<string>()
  const validations = inspection.validations

  const pathParams = pathParamNames(inspection.path)
  const paramProperties = mergeValidationProperties(
    validations.filter((validation) => validation.source === "params"),
  )
  for (const name of pathParams) {
    properties[name] = paramProperties.properties[name] ?? { type: "string" }
    required.add(name)
  }

  for (const source of ["query", "headers", "cookie"] as const) {
    for (const validation of validations) {
      if (validation.source !== source) continue
      const schema = validation.jsonSchema ?? FALLBACK_OBJECT_SCHEMA
      const extracted = schemaProperties(schema)
      const names = Object.keys(extracted.properties)
      if (names.length === 0) {
        properties[source] = schema
        continue
      }
      for (const name of names) {
        properties[name] = extracted.properties[name]!
        if (extracted.required.includes(name)) required.add(name)
      }
    }
  }

  const body = resolveRequestBody(meta, validations)
  if (body !== undefined) {
    const extracted = schemaProperties(body.schema)
    const names = Object.keys(extracted.properties)
    if (names.length > 0) {
      for (const name of names) {
        properties[name] = extracted.properties[name]!
        if (extracted.required.includes(name)) required.add(name)
      }
    } else {
      properties.body = body.schema
      required.add("body")
    }
  }

  const inputSchema: McpTool["inputSchema"] = { type: "object" }
  if (Object.keys(properties).length > 0) inputSchema.properties = properties
  if (required.size > 0) inputSchema.required = [...required]
  return inputSchema
}

function pickSuccessKeyFromKeys(keys: Iterable<string>): string | undefined {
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

function pickSuccessKey(responses: Record<string, unknown>): string | undefined {
  return pickSuccessKeyFromKeys(Object.keys(responses))
}

function responseSchemaOf(value: unknown): JsonSchema | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    ("schema" in value || "description" in value || "headers" in value)
  ) {
    value = (value as { schema?: unknown }).schema
  }
  return value === undefined ? undefined : toJsonSchema(value as any, {})
}

function resolveOutputSchema(
  inspection: RouteInspection,
  meta: RouteOperationMeta | undefined,
): JsonSchema | undefined {
  const explicit = meta?.responses
  if (explicit) {
    const key = pickSuccessKey(explicit)
    if (key) {
      const schema = responseSchemaOf(explicit[key])
      if (schema !== undefined) return schema
    }
  }
  const derived = collectResponseValidationSchemas(inspection.responseValidations)
  const derivedKey = pickSuccessKeyFromKeys(derived.keys())
  if (derivedKey !== undefined) {
    const entry = derived.get(derivedKey)!
    return entry.jsonSchema ?? toJsonSchema(entry.schema, {})
  }
  for (let i = inspection.validations.length - 1; i >= 0; i--) {
    const schema = inspection.validations[i]!.responseSchema
    if (schema !== undefined) return toJsonSchema(schema, {})
  }
  return undefined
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
    for (const method of inspection.methods) {
      const meta = resolveOperationMeta(inspection.meta, method)
      if (meta?.hidden && !options.includeHidden) continue
      if (meta?.mcp?.enabled === false) continue
      if (options.filter && !options.filter(inspection, method, meta)) continue

      const rawName =
        meta?.mcp?.name ||
        meta?.operationId ||
        operationIdFor(method, inspection.path)
      const baseName = sanitizeToolName(rawName)
      const prefixed = options.namePrefix ? `${options.namePrefix}${baseName}` : baseName
      const name = uniqueToolName(sanitizeToolName(prefixed), seen)
      const description =
        meta?.mcp?.description ??
        meta?.description ??
        meta?.summary ??
        `${method} ${inspection.path}`
      const inputSchema =
        meta?.mcp?.inputSchema !== undefined
          ? normalizeInputSchema(meta.mcp.inputSchema)
          : buildInputSchema(inspection, meta)
      const tool: McpTool = { name, description, inputSchema }
      const outputSchema = resolveOutputSchema(inspection, meta)
      if (outputSchema !== undefined) tool.outputSchema = outputSchema
      tools.push(tool)
    }
  }

  return tools
}
