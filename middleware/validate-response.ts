import type { Context, Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"
import { markResponseValidationMeta, type JsonSchema } from "./route-meta.ts"
import {
  getAttachedJsonSchema,
  isJsonSchema,
  isStandardSchema,
  projectIssues,
  type StandardIssue,
  type StandardResult,
  type StandardSchemaV1,
} from "./validate.ts"
import { isThenable } from "./thenable.ts"

type CaseVariants<S extends string> = S extends `${infer C}${infer Rest}`
  ? `${Lowercase<C> | Uppercase<C>}${CaseVariants<Rest>}`
  : ""

/**
 * Status class selector (`"2xx"`/`"2XX"`/`"2xX"`, case-insensitive) or any
 * casing of `"default"` (`"default"`/`"DEFAULT"`/...), matching runtime
 * normalization.
 */
export type ResponseStatusClass =
  | `${"1" | "2" | "3" | "4" | "5"}${"x" | "X"}${"x" | "X"}`
  | CaseVariants<"default">

type ResponseStatusDigit = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9

/** Exact HTTP response status codes (`100`-`599`) accepted at runtime. */
type ResponseStatusCode =
  `${"1" | "2" | "3" | "4" | "5"}${ResponseStatusDigit}${ResponseStatusDigit}` extends infer Status
    ? Status extends `${infer Code extends number}`
      ? Code
      : never
    : never

/** Exact status code (`201` or `"201"`), status class (`"2xx"`), or `"default"`. */
export type ResponseValidationSelector =
  | ResponseStatusCode
  | `${ResponseStatusCode}`
  | ResponseStatusClass

type ResponseValidationMapKey = Exclude<ResponseValidationSelector, number>

/**
 * Per-status response schemas. Lookup prefers an exact status code, then the
 * status class (`"2xx"`/`"2XX"`), then `"default"`. Keys accept numeric or
 * string exact statuses and case-insensitive status class/`"default"` forms;
 * explicit `undefined` values are ignored. A single schema passed directly to
 * `validateResponse()` validates `200` responses only.
 */
export type ResponseValidationMap = Partial<
  Record<ResponseValidationMapKey, StandardSchemaV1>
>

/**
 * Per-status JSON Schema documentation map for `validateResponse()`. Prefer
 * the explicit `jsonSchemaByStatus` option over `jsonSchema` so status maps
 * are unambiguous at the type level. Keys must normalize to statuses present
 * in the runtime response schema map; unknown status keys throw at construction.
 */
export type ResponseJsonSchemaMap = Partial<
  Record<ResponseValidationMapKey, JsonSchema>
>

/**
 * Documentation-only JSON Schema for `validateResponse()` responses: either a
 * single JSON Schema (applied to every runtime response status) or a status
 * selector map normalized case-insensitively alongside runtime schemas. The
 * legacy union relies on runtime key-shape detection for maps; use
 * `jsonSchemaByStatus` when passing a status map explicitly.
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
   * every runtime response status) or, for backward compatibility, a status
   * selector map detected by key shape and normalized case-insensitively
   * alongside the runtime schema map. Status map keys must normalize to
   * statuses present in the runtime schema map; unknown keys throw. Prefer
   * `jsonSchemaByStatus` for status maps so keys are checked at the type level.
   * Runtime validation remains Standard Schema V1 only.
   */
  jsonSchema?: ValidateResponseJsonSchema
  /**
   * Per-status JSON Schema documentation map keyed by exact status code,
   * status class, or `"default"` (normalized case-insensitively alongside the
   * runtime schema map). Unlike `jsonSchema`, this field is always treated as
   * a status map; pass a single JSON Schema through `jsonSchema`. Keys must
   * normalize to statuses present in the runtime schema map; unknown keys
   * throw. Explicit `undefined` values are ignored. Cannot be combined with
   * `jsonSchema`.
   */
  jsonSchemaByStatus?: ResponseJsonSchemaMap
}

const DEFAULT_MAX_SIZE = 1024 * 1024
const EMPTY_BYTES = new Uint8Array(0)
const UTF8 = new TextEncoder()
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true })
const EXACT_STATUS_KEY_RE = /^[1-5][0-9]{2}$/
const STATUS_KEY_RE = /^(?:[1-5]xx|default)$/
const JSON_SCHEMA_STATUS_KEY_RE = /^(?:[0-9]{3}|[0-9]xx|default)$/i
const CONTENT_LENGTH_RE = /^\d+$/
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
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("bad options")
  }
  const maxSize = options.maxSize ?? DEFAULT_MAX_SIZE
  if (typeof maxSize !== "number" || !(maxSize >= 0)) {
    throw new TypeError("bad maxSize")
  }
  const parse = options.parse ?? "auto"
  if (parse !== "auto" && parse !== "json" && parse !== "text") {
    throw new TypeError("bad parse mode")
  }
  const onError = options.onError
  if (onError !== undefined && typeof onError !== "function") {
    throw new TypeError("bad onError")
  }
  const byStatus = options.jsonSchemaByStatus
  if (byStatus !== undefined) {
    if (options.jsonSchema !== undefined) throw new TypeError("bad options")
    if (
      !byStatus ||
      typeof byStatus !== "object" ||
      Array.isArray(byStatus) ||
      !Object.keys(byStatus).length
    ) {
      throw new TypeError("bad jsonSchemaByStatus")
    }
  }

  const { lookup, responses } = normalizeSchemas(schemaOrMap)
  const jsonSchema = normalizeJsonSchemas(
    byStatus ?? options.jsonSchema,
    responses,
    byStatus !== undefined,
  )

  const middleware = markSingleNext(function validateResponseMiddleware(ctx, next) {
    try {
      const out = next(ctx)
      if (isThenable(out)) {
        return Promise.resolve(out).then((res) =>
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
  if (!schemaOrMap || typeof schemaOrMap !== "object" || Array.isArray(schemaOrMap)) {
    throw new TypeError("bad schema")
  }
  if ("~standard" in schemaOrMap) {
    if (!isStandardSchema(schemaOrMap)) {
      throw new TypeError("bad schema")
    }
    const schema = schemaOrMap
    const responses: Record<string, StandardSchemaV1> = { "200": schema }
    return {
      lookup: (status) => (status === 200 ? schema : undefined),
      responses,
    }
  }
  const entries = Object.entries(schemaOrMap).filter(
    ([, schema]) => schema !== undefined,
  )
  if (!entries.length) {
    throw new TypeError("empty status map")
  }
  const responses: Record<string, StandardSchemaV1> = {}
  const exact = new Map<number, StandardSchemaV1>()
  const classes: Array<StandardSchemaV1 | undefined> = new Array(6)
  let defaultSchema: StandardSchemaV1 | undefined
  for (const [rawKey, schema] of entries) {
    if (!isStandardSchema(schema)) {
      throw new TypeError("bad schema")
    }
    const key = normalizeResponseStatusKey(rawKey)
    if (Object.hasOwn(responses, key)) {
      throw new TypeError(`duplicate status key ${rawKey}`)
    }
    responses[key] = schema
    if (key === "default") defaultSchema = schema
    else if (key.endsWith("xx")) classes[Number(key[0])] = schema
    else exact.set(Number(key), schema)
  }
  const lookup: SchemaLookup = (status) =>
    exact.get(status) ??
    classes[Math.floor(status / 100)] ??
    defaultSchema
  return { lookup, responses }
}

/**
 * Whether a raw key is a valid response status selector: an exact `1xx`-`5xx`
 * status code, a status class (`"2xx"`/`"2XX"`), or `"default"`.
 */
export function isResponseStatusKey(rawKey: string): boolean {
  return EXACT_STATUS_KEY_RE.test(rawKey) || STATUS_KEY_RE.test(rawKey.toLowerCase())
}

function normalizeResponseStatusKey(rawKey: string): string {
  if (EXACT_STATUS_KEY_RE.test(rawKey)) return rawKey
  const key = rawKey.toLowerCase()
  if (STATUS_KEY_RE.test(key)) return key
  throw new TypeError(`bad status key ${rawKey}`)
}

function mapAllResponseStatuses(
  responses: Readonly<Record<string, StandardSchemaV1>>,
  schema: JsonSchema,
): Record<string, JsonSchema> {
  return Object.fromEntries(Object.keys(responses).map((key) => [key, schema]))
}

function normalizeJsonSchemas(
  option: ValidateResponseJsonSchema | undefined,
  responses: Readonly<Record<string, StandardSchemaV1>>,
  explicit = false,
): Readonly<Record<string, JsonSchema>> | undefined {
  const attached: Record<string, JsonSchema> = {}
  for (const [key, schema] of Object.entries(responses)) {
    const jsonSchema = getAttachedJsonSchema(schema)
    if (jsonSchema !== undefined) attached[key] = jsonSchema
  }
  if (option === undefined) {
    return Object.keys(attached).length ? attached : undefined
  }
  if (typeof option === "boolean") return mapAllResponseStatuses(responses, option)
  if (!isJsonSchema(option)) {
    throw new TypeError("bad jsonSchema")
  }
  const record = option as Record<string, unknown>
  const rawEntries = Object.entries(record)
  const entries = rawEntries.filter(([, value]) => value !== undefined)
  if (!entries.length) {
    if (explicit) throw new TypeError("bad jsonSchemaByStatus")
    if (rawEntries.length) throw new TypeError("bad jsonSchema")
    return mapAllResponseStatuses(responses, record as JsonSchema)
  }
  if (
    !explicit &&
    !(
      entries.every(([key]) => JSON_SCHEMA_STATUS_KEY_RE.test(key)) &&
      entries.some(([key]) => key.toLowerCase() !== "default")
    )
  ) {
    return mapAllResponseStatuses(responses, record as JsonSchema)
  }
  const jsonSchema: Record<string, JsonSchema> = { ...attached }
  const seen: Record<string, boolean> = {}
  for (const [rawKey, rawSchema] of entries) {
    const key = normalizeResponseStatusKey(rawKey)
    if (seen[key]) throw new TypeError(`duplicate jsonSchema key ${rawKey}`)
    seen[key] = true
    if (!isJsonSchema(rawSchema)) {
      throw new TypeError(`bad jsonSchema ${rawKey}`)
    }
    if (!Object.hasOwn(responses, key)) throw new TypeError(`unknown key ${rawKey}`)
    jsonSchema[key] = rawSchema
  }
  return jsonSchema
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
  if (
    ctx.req.method === "HEAD" ||
    status === 101 ||
    status === 204 ||
    status === 205 ||
    status === 304
  ) {
    return res
  }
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
  if (isThenable(collected)) {
    return Promise.resolve(
      collected as unknown as PromiseLike<Collected>,
    ).then((resolved) =>
      validateCollected(resolved, schema, ctx, res, status, mode, onError),
    )
  }
  return validateCollected(
    collected as Collected,
    schema,
    ctx,
    res,
    status,
    mode,
    onError,
  )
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
  if (isThenable(result)) {
    return Promise.resolve(
      result as unknown as PromiseLike<StandardResult<unknown>>,
    ).then((resolved) =>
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
    result as StandardResult<unknown>,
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
  if (!result || typeof result !== "object") {
    throw new TypeError("bad validate result")
  }
  const issues = (result as { issues?: unknown }).issues
  if (issues !== undefined) {
    if (!Array.isArray(issues)) {
      throw new TypeError("bad validate issues")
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
    return isThenable(response)
      ? Promise.resolve(response).then(assertOnErrorResponse)
      : assertOnErrorResponse(response)
  }
  return errorResponse(500, "Response validation failed", {
    code: "response_validation_failed",
    issues: projectIssues(issues),
  })
}

function assertOnErrorResponse(value: unknown): Response {
  if (!(value instanceof Response)) {
    throw new TypeError("bad onError response")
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
  if (chunks.length < 2) return chunks[0] ?? EMPTY_BYTES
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
  if (!encoding) return false
  const normalized = encoding.trim().toLowerCase()
  return !!normalized && normalized !== "identity"
}

function contentTypeEssence(value: string | null): string {
  if (!value) return ""
  const semi = value.indexOf(";")
  return (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase()
}

function resolveParseMode(
  parse: ValidateResponseParse,
  essence: string,
): "json" | "text" | undefined {
  if (parse !== "auto") return parse
  if (essence === "application/json" || essence.endsWith("+json")) return "json"
  if (essence === "" || essence.startsWith("text/")) return "text"
  return undefined
}

function parseContentLength(headers: Headers): number | undefined {
  const raw = headers.get("content-length")
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!CONTENT_LENGTH_RE.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : undefined
}
