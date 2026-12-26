import type { Context, Middleware } from "./core.ts"

/**
 * Internal marker for built-in middleware that is guaranteed to call
 * `next(ctx)` at most once (and never `next()` without a context). Such
 * middleware can receive the downstream runner directly, skipping the
 * per-request single-call guard closure in `compose()`.
 */
export const SINGLE_NEXT = Symbol.for("mushiki.singleNext")

export function markSingleNext(middleware: Middleware<any>): Middleware<any> {
  Object.defineProperty(middleware, SINGLE_NEXT, { value: true })
  return middleware
}

export function isSingleNext(middleware: Middleware<any>): boolean {
  return (middleware as any)[SINGLE_NEXT] === true
}

export const ALLOW_DURING_DRAIN = Symbol.for("mushiki.allowDuringDrain")

export function markAllowDuringDrain<T extends Function>(fn: T): T {
  Object.defineProperty(fn, ALLOW_DURING_DRAIN, { value: true })
  return fn
}

export function isAllowDuringDrain(fn: unknown): boolean {
  return typeof fn === "function" && (fn as any)[ALLOW_DURING_DRAIN] === true
}

/**
 * Optional response-finalizer metadata attached to built-in middleware.
 * `app.use()`/route registration reads it so middleware such as helmet can
 * also cover responses that never return through the middleware chain
 * (notFound, thrown handler errors, and the default error handler).
 */
export type MiddlewareFinalizeHook = (
  ctx: Context<any>,
  response: Response,
) => Response | void

export const FINALIZE_HOOK = Symbol.for("mushiki.finalizeHook")

export function markFinalizeHook<T extends Middleware<any>>(
  middleware: T,
  hook: MiddlewareFinalizeHook,
): T {
  Object.defineProperty(middleware, FINALIZE_HOOK, { value: hook })
  return middleware
}

export function getFinalizeHook(middleware: unknown): MiddlewareFinalizeHook | undefined {
  if (typeof middleware !== "function") return undefined
  const hook = (middleware as any)[FINALIZE_HOOK]
  return typeof hook === "function" ? hook : undefined
}

/**
 * Create a derived context without spreading the prototype's lazy accessors
 * away. Own enumerable fields (including lifecycle symbols) are copied, the
 * prototype is preserved, and `patch` fields are applied over them.
 */
export function forkContext<State>(
  ctx: Context<State>,
  patch?: Partial<Context<State>>,
): Context<State> {
  const copy = Object.assign(
    Object.create(Object.getPrototypeOf(ctx)),
    ctx,
  ) as Context<State>
  if (patch !== undefined) Object.assign(copy, patch)
  return copy
}

// --- Route definition helpers shared by index.ts and tiny.ts ---------------

/** Maximum optional segments expanded into Bun routes per registration. */
export const MAX_OPTIONAL_ROUTE_SEGMENTS = 4

/**
 * Normalize a route-group / mount / base-path prefix: must start with "/",
 * repeated slashes collapse, and a trailing slash is removed ("/" becomes "").
 */
export function normalizeRoutePrefix(prefix: unknown, who: string): string {
  if (typeof prefix !== "string" || !prefix.startsWith("/")) {
    throw new TypeError(`${who} must start with "/": ${JSON.stringify(prefix)}`)
  }
  let normalized = prefix.replace(/\/{2,}/g, "/")
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1)
  }
  return normalized === "/" ? "" : normalized
}

/** Combine two normalized prefixes ("" means root). */
export function combineRoutePrefixes(a: string, b: string): string {
  if (a === "") return b
  if (b === "") return a
  return a + b
}

/** Join a normalized prefix with a route path that starts with "/". */
export function joinRoutePath(prefix: string, path: string): string {
  if (prefix === "") return path
  if (path === "/") return prefix
  return prefix + path
}

/** Join a normalized prefix with a normalized middleware scope ("/" is root). */
export function joinScopePrefix(prefix: string, scope: string): string {
  if (prefix === "") return scope
  if (scope === "/") return prefix
  return prefix + scope
}

function isOptionalSegment(segment: string): boolean {
  return segment.startsWith(":") && segment.endsWith("?")
}

function buildOptionalPath(rawSegments: string[], mask: number): string {
  const parts: string[] = []
  let optionalIndex = 0
  for (let i = 0; i < rawSegments.length; i++) {
    const segment = rawSegments[i]!
    if (isOptionalSegment(segment)) {
      if ((mask & (1 << optionalIndex)) !== 0) {
        parts.push(segment.slice(0, -1))
      }
      optionalIndex++
    } else {
      parts.push(segment)
    }
  }
  return parts.join("/")
}

type TrailingSlashOption = "strict" | "ignore" | "redirect"

/**
 * Expand optional whole-segment params (`:id?`) into all concrete patterns
 * and validate the route path at definition time:
 * - rejects regex params (`:id{[0-9]+}`) unsupported by Bun's native router
 * - at most MAX_OPTIONAL_ROUTE_SEGMENTS optional segments
 *
 * Optional masks are emitted from the most inclusive to the least inclusive
 * combination so that an earlier optional parameter wins on an ambiguous
 * request (e.g. `/a/:x?/:y?` matching `/a/42` captures `x=42`, not `y=42`),
 * matching Bun's later-registration-wins rule for identical shapes.
 */
function expandOptionalRoutePaths(path: string): string[] {
  const rawSegments: string[] = path.split("/")
  let optionalCount = 0
  for (let i = 0; i < rawSegments.length; i++) {
    const segment = rawSegments[i]!
    if (segment.startsWith(":") && /[{}]/.test(segment)) {
      throw new TypeError(
        `regex route parameters are not supported by Bun's native router: ${JSON.stringify(segment)} in route ${JSON.stringify(path)}; use a static segment, :param, or a trailing /* wildcard`,
      )
    }
    if (isOptionalSegment(segment)) {
      const name = segment.slice(1, -1)
      if (name === "" || name.includes("?")) {
        throw new TypeError(
          `invalid optional route parameter ${JSON.stringify(segment)} in route ${JSON.stringify(path)}`,
        )
      }
      optionalCount++
    }
  }
  if (optionalCount > MAX_OPTIONAL_ROUTE_SEGMENTS) {
    throw new TypeError(
      `route ${JSON.stringify(path)} has ${optionalCount} optional parameters; at most ${MAX_OPTIONAL_ROUTE_SEGMENTS} optional parameters are supported`,
    )
  }
  if (optionalCount === 0) return [path]

  const out: string[] = []
  const seen = new Set<string>()
  const total = 1 << optionalCount
  for (let mask = total - 1; mask >= 0; mask--) {
    let candidate = buildOptionalPath(rawSegments, mask)
    if (candidate === "") candidate = "/"
    if (!seen.has(candidate)) {
      seen.add(candidate)
      out.push(candidate)
    }
  }
  return out
}

function addSlashVariants(expanded: readonly string[]): string[] {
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

/**
 * Expand a route path at definition time:
 * - rejects regex params (`:id{[0-9]+}`) unsupported by Bun's native router
 * - expands optional whole-segment params (`:id?`) into all concrete patterns
 *   (at most MAX_OPTIONAL_ROUTE_SEGMENTS, otherwise a clear TypeError)
 * - when `trailingSlash` is "ignore" or "redirect", registers both slash and
 *   non-slash forms
 *
 * Optional masks are emitted from the most inclusive to the least inclusive
 * combination so that an earlier optional parameter wins on an ambiguous
 * request (e.g. `/a/:x?/:y?` matching `/a/42` captures `x=42`, not `y=42`),
 * matching Bun's later-registration-wins rule for identical shapes.
 */
export function expandRoutePaths(
  path: string,
  trailingSlash: TrailingSlashOption = "strict",
): string[] {
  if (
    trailingSlash === "strict" &&
    !path.includes("?") &&
    !path.includes("{") &&
    !path.includes("}")
  ) {
    return [path]
  }
  const expanded = expandOptionalRoutePaths(path)
  if (trailingSlash === "strict") return expanded
  return addSlashVariants(expanded)
}

export type RedirectRoutePaths = {
  /** All concrete route table paths (canonical expansions and slash aliases). */
  paths: string[]
  /** Maps each non-canonical slash alias to the canonical expansion it redirects to. */
  redirects: Map<string, string>
}

/**
 * Expand a route path for "redirect" mode. The route table gets the same
 * slash/non-slash variants as "ignore", and each alias records the declared
 * canonical expansion (root "/" and trailing "/*" wildcards are unchanged).
 */
export function expandRouteRedirectPaths(path: string): RedirectRoutePaths {
  const expanded = expandOptionalRoutePaths(path)
  const paths: string[] = []
  const redirects = new Map<string, string>()
  const seen = new Set<string>()
  const add = (variant: string, canonical?: string) => {
    if (seen.has(variant)) return
    seen.add(variant)
    paths.push(variant)
    if (canonical !== undefined) redirects.set(variant, canonical)
  }
  for (let i = 0; i < expanded.length; i++) {
    const candidate = expanded[i]!
    if (candidate === "/" || candidate.endsWith("/*")) {
      add(candidate)
    } else if (candidate.endsWith("/")) {
      add(candidate.replace(/\/+$/, "") || "/", candidate)
      add(candidate)
    } else {
      add(candidate)
      add(candidate + "/", candidate)
    }
  }
  return { paths, redirects }
}
