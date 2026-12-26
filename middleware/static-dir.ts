/**
 * Bun-native static directory routes.
 *
 * `staticDir()` returns Bun's `{ dir, statCache? }` route value, which
 * `Bun.serve()` serves directly from its router (no per-request JavaScript).
 * When a route value has middleware attached, or is dispatched through
 * `app.request()`, the JS fallback below mirrors Bun's native semantics:
 * canonical-path checks, kernel-equivalent symlink containment, weak ETags,
 * conditional GET, single Range requests, directory index/redirect, and 404s.
 */

/** Options accepted by `staticDir()` (Bun's directory route options minus `dir`). */
export type StaticDirOptions = Omit<Bun.Serve.DirectoryRouteOptions, "dir">

/**
 * Build a Bun-native directory route value for `app.get("/assets/*", ...)`.
 *
 * The route pattern must end in `/*`. On the zero-middleware path this object
 * is passed to `Bun.serve()` untouched, so Bun's router handles containment,
 * ETag/Last-Modified, Range, `index.html`, trailing-slash redirects, and 404s.
 */
export function staticDir(
  dir: string,
  options: StaticDirOptions = {},
): Bun.Serve.DirectoryRouteOptions {
  if (typeof dir !== "string" || dir.length === 0) {
    throw new TypeError("staticDir dir must be a non-empty string")
  }
  if (options === null || typeof options !== "object") {
    throw new TypeError("staticDir options must be an object")
  }
  const statCache = options.statCache
  if (statCache !== undefined && typeof statCache !== "boolean") {
    throw new TypeError("staticDir statCache must be a boolean")
  }
  return statCache === undefined ? { dir } : { dir, statCache }
}

/** True for a Bun directory route value (`{ dir }`), excluding Response/Blob. */
export function isStaticDirRoute(
  value: unknown,
): value is Bun.Serve.DirectoryRouteOptions {
  if (typeof value !== "object" || value === null) return false
  if (value instanceof Response || value instanceof Blob) return false
  return typeof (value as { dir?: unknown }).dir === "string"
}

type FileStat = Awaited<ReturnType<Bun.BunFile["stat"]>>

/**
 * Serve a directory route value in JavaScript. Used by `app.request()` and
 * middleware-wrapped routes; the native `Bun.serve()` path never calls this.
 */
export async function serveStaticDirRoute(
  route: Bun.Serve.DirectoryRouteOptions,
  req: Request,
  pattern: string,
): Promise<Response> {
  let pathname: string
  let search: string
  try {
    const url = new URL(req.url)
    pathname = url.pathname
    search = url.search
  } catch {
    return notFound()
  }
  while (pathname.length > 1 && pathname.charCodeAt(1) === 47) {
    pathname = pathname.slice(1)
  }
  if (!pattern.endsWith("/*")) return notFound()
  const base = pattern.slice(0, -2)
  if (base.includes(":") || base.includes("*")) return notFound()
  let relativeRaw: string
  if (base === "") {
    if (!pathname.startsWith("/")) return notFound()
    relativeRaw = pathname.slice(1)
  } else {
    if (!pathname.startsWith(base + "/")) return notFound()
    relativeRaw = pathname.slice(base.length + 1)
  }
  const decoded = decodeNativeRelative(relativeRaw)
  if (decoded === null) return notFound()
  const { segments, directory } = decoded
  if (segments.length === 0 && !directory) return notFound()

  const root = canonicalRootForRoute(route)
  if (root === null) return notFound()
  const candidate =
    segments.length === 0 ? root : joinPath(root, segments.join("/"))
  const stat = await statPath(candidate)
  if (stat === null) return notFound()

  if (stat.isDirectory()) {
    if (!directory) {
      return new Response(null, {
        status: 301,
        headers: { location: `${pathname}/${search}` },
      })
    }
    const canonicalDir = realpathDir(candidate)
    if (canonicalDir === null || !isInsideRoot(canonicalDir, root)) {
      return notFound()
    }
    const indexCandidate = joinPath(canonicalDir, "index.html")
    const indexStat = await statPath(indexCandidate)
    if (indexStat === null || !indexStat.isFile()) return notFound()
    return serveFile(indexCandidate, indexStat, req, root)
  }

  if (!stat.isFile() || directory) return notFound()
  return serveFile(candidate, stat, req, root)
}

async function serveFile(
  candidate: string,
  stat: FileStat,
  req: Request,
  root: string,
): Promise<Response> {
  const canonical = realpathFile(candidate)
  if (canonical === null || !isInsideRoot(canonical, root)) return notFound()

  const file = Bun.file(canonical)
  const size = stat.size
  const mtimeMs = stat.mtimeMs
  const contentType = file.type || "application/octet-stream"
  const lastModified = new Date(mtimeMs).toUTCString()
  const etag = `W/"${size.toString(16)}-${Math.floor(mtimeMs / 1000).toString(16)}"`

  const baseHeaders = new Headers()
  baseHeaders.set("content-type", contentType)
  baseHeaders.set("etag", etag)
  baseHeaders.set("last-modified", lastModified)

  if (notModified(req, etag, mtimeMs)) {
    return new Response(null, { status: 304, headers: baseHeaders })
  }

  const headers = new Headers(baseHeaders)
  headers.set("accept-ranges", "bytes")
  headers.set("content-length", String(size))

  const rangeHeader = req.headers.get("range")
  const range = rangeHeader === null ? null : parseRange(rangeHeader, size)
  if (range === "unsatisfiable") {
    headers.set("content-length", "0")
    headers.set("content-range", `bytes */${size}`)
    return new Response(null, { status: 416, headers })
  }

  let status = 200
  let bodyFile = file
  if (range !== null) {
    status = 206
    headers.set("content-range", `bytes ${range.start}-${range.end}/${size}`)
    headers.set("content-length", String(range.end - range.start + 1))
    bodyFile = file.slice(range.start, range.end + 1)
  }
  if (req.method === "HEAD") {
    return new Response(null, { status, headers })
  }
  return new Response(bodyFile, { status, headers })
}

function notFound(): Response {
  return new Response(null, { status: 404 })
}

function decodeNativeRelative(
  relativeRaw: string,
): { segments: string[]; directory: boolean } | null {
  const directory = relativeRaw === "" || relativeRaw.endsWith("/")
  if (relativeRaw === "") return { segments: [], directory: true }
  const rawParts = relativeRaw.split("/")
  if (directory) rawParts.pop()
  const segments: string[] = []
  for (const raw of rawParts) {
    if (raw === "") return null
    if (raw === "." || raw === "..") return null
    if (!isCanonicalEncoding(raw)) return null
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
    segments.push(decoded)
  }
  return { segments, directory }
}

/**
 * Reject percent escapes of characters that may appear literally in a path
 * segment (`pchar`), plus `/`, `\`, and NUL, matching Bun's canonical check.
 */
function isCanonicalEncoding(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) !== 37) continue
    if (i + 2 >= raw.length) return false
    const hi = hexValue(raw.charCodeAt(i + 1))
    const lo = hexValue(raw.charCodeAt(i + 2))
    if (hi < 0 || lo < 0) return false
    const byte = (hi << 4) | lo
    if (byte === 0x2f || byte === 0x5c || byte === 0x00) return false
    if (isLiteralPathByte(byte)) return false
    i += 2
  }
  return true
}

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 65 && code <= 70) return code - 55
  if (code >= 97 && code <= 102) return code - 87
  return -1
}

function isLiteralPathByte(byte: number): boolean {
  if (byte >= 48 && byte <= 57) return true
  if (byte >= 65 && byte <= 90) return true
  if (byte >= 97 && byte <= 122) return true
  switch (byte) {
    case 0x2d: // -
    case 0x2e: // .
    case 0x5f: // _
    case 0x7e: // ~
    case 0x21: // !
    case 0x24: // $
    case 0x26: // &
    case 0x27: // '
    case 0x28: // (
    case 0x29: // )
    case 0x2a: // *
    case 0x2b: // +
    case 0x2c: // ,
    case 0x3b: // ;
    case 0x3d: // =
    case 0x3a: // :
    case 0x40: // @
      return true
    default:
      return false
  }
}

function notModified(req: Request, etag: string, mtimeMs: number): boolean {
  const ifNoneMatch = req.headers.get("if-none-match")
  if (ifNoneMatch !== null) return matchesIfNoneMatch(ifNoneMatch, etag)
  const ifModifiedSince = req.headers.get("if-modified-since")
  if (ifModifiedSince !== null) {
    const since = Date.parse(ifModifiedSince)
    if (!Number.isNaN(since)) {
      return Math.floor(mtimeMs / 1000) <= Math.floor(since / 1000)
    }
  }
  return false
}

function matchesIfNoneMatch(header: string, etag: string): boolean {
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
  if (!Number.isFinite(start)) return null
  if (start >= size) return "unsatisfiable"
  if (endText === "") return { start, end: size - 1 }
  const end = Number(endText)
  if (!Number.isFinite(end) || end < start) return null
  return { start, end: Math.min(end, size - 1) }
}

async function statPath(path: string): Promise<FileStat | null> {
  try {
    return await Bun.file(path).stat()
  } catch (error) {
    if (isMissingError(error)) return null
    throw error
  }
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

const ROOT_CACHE = new WeakMap<object, string | null>()

function canonicalRootForRoute(route: Bun.Serve.DirectoryRouteOptions): string | null {
  const cached = ROOT_CACHE.get(route)
  if (cached !== undefined || ROOT_CACHE.has(route)) return cached ?? null
  const root = canonicalRoot(route.dir)
  ROOT_CACHE.set(route, root)
  return root
}

function canonicalRoot(dir: string): string | null {
  const lexical = normalizeAbsolute(dir)
  const real = realpathDir(lexical)
  if (real === null) return null
  return stripTrailingSlash(real)
}

// Files (including symlinks) resolve through Bun's native resolver without
// spawning a process. Directories are not modules, so they use the OS
// realpath once (root is cached above; directory index requests are rare).
function realpathFile(path: string): string | null {
  try {
    const resolved = Bun.resolveSync(path, "/")
    if (resolved === path) return stripTrailingSlash(resolved)
    // Symlink: use OS realpath so retargets are not hidden by Bun's resolver
    // cache.
    return realpathDir(path)
  } catch {
    // Missing files and filenames containing "?" fall back to OS realpath.
    return realpathDir(path)
  }
}

function realpathDir(path: string): string | null {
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

function joinPath(root: string, relative: string): string {
  return root === "/" ? `/${relative}` : `${root}/${relative}`
}

function isInsideRoot(path: string, root: string): boolean {
  if (root === "/") return path.startsWith("/")
  return path === root || path.startsWith(root + "/")
}
