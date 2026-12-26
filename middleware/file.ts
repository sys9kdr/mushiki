/**
 * Zero-copy single-file response helper.
 *
 * `file(input, options?)` returns a Mushiki route handler that serves one
 * file through `Bun.file()`/`BunFile.slice()`. Bodies are never buffered,
 * cloned, or tee'd. Path inputs require a `root` for strict containment (or an
 * explicit `trusted: true` opt-out); `BunFile` inputs are caller-resolved
 * handles and are treated as trusted.
 */

import type { Context } from "../index.ts"
import type { TypedResponse } from "./response.ts"
import { errorResponse } from "./http-error.ts"
import {
  canonicalRoot,
  isInsideRoot,
  isMissingError,
  makeEtag,
  MISSING_MTIME,
  normalizeAbsolute,
  prepareFileResponse,
  realpathFile,
  resolveCacheControl,
} from "./file-shared.ts"

export type FileInput = string | Bun.BunFile

/**
 * A route handler that serves a file and returns a `TypedResponse<Blob>` so
 * route-map and RPC client response inference sees a `Blob` body.
 */
export type FileHandler = (ctx: Context<any>) => Promise<TypedResponse<Blob>>

export type FileOptions = {
  /**
   * Base directory for strict path containment. Required for string path
   * inputs unless `trusted: true` is set. Ignored for `BunFile` inputs.
   */
  root?: string
  /**
   * Trust a string path without `root` containment. Only use for constant,
   * developer-controlled paths; caller-supplied paths must use `root`.
   */
  trusted?: boolean
  /** Override `Content-Type` (default: Bun's MIME guess or `application/octet-stream`). */
  contentType?: string
  /** Explicit `Cache-Control` value; takes precedence over `maxAge`/`immutable`. */
  cacheControl?: string
  /** Used when `cacheControl` is unset: `public, max-age=<seconds>`. */
  maxAge?: number
  /** Append `immutable` to the maxAge-derived `Cache-Control`. */
  immutable?: boolean
  /** Emit ETag and honor `If-None-Match` (default true). */
  etag?: boolean
  /** Extra response headers, applied after defaults. */
  headers?: Bun.HeadersInit
  /**
   * Set `Content-Disposition: attachment`, optionally with a filename.
   * `true` uses the input file's basename; a string sets the filename.
   */
  download?: boolean | string
  /**
   * Set `Content-Disposition: inline`, optionally with a filename.
   * `true` uses the input file's basename; a string sets the filename.
   */
  inline?: boolean | string
  /** Filename for `Content-Disposition`; implies `inline` when neither disposition option is set. */
  filename?: string
}

export function file(input: FileInput, options?: FileOptions): FileHandler {
  const isPath = typeof input === "string"
  if (
    !isPath &&
    (input === null ||
      typeof input !== "object" ||
      typeof (input as Bun.BunFile).stat !== "function" ||
      typeof (input as Bun.BunFile).slice !== "function")
  ) {
    throw new TypeError("file: invalid input")
  }
  if (options === undefined) options = {}
  else if (options === null || typeof options !== "object") {
    throw new TypeError("file: invalid options")
  }
  const o = options
  if (o.root !== undefined && (typeof o.root !== "string" || o.root.length === 0)) {
    throw new TypeError("file: invalid root")
  }

  const rootOption = o.root
  const trusted = o.trusted ?? false
  if (isPath && rootOption === undefined && !trusted) {
    throw new TypeError("file: path input requires root or trusted: true")
  }

  const root = rootOption === undefined ? null : canonicalRoot(rootOption)
  let invalidPath = false
  let candidatePath = ""
  if (isPath) {
    if (root !== null) {
      if (!/(^|\/)(\.{1,2})?(\/|$)|[\\\0]/.test(input)) {
        candidatePath = root === "/" ? `/${input}` : `${root}/${input}`
      } else {
        invalidPath = true
      }
    } else if (input.length === 0 || input.includes("\0")) {
      invalidPath = true
    } else {
      candidatePath = normalizeAbsolute(input)
    }
  }

  const useEtag = o.etag ?? true
  const cacheControl = resolveCacheControl(o.cacheControl, o.maxAge, o.immutable ?? false)
  const contentTypeOption = o.contentType
  const extraHeaders = o.headers === undefined ? null : new Headers(o.headers)
  const contentDisposition = buildContentDisposition(input, o)

  const fail = (status: number): TypedResponse<Blob> =>
    errorResponse(status) as TypedResponse<Blob>

  const respond = (
    req: Request,
    servedFile: Bun.BunFile,
    size: number,
    mtimeMs: number,
  ): TypedResponse<Blob> => {
    const headers = new Headers({
      "content-type":
        contentTypeOption ?? (servedFile.type || "application/octet-stream"),
      "content-length": String(size),
      "accept-ranges": "bytes",
      "last-modified": new Date(mtimeMs).toUTCString(),
      "cache-control": cacheControl,
    })
    const etag = useEtag ? makeEtag(size, mtimeMs) : null
    if (etag !== null) headers.set("etag", etag)
    if (contentDisposition !== null) {
      headers.set("content-disposition", contentDisposition)
    }
    if (extraHeaders !== null) {
      extraHeaders.forEach((value, name) => headers.set(name, value))
    }
    const prepared = prepareFileResponse(req, size, etag, headers, (value) => value)
    if (prepared instanceof Response) return prepared as TypedResponse<Blob>
    const bodyFile =
      prepared.range === null
        ? servedFile
        : servedFile.slice(prepared.range.start, prepared.range.end + 1)
    return new Response(bodyFile, {
      status: prepared.status,
      headers: prepared.headers,
    }) as TypedResponse<Blob>
  }

  return async (ctx: Context<any>): Promise<TypedResponse<Blob>> => {
    const { req } = ctx
    if (req.method !== "GET" && req.method !== "HEAD") {
      return errorResponse(405, undefined, {
        headers: { allow: "GET, HEAD" },
      }) as TypedResponse<Blob>
    }
    if (invalidPath) return fail(400)

    let source = isPath ? Bun.file(candidatePath) : (input as Bun.BunFile)
    if (source instanceof Blob && source.lastModified === MISSING_MTIME) {
      return fail(404)
    }
    let stat: Awaited<ReturnType<Bun.BunFile["stat"]>>
    try {
      stat = await source.stat()
    } catch (error) {
      if (isMissingError(error)) return fail(404)
      throw error
    }
    if (!stat.isFile()) return fail(404)

    if (isPath && root !== null) {
      const canonical = realpathFile(candidatePath)
      if (canonical === null || !isInsideRoot(canonical, root)) {
        return fail(404)
      }
      if (canonical !== candidatePath) source = Bun.file(canonical)
    }
    return respond(req, source, stat.size, stat.mtimeMs)
  }
}

function buildContentDisposition(
  input: FileInput,
  o: FileOptions,
): string | null {
  const download = o.download
  const inline = o.inline
  const filename = o.filename
  const hasDownload = download !== undefined && download !== false
  const hasInline = inline !== undefined && inline !== false
  if (hasDownload && hasInline) {
    throw new TypeError("file: download and inline cannot both be set")
  }
  const type = hasDownload
    ? "attachment"
    : hasInline || filename !== undefined
      ? "inline"
      : null
  if (type === null) return null

  const name =
    typeof download === "string"
      ? download
      : typeof inline === "string"
        ? inline
        : (filename ??
          ((typeof input === "string"
            ? input
            : ((input as { name?: string }).name ?? ""))
            .replace(/[\\/]+$/, "")
            .split(/[\\/]/)
            .pop() || undefined))
  if (!name) return type
  const safe = name.replace(/[\x00-\x1f\x7f-\x9f/\\]/g, "_")
  const fallback = safe.replace(/[^\x20-\x7e]|["\\;]/g, "_")
  const encoded = encodeURIComponent(safe.toWellFormed()).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16)}`,
  )
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`
}
