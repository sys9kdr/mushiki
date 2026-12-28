/**
 * Shared route-prefix resolution for docs and MCP endpoint inspection.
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
