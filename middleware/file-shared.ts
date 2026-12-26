/**
 * Shared filesystem, conditional-request, and Range helpers for the
 * `serveStatic()` middleware and the single-file `file()` helper.
 *
 * Internal module: not part of the public package exports.
 */

export const MISSING_MTIME = 4503599627370495

export function normalizeAbsolute(input: string): string {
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

export function canonicalRoot(root: string): string {
  const lexical = normalizeAbsolute(root)
  const real = realpathDir(lexical)
  return stripTrailingSlash(real ?? lexical)
}

export function realpathFile(path: string): string | null {
  if (path.includes("\0")) return null
  return realpathSpawn(path)
}

export function realpathDir(path: string): string | null {
  return realpathFile(path)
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

export function stripTrailingSlash(path: string): string {
  if (path.length > 1 && path.endsWith("/")) {
    let end = path.length
    while (end > 1 && path.charCodeAt(end - 1) === 47) end--
    return path.slice(0, end)
  }
  return path
}

export function isInsideRoot(path: string, root: string): boolean {
  if (root === "/") return path.startsWith("/")
  return path === root || path.startsWith(root + "/")
}

export type StatIdentity = {
  dev: number
  ino: number
  ctimeMs: number
  size: number
  mtimeMs: number
}

export type DirIdentity = {
  path: string
  dev: number
  ino: number
  ctimeMs: number
}

export function statIdentity(stat: {
  dev?: number
  ino?: number
  ctimeMs?: number
  size: number
  mtimeMs: number
}): StatIdentity | null {
  if (
    typeof stat.dev !== "number" ||
    typeof stat.ino !== "number" ||
    typeof stat.ctimeMs !== "number"
  ) {
    return null
  }
  return {
    dev: stat.dev,
    ino: stat.ino,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  }
}

export function sameStatIdentity(a: StatIdentity, b: StatIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.ctimeMs === b.ctimeMs &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs
  )
}

function ancestorPaths(root: string, canonical: string): string[] | null {
  if (!isInsideRoot(canonical, root)) return null
  const dirs = [root]
  let relative: string
  if (root === "/") relative = canonical === "/" ? "" : canonical.slice(1)
  else relative = canonical === root ? "" : canonical.slice(root.length + 1)
  const parts = relative === "" ? [] : relative.split("/")
  if (parts.length > 0) parts.pop()
  let current = root
  for (const part of parts) {
    if (part === "") continue
    current = current === "/" ? `/${part}` : `${current}/${part}`
    dirs.push(current)
  }
  return dirs
}

export async function captureDirIdentities(
  root: string,
  canonical: string,
): Promise<DirIdentity[] | null> {
  const paths = ancestorPaths(root, canonical)
  if (paths === null) return null
  try {
    const stats = await Promise.all(paths.map((path) => Bun.file(path).stat()))
    const out: DirIdentity[] = []
    for (let i = 0; i < paths.length; i++) {
      const stat = stats[i]!
      if (!stat.isDirectory()) return null
      if (
        typeof stat.dev !== "number" ||
        typeof stat.ino !== "number" ||
        typeof stat.ctimeMs !== "number"
      ) {
        return null
      }
      out.push({
        path: paths[i]!,
        dev: stat.dev,
        ino: stat.ino,
        ctimeMs: stat.ctimeMs,
      })
    }
    return out
  } catch {
    return null
  }
}

export async function verifyDirIdentities(entries: DirIdentity[]): Promise<boolean> {
  try {
    const stats = await Promise.all(entries.map((entry) => Bun.file(entry.path).stat()))
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      const stat = stats[i]!
      if (
        !stat.isDirectory() ||
        stat.dev !== entry.dev ||
        stat.ino !== entry.ino ||
        stat.ctimeMs !== entry.ctimeMs
      ) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

export function isMissingError(error: unknown): boolean {
  if (error !== null && typeof error === "object") {
    const code = (error as { code?: unknown }).code
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ERR_MODULE_NOT_FOUND") {
      return true
    }
  }
  return false
}

export function makeEtag(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`
}

export function resolveCacheControl(
  cacheControl: string | undefined,
  maxAge: number | undefined,
  immutable: boolean,
): string {
  if (typeof cacheControl === "string") return cacheControl
  if (maxAge !== undefined) {
    return `public, max-age=${Math.floor(maxAge)}${immutable ? ", immutable" : ""}`
  }
  return immutable
    ? "public, max-age=0, immutable"
    : "public, max-age=0, must-revalidate"
}

export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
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

export type PreparedFile =
  | Response
  | {
      status: number
      headers: Headers
      range: { start: number; end: number } | null
    }

export function prepareFileResponse(
  req: Request,
  size: number,
  etag: string | null,
  headers: Headers,
  mutable: (headers: Headers) => Headers,
): PreparedFile {
  if (etag !== null && matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) {
    const notModified = mutable(headers)
    notModified.delete("content-length")
    notModified.delete("content-type")
    return new Response(null, { status: 304, headers: notModified })
  }
  const rangeHeader = req.headers.get("range")
  const range = rangeHeader === null ? null : parseRange(rangeHeader, size)
  if (range === "unsatisfiable") {
    const headers416 = mutable(headers)
    headers416.set("content-range", `bytes */${size}`)
    headers416.delete("content-length")
    headers416.delete("content-type")
    return new Response(null, { status: 416, headers: headers416 })
  }
  let status = 200
  let responseHeaders = headers
  if (range !== null) {
    status = 206
    responseHeaders = mutable(headers)
    responseHeaders.set("content-range", `bytes ${range.start}-${range.end}/${size}`)
    responseHeaders.set("content-length", String(range.end - range.start + 1))
  }
  if (req.method === "HEAD") {
    return new Response(null, { status, headers: responseHeaders })
  }
  return { status, headers: responseHeaders, range }
}

export function parseRange(
  header: string,
  size: number,
  lenient = false,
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
  if (!Number.isFinite(start)) return lenient ? null : "unsatisfiable"
  if (start >= size) return "unsatisfiable"
  if (endText === "") return { start, end: size - 1 }
  const end = Number(endText)
  if (!Number.isFinite(end) || end < start) {
    return lenient ? null : "unsatisfiable"
  }
  return { start, end: Math.min(end, size - 1) }
}
