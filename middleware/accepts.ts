/**
 * Accept header content negotiation.
 *
 * `accepts(source, types)` picks the best supported media type for an Accept
 * header from a Context, Request, Headers, raw header string, or null/undefined.
 * Quality values, media-range wildcards, parameters (including quoted values),
 * and malformed entries are handled with RFC 9110 negotiation rules.
 */
import type { Context } from "./core.ts"

type LowercaseLetter =
  | "a" | "b" | "c" | "d" | "e" | "f" | "g" | "h" | "i" | "j" | "k" | "l" | "m"
  | "n" | "o" | "p" | "q" | "r" | "s" | "t" | "u" | "v" | "w" | "x" | "y" | "z"

type MediaTypeTokenStart =
  | LowercaseLetter
  | Uppercase<LowercaseLetter>
  | "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"
  | "!" | "#" | "$" | "%" | "&" | "'" | "+" | "-" | "." | "^" | "_" | "`" | "|" | "~"

type MediaTypeToken = `${MediaTypeTokenStart}${string}`

/**
 * A supported media type accepted by `accepts()`: `type/subtype`, a
 * subtype wildcard, the full wildcard, or a concrete media type with
 * parameters such as `"text/html;charset=utf-8"`.
 */
export type MediaType =
  | "*/*"
  | `${MediaTypeToken}/*`
  | `${MediaTypeToken}/${MediaTypeToken}`
  | `${MediaTypeToken}/*;${string}`
  | `*/*;${string}`

export type AcceptsSource =
  | string
  | Headers
  | Request
  | Context<any>
  | null
  | undefined

export type AcceptEntry = {
  /** Lowercased media range, e.g. "application/json", "text/*", or the full wildcard. */
  type: string
  /** Quality value from 0 to 1 (defaults to 1). */
  q: number
  /** Lowercased parameters (excluding q). */
  params: Record<string, string>
}

type ParsedMediaType = {
  type: string
  subtype: string
  media: string
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const QUALITY = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/

function splitOutsideQuotes(input: string, separator: string): string[] {
  const parts: string[] = []
  let start = 0
  let quoted = false
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!
    if (quoted) {
      if (char === "\\") i++
      else if (char === '"') quoted = false
    } else if (char === '"') {
      quoted = true
    } else if (char === separator) {
      parts.push(input.slice(start, i))
      start = i + 1
    }
  }
  parts.push(input.slice(start))
  return parts
}

function parseParamValue(raw: string): string | null {
  const value = raw.trim()
  if (!value.startsWith('"')) return value
  if (value.length < 2 || !value.endsWith('"')) return null
  let out = ""
  for (let i = 1; i < value.length - 1; i++) {
    const char = value[i]!
    if (char === "\\") {
      if (i + 1 >= value.length - 1) return null
      out += value[++i]
      continue
    }
    if (char === '"') return null
    out += char
  }
  return out
}

function parseMediaType(raw: string): ParsedMediaType | null {
  let value = raw.trim().toLowerCase()
  if (value === "*") value = "*/*"
  const slash = value.indexOf("/")
  if (slash <= 0 || slash !== value.lastIndexOf("/")) return null
  const type = value.slice(0, slash).trim()
  const subtype = value.slice(slash + 1).trim()
  if (!TOKEN.test(type) || !TOKEN.test(subtype)) return null
  if (type === "*" && subtype !== "*") return null
  return { type, subtype, media: `${type}/${subtype}` }
}

function parseQuality(raw: string): number | null {
  const value = raw.trim()
  if (!QUALITY.test(value)) return null
  return Number(value)
}

/**
 * Parse an Accept header into media ranges in header order. Malformed ranges
 * and ranges with invalid quality values are ignored; parameters are parsed
 * case-insensitively and quoted values support backslash escapes.
 */
export function parseAccept(header: string): AcceptEntry[] {
  if (typeof header !== "string" || header.length === 0) return []
  const entries: AcceptEntry[] = []
  for (const range of splitOutsideQuotes(header, ",")) {
    if (!range.trim()) continue
    const segments = splitOutsideQuotes(range, ";")
    const media = parseMediaType(segments[0]!)
    if (!media) continue
    let q = 1
    let valid = true
    const params: Record<string, string> = {}
    for (let i = 1; i < segments.length; i++) {
      const segment = segments[i]!.trim()
      if (!segment) continue
      const eq = segment.indexOf("=")
      if (eq <= 0) continue
      const name = segment.slice(0, eq).trim().toLowerCase()
      if (!name) continue
      const value = parseParamValue(segment.slice(eq + 1))
      if (value === null) {
        if (name === "q") valid = false
        continue
      }
      if (name === "q") {
        const parsed = parseQuality(value)
        if (parsed === null) valid = false
        else q = parsed
        continue
      }
      params[name] = value
    }
    if (valid) entries.push({ type: media.media, q, params })
  }
  return entries
}

function readAcceptHeader(source: AcceptsSource): string | null {
  if (source === null || source === undefined) return null
  if (typeof source === "string") return source
  if (typeof (source as Headers).get === "function") {
    return (source as Headers).get("accept")
  }
  if (typeof (source as Request).headers?.get === "function") {
    return (source as Request).headers.get("accept")
  }
  const req = (source as Context<any>).req
  if (req && typeof req.headers?.get === "function") return req.headers.get("accept")
  throw new TypeError(
    "accepts source must be an Accept header string, Headers, Request, Context, or null/undefined",
  )
}

function specificity(entryType: string): number {
  if (entryType === "*/*") return 1
  return entryType.endsWith("/*") ? 2 : 3
}

function mediaMatches(entryType: string, candidate: ParsedMediaType): boolean {
  if (entryType === "*/*") return true
  const slash = entryType.indexOf("/")
  const type = entryType.slice(0, slash)
  const subtype = entryType.slice(slash + 1)
  if (type !== candidate.type) return false
  return subtype === "*" || subtype === candidate.subtype
}

function normalizeCandidate(type: string): ParsedMediaType | null {
  if (typeof type !== "string") return null
  const semi = type.indexOf(";")
  return parseMediaType(semi === -1 ? type : type.slice(0, semi))
}

function checkMediaType(type: unknown): MediaType {
  if (!normalizeCandidate(type as string)) {
    throw new TypeError(
      `media type must be a media type like "application/json" (got ${JSON.stringify(type)})`,
    )
  }
  return type as MediaType
}

/**
 * Narrow a dynamic or erased string to a `MediaType`, validating it with the
 * same runtime rules as `accepts()`. Valid literals preserve their literal
 * type; invalid literals are compile-time errors and invalid runtime values
 * throw `TypeError`.
 */
export function mediaType<T extends MediaType>(type: T): T
export function mediaType<T extends string>(
  type: T & (string extends T ? unknown : never),
): MediaType
export function mediaType(type: string): MediaType {
  return checkMediaType(type)
}

/**
 * Define a list of supported media types with the same compile-time and
 * runtime validation as `accepts()`, preserving literal tuple types while
 * accepting dynamic string arrays.
 */
export function defineMediaTypes<const T extends readonly string[]>(
  types: T &
    (string extends T[number]
      ? unknown
      : [T[number]] extends [MediaType]
        ? unknown
        : never),
): T
export function defineMediaTypes(types: readonly string[]): readonly string[] {
  if (!Array.isArray(types)) {
    throw new TypeError("defineMediaTypes types must be an array of media type strings")
  }
  for (let i = 0; i < types.length; i++) checkMediaType(types[i])
  return types
}

/**
 * Return the best supported media type for an Accept header, or `false` when
 * none is acceptable. A missing or empty header accepts the first supported
 * type; the full wildcard also selects the first type. More specific media
 * ranges take precedence for a given type (an exact `text/html;q=0` overrides
 * a wildcard with a positive quality), and server order breaks equal-quality
 * ties.
 */
export function accepts<T extends MediaType>(
  source: AcceptsSource,
  types: readonly T[],
): T | false
export function accepts<T extends string>(
  source: AcceptsSource,
  types: readonly T[] & (string extends T ? unknown : never),
): T | false
export function accepts(
  source: AcceptsSource,
  types: readonly string[],
): string | false {
  if (!Array.isArray(types)) {
    throw new TypeError("accepts types must be an array of media type strings")
  }
  if (types.length === 0) return false
  const candidates: ParsedMediaType[] = []
  for (let i = 0; i < types.length; i++) {
    const candidate = normalizeCandidate(types[i]!)
    if (!candidate) {
      throw new TypeError(
        `accepts supported type must be a media type like "application/json" (got ${JSON.stringify(types[i])})`,
      )
    }
    candidates.push(candidate)
  }
  const header = readAcceptHeader(source)
  if (header === null || header.trim() === "") return types[0]!
  const entries = parseAccept(header)
  if (entries.length === 0) return false

  let bestIndex = -1
  let bestQ = 0
  let bestSpecificity = 0
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!
    let matchQ = 0
    let matchSpecificity = 0
    for (let j = 0; j < entries.length; j++) {
      const entry = entries[j]!
      if (!mediaMatches(entry.type, candidate)) continue
      const entrySpecificity = specificity(entry.type)
      if (
        entrySpecificity > matchSpecificity ||
        (entrySpecificity === matchSpecificity && entry.q > matchQ)
      ) {
        matchSpecificity = entrySpecificity
        matchQ = entry.q
      }
    }
    if (matchSpecificity === 0 || matchQ <= 0) continue
    if (
      bestIndex === -1 ||
      matchQ > bestQ ||
      (matchQ === bestQ && matchSpecificity > bestSpecificity)
    ) {
      bestIndex = i
      bestQ = matchQ
      bestSpecificity = matchSpecificity
    }
  }
  return bestIndex === -1 ? false : types[bestIndex]!
}
