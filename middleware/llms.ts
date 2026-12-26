import type { RouteInspection } from "./route-meta.ts"
import { resolveOperationMeta } from "./route-meta.ts"

export type InspectableApp = {
  inspect(): RouteInspection[]
}

export type LlmsTxtOptions = {
  title?: string
  description?: string
  includeHidden?: boolean
  baseUrl?: string
  openapiUrl?: string
  mcpUrl?: string
  info?: {
    title?: string
    version?: string
    description?: string
  }
}

/**
 * Generate an `llms.txt` summary from route metadata. Lists each documented
 * operation in registration order, using summaries/descriptions and tags
 * from `app.describe()`/`validate()` metadata.
 */
export function generateLlmsTxt(
  app: InspectableApp,
  options: LlmsTxtOptions = {},
): string {
  const title = options.title ?? options.info?.title ?? "API"
  const description = options.description ?? options.info?.description
  const lines: string[] = [`# ${title}`]
  if (description) lines.push("", `> ${description}`)

  if (options.openapiUrl || options.mcpUrl) {
    lines.push("", "## Docs")
    if (options.openapiUrl) lines.push(`- [OpenAPI](${options.openapiUrl})`)
    if (options.mcpUrl) lines.push(`- [MCP](${options.mcpUrl})`)
  }

  lines.push("", "## Endpoints")
  const base = options.baseUrl?.replace(/\/+$/, "")
  for (const inspection of app.inspect()) {
    for (const method of inspection.methods) {
      const meta = resolveOperationMeta(inspection.meta, method)
      if (meta?.hidden && !options.includeHidden) continue
      const path = base ? `${base}${inspection.path}` : inspection.path
      const summary = meta?.summary ?? meta?.description
      const tags =
        meta?.tags !== undefined && meta.tags.length > 0
          ? ` (${meta.tags.join(", ")})`
          : ""
      lines.push(
        `- \`${method} ${path}\`${summary ? `: ${summary}` : ""}${tags}`,
      )
    }
  }
  return `${lines.join("\n")}\n`
}
