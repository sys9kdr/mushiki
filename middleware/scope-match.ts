/**
 * Compile-time pruning: can a route pattern ever match a request path under
 * `scope`? Shared by the core route chain builder and route introspection.
 */
export function patternMayMatchScope(scope: string, routePath: string): boolean {
  if (scope === "/") return true
  const scopeSegments = scope.split("/").filter(Boolean)
  const routeSegments = routePath.split("/").filter(Boolean)
  for (let i = 0; i < scopeSegments.length; i++) {
    const segment = routeSegments[i]
    if (segment === undefined) return false
    if (segment === "*") return true
    if (segment.startsWith(":")) continue
    if (segment !== scopeSegments[i]) return false
  }
  return true
}
