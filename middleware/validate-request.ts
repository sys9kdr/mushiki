import type { Context, Middleware, Next } from "../index.ts"
import type { BodyParserOptions, BodyVerify } from "./body.ts"
import { body } from "./body.ts"
import { combine } from "./combine.ts"
import { markSingleNext } from "./internal.ts"
import type {
  CanonicalResponseStatusKey,
  JsonSchema,
  ResponseValidationMetadata,
  ValidationMetadata,
} from "./route-meta.ts"
import {
  getResponseValidationMeta,
  getValidationMeta,
  setMiddlewareMeta,
} from "./route-meta.ts"
import {
  isResponseStatusKey,
  validateResponse,
  type ResponseValidationMap,
  type ResponseValidationSelector,
} from "./validate-response.ts"
import {
  isJsonSchema,
  isStandardSchema,
  validate,
  type OutputOf,
  type StandardIssue,
  type StandardSchemaV1,
  type ValidationSource,
} from "./validate.ts"

export type ValidateRequestSource = ValidationSource

export type ValidateRequestBodyOption = StandardSchemaV1

export type ValidateRequestResponseStatus = ResponseValidationSelector

export type ValidateRequestResponseMap = Partial<
  Record<Exclude<ValidateRequestResponseStatus, number>, StandardSchemaV1>
>

type NonDefaultStatusSelector<S extends string> = S extends string
  ? Lowercase<S> extends "default"
    ? never
    : S
  : never

type ForbiddenJsonSchemaKey = NonDefaultStatusSelector<
  Extract<ValidateRequestResponseStatus, string>
>

type ValidateRequestJsonSchemaObject = Record<string, unknown> & {
  [K in ForbiddenJsonSchemaKey]?: never
} & { [key: `${number}`]: never }

export type ValidateRequestResponse =
  | StandardSchemaV1
  | boolean
  | ValidateRequestJsonSchemaObject
  | ValidateRequestResponseMap

type AllValuesStandardSchema<R> = false extends {
  [K in keyof R]: R[K] extends StandardSchemaV1 | undefined ? true : false
}[keyof R]
  ? false
  : true

type HasNonDefaultSelectorKey<R> = true extends {
  [K in keyof R]: K extends string
    ? Lowercase<K> extends "default"
      ? false
      : true
    : true
}[keyof R]
  ? true
  : false

type AllKeysStatusSelectors<R> = [
  Exclude<keyof R, ValidateRequestResponseStatus>,
] extends [never]
  ? true
  : false

type CheckValidateRequestResponse<R> = R extends undefined
  ? R
  : R extends StandardSchemaV1
    ? R
    : R extends boolean
      ? R
      : R extends readonly unknown[]
        ? never
        : R extends object
          ? [keyof R] extends [never]
            ? R
            : AllKeysStatusSelectors<R> extends true
              ? HasNonDefaultSelectorKey<R> extends true
                ? AllValuesStandardSchema<R> extends true
                  ? R
                  : never
                : AllValuesStandardSchema<R> extends true
                  ? R
                  : R extends ValidateRequestJsonSchemaObject
                    ? R
                    : never
              : AllValuesStandardSchema<R> extends true
                ? never
                : R extends ValidateRequestJsonSchemaObject
                  ? R
                  : never
          : never

type ValidateRequestResponseCheck<O> = "response" extends keyof O
  ? { response?: CheckValidateRequestResponse<O["response"]> }
  : {}

export type ValidateRequestOptions = {
  params?: StandardSchemaV1
  query?: StandardSchemaV1
  headers?: StandardSchemaV1
  cookie?: StandardSchemaV1
  /** Body schema; parsed through the internal `body()` middleware. */
  body?: ValidateRequestBodyOption
  /**
   * Response documentation metadata: a single Standard Schema V1 / JSON Schema,
   * or a status map (`{ 200: schema, "4xx": schema, default: schema }`) of
   * Standard Schema V1 schemas. Attach JSON Schema to a schema with
   * `withJsonSchema()`.
   */
  response?: ValidateRequestResponse
  onError?: (issues: ReadonlyArray<StandardIssue>) => Response | Promise<Response>
  /** Body size limit forwarded to the internal `body()` parser. */
  limit?: number
  /** Retain exact wire bytes on `ctx.state.rawBody`. */
  raw?: boolean
  /** Body verification hook forwarded to `body()`. */
  verify?: BodyVerify<any>
}

type ValidateRequestStateMap = {
  params: "params"
  query: "query"
  headers: "headers"
  cookie: "cookies"
  body: "body"
}

type SourceSchemaOf<O, K extends keyof ValidateRequestStateMap> =
  K extends keyof O
    ? NonNullable<O[K]> extends StandardSchemaV1<any, any>
      ? NonNullable<O[K]>
      : never
    : never

type ValidateRequestSourcesState<O> = {
  [K in keyof ValidateRequestStateMap as [
    SourceSchemaOf<O, K>,
  ] extends [never]
    ? never
    : ValidateRequestStateMap[K]]?: OutputOf<SourceSchemaOf<O, K>>
}

type HasRawBody<O> = "body" extends keyof O
  ? "raw" extends keyof O
    ? [true] extends [O["raw"]]
      ? true
      : false
    : false
  : false

type WithRawBody<State, O> = HasRawBody<O> extends true
  ? {
      [K in keyof State | "rawBody"]?: K extends "rawBody"
        ? Uint8Array
        : K extends keyof State
          ? State[K]
          : never
    }
  : State

/** Typed middleware state contributed by `validateRequest()` (provided sources only). */
export type ValidateRequestState<
  O extends ValidateRequestOptions = ValidateRequestOptions,
> = WithRawBody<ValidateRequestSourcesState<O>, O>

type ResponseOptionOf<O> = "response" extends keyof O
  ? NonNullable<O["response"]>
  : never

type ResponseSchemaValue<V> = V extends StandardSchemaV1<any, any> ? V : never

type SuccessMapSchemas<R> = {
  [K in keyof R as CanonicalResponseStatusKey<K> extends infer C
    ? C extends "200" | "2XX" | "default"
      ? C
      : never
    : never]: ResponseSchemaValue<R[K]>
}

type SuccessMapSchema<R> = R extends object
  ? "200" extends keyof SuccessMapSchemas<R>
    ? SuccessMapSchemas<R>["200"]
    : "2XX" extends keyof SuccessMapSchemas<R>
      ? SuccessMapSchemas<R>["2XX"]
      : "default" extends keyof SuccessMapSchemas<R>
        ? SuccessMapSchemas<R>["default"]
        : never
  : never

type ResponseSchemaOfOption<R> = R extends StandardSchemaV1<any, any>
  ? R
  : [SuccessMapSchema<R>] extends [never]
    ? R extends JsonSchema
      ? R
      : never
    : SuccessMapSchema<R>

type ValidateRequestResponseSchema<O> = ResponseSchemaOfOption<
  ResponseOptionOf<O>
>

export type ValidateRequestMiddleware<
  O extends ValidateRequestOptions = ValidateRequestOptions,
> = [ValidateRequestResponseSchema<O>] extends [never]
  ? Middleware<ValidateRequestState<O>>
  : Middleware<ValidateRequestState<O>> & {
      readonly __mushikiResponseSchema?: ValidateRequestResponseSchema<O>
    }

const SOURCES = ["params", "query", "headers", "cookie"] as const
const JSON_SCHEMA_RESPONSE_SCHEMA: StandardSchemaV1 = {
  "~standard": {
    version: 1,
    vendor: "mushiki",
    validate: () => ({
      issues: [{ message: "Documentation-only JSON Schema response" }],
    }),
  },
}

function singleJsonSchemaResponse(
  jsonSchema: JsonSchema,
): ResponseValidationMetadata {
  return {
    responses: { "200": JSON_SCHEMA_RESPONSE_SCHEMA },
    jsonSchema: { "200": jsonSchema },
    parse: "auto",
    maxSize: 1024 * 1024,
  }
}

function isResponseMapShape(response: Record<string, unknown>): boolean {
  const rawEntries = Object.entries(response)
  if (!rawEntries.length) return false
  const entries = rawEntries.filter(([, value]) => value !== undefined)
  if (entries.length > 0 && entries.every(([, value]) => isStandardSchema(value))) {
    return true
  }
  return (
    rawEntries.every(([key]) => isResponseStatusKey(key)) &&
    rawEntries.some(([key]) => key.toLowerCase() !== "default")
  )
}

/**
 * Validate multiple request sources with Standard Schema V1 in one middleware.
 *
 * `body` is parsed through the existing `body()` middleware (request-scoped
 * cache, limits, decompression, `raw`, and `verify` behavior preserved); other
 * sources reuse `validate()` extraction. Validated outputs are written to
 * `state.body`, `state.query`, `state.params`, `state.headers`, and
 * `state.cookies` (only the provided sources are typed, as optional keys).
 * Metadata for every source is attached for `app.inspect()`,
 * `generateOpenApi()`, and `generateMcpTools()`; response metadata is
 * documentation-only.
 */
export function validateRequest<const O extends ValidateRequestOptions>(
  options: O & ValidateRequestResponseCheck<O>,
): ValidateRequestMiddleware<O> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("bad options")
  }

  const steps: Middleware<any>[] = []
  const validationList: ValidationMetadata[] = []
  const onError = options.onError
  if (onError !== undefined && typeof onError !== "function") {
    throw new TypeError("bad onError")
  }
  const { limit, raw, verify } = options
  if (
    limit !== undefined &&
    (typeof limit !== "number" || Number.isNaN(limit) || limit < 0)
  ) {
    throw new TypeError("bad limit")
  }
  if (raw !== undefined && typeof raw !== "boolean") {
    throw new TypeError("bad raw")
  }
  if (verify !== undefined && typeof verify !== "function") {
    throw new TypeError("bad verify")
  }

  for (const source of SOURCES) {
    const schema = options[source]
    if (schema === undefined) continue
    const middleware = validate(schema, {
      source,
      stateKey: source === "cookie" ? "cookies" : source,
      onError,
    })
    steps.push(middleware)
    validationList.push(getValidationMeta(middleware)!)
  }

  if (options.body !== undefined) {
    const bodyValidate = validate(options.body as StandardSchemaV1, {
      source: "body",
      stateKey: "body",
      onError,
    })
    validationList.push(getValidationMeta(bodyValidate)!)
    const parserOptions: BodyParserOptions = {
      limit,
      raw,
      verify,
    }
    steps.push(body(parserOptions), bodyValidate)
  }

  let responseValidation: ResponseValidationMetadata | undefined
  if (options.response !== undefined) {
    const response = options.response
    if (isStandardSchema(response)) {
      responseValidation = getResponseValidationMeta(validateResponse(response))!
    } else if (typeof response === "boolean") {
      responseValidation = singleJsonSchemaResponse(response)
    } else if (!isJsonSchema(response)) {
      throw new TypeError("bad response")
    } else if (isResponseMapShape(response as Record<string, unknown>)) {
      responseValidation = getResponseValidationMeta(
        validateResponse(response as unknown as ResponseValidationMap),
      )!
    } else {
      responseValidation = singleJsonSchemaResponse(response)
    }
  }

  const middleware: Middleware<any> =
    steps.length > 0
      ? (combine as (...fns: Middleware<any>[]) => Middleware<any>)(...steps)
      : markSingleNext((ctx, next) => next(ctx))
  setMiddlewareMeta(middleware, {
    kind: "validateRequest",
    validations: validationList,
    responseValidation,
  })
  return middleware as ValidateRequestMiddleware<O>
}
