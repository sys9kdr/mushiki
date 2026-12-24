import type { Middleware } from "../index.ts"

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

export type OutputOf<S> = S extends StandardSchemaV1<any, infer O> ? O : never

export type ValidationState<S> = { body?: OutputOf<S> }

export type ValidationSource = "body" | "query"

export type ValidateOptions = {
  source?: ValidationSource
  onError?: (issues: ReadonlyArray<StandardIssue>) => Response | Promise<Response>
  /**
   * State key the validated value is written to (default "body", also for
   * source "query"). Use distinct keys to validate body and query on the
   * same route without one overwriting the other.
   */
  stateKey?: string
}

export function validate<S extends StandardSchemaV1>(
  schema: S,
  options: ValidateOptions = {},
): Middleware<{ body?: any }> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("validate options must be an object")
  }
  const { source = "body", onError, stateKey = "body" } = options

  const standard = (schema as StandardSchemaV1 | null | undefined)?.["~standard"]
  if (!standard || standard.version !== 1 || typeof standard.validate !== "function") {
    throw new TypeError("validate schema must be a Standard Schema V1 schema")
  }
  if (source !== "body" && source !== "query") {
    throw new TypeError('validate source must be "body" or "query"')
  }
  if (onError !== undefined && typeof onError !== "function") {
    throw new TypeError("validate onError must be a function")
  }
  if (
    typeof stateKey !== "string" ||
    stateKey.length === 0 ||
    stateKey === "__proto__" ||
    stateKey === "constructor" ||
    stateKey === "prototype"
  ) {
    throw new TypeError("validate stateKey must be a non-empty string other than __proto__/constructor/prototype")
  }

  return async (ctx, next) => {
    const value = source === "body" ? ctx.state.body : extractQuery(ctx)
    const result = await standard.validate(value)

    if (result === null || typeof result !== "object") {
      throw new TypeError("schema validate must return a Standard Schema result object")
    }
    const issues = (result as { issues?: unknown }).issues
    if (issues !== undefined) {
      if (!Array.isArray(issues)) {
        throw new TypeError("schema validate issues must be an array")
      }
      if (onError) {
        const response = await onError(issues)
        if (!(response instanceof Response)) {
          throw new TypeError("validate onError must return a Response")
        }
        return response
      }
      return Response.json(
        { error: "Validation failed", issues },
        { status: 400 },
      )
    }

    ;(ctx.state as Record<string, unknown>)[stateKey] = (result as { value: unknown }).value
    return next(ctx)
  }
}

function extractQuery(ctx: { req: Request }): Record<string, string | string[]> {
  const query: Record<string, string | string[]> = {}
  for (const [key, value] of new URL(ctx.req.url).searchParams) {
    const existing = Object.hasOwn(query, key) ? query[key] : undefined
    if (existing === undefined) {
      // defineProperty so "__proto__" becomes an own data property
      // instead of invoking the prototype setter.
      Object.defineProperty(query, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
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
