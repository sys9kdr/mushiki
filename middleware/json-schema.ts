import type { JsonSchema } from "./route-meta.ts"

/**
 * Shared JSON Schema shape guard.
 *
 * Internal module: not part of the public package exports. `validate.ts`
 * re-exports this helper to preserve the public `mushiki/validate` API.
 */
export function isJsonSchema(value: unknown): value is JsonSchema {
  return (
    typeof value === "boolean" ||
    (value !== null && typeof value === "object" && !Array.isArray(value))
  )
}
