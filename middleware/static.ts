import type { Context, Handler, Middleware, Next } from "../index.ts"
import { markSingleNext } from "./internal.ts"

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
    return new Response("Not Found", {
      status: 404,
      headers: {
        "content-type": "text/plain;charset=utf-8",
        "cache-control": "no-store",
      },
    })
  }

  const badRequest = (): Response =>
    new Response("Bad Request", {
      status: 400,
      headers: {
        "content-type": "text/plain;charset=utf-8",
        "cache-control": "no-store",
      },
    })

  const miss = (ctx: Context<any>, next: Next<any> | undefined): Response | Promise<Response> => {
    if (next && fallthrough) return next(ctx)
    return notFoundResponse()
  }

  const handle = async (
    ctx: Context<any>,
    next: Next<any> | undefined,
    relativeRaw: string,
  ): Promise<Response> => {
    const decoded = decodeRelative(relativeRaw)
    if (decoded === null) return badRequest()
    const { parts, directory } = decoded
    if (parts.some((part) => part.startsWith("."))) {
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
    const file = Bun.file(candidate)
    let stat: Awaited<ReturnType<Bun.BunFile["stat"]>>
    try {
      stat = await file.stat()
    } catch (error) {
      if (isMissingError(error)) return miss(ctx, next)
      throw error
    }
    if (!stat.isFile()) return miss(ctx, next)

    const canonical = resolveExisting(candidate)
    if (canonical === null) return miss(ctx, next)
    if (!isInsideRoot(canonical, root)) return notFoundResponse()

    const servedFile = canonical === candidate ? file : Bun.file(canonical)
    const size = stat.size
    const etag = useEtag ? makeEtag(size, stat.mtimeMs) : null
    const headers = new Headers()
    headers.set("content-type", servedFile.type || "application/octet-stream")
    headers.set("content-length", String(size))
    headers.set("accept-ranges", "bytes")
    headers.set("cache-control", cacheControlFor(relativePath))
    headers.set("last-modified", new Date(stat.mtimeMs).toUTCString())
    if (etag !== null) headers.set("etag", etag)
    const extra =
      typeof headersOption === "function" ? headersOption(relativePath) : headersOption
    if (extra) {
      for (const [name, value] of Object.entries(extra)) headers.set(name, value)
    }

    const method = ctx.req.method
    if (etag !== null && matchesIfNoneMatch(ctx.req.headers.get("if-none-match"), etag)) {
      const notModified = new Headers(headers)
      notModified.delete("content-length")
      notModified.delete("content-type")
      return new Response(null, { status: 304, headers: notModified })
    }

    let range: { start: number; end: number } | "unsatisfiable" | null = null
    const rangeHeader = ctx.req.headers.get("range")
    if (rangeHeader !== null) range = parseRange(rangeHeader, size)
    if (range === "unsatisfiable") {
      const headers416 = new Headers(headers)
      headers416.set("content-range", `bytes */${size}`)
      headers416.delete("content-length")
      headers416.delete("content-type")
      return new Response(null, { status: 416, headers: headers416 })
    }

    let status = 200
    if (range !== null) {
      status = 206
      headers.set("content-range", `bytes ${range.start}-${range.end}/${size}`)
      headers.set("content-length", String(range.end - range.start + 1))
    }
    if (method === "HEAD") {
      return new Response(null, { status, headers })
    }

    const bodyFile =
      range !== null ? servedFile.slice(range.start, range.end + 1) : servedFile
    let body: ReadableStream<Uint8Array>
    try {
      body = await openBody(bodyFile)
    } catch (error) {
      if (isMissingError(error)) return miss(ctx, next)
      throw error
    }
    return new Response(body, { status, headers })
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
    return handle(ctx, next, relativeRaw)
  }) as ServeStaticHandler

  return markSingleNext(middleware) as ServeStaticHandler
}

function normalizePrefix(prefix: unknown): string | null {
  if (typeof prefix !== "string" || !prefix.startsWith("/")) return null
  const normalized = prefix.replace(/\/{2,}/g, "/").replace(/\/+$/, "")
  return normalized === "" ? "/" : normalized
}

function requestPathname(req: Request): string | null {
  try {
    return new URL(req.url).pathname
  } catch {
    return null
  }
}

function relativeUnderPrefix(pathname: string, prefix: string): string | null {
  if (prefix === "/") return pathname.startsWith("/") ? pathname.slice(1) : null
  if (pathname === prefix) return ""
  if (pathname.startsWith(prefix + "/")) return pathname.slice(prefix.length + 1)
  return null
}

function decodeRelative(
  relativeRaw: string,
): { parts: string[]; directory: boolean } | null {
  if (relativeRaw.includes("\\")) return null
  if (relativeRaw.startsWith("/")) return null
  const directory = relativeRaw === "" || relativeRaw.endsWith("/")
  const rawParts = relativeRaw.split("/")
  if (directory) rawParts.pop()
  const parts: string[] = []
  for (const raw of rawParts) {
    if (raw === "") return null
    let decoded: string
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      return null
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
    parts.push(decoded)
  }
  return { parts, directory }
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
  const real = realpath(lexical)
  return stripTrailingSlash(real ?? lexical)
}

function resolveExisting(path: string): string | null {
  try {
    return stripTrailingSlash(Bun.resolveSync(path, "/"))
  } catch {
    return realpath(path)
  }
}

function realpath(path: string): string | null {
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
