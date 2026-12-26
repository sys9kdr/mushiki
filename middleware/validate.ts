import type { Context, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"
import { parseCookies } from "./cookie.ts"
import { markValidationMeta, type JsonSchema } from "./route-meta.ts"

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

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  const standard = (value as StandardSchemaV1 | null | undefined)?.["~standard"]
  return standard?.version === 1 && typeof standard.validate === "function"
}

export function isJsonSchema(value: unknown): value is JsonSchema {
  return (
    typeof value === "boolean" ||
    (value !== null && typeof value === "object" && !Array.isArray(value))
  )
}

export function getAttachedJsonSchema(value: unknown): JsonSchema | undefined {
  return (value as Record<PropertyKey, JsonSchema> | null | undefined)?.[JSON_SCHEMA_META]
}

export type ValidationSource = "body" | "query" | "params" | "headers" | "cookie"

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
  Source extends "params"
    ? "params"
    : Source extends "headers"
      ? "headers"
      : Source extends "cookie"
        ? "cookies"
        : "body"

type OptionDefaultStateKey<O extends ValidateOptions> = "source" extends keyof O
  ? DefaultStateKey<Extract<NonNullable<O["source"]>, ValidationSource>>
  : "body"

type OptionStateKey<O extends ValidateOptions> = "stateKey" extends keyof O
  ? [Extract<NonNullable<O["stateKey"]>, string>] extends [never]
    ? OptionDefaultStateKey<O>
    : Extract<NonNullable<O["stateKey"]>, string>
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
  const copy = { ...schema }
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
  if (options === null || typeof options !== "object") {
    throw new TypeError("bad options")
  }
  const { source = "body", onError } = options
  const stateKey =
    options.stateKey === undefined ? defaultStateKey(source) : options.stateKey

  if (!isStandardSchema(schema)) throw new TypeError("bad validate schema")
  const standard = schema["~standard"]
  if (!["body", "query", "params", "headers", "cookie"].includes(source)) {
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
    ["__proto__", "constructor", "prototype"].includes(stateKey)
  ) {
    throw new TypeError("bad stateKey")
  }

  const middleware = markSingleNext(function validateMiddleware(ctx, next) {
    try {
      const value = extractSource(source, ctx)
      const result = standard.validate(value)
      if (result instanceof Promise) {
        return result.then((resolved) =>
          finish(resolved, ctx, next, stateKey, onError),
        )
      }
      return finish(result, ctx, next, stateKey, onError)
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
  return source === "params"
    ? "params"
    : source === "headers"
      ? "headers"
      : source === "cookie"
        ? "cookies"
        : "body"
}

function extractSource(source: ValidationSource, ctx: Context<any>): unknown {
  return source === "body"
    ? ctx.state.body
    : source === "query"
      ? extractQuery(ctx)
      : source === "params"
        ? { ...ctx.params }
        : source === "headers"
          ? extractHeaders(ctx)
          : parseCookies(ctx.req.headers.get("cookie"))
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
  const issues = (result as { issues?: unknown }).issues
  if (issues !== undefined) {
    if (!Array.isArray(issues)) {
      throw new TypeError("bad validate issues")
    }
    if (onError) {
      const response = onError(issues)
      if (response instanceof Promise) {
        return response.then((resolved) => {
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

  ;(ctx.state as Record<string, unknown>)[stateKey] = (result as { value: unknown }).value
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

function extractQuery(ctx: { req: Request }): Record<string, string | string[]> {
  const url = ctx.req.url
  const q = url.indexOf("?")
  if (q === -1) return {}
  let end = url.indexOf("#", q)
  if (end === -1) end = url.length
  const query: Record<string, string | string[]> = {}
  for (const [key, value] of new URLSearchParams(url.slice(q + 1, end))) {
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
  return query
}
