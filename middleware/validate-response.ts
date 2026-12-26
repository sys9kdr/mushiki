import type { Context, Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"
import { markResponseValidationMeta, type JsonSchema } from "./route-meta.ts"
import {
  projectIssues,
  type StandardIssue,
  type StandardResult,
  type StandardSchemaV1,
} from "./validate.ts"

/** Status selector used by a {@link ResponseValidationMap}. */
export type ResponseStatusClass =
  | `${"1" | "2" | "3" | "4" | "5"}${"x" | "X"}${"x" | "X"}`
  | "default"

/** Exact status code (e.g. `201`), status class (`"2xx"`), or `"default"`. */
export type ResponseValidationSelector = number | ResponseStatusClass

/**
 * Per-status response schemas. Lookup prefers an exact status code, then the
 * status class (`"2xx"`/`"2XX"`), then `"default"`. A single schema passed
 * directly to `validateResponse()` validates `200` responses only.
 */
export type ResponseValidationMap = Partial<
  Record<ResponseValidationSelector, StandardSchemaV1>
>

/** Per-status JSON Schema documentation map for `validateResponse()`. */
export type ResponseJsonSchemaMap = Partial<
  Record<ResponseValidationSelector, JsonSchema>
>

/**
 * Documentation-only JSON Schema for `validateResponse()` responses: either a
 * single JSON Schema (applied to every runtime response status) or a status
 * selector map normalized case-insensitively alongside runtime schemas.
 */
export type ValidateResponseJsonSchema = JsonSchema | ResponseJsonSchemaMap

/** How the response body is decoded before validation. */
export type ValidateResponseParse = "auto" | "json" | "text"

/** Custom response for validation failures. Must return a `Response`. */
export type ValidateResponseError = (
  issues: ReadonlyArray<StandardIssue>,
  ctx: Context<any>,
  response: Response,
  status: number,
) => Response | Promise<Response>

export type ValidateResponseOptions = {
  /**
   * Maximum response body size in bytes that will be buffered for validation.
   * Larger responses fail validation with a `response_validation_failed` error
   * instead of being silently skipped. Default 1 MiB.
   */
  maxSize?: number
  /**
   * Body decoding mode. `"auto"` (default) parses JSON media types
   * (`application/json`, `application/*+json`) as JSON and `text/*` or
   * missing `Content-Type` as text; other media types pass through untouched.
   */
  parse?: ValidateResponseParse
  /** Override the default `500` validation failure response. */
  onError?: ValidateResponseError
  /**
   * Optional JSON Schema describing the validated response body(s), used by
   * OpenAPI/MCP metadata generation. Accepts a single JSON Schema (applied to
   * every runtime response status) or a status selector map normalized
   * case-insensitively alongside the runtime schema map. Runtime validation
   * remains Standard Schema V1 only.
   */
  jsonSchema?: ValidateResponseJsonSchema
}

const DEFAULT_MAX_SIZE = 1024 * 1024
const EMPTY_BYTES = new Uint8Array(0)
const UTF8 = new TextEncoder()
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true })
const STATUS_KEYS = new Set([
  "1xx",
  "2xx",
  "3xx",
  "4xx",
  "5xx",
  "default",
])
const STALE_BODY_HEADERS = [
  "etag",
  "content-digest",
  "repr-digest",
  "digest",
  "content-md5",
] as const

/**
 * Validate handler responses at runtime with Standard Schema V1.
 *
 * A single schema validates `200` responses; pass a status map to validate
 * other statuses (`{ 200: userSchema, 201: createdSchema, default: errorSchema }`,
 * with status classes such as `"4xx"` supported). The middleware buffers the
 * response body (never `Response.clone()` / `body.tee()`), validates the
 * parsed JSON or text value, and rebuilds the response with the schema's
 * transformed output. Failures return `500` with code
 * `response_validation_failed` and projected `issues` (or the custom
 * `onError` response). Streaming, compressed, range, SSE, `HEAD`, and
 * bodyless (`204`/`205`/`304`) responses pass through untouched.
 */
export function validateResponse<S extends StandardSchemaV1>(
  schema: S,
  options?: ValidateResponseOptions,
): Middleware
export function validateResponse(
  schemas: ResponseValidationMap,
  options?: ValidateResponseOptions,
): Middleware
export function validateResponse(
  schemaOrMap: StandardSchemaV1 | ResponseValidationMap,
  options: ValidateResponseOptions = {},
): Middleware {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("validateResponse options must be an object")
  }
  const maxSize = options.maxSize ?? DEFAULT_MAX_SIZE
  if (typeof maxSize !== "number" || Number.isNaN(maxSize) || maxSize < 0) {
    throw new TypeError("validateResponse maxSize must be a non-negative number")
  }
  const parse = options.parse ?? "auto"
  if (parse !== "auto" && parse !== "json" && parse !== "text") {
    throw new TypeError('validateResponse parse must be "auto", "json", or "text"')
  }
  const onError = options.onError
  if (onError !== undefined && typeof onError !== "function") {
    throw new TypeError("validateResponse onError must be a function")
  }

  const { lookup, responses } = normalizeSchemas(schemaOrMap)
  const jsonSchema = normalizeJsonSchemas(options.jsonSchema, responses)

  const middleware = markSingleNext(function validateResponseMiddleware(ctx, next) {
    try {
      const out = next(ctx)
      if (out instanceof Promise) {
        return out.then((res) =>
          validateResponseValue(ctx, res, lookup, parse, maxSize, onError),
        )
      }
      return validateResponseValue(ctx, out, lookup, parse, maxSize, onError)
    } catch (error) {
      return Promise.reject(error)
    }
  })
  markResponseValidationMeta(middleware, {
    responses,
    ...(jsonSchema !== undefined ? { jsonSchema } : {}),
    parse,
    maxSize,
  })
  return middleware
}

type SchemaLookup = (status: number) => StandardSchemaV1 | undefined

type NormalizedSchemas = {
  lookup: SchemaLookup
  responses: Readonly<Record<string, StandardSchemaV1>>
}

function normalizeSchemas(
  schemaOrMap: StandardSchemaV1 | ResponseValidationMap,
): NormalizedSchemas {
  if (schemaOrMap === null || typeof schemaOrMap !== "object" || Array.isArray(schemaOrMap)) {
    throw new TypeError(
      "validateResponse schema must be a Standard Schema V1 schema or a status map",
    )
  }
  if ("~standard" in schemaOrMap) {
    assertStandardSchema(schemaOrMap, "validateResponse schema")
    const schema = schemaOrMap
    const responses: Record<string, StandardSchemaV1> = { "200": schema }
    return {
      lookup: (status) => (status === 200 ? schema : undefined),
      responses,
    }
  }
  const entries = Object.entries(schemaOrMap)
  if (entries.length === 0) {
    throw new TypeError("validateResponse status map must not be empty")
  }
  const normalized = new Map<string, StandardSchemaV1>()
  for (const [rawKey, schema] of entries) {
    assertStandardSchema(schema, `validateResponse schema for ${JSON.stringify(rawKey)}`)
    const key = normalizeResponseStatusKey(rawKey, "validateResponse")
    if (normalized.has(key)) {
      throw new TypeError(`validateResponse has duplicate status key ${JSON.stringify(rawKey)}`)
    }
    normalized.set(key, schema)
  }
  const responses: Record<string, StandardSchemaV1> = {}
  for (const [key, schema] of normalized) responses[key] = schema
  return {
    lookup: (status) =>
      normalized.get(String(status)) ??
      normalized.get(`${Math.floor(status / 100)}xx`) ??
      normalized.get("default"),
    responses,
  }
}

function normalizeResponseStatusKey(rawKey: string, who: string): string {
  if (/^[1-5][0-9]{2}$/.test(rawKey)) return rawKey
  const key = rawKey.toLowerCase()
  if (STATUS_KEYS.has(key)) return key
  throw new TypeError(
    `${who} status key must be a 3-digit status code, status class, or "default" (got ${JSON.stringify(rawKey)})`,
  )
}

function isResponseStatusKey(rawKey: string): boolean {
  return /^[1-5][0-9]{2}$/.test(rawKey) || STATUS_KEYS.has(rawKey.toLowerCase())
}

function looksLikeJsonSchemaStatusMap(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value)
  if (keys.length === 0) return false
  for (const key of keys) {
    if (isResponseStatusKey(key)) continue
    if (/^[0-9]{3}$/.test(key) || /^[0-9]xx$/i.test(key)) continue
    return false
  }
  return true
}

function assertJsonSchema(
  value: unknown,
  who: string,
): asserts value is JsonSchema {
  if (typeof value === "boolean") return
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${who} must be a JSON Schema object or boolean`)
  }
}

function mapAllResponseStatuses(
  responses: Readonly<Record<string, StandardSchemaV1>>,
  schema: JsonSchema,
): Record<string, JsonSchema> {
  const mapped: Record<string, JsonSchema> = {}
  for (const key of Object.keys(responses)) mapped[key] = schema
  return mapped
}

function normalizeJsonSchemas(
  option: ValidateResponseJsonSchema | undefined,
  responses: Readonly<Record<string, StandardSchemaV1>>,
): Readonly<Record<string, JsonSchema>> | undefined {
  if (option === undefined) return undefined
  if (typeof option === "boolean") {
    return mapAllResponseStatuses(responses, option)
  }
  if (option === null || typeof option !== "object" || Array.isArray(option)) {
    throw new TypeError(
      "validateResponse jsonSchema must be a JSON Schema object/boolean or status map",
    )
  }
  const record = option as Record<string, unknown>
  if (!looksLikeJsonSchemaStatusMap(record)) {
    assertJsonSchema(record, "validateResponse jsonSchema")
    return mapAllResponseStatuses(responses, record as JsonSchema)
  }
  const normalized = new Map<string, JsonSchema>()
  for (const [rawKey, rawSchema] of Object.entries(record)) {
    const key = normalizeResponseStatusKey(rawKey, "validateResponse jsonSchema")
    if (normalized.has(key)) {
      throw new TypeError(
        `validateResponse jsonSchema has duplicate status key ${JSON.stringify(rawKey)}`,
      )
    }
    assertJsonSchema(
      rawSchema,
      `validateResponse jsonSchema for ${JSON.stringify(rawKey)}`,
    )
    if (!Object.hasOwn(responses, key)) {
      throw new TypeError(
        `validateResponse jsonSchema status key ${JSON.stringify(rawKey)} does not match a runtime response status`,
      )
    }
    normalized.set(key, rawSchema)
  }
  const jsonSchema: Record<string, JsonSchema> = {}
  for (const [key, schema] of normalized) jsonSchema[key] = schema
  return jsonSchema
}

function assertStandardSchema(
  value: unknown,
  who: string,
): asserts value is StandardSchemaV1 {
  const standard =
    value !== null && typeof value === "object"
      ? (value as { "~standard"?: unknown })["~standard"]
      : undefined
  if (
    standard === null ||
    typeof standard !== "object" ||
    (standard as { version?: unknown }).version !== 1 ||
    typeof (standard as { validate?: unknown }).validate !== "function"
  ) {
    throw new TypeError(`${who} must be a Standard Schema V1 schema`)
  }
}

type Collected =
  | { kind: "complete"; bytes: Uint8Array; hadBody: boolean }
  | { kind: "stream"; stream: ReadableStream<Uint8Array> }
  | { kind: "too-large" }

function validateResponseValue(
  ctx: Context<any>,
  res: Response,
  lookup: SchemaLookup,
  parse: ValidateResponseParse,
  maxSize: number,
  onError: ValidateResponseError | undefined,
): Response | Promise<Response> {
  if (!(res instanceof Response)) return res
  const status = res.status
  const schema = lookup(status)
  if (!schema) return res
  if (ctx.req.method === "HEAD") return res
  if (status === 101 || status === 204 || status === 205 || status === 304) return res
  const headers = res.headers
  if (hasUnsafeEncoding(headers)) return res
  if (status === 206 || headers.has("content-range")) return res
  const essence = contentTypeEssence(headers.get("content-type"))
  if (essence === "text/event-stream") return res
  const mode = resolveParseMode(parse, essence)
  if (mode === undefined) return res
  if (res.bodyUsed) return res

  const knownLength = parseContentLength(headers)
  if (knownLength !== undefined && knownLength > maxSize) {
    cancelBody(res)
    return validationFailure(
      ctx,
      res,
      status,
      [{ message: "Response body exceeds maxSize" }],
      onError,
    )
  }

  if (res.body === null) {
    return validateCollected(
      { kind: "complete", bytes: EMPTY_BYTES, hadBody: false },
      schema,
      ctx,
      res,
      status,
      mode,
      onError,
    )
  }
  const collected = collectBody(res.body, maxSize)
  if (collected instanceof Promise) {
    return collected.then((resolved) =>
      validateCollected(resolved, schema, ctx, res, status, mode, onError),
    )
  }
  return validateCollected(collected, schema, ctx, res, status, mode, onError)
}

function validateCollected(
  collected: Collected,
  schema: StandardSchemaV1,
  ctx: Context<any>,
  res: Response,
  status: number,
  mode: "json" | "text",
  onError: ValidateResponseError | undefined,
): Response | Promise<Response> {
  if (collected.kind === "stream") {
    return new Response(collected.stream, {
      status,
      statusText: res.statusText,
      headers: new Headers(res.headers),
    })
  }
  if (collected.kind === "too-large") {
    return validationFailure(
      ctx,
      res,
      status,
      [{ message: "Response body exceeds maxSize" }],
      onError,
    )
  }

  let input: unknown
  if (mode === "json") {
    if (collected.bytes.byteLength === 0) {
      input = undefined
    } else {
      let text: string
      try {
        text = UTF8_FATAL.decode(collected.bytes)
      } catch {
        return validationFailure(
          ctx,
          res,
          status,
          [{ message: "Response body is not valid UTF-8" }],
          onError,
        )
      }
      try {
        input = JSON.parse(text)
      } catch {
        return validationFailure(
          ctx,
          res,
          status,
          [{ message: "Response body is not valid JSON" }],
          onError,
        )
      }
    }
  } else {
    try {
      input = UTF8_FATAL.decode(collected.bytes)
    } catch {
      return validationFailure(
        ctx,
        res,
        status,
        [{ message: "Response body is not valid UTF-8" }],
        onError,
      )
    }
  }

  let result: StandardResult<unknown> | Promise<StandardResult<unknown>>
  try {
    result = schema["~standard"].validate(input)
  } catch (error) {
    throw error
  }
  if (result instanceof Promise) {
    return result.then((resolved) =>
      finishResponse(
        resolved,
        ctx,
        res,
        status,
        mode,
        collected.bytes,
        collected.hadBody,
        onError,
      ),
    )
  }
  return finishResponse(
    result,
    ctx,
    res,
    status,
    mode,
    collected.bytes,
    collected.hadBody,
    onError,
  )
}

function finishResponse(
  result: StandardResult<unknown>,
  ctx: Context<any>,
  res: Response,
  status: number,
  mode: "json" | "text",
  originalBytes: Uint8Array,
  hadBody: boolean,
  onError: ValidateResponseError | undefined,
): Response | Promise<Response> {
  if (result === null || typeof result !== "object") {
    throw new TypeError("schema validate must return a Standard Schema result object")
  }
  const issues = (result as { issues?: unknown }).issues
  if (issues !== undefined) {
    if (!Array.isArray(issues)) {
      throw new TypeError("schema validate issues must be an array")
    }
    return validationFailure(
      ctx,
      res,
      status,
      issues as ReadonlyArray<StandardIssue>,
      onError,
    )
  }

  const output = (result as { value: unknown }).value
  let outBytes: Uint8Array
  let outHadBody: boolean
  if (mode === "json") {
    let encoded: string | undefined
    try {
      encoded = JSON.stringify(output)
    } catch {
      return validationFailure(
        ctx,
        res,
        status,
        [{ message: "Failed to serialize response body" }],
        onError,
      )
    }
    if (encoded === undefined) {
      outBytes = EMPTY_BYTES
      outHadBody = false
    } else {
      outBytes = UTF8.encode(encoded)
      outHadBody = true
    }
  } else {
    const text =
      typeof output === "string"
        ? output
        : output === undefined
          ? ""
          : String(output)
    outBytes = UTF8.encode(text)
    outHadBody = hadBody || text.length > 0
  }

  const headers = new Headers(res.headers)
  const changed = !hadBody || !bytesEqual(originalBytes, outBytes)
  if (headers.has("content-length")) {
    headers.set("content-length", String(outBytes.byteLength))
  }
  if (changed) {
    for (const name of STALE_BODY_HEADERS) headers.delete(name)
  }
  return new Response(outHadBody ? outBytes : null, {
    status,
    statusText: res.statusText,
    headers,
  })
}

function validationFailure(
  ctx: Context<any>,
  res: Response,
  status: number,
  issues: ReadonlyArray<StandardIssue>,
  onError: ValidateResponseError | undefined,
): Response | Promise<Response> {
  if (onError) {
    const response = onError(issues, ctx, res, status)
    if (response instanceof Promise) {
      return response.then(assertOnErrorResponse)
    }
    return assertOnErrorResponse(response)
  }
  return errorResponse(500, "Response validation failed", {
    code: "response_validation_failed",
    issues: projectIssues(issues),
  })
}

function assertOnErrorResponse(value: unknown): Response {
  if (!(value instanceof Response)) {
    throw new TypeError("validateResponse onError must return a Response")
  }
  return value
}

type BodyRead = { done: boolean; value?: Uint8Array }

type BodyReader = {
  read(): Promise<BodyRead>
  releaseLock(): void
  cancel(reason?: unknown): Promise<void>
}

type CollectState = { chunks: Uint8Array[]; total: number }

function collectBody(
  body: ReadableStream<Uint8Array>,
  maxSize: number,
): Collected | Promise<Collected> {
  const reader = body.getReader() as unknown as BodyReader
  const state: CollectState = { chunks: [], total: 0 }
  while (true) {
    let promise: Promise<BodyRead>
    try {
      promise = reader.read()
    } catch (error) {
      releaseReader(reader)
      throw error
    }
    let peeked: BodyRead | Promise<BodyRead>
    try {
      peeked = Bun.peek(promise) as BodyRead | Promise<BodyRead>
    } catch (error) {
      releaseReader(reader)
      throw error
    }
    if (peeked instanceof Promise) {
      if (state.chunks.length === 0) {
        // A streaming body (SSE, long-lived stream, slow producer) is passed
        // through unvalidated instead of buffering or hanging the response.
        return { kind: "stream", stream: resumeStream(state.chunks, reader, promise) }
      }
      // In-memory bodies can deliver a chunk synchronously and close on a
      // later microtask. Give the next read a couple of microtasks to settle
      // before deciding it is a live stream; never wait on real I/O.
      return settleBufferedRead(state, reader, promise, maxSize)
    }
    const outcome = handleBodyRead(peeked, state, maxSize, reader)
    if (outcome === undefined) continue
    return outcome
  }
}

async function settleBufferedRead(
  state: CollectState,
  reader: BodyReader,
  pending: Promise<BodyRead>,
  maxSize: number,
): Promise<Collected> {
  await Promise.resolve()
  await Promise.resolve()
  let peeked = Bun.peek(pending) as BodyRead | Promise<BodyRead>
  if (peeked instanceof Promise) {
    return { kind: "stream", stream: resumeStream(state.chunks, reader, pending) }
  }
  let outcome = handleBodyRead(peeked, state, maxSize, reader)
  while (outcome === undefined) {
    let promise: Promise<BodyRead>
    try {
      promise = reader.read()
    } catch (error) {
      releaseReader(reader)
      throw error
    }
    let next: BodyRead | Promise<BodyRead>
    try {
      next = Bun.peek(promise) as BodyRead | Promise<BodyRead>
    } catch (error) {
      releaseReader(reader)
      throw error
    }
    if (next instanceof Promise) {
      await Promise.resolve()
      await Promise.resolve()
      peeked = Bun.peek(promise) as BodyRead | Promise<BodyRead>
      if (peeked instanceof Promise) {
        return { kind: "stream", stream: resumeStream(state.chunks, reader, promise) }
      }
      next = peeked
    }
    outcome = handleBodyRead(next, state, maxSize, reader)
  }
  return outcome
}

function handleBodyRead(
  peeked: BodyRead,
  state: CollectState,
  maxSize: number,
  reader: BodyReader,
): Collected | undefined {
  if (peeked.done) {
    releaseReader(reader)
    return { kind: "complete", bytes: concatChunks(state.chunks, state.total), hadBody: true }
  }
  const chunk = peeked.value
  if (chunk !== undefined) {
    state.chunks.push(chunk)
    state.total += chunk.byteLength
    if (state.total > maxSize) {
      try {
        reader.cancel("response body exceeds maxSize").catch(() => {})
      } catch {
        // Already cancelled/errored.
      }
      releaseReader(reader)
      return { kind: "too-large" }
    }
  }
  return undefined
}

function resumeStream(
  prefix: Uint8Array[],
  reader: BodyReader,
  first: Promise<BodyRead>,
): ReadableStream<Uint8Array> {
  let index = 0
  let pending: Promise<BodyRead> | undefined = first
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < prefix.length) {
        controller.enqueue(prefix[index++]!)
        return
      }
      try {
        let result: BodyRead
        if (pending !== undefined) {
          result = await pending
          pending = undefined
        } else {
          result = await reader.read()
        }
        if (result.done) {
          releaseReader(reader)
          controller.close()
          return
        }
        if (result.value !== undefined) controller.enqueue(result.value)
      } catch (error) {
        releaseReader(reader)
        controller.error(error)
      }
    },
    cancel(reason) {
      try {
        return reader.cancel(reason).finally(() => releaseReader(reader))
      } catch {
        releaseReader(reader)
        return undefined
      }
    },
  })
}

function releaseReader(reader: BodyReader): void {
  try {
    reader.releaseLock()
  } catch {
    // Already released or errored.
  }
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0) return EMPTY_BYTES
  if (chunks.length === 1) return chunks[0]!
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function cancelBody(res: Response): void {
  if (!res.body || res.bodyUsed) return
  try {
    res.body.cancel().catch(() => {})
  } catch {
    // Ignore cancellation failures.
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function hasUnsafeEncoding(headers: Headers): boolean {
  const encoding = headers.get("content-encoding")
  if (encoding === null) return false
  const normalized = encoding.trim().toLowerCase()
  return normalized !== "" && normalized !== "identity"
}

function contentTypeEssence(value: string | null): string {
  if (value === null) return ""
  const semi = value.indexOf(";")
  return (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase()
}

function resolveParseMode(
  parse: ValidateResponseParse,
  essence: string,
): "json" | "text" | undefined {
  if (parse === "json" || parse === "text") return parse
  if (essence === "application/json" || essence.endsWith("+json")) return "json"
  if (essence === "" || essence.startsWith("text/")) return "text"
  return undefined
}

function parseContentLength(headers: Headers): number | undefined {
  const raw = headers.get("content-length")
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : undefined
}
