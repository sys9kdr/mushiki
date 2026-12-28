import type { Context, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"
import { parseCookies } from "./cookie.ts"
import { markValidationMeta, type JsonSchema } from "./route-meta.ts"
import { isJsonSchema } from "./json-schema.ts"
import { isThenable } from "./thenable.ts"

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>
    readonly types?: { readonly input: Input; readonly output: Output }
  }
}

// Standard Schema V1: success may carry `issues: undefined`; failure
// carries a readonly issues array whose path segments may be { key }.
export type StandardResult<Output> =
  | { value: Output; issues?: undefined }
  | { issues: ReadonlyArray<StandardIssue> }

export type StandardIssue = {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
}

/**
 * Extracts the output type of a Standard Schema V1 schema. Prefers the
 * schema's declared `~standard.types.output` and falls back to inferring it
 * from the `validate` return type when `types` is absent.
 */
export type OutputOf<S> = S extends {
  readonly "~standard": { readonly types?: infer Types }
}
  ? NonNullable<Types> extends { readonly output: infer Output }
    ? Output
    : S extends StandardSchemaV1<any, infer Output>
      ? Output
      : never
  : S extends StandardSchemaV1<any, infer Output>
    ? Output
    : never

const JSON_SCHEMA_META = Symbol.for("mushiki.jsonSchema")

/**
 * Standard Schema V1 runtime guard: requires `~standard.version === 1` and a
 * `validate` function. OpenAPI/MCP metadata classification reuses this exact
 * predicate so schema detection cannot drift from `validate()`.
 */
export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  const standard = (value as StandardSchemaV1 | null | undefined)?.["~standard"]
  return standard?.version === 1 && typeof standard.validate === "function"
}

export { isJsonSchema }

export function getAttachedJsonSchema(value: unknown): JsonSchema | undefined {
  return (value as Record<PropertyKey, JsonSchema> | null | undefined)?.[JSON_SCHEMA_META]
}

export type ValidationSource = "body" | "query" | "params" | "headers" | "cookie"

const SOURCE_STATE_KEYS = {
  body: "body",
  query: "body",
  params: "params",
  headers: "headers",
  cookie: "cookies",
} as const satisfies Record<ValidationSource, string>

const VALIDATION_SOURCES: ReadonlySet<ValidationSource> = new Set<ValidationSource>([
  "body",
  "query",
  "params",
  "headers",
  "cookie",
])

const DANGEROUS_STATE_KEYS = new Set(["__proto__", "constructor", "prototype"])

export type ValidationState<S, K extends PropertyKey = "body"> = {
  [P in K]?: OutputOf<S>
}

export type ValidateOptions = {
  source?: ValidationSource
  onError?: (issues: ReadonlyArray<StandardIssue>) => Response | Promise<Response>
  /**
   * State key the validated value is written to. Defaults depend on `source`:
   * `body` and `query` use `"body"` (legacy compatibility), `params` uses
   * `"params"`, `headers` uses `"headers"`, and `cookie` uses `"cookies"`.
   * Use distinct keys to validate multiple sources on the same route without
   * one overwriting another.
   */
  stateKey?: string
  /**
   * Optional JSON Schema describing the validated source value. Standard
   * Schema V1 has no JSON Schema projection, so OpenAPI/MCP generation uses
   * this when provided and falls back to a generic schema otherwise.
   */
  jsonSchema?: JsonSchema
  /**
   * Optional schema describing the successful handler response, used by
   * OpenAPI/MCP metadata generation. Accepts a Standard Schema V1 schema or a
   * JSON Schema value.
   */
  responseSchema?: StandardSchemaV1 | JsonSchema
}

type DefaultStateKey<Source extends ValidationSource> =
  (typeof SOURCE_STATE_KEYS)[Source]

type OptionDefaultStateKey<O extends ValidateOptions> = "source" extends keyof O
  ? [Extract<O["source"], ValidationSource>] extends [never]
    ? "body"
    : DefaultStateKey<Extract<O["source"], ValidationSource>> |
        (undefined extends O["source"] ? "body" : never)
  : "body"

type OptionStateKey<O extends ValidateOptions> = "stateKey" extends keyof O
  ? [Extract<O["stateKey"], string>] extends [never]
    ? OptionDefaultStateKey<O>
    : Extract<O["stateKey"], string> |
        (undefined extends O["stateKey"] ? OptionDefaultStateKey<O> : never)
  : OptionDefaultStateKey<O>

/**
 * Attach documentation-only JSON Schema metadata to a Standard Schema V1
 * schema. The returned schema preserves `InputOf`/`OutputOf` inference and its
 * `~standard` validate/version/vendor/types descriptor. `validate()`,
 * `validateResponse()`, `generateOpenApi()`, `generateMcpTools()`, and client
 * response inference read the metadata; explicit `jsonSchema` options override
 * it. JSON Schema is never executed at runtime.
 */
export function withJsonSchema<S extends StandardSchemaV1>(
  schema: S,
  jsonSchema: JsonSchema,
): S {
  if (!isStandardSchema(schema)) throw new TypeError("bad withJsonSchema schema")
  if (!isJsonSchema(jsonSchema)) throw new TypeError("bad withJsonSchema jsonSchema")
  const descriptors = Object.getOwnPropertyDescriptors(schema) as Record<
    PropertyKey,
    PropertyDescriptor
  >
  delete descriptors[JSON_SCHEMA_META]
  const copy = Object.create(Object.getPrototypeOf(schema), descriptors)
  Object.defineProperty(copy, JSON_SCHEMA_META, { value: jsonSchema })
  return copy
}

export function validate<S extends StandardSchemaV1>(
  schema: S,
  options?: { source?: "body" | "query"; stateKey?: undefined },
): Middleware<ValidationState<S>>
export function validate<S extends StandardSchemaV1, const O extends ValidateOptions>(
  schema: S,
  options: O,
): O extends { responseSchema: infer R }
  ? Middleware<ValidationState<S, OptionStateKey<O>>> & {
      readonly __mushikiResponseSchema?: R
    }
  : Middleware<ValidationState<S, OptionStateKey<O>>>
export function validate(
  schema: StandardSchemaV1,
  options: ValidateOptions = {},
): Middleware<any> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("bad options")
  }
  const { source = "body", onError } = options
  const stateKey =
    options.stateKey === undefined ? defaultStateKey(source) : options.stateKey

  if (!isStandardSchema(schema)) throw new TypeError("bad validate schema")
  const standard = schema["~standard"]
  if (!VALIDATION_SOURCES.has(source)) {
    throw new TypeError("bad source")
  }
  if (onError !== undefined && typeof onError !== "function") {
    throw new TypeError("bad onError")
  }
  if (options.jsonSchema !== undefined && !isJsonSchema(options.jsonSchema)) {
    throw new TypeError("bad validate jsonSchema")
  }
  if (
    options.responseSchema !== undefined &&
    !isJsonSchema(options.responseSchema)
  ) {
    throw new TypeError("bad responseSchema")
  }
  if (
    typeof stateKey !== "string" ||
    stateKey.length === 0 ||
    DANGEROUS_STATE_KEYS.has(stateKey)
  ) {
    throw new TypeError("bad stateKey")
  }

  const extract = SOURCE_EXTRACTORS[source]
  const middleware = markSingleNext(function validateMiddleware(ctx, next) {
    try {
      const value = extract(ctx)
      const result = standard.validate(value)
      if (isThenable(result)) {
        return Promise.resolve(
          result as PromiseLike<StandardResult<unknown>>,
        ).then((resolved) => finish(resolved, ctx, next, stateKey, onError))
      }
      return finish(result as StandardResult<unknown>, ctx, next, stateKey, onError)
    } catch (error) {
      return Promise.reject(error)
    }
  })
  const jsonSchema =
    options.jsonSchema !== undefined
      ? options.jsonSchema
      : getAttachedJsonSchema(schema)
  const responseJsonSchema =
    options.responseSchema !== undefined
      ? getAttachedJsonSchema(options.responseSchema)
      : undefined
  const responseSchema =
    responseJsonSchema !== undefined
      ? responseJsonSchema
      : options.responseSchema
  markValidationMeta(middleware, {
    source,
    stateKey,
    schema,
    ...(jsonSchema !== undefined ? { jsonSchema } : {}),
    ...(responseSchema !== undefined ? { responseSchema } : {}),
  })
  return middleware
}

function defaultStateKey(source: ValidationSource): string {
  return Object.hasOwn(SOURCE_STATE_KEYS, source)
    ? SOURCE_STATE_KEYS[source]
    : "body"
}

type SourceExtractor = (ctx: Context<any>) => unknown

const SOURCE_EXTRACTORS: Record<ValidationSource, SourceExtractor> = {
  body: (ctx) => ctx.state.body,
  query: (ctx) => extractQuery(ctx),
  params: (ctx) => ({ ...ctx.params }),
  headers: (ctx) => extractHeaders(ctx),
  cookie: (ctx) => parseCookies(ctx.req.headers.get("cookie")),
}

function finish<State>(
  result: StandardResult<unknown>,
  ctx: Context<State>,
  next: Next<State>,
  stateKey: string,
  onError: ValidateOptions["onError"],
): Response | Promise<Response> {
  if (result === null || typeof result !== "object") {
    throw new TypeError("bad validate result")
  }
  const issues = "issues" in result ? result.issues : undefined
  if (issues !== undefined) {
    if (!Array.isArray(issues)) {
      throw new TypeError("bad validate issues")
    }
    if (onError) {
      const response = onError(issues)
      if (isThenable(response)) {
        return Promise.resolve(response).then((resolved) => {
          if (!(resolved instanceof Response)) {
            throw new TypeError("bad onError response")
          }
          return resolved
        })
      }
      if (!(response instanceof Response)) {
        throw new TypeError("bad onError response")
      }
      return response
    }
    return errorResponse(400, "Validation failed", {
      code: "validation_failed",
      issues: projectIssues(issues),
    })
  }

  ;(ctx.state as Record<string, unknown>)[stateKey] =
    "value" in result ? result.value : undefined
  return next(ctx)
}

const MAX_VALIDATION_ISSUES = 50
const MAX_ISSUE_PATH_SEGMENTS = 32

// Default error envelopes expose a bounded, safe projection of schema issues:
// only `message` and `path` survive, and at most the first 50 issues are
// included. Extra schema-specific fields (which may contain the raw input or
// other sensitive values) are dropped. Custom `onError` handlers still receive
// the original issues array.
export function projectIssues(issues: ReadonlyArray<unknown>): StandardIssue[] {
  const count = issues.length < MAX_VALIDATION_ISSUES ? issues.length : MAX_VALIDATION_ISSUES
  const projected = new Array<StandardIssue>(count)
  for (let i = 0; i < count; i++) {
    projected[i] = projectIssue(issues[i])
  }
  return projected
}

function projectIssue(issue: unknown): StandardIssue {
  if (issue === null || typeof issue !== "object") {
    return { message: "Invalid input" }
  }
  const source = issue as { message?: unknown; path?: unknown }
  const message = typeof source.message === "string" ? source.message : "Invalid input"
  if (!Array.isArray(source.path)) return { message }

  const length =
    source.path.length < MAX_ISSUE_PATH_SEGMENTS
      ? source.path.length
      : MAX_ISSUE_PATH_SEGMENTS
  const path: Array<PropertyKey | { readonly key: PropertyKey }> = []
  for (let i = 0; i < length; i++) {
    const segment = source.path[i]
    if (
      typeof segment === "string" ||
      typeof segment === "number" ||
      typeof segment === "symbol"
    ) {
      path.push(segment)
    } else if (segment !== null && typeof segment === "object") {
      const key = (segment as { key?: unknown }).key
      if (
        typeof key === "string" ||
        typeof key === "number" ||
        typeof key === "symbol"
      ) {
        path.push({ key })
      }
    }
  }
  return { message, path }
}

function extractHeaders(ctx: { req: Request }): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [key, value] of ctx.req.headers) {
    const existing = Object.hasOwn(headers, key) ? headers[key] : undefined
    const combined = existing === undefined ? value : `${existing}, ${value}`
    if (key === "__proto__") {
      Object.defineProperty(headers, key, {
        value: combined,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    } else {
      headers[key] = combined
    }
  }
  return headers
}

function setQueryValue(
  query: Record<string, string | string[]>,
  key: string,
  value: string,
): void {
  const existing = Object.hasOwn(query, key) ? query[key] : undefined
  if (existing === undefined) {
    if (key === "__proto__") {
      // defineProperty so "__proto__" becomes an own data property
      // instead of invoking the prototype setter.
      Object.defineProperty(query, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    } else {
      query[key] = value
    }
  } else if (Array.isArray(existing)) {
    existing.push(value)
  } else {
    // Repeated keys keep every value (string[]) instead of silently
    // dropping all but the last, which validated a different value
    // than searchParams.get() (first value) would show downstream.
    query[key] = [existing, value]
  }
}

function needsSlowQuery(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code === 37 || code === 43 || code < 0x20 || code > 0x7e) return true
  }
  return false
}

function extractQuery(ctx: { req: Request }): Record<string, string | string[]> {
  const url = ctx.req.url
  const q = url.indexOf("?")
  if (q === -1) return {}
  let end = url.indexOf("#", q)
  if (end === -1) end = url.length
  const raw = url.slice(q + 1, end)
  const query: Record<string, string | string[]> = {}
  if (needsSlowQuery(raw)) {
    for (const [key, value] of new URLSearchParams(raw)) {
      setQueryValue(query, key, value)
    }
    return query
  }
  if (raw.length === 0) return query
  let start = 0
  while (start <= raw.length) {
    let amp = raw.indexOf("&", start)
    if (amp === -1) amp = raw.length
    if (amp > start) {
      const eq = raw.indexOf("=", start)
      let key: string
      let value: string
      if (eq === -1 || eq >= amp) {
        key = raw.slice(start, amp)
        value = ""
      } else {
        key = raw.slice(start, eq)
        value = raw.slice(eq + 1, amp)
      }
      setQueryValue(query, key, value)
    }
    if (amp === raw.length) break
    start = amp + 1
  }
  return query
}
