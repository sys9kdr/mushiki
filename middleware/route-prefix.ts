/**
 * Shared route-prefix and optional-path expansion helpers for route
 * registration, docs, and MCP endpoint inspection.
 *
 * Internal module: not part of the public package exports.
 */

type RoutePrefixApp = {
  basePathPrefix?: unknown
  groupPrefix?: unknown
}

/** Resolve a declared route path against the app's basePath/group prefix. */
export function plannedRoutePath(app: object, path: string): string {
  const internals = app as RoutePrefixApp
  const base = typeof internals.basePathPrefix === "string" ? internals.basePathPrefix : ""
  const group = typeof internals.groupPrefix === "string" ? internals.groupPrefix : ""
  const prefix = base + group
  if (prefix === "") return path
  return path === "/" ? prefix : prefix + path
}

/** Optional whole-segment route param (`:id?`). */
export function isOptionalRouteSegment(segment: string): boolean {
  return segment.startsWith(":") && segment.endsWith("?")
}

/**
 * Expand optional whole-segment params (`:id?`) into concrete patterns,
 * most-inclusive mask first so an earlier optional param wins on ambiguous
 * requests. Callers supply the segment list and optional count; more than
 * four optional segments are returned as-is for permissive callers.
 */
export function expandOptionalPathVariants(
  path: string,
  segments: readonly string[],
  optionalCount: number,
): string[] {
  if (optionalCount === 0 || optionalCount > 4) return [path]
  const out: string[] = []
  const seen = new Set<string>()
  for (let mask = (1 << optionalCount) - 1; mask >= 0; mask--) {
    const parts: string[] = []
    let optionalIndex = 0
    for (const segment of segments) {
      if (isOptionalRouteSegment(segment)) {
        if ((mask & (1 << optionalIndex)) !== 0) parts.push(segment.slice(0, -1))
        optionalIndex++
      } else {
        parts.push(segment)
      }
    }
    let candidate = parts.join("/")
    if (candidate === "") candidate = "/"
    if (!seen.has(candidate)) {
      seen.add(candidate)
      out.push(candidate)
    }
  }
  return out
}

/** Add slash/no-slash aliases for non-root, non-wildcard route paths. */
export function addRouteSlashVariants(expanded: readonly string[]): string[] {
  const withSlashVariants: string[] = []
  const seenVariants = new Set<string>()
  for (let i = 0; i < expanded.length; i++) {
    const candidate = expanded[i]!
    const variants: string[] = []
    if (candidate !== "/" && !candidate.endsWith("/*")) {
      if (candidate.endsWith("/")) {
        variants.push(candidate.replace(/\/+$/, "") || "/")
        variants.push(candidate)
      } else {
        variants.push(candidate)
        variants.push(candidate + "/")
      }
    } else {
      variants.push(candidate)
    }
    for (const variant of variants) {
      if (seenVariants.has(variant)) continue
      seenVariants.add(variant)
      withSlashVariants.push(variant)
    }
  }
  return withSlashVariants
}


