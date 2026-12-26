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

import {
  captureDirIdentities,
  isInsideRoot,
  isMissingError,
  matchesIfNoneMatch,
  normalizeAbsolute,
  parseRange,
  realpathDir,
  realpathFile,
  sameStatIdentity,
  statIdentity,
  stripTrailingSlash,
  verifyDirIdentities,
  type DirIdentity,
  type StatIdentity,
} from "./file-shared.ts"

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

type FileStat = Awaited<ReturnType<Bun.BunFile["stat"]>>

type DirMeta = {
  canonical: string
  size: number
  mtimeMs: number
  etag: string
  identity: StatIdentity
  dirs: DirIdentity[]
  headers: Headers
}

type CanonicalDirMeta = {
  canonical: string
  identity: StatIdentity
  dirs: DirIdentity[]
}

const MISSING_MTIME = 4503599627370495
const MAX_CACHE_ENTRIES = 1024
const META_CACHE = new WeakMap<object, Map<string, DirMeta>>()
const DIR_CACHE = new WeakMap<object, Map<string, CanonicalDirMeta>>()

function metaCacheForRoute(route: Bun.Serve.DirectoryRouteOptions): Map<string, DirMeta> {
  let cache = META_CACHE.get(route)
  if (cache === undefined) {
    cache = new Map()
    META_CACHE.set(route, cache)
  }
  return cache
}

function dirCacheForRoute(
  route: Bun.Serve.DirectoryRouteOptions,
): Map<string, CanonicalDirMeta> {
  let cache = DIR_CACHE.get(route)
  if (cache === undefined) {
    cache = new Map()
    DIR_CACHE.set(route, cache)
  }
  return cache
}

function rememberEntry<T>(cache: Map<string, T>, candidate: string, meta: T): void {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(candidate)) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(candidate, meta)
}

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
  const cache = metaCacheForRoute(route)
  if (!directory) {
    const warm = await serveFileWarm(cache, candidate, req, root)
    if (warm !== null) return warm
  }
  const stat = await statPath(candidate)
  if (stat === null) {
    cache.delete(candidate)
    return notFound()
  }

  if (stat.isDirectory()) {
    cache.delete(candidate)
    if (!directory) {
      return new Response(null, {
        status: 301,
        headers: { location: `${pathname}/${search}` },
      })
    }
    const canonicalDir = await resolveDirectoryCanonical(
      dirCacheForRoute(route),
      candidate,
      stat,
      root,
    )
    if (canonicalDir === null) return notFound()
    const indexCandidate = joinPath(canonicalDir, "index.html")
    const warmIndex = await serveFileWarm(cache, indexCandidate, req, root)
    if (warmIndex !== null) return warmIndex
    const indexStat = await statPath(indexCandidate)
    if (indexStat === null || !indexStat.isFile()) {
      cache.delete(indexCandidate)
      return notFound()
    }
    return serveFile(cache, indexCandidate, indexStat, req, root)
  }

  if (!stat.isFile() || directory) {
    cache.delete(candidate)
    return notFound()
  }
  return serveFile(cache, candidate, stat, req, root)
}

async function resolveDirectoryCanonical(
  cache: Map<string, CanonicalDirMeta>,
  candidate: string,
  stat: FileStat,
  root: string,
): Promise<string | null> {
  const identity = statIdentity(stat)
  if (identity !== null) {
    const cached = cache.get(candidate)
    if (
      cached !== undefined &&
      sameStatIdentity(cached.identity, identity) &&
      isInsideRoot(cached.canonical, root) &&
      (await verifyDirIdentities(cached.dirs))
    ) {
      return cached.canonical
    }
  }
  const canonical = realpathDir(candidate)
  if (canonical === null || !isInsideRoot(canonical, root)) {
    cache.delete(candidate)
    return null
  }
  const dirs = await captureDirIdentities(root, canonical)
  if (dirs === null) {
    cache.delete(candidate)
    return null
  }
  if (identity !== null) {
    rememberEntry(cache, candidate, { canonical, identity, dirs })
  } else {
    cache.delete(candidate)
  }
  return canonical
}

// Warm path: validate cached metadata with Bun.file's sync size/lastModified
// probes and re-check canonical resolution so changes, deletions, directory
// conversions, and symlink retargets cannot serve stale or escaping content.
async function serveFileWarm(
  cache: Map<string, DirMeta>,
  candidate: string,
  req: Request,
  root: string,
): Promise<Response | null> {
  const meta = cache.get(candidate)
  if (meta === undefined) return null
  const file = Bun.file(candidate)
  if (!(file instanceof Blob)) return null
  const mtimeMs = file.lastModified
  if (mtimeMs === MISSING_MTIME) {
    cache.delete(candidate)
    return notFound()
  }
  if (meta.size !== file.size || meta.mtimeMs !== mtimeMs) return null

  let stat: FileStat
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
    return notFound()
  }
  const servedFile = Bun.file(meta.canonical)
  return respondWithMeta(meta, servedFile, req)
}

async function serveFile(
  cache: Map<string, DirMeta>,
  candidate: string,
  stat: FileStat,
  req: Request,
  root: string,
): Promise<Response> {
  const canonical = realpathFile(candidate)
  if (canonical === null || !isInsideRoot(canonical, root)) {
    cache.delete(candidate)
    return notFound()
  }
  const dirs = await captureDirIdentities(root, canonical)
  if (dirs === null) {
    cache.delete(candidate)
    return notFound()
  }
  const identity = statIdentity(stat)
  const metaIdentity = identity ?? {
    dev: 0,
    ino: 0,
    ctimeMs: 0,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  }

  const file = Bun.file(canonical)
  const native = file instanceof Blob
  const size = stat.size
  const mtimeMs = Math.floor(stat.mtimeMs)
  const contentType = file.type || "application/octet-stream"
  const lastModified = new Date(stat.mtimeMs).toUTCString()
  const etag = `W/"${size.toString(16)}-${Math.floor(stat.mtimeMs / 1000).toString(16)}"`

  const headers = new Headers()
  headers.set("content-type", contentType)
  headers.set("etag", etag)
  headers.set("last-modified", lastModified)
  headers.set("accept-ranges", "bytes")
  headers.set("content-length", String(size))

  const meta: DirMeta = {
    canonical,
    size,
    mtimeMs,
    etag,
    identity: metaIdentity,
    dirs,
    headers,
  }
  if (native && identity !== null) rememberEntry(cache, candidate, meta)
  return respondWithMeta(meta, file, req)
}

function respondWithMeta(meta: DirMeta, file: Bun.BunFile, req: Request): Response {
  if (notModified(req, meta.etag, meta.mtimeMs)) {
    const headers = new Headers(meta.headers)
    headers.delete("accept-ranges")
    headers.delete("content-length")
    return new Response(null, { status: 304, headers })
  }

  const rangeHeader = req.headers.get("range")
  const range =
    rangeHeader === null ? null : parseRange(rangeHeader, meta.size, true)
  if (range === "unsatisfiable") {
    const headers = new Headers(meta.headers)
    headers.set("content-length", "0")
    headers.set("content-range", `bytes */${meta.size}`)
    return new Response(null, { status: 416, headers })
  }

  let status = 200
  let headers = meta.headers
  let bodyFile = file
  if (range !== null) {
    status = 206
    headers = new Headers(meta.headers)
    headers.set("content-range", `bytes ${range.start}-${range.end}/${meta.size}`)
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

async function statPath(path: string): Promise<FileStat | null> {
  const file = Bun.file(path)
  if (file instanceof Blob && file.lastModified === MISSING_MTIME) return null
  try {
    return await file.stat()
  } catch (error) {
    if (isMissingError(error)) return null
    throw error
  }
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

function joinPath(root: string, relative: string): string {
  return root === "/" ? `/${relative}` : `${root}/${relative}`
}
