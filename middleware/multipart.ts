/**
 * Multipart/form-data parser for `body()`.
 *
 * The parser works on the already limit-checked byte buffer (see
 * `readLimited()` in body.ts), so the whole body is never buffered past the
 * configured limit. Part bodies stay as byte slices until a field is decoded
 * or a file is copied into a `File` object, so binary payloads are preserved
 * byte-for-byte.
 */

export type MultipartFile = File & {
  /** Original filename from Content-Disposition. */
  readonly filename: string
  /** Alias for `filename` (multer-style). */
  readonly originalname: string
  /** Part Content-Type (defaults to application/octet-stream). */
  readonly contentType: string
  /** Alias for `contentType` (multer-style). */
  readonly mimetype: string
  /** Exact file bytes (sync alias; `File` also has `bytes()`/`arrayBuffer()`). */
  readonly data: Uint8Array
  /** Alias for `data` (multer-style). */
  readonly buffer: Uint8Array
}

export type MultipartValue = string | MultipartFile

export type MultipartBody = {
  /** Text fields keyed by part name; repeated names become arrays. */
  fields: Record<string, string | string[]>
  /** File parts keyed by part name; repeated names become arrays. */
  files: Record<string, MultipartFile | MultipartFile[]>
  /**
   * Convenience view: every field/file name is also readable directly on the
   * body object (non-enumerable, so `{ fields, files }` stays the shape
   * observed by serialization/deep equality).
   */
  [key: string]: unknown
}

const encoder = new TextEncoder()
const utf8Fatal = new TextDecoder("utf-8", { fatal: true })
const decoders = new Map<string, TextDecoder>()

const CRLF = 13
const LF = 10
const HYPHEN = 45
const HEADER_END = new Uint8Array([13, 10, 13, 10])
const HEADER_END_PREFIX = buildPrefix(HEADER_END)

class UploadedFile extends File {
  readonly #data: Uint8Array

  constructor(bytes: Uint8Array, filename: string, contentType: string) {
    super([bytes], filename, { type: contentType })
    this.#data = bytes
  }

  get filename(): string {
    return this.name
  }

  get originalname(): string {
    return this.name
  }

  get contentType(): string {
    return this.type
  }

  get mimetype(): string {
    return this.type
  }

  get data(): Uint8Array {
    return this.#data
  }

  get buffer(): Uint8Array {
    return this.#data
  }
}

export function parseMultipart(buffer: Uint8Array, boundary: string): MultipartBody {
  if (
    boundary.length === 0 ||
    boundary.length > 70 ||
    boundary.includes("\r") ||
    boundary.includes("\n")
  ) {
    throw new Error("invalid multipart boundary")
  }

  const delimiter = encoder.encode(`--${boundary}`)
  const separator = encoder.encode(`\r\n--${boundary}`)
  const delimiterPrefix = buildPrefix(delimiter)
  const separatorPrefix = buildPrefix(separator)
  let pos = findDelimiter(buffer, delimiter, 0, delimiterPrefix)
  if (pos === -1) throw new Error("missing multipart boundary")

  pos += delimiter.length
  if (buffer[pos] === HYPHEN && buffer[pos + 1] === HYPHEN) {
    return makeBody({}, {})
  }
  pos += 2

  const fields: Record<string, string | string[]> = {}
  const files: Record<string, MultipartFile | MultipartFile[]> = {}

  for (;;) {
    const separatorPos = findDelimiter(buffer, separator, pos, separatorPrefix)
    if (separatorPos === -1) throw new Error("unterminated multipart body")
    const headerEnd = indexOfBytes(buffer, HEADER_END, pos, HEADER_END_PREFIX)
    if (headerEnd === -1 || headerEnd + HEADER_END.length > separatorPos) {
      throw new Error("malformed multipart part headers")
    }

    const headers = parsePartHeaders(decodeText(buffer.subarray(pos, headerEnd), "utf-8"))
    const disposition = headers.get("content-disposition")
    if (disposition === undefined) throw new Error("missing content-disposition")
    const part = parseDisposition(disposition)
    if (part.name === undefined || part.name === "") throw new Error("missing part name")

    const dataStart = headerEnd + HEADER_END.length
    const data = buffer.subarray(dataStart, separatorPos)

    if (part.filename !== undefined) {
      const contentType = headers.get("content-type") ?? "application/octet-stream"
      const file = new UploadedFile(data.slice(), part.filename, contentType)
      append(files, part.name, file)
    } else {
      const partType = headers.get("content-type")
      const charset = partType === undefined ? undefined : extractCharset(partType)
      const text = decodeText(data, charset ?? "utf-8")
      append(fields, part.name, text)
    }

    pos = separatorPos + separator.length
    if (buffer[pos] === HYPHEN && buffer[pos + 1] === HYPHEN) break
    pos += 2
  }

  return makeBody(fields, files)
}

function makeBody(
  fields: Record<string, string | string[]>,
  files: Record<string, MultipartFile | MultipartFile[]>,
): MultipartBody {
  const body: MultipartBody = { fields, files }
  const names = new Set<string>()
  for (const key of Object.keys(fields)) names.add(key)
  for (const key of Object.keys(files)) names.add(key)
  for (const name of names) {
    if (name === "fields" || name === "files") continue
    Object.defineProperty(body, name, {
      enumerable: false,
      configurable: true,
      get() {
        const fieldValue = Object.hasOwn(fields, name) ? fields[name] : undefined
        const fileValue = Object.hasOwn(files, name) ? files[name] : undefined
        if (fieldValue === undefined) return fileValue
        if (fileValue === undefined) return fieldValue
        const values: MultipartValue[] = []
        if (Array.isArray(fieldValue)) values.push(...fieldValue)
        else values.push(fieldValue)
        if (Array.isArray(fileValue)) values.push(...fileValue)
        else values.push(fileValue)
        return values
      },
    })
  }
  return body
}

function append<T>(out: Record<string, T | T[]>, key: string, value: T): void {
  const existing = Object.hasOwn(out, key) ? out[key] : undefined
  let next: T | T[]
  if (existing === undefined) {
    next = value
  } else if (Array.isArray(existing)) {
    existing.push(value)
    return
  } else {
    next = [existing, value]
  }
  // defineProperty keeps "__proto__" an own data property instead of
  // invoking the prototype setter.
  Object.defineProperty(out, key, {
    value: next,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function parsePartHeaders(text: string): Map<string, string> {
  const headers = new Map<string, string>()
  if (text.length === 0) return headers
  for (const line of text.split("\r\n")) {
    const colon = line.indexOf(":")
    if (colon <= 0) throw new Error("malformed multipart header")
    const name = line.slice(0, colon).trim().toLowerCase()
    if (name === "") throw new Error("malformed multipart header")
    headers.set(name, line.slice(colon + 1).trim())
  }
  return headers
}

function parseDisposition(value: string): { name?: string; filename?: string } {
  const semi = value.indexOf(";")
  const essence = (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase()
  if (essence !== "form-data") throw new Error("unsupported content-disposition")
  const params = parseParams(semi === -1 ? "" : value.slice(semi + 1))
  const name = params.get("name")
  let filename = params.get("filename")
  const extended = params.get("filename*")
  if (extended !== undefined) {
    const decoded = decodeExtendedValue(extended)
    if (decoded !== undefined) filename = decoded
  }
  return { name, filename }
}

function parseParams(input: string): Map<string, string> {
  const params = new Map<string, string>()
  const length = input.length
  let i = 0
  while (i < length) {
    while (i < length) {
      const code = input.charCodeAt(i)
      if (code !== 59 && code !== 32 && code !== 9) break
      i++
    }
    if (i >= length) break
    const keyStart = i
    while (i < length && input[i] !== "=" && input[i] !== ";") i++
    const key = input.slice(keyStart, i).trim().toLowerCase()
    let value = ""
    if (i < length && input[i] === "=") {
      i++
      while (i < length && (input[i] === " " || input[i] === "\t")) i++
      if (i < length && input[i] === '"') {
        i++
        while (i < length && input[i] !== '"') {
          if (input[i] === "\\" && i + 1 < length) {
            value += input[i + 1]
            i += 2
          } else {
            value += input[i]
            i++
          }
        }
        if (i < length && input[i] === '"') i++
        while (i < length && input[i] !== ";") i++
      } else {
        const valueStart = i
        while (i < length && input[i] !== ";") i++
        value = input.slice(valueStart, i).trim()
      }
    }
    if (key !== "") params.set(key, value)
    if (i < length && input[i] === ";") i++
  }
  return params
}

function extractCharset(contentType: string): string | undefined {
  const semi = contentType.indexOf(";")
  if (semi === -1) return undefined
  const params = parseParams(contentType.slice(semi + 1))
  const charset = params.get("charset")
  return charset === undefined || charset === "" ? undefined : charset
}

function decodeExtendedValue(value: string): string | undefined {
  const first = value.indexOf("'")
  if (first === -1) return undefined
  const second = value.indexOf("'", first + 1)
  if (second === -1) return undefined
  const charset = value.slice(0, first).trim().toLowerCase()
  if (charset !== "" && charset !== "utf-8" && charset !== "utf8") return undefined
  try {
    return decodeURIComponent(value.slice(second + 1))
  } catch {
    return undefined
  }
}

function decodeText(bytes: Uint8Array, label: string): string {
  const key = label.trim().toLowerCase()
  if (key === "utf-8" || key === "utf8") return utf8Fatal.decode(bytes)
  let decoder = decoders.get(key)
  if (!decoder) {
    const encoding = key as ConstructorParameters<typeof TextDecoder>[0]
    decoder = new TextDecoder(encoding, { fatal: true })
    if (decoders.size < 16) decoders.set(key, decoder)
  }
  return decoder.decode(bytes)
}

/**
 * Find a boundary delimiter that is actually followed by CRLF or "--".
 * Boundary-like bytes inside part data (e.g. "\r\n--BOUNDXnotdelim") are
 * not delimiters per RFC 2046 and must be skipped.
 *
 * Uses KMP so scanning a boundary-like prefix at every byte stays linear in
 * the body size instead of re-scanning the remaining input per candidate.
 */
function findDelimiter(
  haystack: Uint8Array,
  needle: Uint8Array,
  from: number,
  prefix: Uint8Array,
): number {
  const needleLength = needle.length
  if (needleLength === 0) return -1
  let matched = 0
  for (let i = from; i < haystack.length; i++) {
    const byte = haystack[i]!
    while (matched > 0 && byte !== needle[matched]) matched = prefix[matched - 1]!
    if (byte === needle[matched]) matched++
    if (matched === needleLength) {
      const pos = i - needleLength + 1
      const after = i + 1
      if (
        (haystack[after] === CRLF && haystack[after + 1] === LF) ||
        (haystack[after] === HYPHEN && haystack[after + 1] === HYPHEN)
      ) {
        return pos
      }
      matched = prefix[matched - 1]!
    }
  }
  return -1
}

function buildPrefix(needle: Uint8Array): Uint8Array {
  const length = needle.length
  const prefix = new Uint8Array(length)
  let matched = 0
  for (let i = 1; i < length; i++) {
    const byte = needle[i]!
    while (matched > 0 && byte !== needle[matched]) matched = prefix[matched - 1]!
    if (byte === needle[matched]) matched++
    prefix[i] = matched
  }
  return prefix
}

function indexOfBytes(
  haystack: Uint8Array,
  needle: Uint8Array,
  from: number,
  prefix: Uint8Array,
): number {
  const needleLength = needle.length
  if (needleLength === 0) return from <= haystack.length ? from : -1
  let matched = 0
  for (let i = from; i < haystack.length; i++) {
    const byte = haystack[i]!
    while (matched > 0 && byte !== needle[matched]) matched = prefix[matched - 1]!
    if (byte === needle[matched]) matched++
    if (matched === needleLength) return i - needleLength + 1
  }
  return -1
}
