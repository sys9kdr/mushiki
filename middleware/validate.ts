import type { Middleware } from "../index.ts"

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>
    readonly types?: { readonly input: Input; readonly output: Output }
  }
}

export type StandardResult<Output> = { value: Output } | { issues: StandardIssue[] }

export type StandardIssue = {
  message: string
  path?: PropertyKey | readonly PropertyKey[]
}

export type OutputOf<S> = S extends StandardSchemaV1<any, infer O> ? O : never

export type ValidationState<S> = { body?: OutputOf<S> }

export type ValidationSource = "body" | "query"

export type ValidateOptions = {
  source?: ValidationSource
  onError?: (issues: StandardIssue[]) => Response | Promise<Response>
}

export function validate<S extends StandardSchemaV1>(
  schema: S,
  options: ValidateOptions = {},
): Middleware<{ body?: any }> {
  const { source = "body", onError } = options

  return async (ctx, next) => {
    const value = source === "body" ? ctx.state.body : extractQuery(ctx)
    const result = await schema["~standard"].validate(value)

    if ("issues" in result) {
      return onError
        ? onError(result.issues)
        : Response.json(
            { error: "Validation failed", issues: result.issues },
            { status: 400 },
          )
    }

    ctx.state.body = result.value
    return next(ctx)
  }
}

function extractQuery(ctx: { req: Request }): Record<string, string> {
  const url = ctx.req.url
  const q = url.indexOf("?")
  if (q === -1) return {}
  let end = url.indexOf("#", q)
  if (end === -1) end = url.length
  return Object.fromEntries(new URLSearchParams(url.slice(q + 1, end)))
}
