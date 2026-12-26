/**
 * Response header patching helpers.
 *
 * `withHeaders(response, patch)` applies a header patch to a Response while
 * preserving its body, status, statusText, and any multiple `Set-Cookie`
 * headers. Mutable responses are patched in place; immutable headers are
 * handled by rebuilding the Response around the same body (never by cloning
 * or teeing it).
 */

export type HeaderPatchValue = string | readonly string[] | null | undefined

export type HeaderPatch =
  | Headers
  | string[][]
  | readonly (readonly [string, string])[]
  | Record<string, HeaderPatchValue>

export type HeaderOp = {
  name: string
  lower: string
  values: string[]
  remove: boolean
}

export type PreparedHeaderPatch = readonly HeaderOp[]

// These headers describe a message body. A 204/304 response cannot carry a
// body, so a patch must not add them to such responses.
const BODY_FORBIDDEN_HEADERS = new Set([
  "content-length",
  "content-type",
  "content-encoding",
  "transfer-encoding",
  "content-range",
  "content-md5",
  "digest",
])

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function validateHeaderName(name: string): void {
  if (!HEADER_NAME.test(name)) {
    throw new TypeError(`Invalid header name: '${name}'`)
  }
}

function validateHeaderValue(name: string, value: string): void {
  let start = 0
  let end = value.length
  while (start < end) {
    const code = value.charCodeAt(start)
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) break
    start++
  }
  while (end > start) {
    const code = value.charCodeAt(end - 1)
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) break
    end--
  }
  for (let i = start; i < end; i++) {
    const code = value.charCodeAt(i)
    if (code === 0 || code === 0x0a || code === 0x0d) {
      throw new TypeError(`Header '${name}' has invalid value`)
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < end ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) {
        throw new TypeError(`Header '${name}' has invalid value`)
      }
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError(`Header '${name}' has invalid value`)
    }
  }
}

function patchError(message: string): TypeError {
  return new TypeError(`withHeaders patch ${message}`)
}

function normalizeHeaderPatch(patch: unknown): HeaderOp[] {
  if (patch === null || typeof patch !== "object") {
    throw patchError("must be a Headers, an array of [name, value] pairs, or an object")
  }

  const ops = new Map<string, HeaderOp>()

  const add = (rawName: unknown, rawValue: unknown): void => {
    if (typeof rawName !== "string" || typeof rawValue !== "string") {
      throw patchError("entries must be [string, string] pairs")
    }
    // Validate before any header is mutated on the target response.
    validateHeaderName(rawName)
    validateHeaderValue(rawName, rawValue)
    const lower = rawName.toLowerCase()
    let op = ops.get(lower)
    if (!op) {
      op = { name: rawName, lower, values: [], remove: false }
      ops.set(lower, op)
    }
    op.values.push(rawValue)
  }

  const remove = (rawName: string): void => {
    if (typeof rawName !== "string") {
      throw patchError("header names must be strings")
    }
    validateHeaderName(rawName)
    const lower = rawName.toLowerCase()
    const existing = ops.get(lower)
    if (existing) {
      existing.remove = true
      existing.values.length = 0
    } else {
      ops.set(lower, { name: rawName, lower, values: [], remove: true })
    }
  }

  if (patch instanceof Headers) {
    for (const [name, value] of patch) {
      if (name.toLowerCase() === "set-cookie") continue
      add(name, value)
    }
    const getSetCookie = (patch as { getSetCookie?: () => string[] }).getSetCookie
    if (typeof getSetCookie === "function") {
      for (const cookie of getSetCookie.call(patch)) add("set-cookie", cookie)
    }
    return [...ops.values()]
  }

  if (Array.isArray(patch)) {
    for (const entry of patch) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw patchError("array entries must be [name, value] pairs")
      }
      add(entry[0], entry[1])
    }
    return [...ops.values()]
  }

  for (const [name, value] of Object.entries(patch)) {
    if (value === null || value === undefined) {
      remove(name)
    } else if (typeof value === "string") {
      add(name, value)
    } else if (Array.isArray(value)) {
      if (value.length === 0) {
        remove(name)
        continue
      }
      for (const item of value) {
        if (typeof item !== "string") {
          throw patchError(`header ${JSON.stringify(name)} values must be strings`)
        }
        add(name, item)
      }
    } else {
      throw patchError(
        `header ${JSON.stringify(name)} value must be a string, string array, null, or undefined`,
      )
    }
  }

  return [...ops.values()]
}

/** Validate a header patch without applying it. */
export function validateHeaderPatch(patch: unknown): asserts patch is HeaderPatch {
  normalizeHeaderPatch(patch)
}

/**
 * Validate and normalize a patch once for reuse on every response (e.g.
 * `app.responseHeaders({...})`), avoiding per-request normalization.
 */
export function prepareHeaderPatch(patch: unknown): PreparedHeaderPatch {
  return normalizeHeaderPatch(patch)
}

function applyOps(headers: Headers, ops: readonly HeaderOp[]): void {
  for (const op of ops) {
    if (op.remove) {
      headers.delete(op.name)
      continue
    }
    if (op.lower === "set-cookie") {
      // Cookies are additive: never drop existing Set-Cookie headers when
      // patching other headers or adding more cookies.
      for (const value of op.values) headers.append(op.name, value)
      continue
    }
    headers.set(op.name, op.values[0]!)
    for (let i = 1; i < op.values.length; i++) {
      headers.append(op.name, op.values[i]!)
    }
  }
}

function cloneHeaders(source: Headers): Headers {
  const headers = new Headers()
  const getSetCookie = (source as { getSetCookie?: () => string[] }).getSetCookie
  const hasGetSetCookie = typeof getSetCookie === "function"
  const cookies = hasGetSetCookie ? getSetCookie.call(source) : []
  for (const [name, value] of source as unknown as Iterable<[string, string]>) {
    if (name.toLowerCase() === "set-cookie") {
      if (!hasGetSetCookie) headers.append(name, value)
      continue
    }
    headers.append(name, value)
  }
  for (const cookie of cookies) headers.append("set-cookie", cookie)
  return headers
}

function rebuildResponse(response: Response, headers: Headers): Response {
  const status = response.status
  const bodyForbidden =
    status === 101 || status === 204 || status === 205 || status === 304
  try {
    return new Response(bodyForbidden ? null : response.body, {
      status,
      statusText: response.statusText,
      headers,
    })
  } catch {
    // Out-of-range statuses (e.g. Response.error() status 0) cannot be
    // rebuilt through the Response constructor; leave the original intact.
    return response
  }
}

/**
 * Return a response carrying the headers from `patch`.
 *
 * `patch` accepts a `Headers` instance, an array of `[name, value]` pairs,
 * or a plain object whose values are strings, string arrays, or
 * `null`/`undefined` (delete the header). A mutable Response is updated in
 * place; if its headers are immutable, a new Response is built around the
 * same body and status. Multiple `Set-Cookie` headers are preserved and
 * patch-provided cookies are appended. For `204`/`304` responses, body
 * headers (`Content-Length`, `Content-Type`, `Content-Encoding`,
 * `Transfer-Encoding`, `Content-Range`, `Content-MD5`, `Digest`) are skipped.
 */
export function withHeaders(response: Response, patch: HeaderPatch): Response {
  // Common single-header object patch: validate without allocating a Headers
  // instance (same rules/messages as normalizeHeaderPatch) and apply directly
  // without allocating a Map and HeaderOp records.
  if (patch !== null && typeof patch === "object" && !Array.isArray(patch) && !(patch instanceof Headers)) {
    const keys = Object.keys(patch)
    if (keys.length === 1) {
      const name = keys[0]!
      const descriptor = Object.getOwnPropertyDescriptor(patch, name)
      if (descriptor !== undefined && "value" in descriptor && typeof descriptor.value === "string") {
        const value = descriptor.value
        validateHeaderName(name)
        validateHeaderValue(name, value)
        const lower = name.toLowerCase()
        const status = response.status
        if ((status === 204 || status === 304) && BODY_FORBIDDEN_HEADERS.has(lower)) {
          return response
        }
        const append = lower === "set-cookie"
        try {
          if (append) response.headers.append(name, value)
          else response.headers.set(name, value)
          return response
        } catch {
          const headers = cloneHeaders(response.headers)
          if (append) headers.append(name, value)
          else headers.set(name, value)
          return rebuildResponse(response, headers)
        }
      }
    }
  }
  return withPreparedHeaders(response, normalizeHeaderPatch(patch))
}

/** Apply a previously normalized patch to a Response. */
export function withPreparedHeaders(
  response: Response,
  prepared: PreparedHeaderPatch,
): Response {
  let ops = prepared
  if (ops.length === 0) return response

  const status = response.status
  if (status === 204 || status === 304) {
    ops = ops.filter((op) => op.remove || !BODY_FORBIDDEN_HEADERS.has(op.lower))
    if (ops.length === 0) return response
  }

  try {
    applyOps(response.headers, ops)
    return response
  } catch {
    const headers = cloneHeaders(response.headers)
    applyOps(headers, ops)
    return rebuildResponse(response, headers)
  }
}
