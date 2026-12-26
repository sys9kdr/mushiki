import type { Context, Handler, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"

export type ServeStaticOptions = {
  /** Directory served by this middleware. Relative paths resolve from cwd. */
  root: string
  /** URL path prefix stripped before mapping to `root`. Default `"/"`. */
  prefix?: string
  /** Directory index file, or `false` to disable. Default `"index.html"`. */
  index?: string | false
  /** Explicit Cache-Control value or per-file resolver. */
  cacheControl?: string | ((path: string) => string)
  /** Used when `cacheControl` is unset: `public, max-age=<seconds>`. */
  maxAge?: number
  /** Append `immutable` to the maxAge-derived Cache-Control. */
  immutable?: boolean
  /** Emit ETags and honor `If-None-Match` (default true). */
  etag?: boolean
  /** Extra headers, or a per-file resolver; applied after defaults. */
  headers?: Record<string, string> | ((path: string) => Record<string, string> | undefined)
  /** Custom 404 response. Must not disclose filesystem paths. */
  notFound?: () => Response
  /** Dotfile policy: ignore (fall through), deny (404), or allow. Default `"ignore"`. */
  dotfiles?: "ignore" | "deny" | "allow"
  /** Missing files call `next()` when available. Default true. */
  fallthrough?: boolean
}

export type ServeStaticHandler = Middleware<any> & Handler<any>

export function serveStatic(options: ServeStaticOptions): ServeStaticHandler
export function serveStatic(
  root: string,
  options?: Omit<ServeStaticOptions, "root">,
): ServeStaticHandler
export function serveStatic(
  input: ServeStaticOptions | string,
  maybeOptions?: Omit<ServeStaticOptions, "root">,
): ServeStaticHandler {
  if (typeof input === "string") {
    return buildStatic({ ...(maybeOptions ?? {}), root: input })
  }
  if (input === null || typeof input !== "object") {
    throw new TypeError("serveStatic options must be an object")
  }
  return buildStatic(input)
}

function buildStatic(options: ServeStaticOptions): ServeStaticHandler {
  if (typeof options.root !== "string" || options.root.length === 0) {
    throw new TypeError("serveStatic root must be a non-empty string")
  }
  const prefix = normalizePrefix(options.prefix ?? "/")
  if (prefix === null) {
    throw new TypeError('serveStatic prefix must start with "/"')
  }
  const index = options.index ?? "index.html"
  let indexParts: string[] | null = null
  if (index !== false) {
    if (typeof index !== "string" || index.length === 0) {
      throw new TypeError('serveStatic index must be a non-empty string or false')
    }
    indexParts = index.split("/")
    for (const part of indexParts) {
      if (part === "" || part === "." || part === ".." || part.includes("\\") || part.includes("\0")) {
        throw new TypeError("serveStatic index must be a safe relative path")
      }
    }
  }
  if (
    options.cacheControl !== undefined &&
    typeof options.cacheControl !== "string" &&
    typeof options.cacheControl !== "function"
  ) {
    throw new TypeError("serveStatic cacheControl must be a string or function")
  }
  if (
    options.maxAge !== undefined &&
    (typeof options.maxAge !== "number" ||
      !Number.isFinite(options.maxAge) ||
      options.maxAge < 0)
  ) {
    throw new TypeError("serveStatic maxAge must be a finite number >= 0")
  }
  if (options.immutable !== undefined && typeof options.immutable !== "boolean") {
    throw new TypeError("serveStatic immutable must be a boolean")
  }
  if (options.etag !== undefined && typeof options.etag !== "boolean") {
    throw new TypeError("serveStatic etag must be a boolean")
  }
  if (
    options.headers !== undefined &&
    (options.headers === null ||
      (typeof options.headers !== "object" && typeof options.headers !== "function"))
  ) {
    throw new TypeError("serveStatic headers must be an object or function")
  }
  if (options.notFound !== undefined && typeof options.notFound !== "function") {
    throw new TypeError("serveStatic notFound must be a function")
  }
  const dotfiles = options.dotfiles ?? "ignore"
  if (dotfiles !== "ignore" && dotfiles !== "deny" && dotfiles !== "allow") {
    throw new TypeError('serveStatic dotfiles must be "ignore", "deny", or "allow"')
  }
  const fallthrough = options.fallthrough ?? true
  if (typeof fallthrough !== "boolean") {
    throw new TypeError("serveStatic fallthrough must be a boolean")
  }

  const root = canonicalRoot(options.root)
  const useEtag = options.etag ?? true
  const maxAge = options.maxAge
  const immutable = options.immutable ?? false
  const cacheControlOption = options.cacheControl
  const headersOption = options.headers
  const notFoundOption = options.notFound

  type StaticMeta = {
    canonical: string
    size: number
    mtimeMs: number
    etag: string | null
    needsRealpath: boolean
    opened: boolean
    /** Prebuilt full response headers when both resolvers are static. */
    headers: Headers | null
    /** Invariant headers used to build per-request headers for resolvers. */
    baseHeaders: Headers | null
  }
  type Prepared =
    | Response
    | {
        status: number
        headers: Headers
        range: { start: number; end: number } | null
      }

  // Metadata cache keyed by candidate path. Fresh `size`/`lastModified`
  // probes from Bun.file validate each entry, and canonical resolution is
  // re-checked so symlink retargets cannot escape the root. Only regular
  // native Bun files are cached; mocked/non-Blob files use the cold path.
  const cache = new Map<string, StaticMeta>()

  const remember = (candidate: string, meta: StaticMeta): void => {
    if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(candidate)) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(candidate, meta)
  }

  const cacheControlFor = (relativePath: string): string => {
    if (typeof cacheControlOption === "function") return cacheControlOption(relativePath)
    if (typeof cacheControlOption === "string") return cacheControlOption
    if (maxAge !== undefined) {
      return `public, max-age=${Math.floor(maxAge)}${immutable ? ", immutable" : ""}`
    }
    return immutable
      ? "public, max-age=0, immutable"
      : "public, max-age=0, must-revalidate"
  }

  const notFoundResponse = (): Response => {
    if (notFoundOption) {
      const response = notFoundOption()
      if (!(response instanceof Response)) {
        throw new TypeError("serveStatic notFound must return a Response")
      }
      return response
    }
    return errorResponse(404, "Not Found")
  }

  const badRequest = (): Response => errorResponse(400, "Bad Request")

  const miss = (ctx: Context<any>, next: Next<any> | undefined): Response | Promise<Response> => {
    if (next && fallthrough) return next(ctx)
    return notFoundResponse()
  }

  const dynamicCacheControl = typeof cacheControlOption === "function"
  const dynamicExtraHeaders = typeof headersOption === "function"
  const staticExtraHeaders = dynamicExtraHeaders ? null : headersOption

  const applyExtraHeaders = (headers: Headers, relativePath: string): void => {
    const extra = dynamicExtraHeaders
      ? (headersOption as (path: string) => Record<string, string> | undefined)(relativePath)
      : staticExtraHeaders
    if (extra) {
      for (const [name, value] of Object.entries(extra)) headers.set(name, value)
    }
  }

  // Returns the full header set. With static resolvers this is a shared,
  // prebuilt Headers instance that must not be mutated (Response copies it);
  // with function resolvers a fresh instance is built for each request.
  const fullHeaders = (meta: StaticMeta, relativePath: string): Headers => {
    if (meta.headers !== null) return meta.headers
    const headers = new Headers(meta.baseHeaders!)
    headers.set("cache-control", cacheControlFor(relativePath))
    applyExtraHeaders(headers, relativePath)
    return headers
  }

  const mutableHeaders = (meta: StaticMeta, relativePath: string): Headers => {
    const headers = fullHeaders(meta, relativePath)
    return meta.headers !== null ? new Headers(headers) : headers
  }

  const prepare = (
    ctx: Context<any>,
    method: string,
    meta: StaticMeta,
    relativePath: string,
  ): Prepared => {
    if (meta.etag !== null && matchesIfNoneMatch(ctx.req.headers.get("if-none-match"), meta.etag)) {
      const headers = mutableHeaders(meta, relativePath)
      headers.delete("content-length")
      headers.delete("content-type")
      return new Response(null, { status: 304, headers })
    }

    const rangeHeader = ctx.req.headers.get("range")
    const range = rangeHeader === null ? null : parseRange(rangeHeader, meta.size)
    if (range === "unsatisfiable") {
      const headers = mutableHeaders(meta, relativePath)
      headers.set("content-range", `bytes */${meta.size}`)
      headers.delete("content-length")
      headers.delete("content-type")
      return new Response(null, { status: 416, headers })
    }

    let status = 200
    let headers = fullHeaders(meta, relativePath)
    if (range !== null) {
      status = 206
      if (meta.headers !== null) headers = new Headers(headers)
      headers.set("content-range", `bytes ${range.start}-${range.end}/${meta.size}`)
      headers.set("content-length", String(range.end - range.start + 1))
    }
    if (method === "HEAD") return new Response(null, { status, headers })
    return { status, headers, range }
  }

  const makeMeta = (
    canonical: string,
    size: number,
    mtimeMs: number,
    contentType: string,
    needsRealpath: boolean,
    relativePath: string,
  ): StaticMeta => {
    const lastModified = new Date(mtimeMs).toUTCString()
    const etag = useEtag ? makeEtag(size, mtimeMs) : null
    if (!dynamicCacheControl && !dynamicExtraHeaders) {
      const headers = new Headers()
      headers.set("content-type", contentType)
      headers.set("content-length", String(size))
      headers.set("accept-ranges", "bytes")
      headers.set("cache-control", cacheControlFor(relativePath))
      headers.set("last-modified", lastModified)
      if (etag !== null) headers.set("etag", etag)
      applyExtraHeaders(headers, relativePath)
      return {
        canonical,
        size,
        mtimeMs: Math.floor(mtimeMs),
        etag,
        needsRealpath,
        opened: false,
        headers,
        baseHeaders: null,
      }
    }
    const baseHeaders = new Headers()
    baseHeaders.set("content-type", contentType)
    baseHeaders.set("content-length", String(size))
    baseHeaders.set("accept-ranges", "bytes")
    baseHeaders.set("last-modified", lastModified)
    if (etag !== null) baseHeaders.set("etag", etag)
    return {
      canonical,
      size,
      mtimeMs: Math.floor(mtimeMs),
      etag,
      needsRealpath,
      opened: false,
      headers: null,
      baseHeaders,
    }
  }

  const serveWarm = (
    ctx: Context<any>,
    next: Next<any> | undefined,
    method: string,
    relativePath: string,
    candidate: string,
  ): Response | Promise<Response> | null => {
    const meta = cache.get(candidate)
    if (meta === undefined) return null
    const file = Bun.file(candidate)
    if (!(file instanceof Blob)) return null
    const mtimeMs = file.lastModified
    if (mtimeMs === MISSING_MTIME) {
      cache.delete(candidate)
      return miss(ctx, next)
    }
    if (meta.size !== file.size || meta.mtimeMs !== mtimeMs) return null

    let canonical: string | null
    if (meta.needsRealpath || meta.canonical !== candidate) {
      canonical = realpathFile(candidate)
    } else {
      canonical = tryResolveSync(candidate)
      if (canonical === null) {
        cache.delete(candidate)
        return null
      }
    }
    if (canonical === null) {
      cache.delete(candidate)
      return miss(ctx, next)
    }
    if (canonical !== meta.canonical) {
      cache.delete(candidate)
      return null
    }
    if (!meta.opened && method !== "HEAD") return null

    const servedFile = canonical === candidate ? file : Bun.file(canonical)
    const prepared = prepare(ctx, method, meta, relativePath)
    if (prepared instanceof Response) return prepared
    const bodyFile =
      prepared.range !== null
        ? servedFile.slice(prepared.range.start, prepared.range.end + 1)
        : servedFile
    return new Response(bodyFile, { status: prepared.status, headers: prepared.headers })
  }

  const serveCold = async (
    ctx: Context<any>,
    next: Next<any> | undefined,
    method: string,
    relativePath: string,
    candidate: string,
  ): Promise<Response> => {
    const file = Bun.file(candidate)
    const native = file instanceof Blob
    const previous = cache.get(candidate)
    if (native && file.lastModified === MISSING_MTIME) {
      if (previous !== undefined) cache.delete(candidate)
      return miss(ctx, next)
    }
    let stat: Awaited<ReturnType<Bun.BunFile["stat"]>>
    try {
      stat = await file.stat()
    } catch (error) {
      if (previous !== undefined) cache.delete(candidate)
      if (isMissingError(error)) return miss(ctx, next)
      throw error
    }
    if (!stat.isFile()) {
      if (previous !== undefined) cache.delete(candidate)
      return miss(ctx, next)
    }

    let canonical = tryResolveSync(candidate)
    let needsRealpath = false
    let forceFresh = previous !== undefined
    if (canonical === null) {
      needsRealpath = true
      forceFresh = true
    } else if (canonical !== candidate) {
      forceFresh = true
    }
    if (forceFresh) canonical = realpathFile(candidate)
    if (canonical === null) {
      cache.delete(candidate)
      return miss(ctx, next)
    }
    if (!isInsideRoot(canonical, root)) {
      cache.delete(candidate)
      return notFoundResponse()
    }

    const servedFile = canonical === candidate ? file : Bun.file(canonical)
    const meta = makeMeta(
      canonical,
      stat.size,
      stat.mtimeMs,
      servedFile.type || "application/octet-stream",
      needsRealpath,
      relativePath,
    )
    const prepared = prepare(ctx, method, meta, relativePath)
    if (prepared instanceof Response) {
      if (native) remember(candidate, meta)
      return prepared
    }

    const bodyFile =
      prepared.range !== null
        ? servedFile.slice(prepared.range.start, prepared.range.end + 1)
        : servedFile
    let body: ReadableStream<Uint8Array>
    try {
      body = await openBody(bodyFile)
    } catch (error) {
      if (isMissingError(error)) return miss(ctx, next)
      throw error
    }
    if (native) {
      meta.opened = true
      remember(candidate, meta)
    }
    return new Response(body, { status: prepared.status, headers: prepared.headers })
  }

  const middleware = ((ctx: Context<any>, next?: Next<any>) => {
    const method = ctx.req.method
    if (method !== "GET" && method !== "HEAD") {
      return next ? next(ctx) : notFoundResponse()
    }
    const pathname = requestPathname(ctx.req)
    if (pathname === null) return badRequest()
    const relativeRaw = relativeUnderPrefix(pathname, prefix)
    if (relativeRaw === null) {
      return next ? next(ctx) : notFoundResponse()
    }
    const decoded = decodeRelative(relativeRaw)
    if (decoded === null) return badRequest()
    const { parts, directory, hasDotfile } = decoded
    if (hasDotfile) {
      if (dotfiles === "allow") {
        // continue
      } else if (dotfiles === "deny") {
        return notFoundResponse()
      } else {
        return miss(ctx, next)
      }
    }
    if (directory) {
      if (indexParts === null) return miss(ctx, next)
      parts.push(...indexParts)
    }
    if (parts.length === 0) return miss(ctx, next)

    const relativePath = parts.join("/")
    const candidate = root === "/" ? `/${relativePath}` : `${root}/${relativePath}`
    const warm = serveWarm(ctx, next, method, relativePath, candidate)
    if (warm !== null) return warm
    return serveCold(ctx, next, method, relativePath, candidate)
  }) as ServeStaticHandler

  return markSingleNext(middleware) as ServeStaticHandler
}

function normalizePrefix(prefix: unknown): string | null {
  if (typeof prefix !== "string" || !prefix.startsWith("/")) return null
  const normalized = prefix.replace(/\/{2,}/g, "/").replace(/\/+$/, "")
  return normalized === "" ? "/" : normalized
}

function requestPathname(req: Request): string | null {
  const fast = fastPathname(req.url)
  if (fast !== null) return fast
  try {
    let pathname = new URL(req.url).pathname
    while (pathname.length > 1 && pathname.charCodeAt(1) === 47) {
      pathname = pathname.slice(1)
    }
    return pathname
  } catch {
    return null
  }
}

// Lightweight parser for ordinary http(s) request URLs. Dot segments, encoded
// dots, and backslashes fall back to `new URL()` so normalization and rejection
// stay identical to the standard parser.
function fastPathname(url: string): string | null {
  let start: number
  if (url.startsWith("http://")) start = 7
  else if (url.startsWith("https://")) start = 8
  else return null
  const length = url.length
  let pathStart = start
  while (pathStart < length) {
    const code = url.charCodeAt(pathStart)
    if (code === 47) break
    if (code === 63 || code === 35) return "/"
    if (code === 92) return null
    pathStart++
  }
  if (pathStart >= length) return "/"
  let end = pathStart + 1
  while (end < length) {
    const code = url.charCodeAt(end)
    if (code === 63 || code === 35) break
    end++
  }
  for (let i = pathStart; i < end; i++) {
    const code = url.charCodeAt(i)
    if (code === 92) return null
    if (code === 37 && url.charCodeAt(i + 1) === 50) {
      const next = url.charCodeAt(i + 2)
      if (next === 101 || next === 69) return null
    }
    if (code === 46) {
      if (i !== pathStart && url.charCodeAt(i - 1) !== 47) continue
      const next = i + 1 < end ? url.charCodeAt(i + 1) : -1
      if (next === 47 || next === -1) return null
      if (next === 46) {
        const next2 = i + 2 < end ? url.charCodeAt(i + 2) : -1
        if (next2 === 47 || next2 === -1) return null
      }
    }
  }
  let sliceStart = pathStart
  while (end - sliceStart > 1 && url.charCodeAt(sliceStart + 1) === 47) sliceStart++
  return url.slice(sliceStart, end)
}

function relativeUnderPrefix(pathname: string, prefix: string): string | null {
  if (prefix === "/") return pathname.startsWith("/") ? pathname.slice(1) : null
  if (pathname === prefix) return ""
  if (pathname.startsWith(prefix + "/")) return pathname.slice(prefix.length + 1)
  return null
}

function decodeRelative(
  relativeRaw: string,
): { parts: string[]; directory: boolean; hasDotfile: boolean } | null {
  if (relativeRaw.includes("\\")) return null
  if (relativeRaw.startsWith("/")) return null
  const directory = relativeRaw === "" || relativeRaw.endsWith("/")
  const rawParts = relativeRaw.split("/")
  if (directory) rawParts.pop()
  const parts: string[] = []
  let hasDotfile = false
  for (const raw of rawParts) {
    if (raw === "") return null
    let decoded: string
    if (raw.includes("%")) {
      try {
        decoded = decodeURIComponent(raw)
      } catch {
        return null
      }
    } else {
      decoded = raw
    }
    if (
      decoded === "" ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return null
    }
    if (!hasDotfile && decoded.charCodeAt(0) === 46) hasDotfile = true
    parts.push(decoded)
  }
  return { parts, directory, hasDotfile }
}

function normalizeAbsolute(input: string): string {
  const absolute = input.startsWith("/") ? input : `${process.cwd()}/${input}`
  const out: string[] = []
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      out.pop()
      continue
    }
    out.push(part)
  }
  return "/" + out.join("/")
}

function canonicalRoot(root: string): string {
  const lexical = normalizeAbsolute(root)
  const real = realpathDir(lexical)
  return stripTrailingSlash(real ?? lexical)
}

const MISSING_MTIME = 4503599627370495
const MAX_CACHE_ENTRIES = 1024

function tryResolveSync(path: string): string | null {
  try {
    return stripTrailingSlash(Bun.resolveSync(path, "/"))
  } catch {
    return null
  }
}

function realpathFile(path: string): string | null {
  try {
    const resolved = Bun.resolveSync(path, "/")
    if (resolved === path) return stripTrailingSlash(resolved)
    // Bun's resolver caches symlink targets per process; use the OS realpath
    // for symlinks so retargets are observed and cannot escape the root.
    return realpathSpawn(path)
  } catch {
    // Bun.resolveSync rejects filenames containing "?" (or missing files);
    // fall back to the OS realpath for those rare paths.
    return realpathSpawn(path)
  }
}

function realpathDir(path: string): string | null {
  return realpathSpawn(path)
}

function realpathSpawn(path: string): string | null {
  try {
    const proc = Bun.spawnSync(["realpath", path])
    if (proc.exitCode !== 0) return null
    const out = new TextDecoder().decode(proc.stdout).trim()
    return out === "" ? null : stripTrailingSlash(out)
  } catch {
    return null
  }
}

function stripTrailingSlash(path: string): string {
  if (path.length > 1 && path.endsWith("/")) {
    let end = path.length
    while (end > 1 && path.charCodeAt(end - 1) === 47) end--
    return path.slice(0, end)
  }
  return path
}

function isInsideRoot(path: string, root: string): boolean {
  if (root === "/") return path.startsWith("/")
  return path === root || path.startsWith(root + "/")
}

function isMissingError(error: unknown): boolean {
  if (error !== null && typeof error === "object") {
    const code = (error as { code?: unknown }).code
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ERR_MODULE_NOT_FOUND") {
      return true
    }
  }
  return false
}

function makeEtag(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false
  const trimmed = header.trim()
  if (trimmed === "*") return true
  const target = etag.replace(/^W\//, "")
  for (const part of trimmed.split(",")) {
    const tag = part.trim()
    if (!tag) continue
    if (tag === "*") return true
    if (tag.replace(/^W\//, "") === target) return true
  }
  return false
}

function parseRange(
  header: string,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const trimmed = header.trim()
  const eq = trimmed.indexOf("=")
  if (eq === -1) return null
  if (trimmed.slice(0, eq).trim().toLowerCase() !== "bytes") return null
  const spec = trimmed.slice(eq + 1).trim()
  if (spec === "" || spec.includes(",")) return null
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match) return null
  const startText = match[1] ?? ""
  const endText = match[2] ?? ""
  if (startText === "" && endText === "") return null
  if (size === 0) return "unsatisfiable"
  if (startText === "") {
    const suffix = Number(endText)
    if (!Number.isFinite(suffix) || suffix <= 0) return "unsatisfiable"
    const start = Math.max(0, size - Math.floor(suffix))
    return { start, end: size - 1 }
  }
  const start = Number(startText)
  if (!Number.isFinite(start) || start >= size) return "unsatisfiable"
  if (endText === "") return { start, end: size - 1 }
  const end = Number(endText)
  if (!Number.isFinite(end) || end < start) return "unsatisfiable"
  return { start, end: Math.min(end, size - 1) }
}

async function openBody(file: Bun.BunFile): Promise<ReadableStream<Uint8Array>> {
  const reader = file.stream().getReader()
  let first: { done: boolean; value?: Uint8Array }
  try {
    first = await reader.read()
  } catch (error) {
    try {
      reader.releaseLock()
    } catch {
      // ignore
    }
    throw error
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (first.done) {
        controller.close()
        try {
          reader.releaseLock()
        } catch {
          // ignore
        }
        return
      }
      controller.enqueue(first.value as Uint8Array)
    },
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          controller.close()
          try {
            reader.releaseLock()
          } catch {
            // ignore
          }
          return
        }
        controller.enqueue(next.value)
      } catch (error) {
        try {
          reader.releaseLock()
        } catch {
          // ignore
        }
        try {
          controller.error(error)
        } catch {
          // ignore
        }
      }
    },
    cancel(reason) {
      try {
        return reader
          .cancel(reason)
          .catch(() => {})
          .finally(() => {
            try {
              reader.releaseLock()
            } catch {
              // ignore
            }
          })
      } catch {
        return undefined
      }
    },
  })
}
