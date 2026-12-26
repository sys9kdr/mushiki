import type { Context, Middleware, Next } from "../index.ts"
import type { BodyParserOptions, BodyVerify } from "./body.ts"
import { body } from "./body.ts"
import { combine } from "./combine.ts"
import { markSingleNext } from "./internal.ts"
import type {
  JsonSchema,
  ResponseValidationMetadata,
  ValidationMetadata,
} from "./route-meta.ts"
import {
  getResponseValidationMeta,
  getValidationMeta,
  setMiddlewareMeta,
} from "./route-meta.ts"
import { validateResponse, type ResponseStatusClass } from "./validate-response.ts"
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

export type ValidateRequestResponseStatus = number | ResponseStatusClass

export type ValidateRequestResponseMap = Partial<
  Record<ValidateRequestResponseStatus, StandardSchemaV1>
>

export type ValidateRequestResponse =
  | StandardSchemaV1
  | JsonSchema
  | ValidateRequestResponseMap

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

type BodySchemaOf<S> = S extends StandardSchemaV1<any, any>
  ? S
  : S extends { readonly schema: infer Inner }
    ? Inner extends StandardSchemaV1<any, any>
      ? Inner
      : never
    : never

type SourceSchemaOf<O, K extends keyof ValidateRequestStateMap> =
  K extends keyof O
    ? K extends "body"
      ? BodySchemaOf<NonNullable<O[K]>>
      : NonNullable<O[K]> extends StandardSchemaV1<any, any>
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

type HasRawBody<O> = O extends { raw: true }
  ? true
  : O extends { body: { readonly raw: true } }
    ? true
    : false

type WithRawBody<State, O> = HasRawBody<O> extends true
  ? State & { rawBody?: Uint8Array }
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

type CanonicalResponseStatusKey<K extends PropertyKey> = K extends string
  ? Lowercase<K> extends "default"
    ? "default"
    : Lowercase<K> extends `${infer StatusClass}xx`
      ? StatusClass extends "1" | "2" | "3" | "4" | "5"
        ? `${StatusClass}XX`
        : K
      : K
  : K extends number
    ? `${K}`
    : K

export type ValidateRequestMiddleware<
  O extends ValidateRequestOptions = ValidateRequestOptions,
> = [ValidateRequestResponseSchema<O>] extends [never]
  ? Middleware<ValidateRequestState<O>>
  : Middleware<ValidateRequestState<O>> & {
      readonly __mushikiResponseSchema?: ValidateRequestResponseSchema<O>
    }

const SOURCES = ["params", "query", "headers", "cookie"] as const
const STATUS_KEY_RE = /^(?:[1-5][0-9]{2}|[1-5]xx|default)$/i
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
  options: O,
): ValidateRequestMiddleware<O> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("bad options")
  }

  const steps: Middleware<any>[] = []
  const validationList: ValidationMetadata[] = []
  const onError = options.onError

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
      limit: options.limit,
      raw: options.raw,
      verify: options.verify,
    }
    steps.push(body(parserOptions), bodyValidate)
  }

  let responseValidation: ResponseValidationMetadata | undefined
  if (options.response !== undefined) {
    const response = options.response
    if (isStandardSchema(response)) {
      responseValidation = getResponseValidationMeta(validateResponse(response))!
    } else if (!isJsonSchema(response)) {
      throw new TypeError("bad response")
    } else if (
      typeof response === "boolean" ||
      !(
        Object.keys(response).length > 0 &&
        (Object.keys(response).some((key) => STATUS_KEY_RE.test(key)) ||
          Object.values(response).every((value) => isStandardSchema(value)))
      )
    ) {
      responseValidation = {
        responses: { "200": response as unknown as StandardSchemaV1 },
        jsonSchema: { "200": response },
        parse: "auto",
        maxSize: 1024 * 1024,
      }
    } else {
      responseValidation = getResponseValidationMeta(validateResponse(response as any))!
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
