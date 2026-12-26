import type { App } from "../index.ts"
import type {
  RouteInspection,
  RouteOperationMeta,
  RouteValidation,
} from "./route-meta.ts"
import { resolveOperationMeta } from "./route-meta.ts"
import type { McpTool, McpToolsOptions } from "./mcp.ts"
import { generateMcpTools } from "./mcp.ts"
import type { ResolvedRequestBody } from "./openapi-shared.ts"
import {
  FALLBACK_OBJECT_SCHEMA,
  indexValidations,
  inspectionRevision,
  resolveRequestBody,
  schemaProperties,
} from "./openapi-shared.ts"

/**
 * Minimal app shape needed by `createMcpHandler()`. Both the root `App` and
 * the tiny `App` satisfy it.
 */
export type McpEndpointApp = {
  inspect(): RouteInspection[]
  request(input: string | Request, init?: RequestInit): Promise<Response>
}

/** MCP `serverInfo` advertised by `initialize`. */
export type McpServerInfo = {
  name: string
  version: string
  title?: string
  websiteUrl?: string
  icons?: ReadonlyArray<Record<string, unknown>>
}

/**
 * Request header forwarding policy for in-process tool dispatch.
 * - a list of header names (case-insensitive), or `true` to forward all safe
 *   headers, or `false` to forward none;
 * - or a predicate `(name, value) => boolean`.
 * Hop-by-hop, body-framing, `content-type`, and MCP session/protocol headers
 * are never forwarded.
 */
export type McpEndpointForwardHeaders =
  | readonly string[]
  | boolean
  | ((name: string, value: string) => boolean)

export type McpEndpointOptions = {
  /** JSON-RPC POST endpoint path. Defaults to `"/mcp"`. */
  path?: string
  /**
   * Optional additional JSON-only POST endpoint path registered by
   * `mcpEndpoint()`. Useful when a proxy/client expects a `.json` path.
   */
  jsonPath?: string
  /** Server name when `serverInfo.name` is omitted. */
  name?: string
  /** Server version when `serverInfo.version` is omitted. */
  version?: string
  serverInfo?: Partial<McpServerInfo>
  /** Optional instructions included in the `initialize` result. */
  instructions?: string
  /** Preferred protocol version when the client does not request a supported one. */
  protocolVersion?: string
  includeHidden?: boolean
  namePrefix?: string
  filter?: McpToolsOptions["filter"]
  /** Maximum incoming JSON-RPC body and generated target request body size. */
  maxBodyBytes?: number
  /** Maximum target response body size read into a tool result. */
  maxResponseBytes?: number
  forwardHeaders?: McpEndpointForwardHeaders
}

export type McpRequestContext = {
  req: Request
  /** Read as a pre-parsed body when earlier middleware consumed the request stream. */
  state?: unknown
}

export type McpRequestHandler = (
  input: Request | McpRequestContext,
) => Promise<Response>

type ForwardHeadersPolicy =
  | { kind: "none" }
  | { kind: "all" }
  | { kind: "list"; names: readonly string[] }
  | { kind: "predicate"; predicate: (name: string, value: string) => boolean }

type ResolvedOptions = {
  path: string
  jsonPath?: string
  serverInfo: McpServerInfo
  instructions?: string
  protocolVersion: string
  includeHidden: boolean
  namePrefix?: string
  filter?: McpToolsOptions["filter"]
  maxBodyBytes: number
  maxResponseBytes: number
  forwardHeaders: ForwardHeadersPolicy
  excludedPaths?: string[]
}

type CompiledToolEntry = {
  tool: McpTool
  inspection: RouteInspection
  method: string
  meta: RouteOperationMeta | undefined
  pathNames: string[]
  queryKeys: Set<string>
  headerKeys: Set<string>
  cookieKeys: Set<string>
  bodyKeys: Set<string>
  nestedQuery: boolean
  nestedHeaders: boolean
  nestedCookie: boolean
  nestedBody: boolean
  bodyMeta: ResolvedRequestBody | undefined
  knownKeys: Set<string>
  hasQueryValidation: boolean
  hasBodySchema: boolean
  httpMethod: string
  allowsBody: boolean
}

type ToolIndex = {
  tools: McpTool[]
  list: Array<Record<string, unknown>>
  entries: Map<string, CompiledToolEntry>
}

type JsonRpcId = string | number | null

type JsonRpcErrorObject = {
  code: number
  message: string
  data?: unknown
}

const DEFAULT_PATH = "/mcp"
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024
const DEFAULT_PROTOCOL_VERSION = "2025-06-18"
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
])

const DEFAULT_FORWARD_HEADERS = [
  "authorization",
  "cookie",
  "origin",
  "x-request-id",
  "x-correlation-id",
  "traceparent",
  "tracestate",
] as const

const NEVER_FORWARD_HEADERS = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "content-type",
  "expect",
  "forwarded",
  "host",
  "keep-alive",
  "last-event-id",
  "mcp-protocol-version",
  "mcp-session-id",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const JSON_HEADERS = new Headers({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
})
const NO_STORE_HEADERS = new Headers({ "cache-control": "no-store" })

class McpInvalidParams extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNeverForwardHeader(name: string): boolean {
  return NEVER_FORWARD_HEADERS.has(name) || name.startsWith("x-forwarded-")
}

function assertEndpointPath(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.startsWith("/")) {
    throw new TypeError(`${name} must be a string starting with "/"`)
  }
  return value
}

function assertOptionalString(
  value: unknown,
  name: string,
  nonEmpty = false,
): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || (nonEmpty && value.length === 0)) {
    throw new TypeError(`${name} must be ${nonEmpty ? "a non-empty " : "a "}string`)
  }
  return value
}

function assertByteLimit(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number`)
  }
  return value
}

function resolveForwardHeaders(value: unknown): ForwardHeadersPolicy {
  if (value === undefined) return { kind: "list", names: DEFAULT_FORWARD_HEADERS }
  if (value === false) return { kind: "none" }
  if (value === true) return { kind: "all" }
  if (typeof value === "function") {
    return {
      kind: "predicate",
      predicate: value as (name: string, value: string) => boolean,
    }
  }
  if (!Array.isArray(value)) {
    throw new TypeError(
      "forwardHeaders must be an array of header names, a boolean, or a function",
    )
  }
  const names: string[] = []
  for (const name of value) {
    if (typeof name !== "string" || name.length === 0) {
      throw new TypeError("forwardHeaders entries must be non-empty strings")
    }
    const lower = name.toLowerCase()
    if (!NEVER_FORWARD_HEADERS.has(lower)) names.push(lower)
  }
  return { kind: "list", names }
}

function resolveOptions(options: McpEndpointOptions | undefined): ResolvedOptions {
  if (options === undefined) options = {}
  if (!isRecord(options)) {
    throw new TypeError("MCP endpoint options must be an object")
  }
  const path =
    options.path === undefined
      ? DEFAULT_PATH
      : assertEndpointPath(options.path, "path")
  const jsonPath =
    options.jsonPath === undefined
      ? undefined
      : assertEndpointPath(options.jsonPath, "jsonPath")

  const name = assertOptionalString(options.name, "name", true)
  const version = assertOptionalString(options.version, "version", true)
  if (options.serverInfo !== undefined && !isRecord(options.serverInfo)) {
    throw new TypeError("serverInfo must be an object")
  }
  const rawServerInfo = options.serverInfo ?? {}
  const serverName =
    rawServerInfo.name === undefined
      ? (name ?? "mushiki")
      : assertOptionalString(rawServerInfo.name, "serverInfo.name", true)!
  const serverVersion =
    rawServerInfo.version === undefined
      ? (version ?? "1.0.0")
      : assertOptionalString(rawServerInfo.version, "serverInfo.version", true)!
  const serverInfo: McpServerInfo = {
    name: serverName,
    version: serverVersion,
  }
  if (rawServerInfo.title !== undefined) {
    serverInfo.title = assertOptionalString(rawServerInfo.title, "serverInfo.title")!
  }
  if (rawServerInfo.websiteUrl !== undefined) {
    serverInfo.websiteUrl = assertOptionalString(
      rawServerInfo.websiteUrl,
      "serverInfo.websiteUrl",
    )!
  }
  if (rawServerInfo.icons !== undefined) {
    if (!Array.isArray(rawServerInfo.icons)) {
      throw new TypeError("serverInfo.icons must be an array")
    }
    serverInfo.icons = rawServerInfo.icons.map((icon) => {
      if (!isRecord(icon)) {
        throw new TypeError("serverInfo.icons entries must be objects")
      }
      return { ...icon }
    })
  }

  const instructions = assertOptionalString(options.instructions, "instructions")
  const protocolVersion =
    assertOptionalString(options.protocolVersion, "protocolVersion", true) ??
    DEFAULT_PROTOCOL_VERSION

  if (options.includeHidden !== undefined && typeof options.includeHidden !== "boolean") {
    throw new TypeError("includeHidden must be a boolean")
  }
  const namePrefix = assertOptionalString(options.namePrefix, "namePrefix")
  if (options.filter !== undefined && typeof options.filter !== "function") {
    throw new TypeError("filter must be a function")
  }

  const maxBodyBytes =
    assertByteLimit(options.maxBodyBytes, "maxBodyBytes") ?? DEFAULT_MAX_BODY_BYTES
  const maxResponseBytes =
    assertByteLimit(options.maxResponseBytes, "maxResponseBytes") ?? maxBodyBytes
  const forwardHeaders = resolveForwardHeaders(options.forwardHeaders)

  const resolved: ResolvedOptions = {
    path,
    serverInfo,
    protocolVersion,
    includeHidden: options.includeHidden === true,
    maxBodyBytes,
    maxResponseBytes,
    forwardHeaders,
  }
  if (jsonPath !== undefined) resolved.jsonPath = jsonPath
  if (instructions !== undefined) resolved.instructions = instructions
  if (namePrefix !== undefined) resolved.namePrefix = namePrefix
  if (options.filter !== undefined) resolved.filter = options.filter
  return resolved
}

function rpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result }
}

function rpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  const error: JsonRpcErrorObject = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: "2.0", id, error }
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  let headers = JSON_HEADERS
  if (extraHeaders) {
    headers = new Headers(JSON_HEADERS)
    for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value)
  }
  return new Response(JSON.stringify(body), { status, headers })
}

function textToBytes(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

async function readLimitedText(
  body: ReadableStream<Uint8Array> | null,
  contentLength: string | null,
  maxBytes: number,
): Promise<
  | { ok: true; text: string }
  | { ok: false; reason: "too_large" | "read_error" }
> {
  if (contentLength !== null) {
    const length = Number(contentLength)
    if (Number.isFinite(length) && length > maxBytes) {
      if (body) {
        try {
          await body.cancel()
        } catch {
          // The body may already be locked or closed; the limit still wins.
        }
      }
      return { ok: false, reason: "too_large" }
    }
  }
  if (body === null) return { ok: true, text: "" }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const chunks: string[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        try {
          await reader.cancel()
        } catch {
          // Ignore cancellation failures after the limit is exceeded.
        }
        return { ok: false, reason: "too_large" }
      }
      chunks.push(decoder.decode(value, { stream: true }))
    }
    chunks.push(decoder.decode())
    return { ok: true, text: chunks.length === 1 ? chunks[0]! : chunks.join("") }
  } catch {
    try {
      await reader.cancel()
    } catch {
      // Ignore cleanup errors; report the read failure below.
    }
    return { ok: false, reason: "read_error" }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // The stream may already have released its lock.
    }
  }
}

function collectSourceKeys(validations: readonly RouteValidation[]): {
  keys: Set<string>
  nested: boolean
} {
  const keys = new Set<string>()
  let nested = false
  for (const validation of validations) {
    const schema = validation.jsonSchema ?? FALLBACK_OBJECT_SCHEMA
    const names = Object.keys(schemaProperties(schema).properties)
    if (names.length > 0) {
      for (const name of names) keys.add(name)
    } else {
      nested = true
    }
  }
  return { keys, nested }
}

type RoutePathParam = {
  name: string
  optional: boolean
}

function isOptionalSegment(segment: string): boolean {
  return segment.startsWith(":") && segment.endsWith("?")
}

function parseRoutePathParams(routePath: string): {
  params: RoutePathParam[]
  wildcard: boolean
} {
  const params: RoutePathParam[] = []
  let wildcard = false
  const segments = routePath.split("/")
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    if (segment.startsWith(":") && segment.length > 1) {
      let name = segment.slice(1)
      const optional = name.endsWith("?")
      if (optional) name = name.slice(0, -1)
      if (name && !params.some((param) => param.name === name)) {
        params.push({ name, optional })
      }
    } else if (segment === "*" && i === segments.length - 1) {
      wildcard = true
    }
  }
  return { params, wildcard }
}

function normalizeOptionalToolSchema(
  tool: McpTool,
  inspection: RouteInspection,
  meta: RouteOperationMeta | undefined,
): McpTool {
  if (meta?.mcp?.inputSchema !== undefined) return tool
  const { params } = parseRoutePathParams(inspection.path)
  if (!params.some((param) => param.optional)) return tool
  const schema = tool.inputSchema
  const properties: Record<string, any> = { ...(schema.properties ?? {}) }
  const required = schema.required ? [...schema.required] : []
  const indexed = indexValidations(inspection.validations)
  for (const param of params) {
    if (!param.optional) continue
    const placeholder = `${param.name}?`
    if (Object.hasOwn(properties, placeholder)) {
      properties[param.name] ??= properties[placeholder]
      delete properties[placeholder]
    }
    if (!Object.hasOwn(properties, param.name)) {
      let property: any
      for (const validation of indexed.params) {
        const extracted = schemaProperties(
          validation.jsonSchema ?? FALLBACK_OBJECT_SCHEMA,
        ).properties[param.name]
        if (extracted !== undefined) {
          property = extracted
          break
        }
      }
      properties[param.name] = property ?? { type: "string" }
    }
    const requiredIndex = required.indexOf(param.name)
    if (requiredIndex !== -1) required.splice(requiredIndex, 1)
    const placeholderIndex = required.indexOf(placeholder)
    if (placeholderIndex !== -1) required.splice(placeholderIndex, 1)
  }
  const inputSchema: McpTool["inputSchema"] = { type: "object" }
  if (Object.keys(properties).length > 0) inputSchema.properties = properties
  if (required.length > 0) inputSchema.required = required
  return { ...tool, inputSchema }
}

function compileToolEntry(
  tool: McpTool,
  inspection: RouteInspection,
  method: string,
  meta: RouteOperationMeta | undefined,
): CompiledToolEntry {
  const indexed = indexValidations(inspection.validations)
  const parsedPath = parseRoutePathParams(inspection.path)
  const pathNames = parsedPath.params.map((param) => param.name)
  if (parsedPath.wildcard) pathNames.push("wildcard")
  const query = collectSourceKeys(indexed.query)
  const headers = collectSourceKeys(indexed.headers)
  const cookie = collectSourceKeys(indexed.cookie)
  const bodyMeta = resolveRequestBody(meta, indexed.body)
  const bodyKeys = new Set<string>()
  let nestedBody = false
  if (bodyMeta !== undefined) {
    const names = Object.keys(schemaProperties(bodyMeta.schema).properties)
    if (names.length > 0) {
      for (const name of names) bodyKeys.add(name)
    } else {
      nestedBody = true
    }
  }
  const knownKeys = new Set<string>([
    ...pathNames,
    ...query.keys,
    ...headers.keys,
    ...cookie.keys,
    ...bodyKeys,
  ])
  const httpMethod = method.toUpperCase()
  const allowsBody = httpMethod !== "GET" && httpMethod !== "HEAD"
  return {
    tool,
    inspection,
    method,
    meta,
    pathNames,
    queryKeys: query.keys,
    headerKeys: headers.keys,
    cookieKeys: cookie.keys,
    bodyKeys,
    nestedQuery: query.nested,
    nestedHeaders: headers.nested,
    nestedCookie: cookie.nested,
    nestedBody,
    bodyMeta,
    knownKeys,
    hasQueryValidation: indexed.query.length > 0,
    hasBodySchema: bodyMeta !== undefined || nestedBody || bodyKeys.size > 0,
    httpMethod,
    allowsBody,
  }
}

function buildToolIndex(
  inspections: readonly RouteInspection[],
  options: ResolvedOptions,
): ToolIndex {
  const excluded = new Set<string>([options.path])
  if (options.jsonPath !== undefined) excluded.add(options.jsonPath)
  if (options.excludedPaths !== undefined) {
    for (const path of options.excludedPaths) excluded.add(path)
  }

  const included: Array<{
    inspection: RouteInspection
    method: string
    meta: RouteOperationMeta | undefined
  }> = []
  const wrapperInspections: RouteInspection[] = []

  for (const inspection of inspections) {
    if (excluded.has(inspection.path)) continue
    const methods: RouteInspection["methods"] = []
    for (const method of inspection.methods) {
      const meta = resolveOperationMeta(inspection.meta, method)
      if (meta?.hidden && !options.includeHidden) continue
      if (meta?.mcp?.enabled === false) continue
      if (options.filter && !options.filter(inspection, method, meta)) continue
      included.push({ inspection, method, meta })
      methods.push(method)
    }
    if (methods.length > 0) {
      wrapperInspections.push({ ...inspection, methods })
    }
  }

  const toolsOptions: McpToolsOptions = { includeHidden: true }
  if (options.namePrefix !== undefined) toolsOptions.namePrefix = options.namePrefix
  const tools = generateMcpTools(
    { inspect: () => wrapperInspections },
    toolsOptions,
  )

  const entries = new Map<string, CompiledToolEntry>()
  for (let i = 0; i < included.length; i++) {
    const item = included[i]
    const rawTool = tools[i]
    if (!rawTool || !item) continue
    const tool = normalizeOptionalToolSchema(rawTool, item.inspection, item.meta)
    tools[i] = tool
    entries.set(
      tool.name,
      compileToolEntry(tool, item.inspection, item.method, item.meta),
    )
  }
  const list = tools.map((tool) => {
    const entry: Record<string, unknown> = {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }
    if (tool.outputSchema !== undefined) entry.outputSchema = tool.outputSchema
    return entry
  })
  return { tools, list, entries }
}

function scalarToString(value: unknown): string {
  if (typeof value === "string") return value
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value)
  }
  if (value === null) return ""
  return JSON.stringify(value)
}

function appendQueryParam(
  params: URLSearchParams,
  name: string,
  value: unknown,
): void {
  if (value === undefined || value === null) return
  if (Array.isArray(value)) {
    for (const item of value) appendQueryParam(params, name, item)
    return
  }
  params.append(name, scalarToString(value))
}

function appendFormValue(
  params: URLSearchParams,
  name: string,
  value: unknown,
): void {
  if (value === undefined || value === null) return
  if (Array.isArray(value)) {
    for (const item of value) appendFormValue(params, name, item)
    return
  }
  params.append(name, scalarToString(value))
}

function serializeForm(value: unknown): string {
  if (!isRecord(value)) return value === undefined ? "" : scalarToString(value)
  const params = new URLSearchParams()
  for (const [name, entry] of Object.entries(value)) {
    appendFormValue(params, name, entry)
  }
  return params.toString()
}

function headerValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      const text = headerValue(item)
      if (text !== undefined) parts.push(text)
    }
    return parts.join(", ")
  }
  return scalarToString(value)
}

function cookiePair(name: string, text: string): string {
  if (!COOKIE_NAME_RE.test(name)) {
    throw new McpInvalidParams(`Invalid cookie name: ${name}`)
  }
  return `${name}=${encodeURIComponent(text)}`
}

function cookiePairs(value: Record<string, unknown>): string[] {
  const pairs: string[] = []
  for (const [name, entry] of Object.entries(value)) {
    if (entry === undefined || entry === null) continue
    const text = Array.isArray(entry)
      ? entry.map((item) => scalarToString(item)).join(".")
      : scalarToString(entry)
    pairs.push(cookiePair(name, text))
  }
  return pairs
}

function mergeCookies(headers: Headers, pairs: readonly string[]): void {
  if (pairs.length === 0) return
  const existing = headers.get("cookie")
  headers.set(
    "cookie",
    existing && existing.length > 0 ? `${existing}; ${pairs.join("; ")}` : pairs.join("; "),
  )
}

function buildForwardHeaders(
  source: Headers,
  policy: ForwardHeadersPolicy,
): Headers {
  const target = new Headers()
  if (policy.kind === "none") return target
  if (policy.kind === "list") {
    for (const name of policy.names) {
      if (isNeverForwardHeader(name)) continue
      const value = source.get(name)
      if (value !== null) target.set(name, value)
    }
    return target
  }
  const copy = (name: string, value: string) => {
    const lower = name.toLowerCase()
    if (isNeverForwardHeader(lower)) return
    target.set(lower, value)
  }
  if (policy.kind === "all") {
    source.forEach((value, name) => copy(name, value))
  } else {
    source.forEach((value, name) => {
      if (policy.predicate(name, value)) copy(name, value)
    })
  }
  return target
}

function forwardPolicyAllows(
  policy: ForwardHeadersPolicy,
  name: string,
  value: string,
): boolean {
  if (isNeverForwardHeader(name)) return false
  if (policy.kind === "none") return false
  if (policy.kind === "all") return true
  if (policy.kind === "list") return policy.names.includes(name)
  return policy.predicate(name, value)
}

function validPathValue(name: string, value: unknown): string {
  const text = scalarToString(value)
  if (text.length === 0 || text === "." || text === "..") {
    throw new McpInvalidParams(`Invalid path parameter: ${name}`)
  }
  return text
}

function buildTargetPath(
  routePath: string,
  values: Record<string, unknown>,
): string {
  const segments = routePath.split("/")
  const output: string[] = []
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    if (segment.startsWith(":") && segment.length > 1) {
      let name = segment.slice(1)
      const optional = isOptionalSegment(segment)
      if (optional) name = name.slice(0, -1)
      const value = values[name]
      if (value === undefined || value === null) {
        if (optional) continue
        throw new McpInvalidParams(`Missing required path parameter: ${name}`)
      }
      output.push(encodeURIComponent(validPathValue(name, value)))
    } else if (segment === "*" && i === segments.length - 1) {
      const value = values.wildcard ?? values["*"]
      if (value === undefined || value === null) {
        throw new McpInvalidParams("Missing required path parameter: wildcard")
      }
      const parts = scalarToString(value).split("/")
      const encoded: string[] = []
      for (const part of parts) {
        if (part.length === 0 || part === "." || part === "..") {
          throw new McpInvalidParams("Invalid path parameter: wildcard")
        }
        encoded.push(encodeURIComponent(part))
      }
      output.push(encoded.join("/"))
    } else {
      output.push(segment)
    }
  }
  return output.join("/")
}

function normalizeTargetPath(path: string): string {
  let pathname: string
  try {
    pathname = new URL(path, "http://localhost").pathname
  } catch {
    pathname = path
  }
  while (pathname.startsWith("//")) pathname = pathname.slice(1)
  return pathname
}

function matchRoutePattern(pattern: string, pathname: string): boolean {
  const patternSegments = pattern.split("/")
  const pathSegments = pathname.split("/")
  const match = (pi: number, si: number): boolean => {
    if (pi === patternSegments.length) return si === pathSegments.length
    const segment = patternSegments[pi]!
    if (segment === "*" && pi === patternSegments.length - 1) {
      return si < pathSegments.length
    }
    if (segment.startsWith(":") && segment.length > 1) {
      const optional = isOptionalSegment(segment)
      if (si < pathSegments.length && pathSegments[si]!.length > 0) {
        if (match(pi + 1, si + 1)) return true
      }
      return optional ? match(pi + 1, si) : false
    }
    if (si >= pathSegments.length || pathSegments[si] !== segment) return false
    return match(pi + 1, si + 1)
  }
  return match(0, 0)
}

function responseEssence(contentType: string | null): string | undefined {
  if (!contentType) return undefined
  const semicolon = contentType.indexOf(";")
  return (semicolon === -1 ? contentType : contentType.slice(0, semicolon))
    .trim()
    .toLowerCase()
}

function isJsonEssence(essence: string | undefined): boolean {
  return essence === "application/json" || (essence?.endsWith("+json") ?? false)
}

function toolErrorResult(code: string, message: string): Record<string, unknown> {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: { code, message } }),
      },
    ],
  }
}

async function responseToToolResult(
  response: Response,
  options: ResolvedOptions,
): Promise<Record<string, unknown>> {
  const read = await readLimitedText(
    response.body,
    response.headers.get("content-length"),
    options.maxResponseBytes,
  )
  if (!read.ok) {
    if (read.reason === "too_large") {
      return toolErrorResult(
        "response_too_large",
        `Response body exceeds ${options.maxResponseBytes} bytes`,
      )
    }
    return toolErrorResult("response_read_failed", "Failed to read response body")
  }

  const essence = responseEssence(response.headers.get("content-type"))
  let parsed: unknown
  let isJson = false
  if (isJsonEssence(essence) && read.text.trim().length > 0) {
    try {
      parsed = JSON.parse(read.text)
      isJson = true
    } catch {
      isJson = false
    }
  }

  const ok = response.status >= 200 && response.status < 300
  const result: Record<string, unknown> = {
    content: [
      {
        type: "text",
        text: isJson ? JSON.stringify(parsed) : read.text,
      },
    ],
  }
  if (ok && isJson && isRecord(parsed)) result.structuredContent = parsed
  if (!ok) result.isError = true
  return result
}

async function callTool(
  app: McpEndpointApp,
  options: ResolvedOptions,
  entry: CompiledToolEntry,
  args: Record<string, unknown>,
  outerReq: Request,
): Promise<Record<string, unknown>> {
  const {
    inspection,
    pathNames,
    queryKeys,
    headerKeys,
    cookieKeys,
    bodyKeys,
    nestedQuery,
    nestedHeaders,
    nestedCookie,
    nestedBody,
    bodyMeta,
    knownKeys,
    hasQueryValidation,
    hasBodySchema,
    httpMethod,
    allowsBody,
  } = entry
  const consumed = new Set<string>()

  let nestedParams: Record<string, unknown> | undefined
  if (
    pathNames.length > 0 &&
    !pathNames.includes("params") &&
    !knownKeys.has("params") &&
    isRecord(args.params)
  ) {
    nestedParams = args.params
    consumed.add("params")
  }

  const pathValues: Record<string, unknown> = {}
  for (const name of pathNames) {
    if (Object.hasOwn(args, name) && args[name] !== undefined && args[name] !== null) {
      pathValues[name] = args[name]
      consumed.add(name)
    } else if (nestedParams && Object.hasOwn(nestedParams, name)) {
      pathValues[name] = nestedParams[name]
    }
  }
  if (
    pathNames.includes("wildcard") &&
    pathValues.wildcard === undefined &&
    Object.hasOwn(args, "*")
  ) {
    pathValues.wildcard = args["*"]
    consumed.add("*")
  }
  const targetPath = buildTargetPath(inspection.path, pathValues)
  if (!matchRoutePattern(inspection.path, normalizeTargetPath(targetPath))) {
    throw new McpInvalidParams("Invalid target path")
  }

  const query = new URLSearchParams()
  const addQueryObject = (value: Record<string, unknown>) => {
    for (const [name, item] of Object.entries(value)) {
      appendQueryParam(query, name, item)
    }
  }

  if (nestedQuery) {
    if (Object.hasOwn(args, "query")) {
      const value = args.query
      if (!isRecord(value)) {
        throw new McpInvalidParams("Invalid params: query must be an object")
      }
      addQueryObject(value)
      consumed.add("query")
    }
  }
  for (const name of queryKeys) {
    if (!Object.hasOwn(args, name) || consumed.has(name)) continue
    appendQueryParam(query, name, args[name])
    consumed.add(name)
  }
  if (
    !nestedQuery &&
    !knownKeys.has("query") &&
    !consumed.has("query") &&
    isRecord(args.query)
  ) {
    addQueryObject(args.query)
    consumed.add("query")
  }

  const headers = buildForwardHeaders(outerReq.headers, options.forwardHeaders)
  const setHeader = (
    name: string,
    value: unknown,
    allow?: (lower: string, text: string) => boolean,
  ) => {
    const lower = name.toLowerCase()
    if (isNeverForwardHeader(lower)) {
      throw new McpInvalidParams(`Forbidden header: ${name}`)
    }
    const text = headerValue(value)
    if (text === undefined) return
    if (allow && !allow(lower, text)) {
      throw new McpInvalidParams(`Header not allowed: ${name}`)
    }
    try {
      headers.set(lower, text)
    } catch {
      throw new McpInvalidParams(`Invalid header value for ${name}`)
    }
  }
  const addHeaderObject = (
    value: Record<string, unknown>,
    allow?: (lower: string, text: string) => boolean,
  ) => {
    for (const [name, item] of Object.entries(value)) setHeader(name, item, allow)
  }

  if (nestedHeaders && Object.hasOwn(args, "headers")) {
    const value = args.headers
    if (!isRecord(value)) {
      throw new McpInvalidParams("Invalid params: headers must be an object")
    }
    addHeaderObject(value)
    consumed.add("headers")
  }
  for (const name of headerKeys) {
    if (!Object.hasOwn(args, name) || consumed.has(name)) continue
    setHeader(name, args[name])
    consumed.add(name)
  }
  if (
    !nestedHeaders &&
    !knownKeys.has("headers") &&
    !consumed.has("headers") &&
    isRecord(args.headers)
  ) {
    const value = args.headers
    if (headerKeys.size > 0) {
      addHeaderObject(value, (lower) => {
        if (headerKeys.has(lower)) return true
        for (const key of headerKeys) if (key.toLowerCase() === lower) return true
        return false
      })
    } else {
      addHeaderObject(value, (lower, text) =>
        forwardPolicyAllows(options.forwardHeaders, lower, text),
      )
    }
    consumed.add("headers")
  }

  const cookiePairsList: string[] = []
  const addCookieObject = (value: Record<string, unknown>) => {
    cookiePairsList.push(...cookiePairs(value))
  }

  if (nestedCookie) {
    for (const name of ["cookie", "cookies"] as const) {
      if (!Object.hasOwn(args, name)) continue
      const value = args[name]
      if (!isRecord(value)) {
        throw new McpInvalidParams("Invalid params: cookie must be an object")
      }
      addCookieObject(value)
      consumed.add(name)
    }
  }
  for (const name of cookieKeys) {
    if (!Object.hasOwn(args, name) || consumed.has(name)) continue
    const value = args[name]
    if (value !== undefined && value !== null) {
      cookiePairsList.push(cookiePair(name, scalarToString(value)))
    }
    consumed.add(name)
  }
  if (!nestedCookie) {
    for (const name of ["cookie", "cookies"] as const) {
      if (knownKeys.has(name) || consumed.has(name)) continue
      if (isRecord(args[name])) {
        addCookieObject(args[name] as Record<string, unknown>)
        consumed.add(name)
      }
    }
  }
  mergeCookies(headers, cookiePairsList)

  const method = httpMethod
  let hasNestedBody = false
  let nestedBodyValue: unknown
  const bodyFlat: Record<string, unknown> = {}

  if (nestedBody && Object.hasOwn(args, "body")) {
    hasNestedBody = true
    nestedBodyValue = args.body
    consumed.add("body")
  }
  for (const name of bodyKeys) {
    if (!Object.hasOwn(args, name) || consumed.has(name)) continue
    bodyFlat[name] = args[name]
    consumed.add(name)
  }
  if (
    !nestedBody &&
    !knownKeys.has("body") &&
    !consumed.has("body") &&
    allowsBody &&
    Object.hasOwn(args, "body")
  ) {
    hasNestedBody = true
    nestedBodyValue = args.body
    consumed.add("body")
  }

  for (const key of Object.keys(args)) {
    if (consumed.has(key)) continue
    const value = args[key]
    if (allowsBody && (hasBodySchema || (!hasQueryValidation && method !== "DELETE"))) {
      bodyFlat[key] = value
    } else if (
      hasQueryValidation ||
      method === "GET" ||
      method === "HEAD" ||
      method === "DELETE" ||
      !allowsBody
    ) {
      appendQueryParam(query, key, value)
    } else {
      bodyFlat[key] = value
    }
    consumed.add(key)
  }

  let hasBody = false
  let bodyValue: unknown
  const flatBodyKeys = Object.keys(bodyFlat)
  if (hasNestedBody) {
    hasBody = true
    if (flatBodyKeys.length > 0 && isRecord(nestedBodyValue)) {
      bodyValue = { ...nestedBodyValue, ...bodyFlat }
    } else {
      bodyValue = nestedBodyValue
    }
  } else if (flatBodyKeys.length > 0) {
    hasBody = true
    bodyValue = bodyFlat
  }

  let bodyText: string | undefined
  if (hasBody && allowsBody && bodyValue !== undefined) {
    const contentType = bodyMeta?.contentType ?? "application/json"
    const essence = responseEssence(contentType)
    if (isJsonEssence(essence) || essence === undefined) {
      const serialized = JSON.stringify(bodyValue)
      if (serialized === undefined) {
        throw new McpInvalidParams("Invalid params: body is not JSON-serializable")
      }
      bodyText = serialized
    } else if (essence === "application/x-www-form-urlencoded") {
      bodyText = serializeForm(bodyValue)
    } else if (typeof bodyValue === "string") {
      bodyText = bodyValue
    } else if (
      typeof bodyValue === "number" ||
      typeof bodyValue === "boolean"
    ) {
      bodyText = String(bodyValue)
    } else {
      bodyText = JSON.stringify(bodyValue)
    }
    if (bodyText !== undefined) {
      if (textToBytes(bodyText) > options.maxBodyBytes) {
        throw new McpInvalidParams(
          `Request body exceeds ${options.maxBodyBytes} bytes`,
        )
      }
      headers.set("content-type", contentType)
    }
  }

  const queryString = query.toString()
  const targetUrl = queryString ? `${targetPath}?${queryString}` : targetPath
  const init: RequestInit = { method, headers }
  if (bodyText !== undefined && allowsBody) init.body = bodyText
  if (outerReq.signal) init.signal = outerReq.signal

  try {
    const response = await app.request(targetUrl, init)
    return await responseToToolResult(response, options)
  } catch (error) {
    if (error instanceof McpInvalidParams) throw error
    const message = error instanceof Error ? error.message : String(error)
    return toolErrorResult("internal_error", message)
  }
}

async function handleMcpRequest(
  app: McpEndpointApp,
  options: ResolvedOptions,
  req: Request,
  preParsed: { value: unknown } | undefined,
  getToolIndex: () => ToolIndex,
): Promise<Response> {
  if (req.method !== "POST") {
    return jsonResponse(
      rpcError(null, -32600, `Method not allowed: ${req.method}`),
      405,
      { allow: "POST" },
    )
  }

  let message: unknown
  if (preParsed !== undefined) {
    const contentLength = req.headers.get("content-length")
    if (contentLength !== null) {
      const length = Number(contentLength)
      if (Number.isFinite(length) && length > options.maxBodyBytes) {
        return jsonResponse(
          rpcError(null, -32600, `Request body exceeds ${options.maxBodyBytes} bytes`),
          413,
        )
      }
    }
    const value = preParsed.value
    if (typeof value === "string") {
      if (textToBytes(value) > options.maxBodyBytes) {
        return jsonResponse(
          rpcError(null, -32600, `Request body exceeds ${options.maxBodyBytes} bytes`),
          413,
        )
      }
      try {
        message = JSON.parse(value)
      } catch {
        return jsonResponse(rpcError(null, -32700, "Parse error"), 400)
      }
    } else if (value === undefined) {
      return jsonResponse(rpcError(null, -32700, "Parse error"), 400)
    } else {
      const serialized = JSON.stringify(value)
      if (serialized !== undefined && textToBytes(serialized) > options.maxBodyBytes) {
        return jsonResponse(
          rpcError(null, -32600, `Request body exceeds ${options.maxBodyBytes} bytes`),
          413,
        )
      }
      message = value
    }
  } else {
    const read = await readLimitedText(
      req.body,
      req.headers.get("content-length"),
      options.maxBodyBytes,
    )
    if (!read.ok) {
      if (read.reason === "too_large") {
        return jsonResponse(
          rpcError(null, -32600, `Request body exceeds ${options.maxBodyBytes} bytes`),
          413,
        )
      }
      return jsonResponse(rpcError(null, -32700, "Parse error"), 400)
    }
    try {
      message = JSON.parse(read.text)
    } catch {
      return jsonResponse(rpcError(null, -32700, "Parse error"), 400)
    }
  }
  if (Array.isArray(message)) {
    return jsonResponse(
      rpcError(null, -32600, "Batch requests are not supported"),
      400,
    )
  }
  if (!isRecord(message)) {
    return jsonResponse(rpcError(null, -32600, "Invalid Request"), 400)
  }

  const hasId = Object.hasOwn(message, "id")
  let id: JsonRpcId = null
  if (hasId) {
    const rawId = message.id
    if (typeof rawId === "string" || typeof rawId === "number" || rawId === null) {
      id = rawId
    } else {
      return jsonResponse(rpcError(null, -32600, "Invalid Request"), 400)
    }
  }
  if (
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string" ||
    message.method.length === 0
  ) {
    return jsonResponse(rpcError(hasId ? id : null, -32600, "Invalid Request"), 400)
  }
  const method = message.method

  if (!hasId) {
    return new Response(null, { status: 202, headers: NO_STORE_HEADERS })
  }

  let params: Record<string, unknown> | undefined
  if (message.params !== undefined && message.params !== null) {
    if (!isRecord(message.params)) {
      return jsonResponse(rpcError(id, -32602, "Invalid params"), 200)
    }
    params = message.params
  }

  if (method === "initialize") {
    const requested = params?.protocolVersion
    const protocolVersion =
      typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
        ? requested
        : options.protocolVersion
    const result: Record<string, unknown> = {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: options.serverInfo,
    }
    if (options.instructions !== undefined) result.instructions = options.instructions
    return jsonResponse(rpcResult(id, result))
  }

  if (method === "notifications/initialized") {
    return jsonResponse(rpcResult(id, {}))
  }

  if (method === "ping") {
    return jsonResponse(rpcResult(id, {}))
  }

  if (method === "tools/list") {
    return jsonResponse(rpcResult(id, { tools: getToolIndex().list }))
  }

  if (method === "tools/call") {
    const name = params?.name
    if (typeof name !== "string" || name.length === 0) {
      return jsonResponse(
        rpcError(id, -32602, "Invalid params: tool name is required"),
        200,
      )
    }
    let args: Record<string, unknown> = {}
    const rawArgs = params?.arguments
    if (rawArgs !== undefined && rawArgs !== null) {
      if (!isRecord(rawArgs)) {
        return jsonResponse(
          rpcError(id, -32602, "Invalid params: arguments must be an object"),
          200,
        )
      }
      args = rawArgs
    }
    const entry = getToolIndex().entries.get(name)
    if (!entry) {
      return jsonResponse(rpcError(id, -32602, `Unknown tool: ${name}`), 200)
    }
    try {
      const result = await callTool(app, options, entry, args, req)
      return jsonResponse(rpcResult(id, result))
    } catch (error) {
      if (error instanceof McpInvalidParams) {
        return jsonResponse(rpcError(id, -32602, error.message), 200)
      }
      return jsonResponse(
        rpcError(
          id,
          -32603,
          error instanceof Error ? error.message : "Internal error",
        ),
        200,
      )
    }
  }

  return jsonResponse(rpcError(id, -32601, `Method not found: ${method}`), 200)
}

function makeHandler(
  app: McpEndpointApp,
  options: ResolvedOptions,
): McpRequestHandler {
  let cachedRevision: string | undefined
  let cachedIndex: ToolIndex | undefined
  const getToolIndex = (): ToolIndex => {
    const inspections = app.inspect()
    const revision = inspectionRevision(inspections)
    if (
      revision !== undefined &&
      revision === cachedRevision &&
      cachedIndex !== undefined
    ) {
      return cachedIndex
    }
    const index = buildToolIndex(inspections, options)
    if (revision !== undefined) {
      cachedRevision = revision
      cachedIndex = index
    }
    return index
  }
  return async (input) => {
    let req: Request
    let preParsed: { value: unknown } | undefined
    if (input instanceof Request) {
      req = input
    } else {
      if (!input || !(input.req instanceof Request)) {
        throw new TypeError("MCP handler requires a Request or Context")
      }
      req = input.req
      if (req.bodyUsed) {
        const state = input.state
        if (isRecord(state) && Object.hasOwn(state, "body")) {
          preParsed = { value: state.body }
        }
      }
    }
    return handleMcpRequest(app, options, req, preParsed, getToolIndex)
  }
}

/**
 * Create a standalone MCP Streamable HTTP JSON-RPC handler for manual
 * mounting on a route or raw fetch entry point. The handler accepts either a
 * `Request` or a Mushiki `Context` (using `ctx.req`).
 */
export function createMcpHandler(
  app: McpEndpointApp,
  options: McpEndpointOptions = {},
): McpRequestHandler {
  if (
    !app ||
    typeof app !== "object" ||
    typeof app.inspect !== "function" ||
    typeof app.request !== "function"
  ) {
    throw new TypeError("createMcpHandler requires an app with inspect() and request()")
  }
  return makeHandler(app, resolveOptions(options))
}

type AppInternals = {
  basePathPrefix?: unknown
  groupPrefix?: unknown
  trailingSlashMode?: unknown
}

function plannedRoutePath(app: App<any>, path: string): string {
  const internals = app as unknown as AppInternals
  const base = typeof internals.basePathPrefix === "string" ? internals.basePathPrefix : ""
  const group = typeof internals.groupPrefix === "string" ? internals.groupPrefix : ""
  const prefix = base + group
  if (prefix === "") return path
  return path === "/" ? prefix : prefix + path
}

function expandOptionalPaths(path: string): string[] {
  const segments = path.split("/")
  let optionalCount = 0
  for (const segment of segments) if (isOptionalSegment(segment)) optionalCount++
  if (optionalCount === 0) return [path]
  if (optionalCount > 4) return [path]
  const out: string[] = []
  const seen = new Set<string>()
  for (let mask = (1 << optionalCount) - 1; mask >= 0; mask--) {
    const parts: string[] = []
    let optionalIndex = 0
    for (const segment of segments) {
      if (isOptionalSegment(segment)) {
        if ((mask & (1 << optionalIndex)) !== 0) parts.push(segment.slice(0, -1))
        optionalIndex++
      } else {
        parts.push(segment)
      }
    }
    let candidate = parts.join("/")
    if (candidate === "") candidate = "/"
    if (!seen.has(candidate)) {
      seen.add(candidate)
      out.push(candidate)
    }
  }
  return out
}

function collisionPaths(path: string, mode: string): string[] {
  const expanded = expandOptionalPaths(path)
  if (mode !== "ignore" && mode !== "redirect") return expanded
  const out: string[] = []
  const seen = new Set<string>()
  const add = (value: string) => {
    if (seen.has(value)) return
    seen.add(value)
    out.push(value)
  }
  for (const candidate of expanded) {
    if (candidate !== "/" && !candidate.endsWith("/*")) {
      if (candidate.endsWith("/")) {
        add(candidate.replace(/\/+$/, "") || "/")
        add(candidate)
      } else {
        add(candidate)
        add(candidate + "/")
      }
    } else {
      add(candidate)
    }
  }
  return out
}

function collisionError(path: string, existing?: string): TypeError {
  return new TypeError(
    existing === undefined
      ? `mcpEndpoint path ${JSON.stringify(path)} collides with an existing route`
      : `mcpEndpoint path ${JSON.stringify(path)} collides with an existing route ${JSON.stringify(existing)}`,
  )
}

/**
 * Register an MCP Streamable HTTP JSON-RPC endpoint on an app. The endpoint is
 * excluded from generated tools (marked hidden and `mcp.enabled: false`) to
 * prevent recursion; route/global middleware (auth, validation, finalizers)
 * still applies to the endpoint itself.
 */
export function mcpEndpoint(
  options: McpEndpointOptions = {},
): (app: App<any>) => void {
  const resolved = resolveOptions(options)
  return (app) => {
    const existing = app.inspect()
    const internals = app as unknown as AppInternals
    const mode =
      internals.trailingSlashMode === "ignore" ||
      internals.trailingSlashMode === "redirect"
        ? internals.trailingSlashMode
        : "strict"
    const planned = [
      { configured: resolved.path, path: plannedRoutePath(app, resolved.path) },
    ]
    if (resolved.jsonPath !== undefined && resolved.jsonPath !== resolved.path) {
      planned.push({
        configured: resolved.jsonPath,
        path: plannedRoutePath(app, resolved.jsonPath),
      })
    }
    const reserved = new Set<string>()
    for (const target of planned) {
      const candidates = collisionPaths(target.path, mode)
      const candidateSet = new Set(candidates)
      for (const candidate of candidates) {
        if (reserved.has(candidate)) throw collisionError(target.configured)
      }
      for (const inspection of existing) {
        const existingPaths = collisionPaths(inspection.path, mode)
        for (const existingPath of existingPaths) {
          if (
            candidateSet.has(existingPath) ||
            candidates.some((candidate) =>
              matchRoutePattern(existingPath, candidate),
            ) ||
            existingPaths.some((candidate) =>
              matchRoutePattern(target.path, candidate),
            )
          ) {
            throw collisionError(target.configured, inspection.path)
          }
        }
      }
      for (const candidate of candidates) reserved.add(candidate)
    }
    const appResolved: ResolvedOptions = {
      ...resolved,
      excludedPaths: [
        ...new Set([
          resolved.path,
          ...(resolved.jsonPath === undefined ? [] : [resolved.jsonPath]),
          ...planned.map((target) => target.path),
        ]),
      ],
    }
    const handler = makeHandler(app, appResolved)
    const register = (configuredPath: string, plannedPath: string) => {
      const before = app.inspect().length
      app.all(configuredPath, handler)
      const after = app.inspect()
      const actualPath =
        after.length > before ? after[after.length - 1]!.path : plannedPath
      app.describe(actualPath, {
        hidden: true,
        mcp: { enabled: false },
      })
    }
    for (const target of planned) register(target.configured, target.path)
  }
}
