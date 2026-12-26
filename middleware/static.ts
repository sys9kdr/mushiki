import type { Context, Handler, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"
import {
  canonicalRoot,
  captureDirIdentities,
  isInsideRoot,
  isMissingError,
  makeEtag,
  MISSING_MTIME,
  prepareFileResponse,
  realpathFile,
  resolveCacheControl,
  sameStatIdentity,
  statIdentity,
  verifyDirIdentities,
  type DirIdentity,
  type PreparedFile,
  type StatIdentity,
} from "./file-shared.ts"

const MAX_CACHE_ENTRIES = 1024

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
  const rootPrefix = root === "/" ? "" : root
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
    identity: StatIdentity
    dirs: DirIdentity[]
    opened: boolean
    /** Prebuilt full response headers when both resolvers are static. */
    headers: Headers | null
    /** Invariant headers used to build per-request headers for resolvers. */
    baseHeaders: Headers | null
  }
  type Prepared = PreparedFile

  // Metadata cache keyed by candidate path. Fresh stat identity (device,
  // inode, ctime, size, mtime) plus the canonical ancestor directory chain
  // validate each entry, so symlink retargets and directory swaps fall back to
  // an OS realpath check. Only native Bun files are cached.
  const cache = new Map<string, StaticMeta>()

  const remember = (candidate: string, meta: StaticMeta): void => {
    if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(candidate)) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(candidate, meta)
  }

  const cacheControlFor: (relativePath: string) => string =
    typeof cacheControlOption === "function"
      ? cacheControlOption
      : (() => {
          const value = resolveCacheControl(cacheControlOption, maxAge, immutable)
          return () => value
        })()

  const notFoundResponse: () => Response = notFoundOption
    ? () => {
        const response = notFoundOption()
        if (!(response instanceof Response)) {
          throw new TypeError("serveStatic notFound must return a Response")
        }
        return response
      }
    : () => errorResponse(404, "Not Found")

  const badRequest = (): Response => errorResponse(400, "Bad Request")

  const passOrNotFound = (
    ctx: Context<any>,
    next: Next<any> | undefined,
  ): Response | Promise<Response> => (next ? next(ctx) : notFoundResponse())

  const miss: (
    ctx: Context<any>,
    next: Next<any> | undefined,
  ) => Response | Promise<Response> = fallthrough
    ? passOrNotFound
    : () => notFoundResponse()

  const dynamicCacheControl = typeof cacheControlOption === "function"
  const dynamicExtraHeaders = typeof headersOption === "function"
  const hasStaticResolvers = !dynamicCacheControl && !dynamicExtraHeaders

  const applyExtraHeaders: (headers: Headers, relativePath: string) => void = dynamicExtraHeaders
    ? (headers, relativePath) => {
        const extra = (headersOption as (path: string) => Record<string, string> | undefined)(
          relativePath,
        )
        if (extra) {
          for (const [name, value] of Object.entries(extra)) headers.set(name, value)
        }
      }
    : headersOption === undefined
      ? () => {}
      : (() => {
          const entries = Object.entries(headersOption as Record<string, string>)
          return (headers: Headers) => {
            for (const [name, value] of entries) headers.set(name, value)
          }
        })()

  // With static resolvers meta.headers is a shared, prebuilt Headers instance
  // that must not be mutated (Response copies it); with function resolvers a
  // fresh instance is built for each request.
  const prepare: (
    ctx: Context<any>,
    meta: StaticMeta,
    relativePath: string,
  ) => Prepared = hasStaticResolvers
    ? (ctx, meta, _relativePath) =>
        prepareFileResponse(
          ctx.req,
          meta.size,
          meta.etag,
          meta.headers!,
          (headers) => new Headers(headers),
        )
    : (ctx, meta, relativePath) => {
        const headers = new Headers(meta.baseHeaders!)
        headers.set("cache-control", cacheControlFor(relativePath))
        applyExtraHeaders(headers, relativePath)
        return prepareFileResponse(
          ctx.req,
          meta.size,
          meta.etag,
          headers,
          (value) => value,
        )
      }

  type MakeMeta = (
    canonical: string,
    size: number,
    mtimeMs: number,
    contentType: string,
    identity: StatIdentity,
    dirs: DirIdentity[],
    relativePath: string,
  ) => StaticMeta

  const makeMeta: MakeMeta = hasStaticResolvers
    ? (canonical, size, mtimeMs, contentType, identity, dirs, relativePath) => {
        const lastModified = new Date(mtimeMs).toUTCString()
        const etag = useEtag ? makeEtag(size, mtimeMs) : null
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
          identity,
          dirs,
          opened: false,
          headers,
          baseHeaders: null,
        }
      }
    : (canonical, size, mtimeMs, contentType, identity, dirs) => {
        const lastModified = new Date(mtimeMs).toUTCString()
        const etag = useEtag ? makeEtag(size, mtimeMs) : null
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
          identity,
          dirs,
          opened: false,
          headers: null,
          baseHeaders,
        }
      }

  const serveWarm = async (
    ctx: Context<any>,
    next: Next<any> | undefined,
    method: string,
    relativePath: string,
    candidate: string,
  ): Promise<Response | null> => {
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

    let stat: Awaited<ReturnType<Bun.BunFile["stat"]>>
    try {
      stat = await file.stat()
    } catch {
      cache.delete(candidate)
      return null
    }
    if (!stat.isFile()) {
      cache.delete(candidate)
      return null
    }
    const identity = statIdentity(stat)
    if (identity === null || !sameStatIdentity(meta.identity, identity)) {
      cache.delete(candidate)
      return null
    }
    if (!(await verifyDirIdentities(meta.dirs))) {
      cache.delete(candidate)
      return null
    }
    if (!isInsideRoot(meta.canonical, root)) {
      cache.delete(candidate)
      return miss(ctx, next)
    }
    if (!meta.opened && method !== "HEAD") return null

    const servedFile = Bun.file(meta.canonical)
    const prepared = prepare(ctx, meta, relativePath)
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

    const canonical = realpathFile(candidate)
    if (canonical === null) {
      cache.delete(candidate)
      return miss(ctx, next)
    }
    if (!isInsideRoot(canonical, root)) {
      cache.delete(candidate)
      return notFoundResponse()
    }
    const dirs = await captureDirIdentities(root, canonical)
    if (dirs === null) {
      cache.delete(candidate)
      return miss(ctx, next)
    }
    const identity = statIdentity(stat)
    const metaIdentity = identity ?? {
      dev: 0,
      ino: 0,
      ctimeMs: 0,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    }
    const cacheable = native && identity !== null

    const servedFile = canonical === candidate ? file : Bun.file(canonical)
    const meta = makeMeta(
      canonical,
      stat.size,
      stat.mtimeMs,
      servedFile.type || "application/octet-stream",
      metaIdentity,
      dirs,
      relativePath,
    )
    const prepared = prepare(ctx, meta, relativePath)
    if (prepared instanceof Response) {
      if (cacheable) remember(candidate, meta)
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
    if (cacheable) {
      meta.opened = true
      remember(candidate, meta)
    }
    return new Response(body, { status: prepared.status, headers: prepared.headers })
  }

  const stripPrefix: (pathname: string) => string | null =
    prefix === "/"
      ? (pathname) => (pathname.startsWith("/") ? pathname.slice(1) : null)
      : (() => {
          const prefixSlash = prefix + "/"
          const prefixLength = prefix.length + 1
          return (pathname: string) => {
            if (pathname === prefix) return ""
            if (pathname.startsWith(prefixSlash)) return pathname.slice(prefixLength)
            return null
          }
        })()

  const dotfileResponse:
    | ((ctx: Context<any>, next: Next<any> | undefined) => Response | Promise<Response>)
    | null =
    dotfiles === "allow"
      ? null
      : dotfiles === "deny"
        ? () => notFoundResponse()
        : (ctx, next) => miss(ctx, next)

  const applyIndex: ((parts: string[]) => void) | null =
    indexParts === null
      ? null
      : (() => {
          const partsToAppend = indexParts
          return (parts: string[]) => {
            for (let i = 0; i < partsToAppend.length; i++) {
              parts.push(partsToAppend[i]!)
            }
          }
        })()

  const middleware = (async (ctx: Context<any>, next?: Next<any>) => {
    const method = ctx.req.method
    if (method !== "GET" && method !== "HEAD") {
      return next ? next(ctx) : notFoundResponse()
    }
    const pathname = requestPathname(ctx.req)
    if (pathname === null) return badRequest()
    const relativeRaw = stripPrefix(pathname)
    if (relativeRaw === null) {
      return next ? next(ctx) : notFoundResponse()
    }
    const decoded = decodeRelative(relativeRaw)
    if (decoded === null) return badRequest()
    const { parts, directory, hasDotfile } = decoded
    if (hasDotfile && dotfileResponse !== null) {
      return dotfileResponse(ctx, next)
    }
    if (directory) {
      if (applyIndex === null) return miss(ctx, next)
      applyIndex(parts)
    }
    if (parts.length === 0) return miss(ctx, next)

    const relativePath = parts.join("/")
    const candidate = `${rootPrefix}/${relativePath}`
    const warm = await serveWarm(ctx, next, method, relativePath, candidate)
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
