/**
 * Property-based regression tests for security/correctness boundaries:
 * base64 strict validation, fatal UTF-8, bounded body streaming, containment,
 * multipart parsing, and response stream encoding.
 */
import { describe, test } from "bun:test"
import fc from "fast-check"
import { body } from "../middleware/body.ts"
import { stream, textStream } from "../middleware/response.ts"
import {
  decodeBase64,
  decodeBase64Url,
  decodeBase64UrlStrict,
} from "../middleware/base64.ts"
import { isInsideRoot } from "../middleware/file-shared.ts"
import { parseMultipart } from "../middleware/multipart.ts"
import { FC, check } from "./fast-check/support.ts"

const ENCODER = new TextEncoder()

function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return a === b
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

const STD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

function refDecode(
  value: string,
  alphabet: string,
  allowPadding: boolean,
  strictBits: boolean,
): Uint8Array | null {
  if (value.length === 0 || (value.length & 3) === 1) return null
  if (/[\t\n\f\r ]/.test(value)) return null
  let body = value
  if (!allowPadding) {
    if (body.includes("=")) return null
  } else {
    let end = body.length
    while (end > 0 && body.charCodeAt(end - 1) === 61) end--
    const padding = body.length - end
    body = body.slice(0, end)
    if (padding > 2 || (padding > 0 && (value.length & 3) !== 0) || body.length === 0) {
      return null
    }
  }
  if ((body.length & 3) === 1) return null
  const table = new Int16Array(128).fill(-1)
  for (let i = 0; i < alphabet.length; i++) {
    table[alphabet.charCodeAt(i)] = i
  }
  const values: number[] = []
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i)
    const mapped = code < 128 ? table[code]! : -1
    if (mapped < 0) return null
    values.push(mapped)
  }
  const remainder = body.length & 3
  if (strictBits) {
    const last = values[values.length - 1]!
    if (remainder === 2 && (last & 0x0f) !== 0) return null
    if (remainder === 3 && (last & 0x03) !== 0) return null
  }
  const out = new Uint8Array(Math.floor((body.length * 3) / 4))
  let i = 0
  let o = 0
  while (i + 4 <= body.length) {
    const n =
      (values[i]! << 18) |
      (values[i + 1]! << 12) |
      (values[i + 2]! << 6) |
      values[i + 3]!
    out[o++] = n >>> 16
    out[o++] = (n >>> 8) & 255
    out[o++] = n & 255
    i += 4
  }
  if (remainder === 2) {
    const n = (values[i]! << 18) | (values[i + 1]! << 12)
    out[o++] = n >>> 16
  } else if (remainder === 3) {
    const n = (values[i]! << 18) | (values[i + 1]! << 12) | (values[i + 2]! << 6)
    out[o++] = n >>> 16
    out[o++] = (n >>> 8) & 255
  }
  return out.slice(0, o)
}

function encodeStandard(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

describe("security property: base64 strict decoder reference", () => {
  const pool = [
    ...STD_ALPHABET,
    ...URL_ALPHABET,
    "=",
    " ",
    "\t",
    "\n",
    "\r",
    "\f",
    "!",
    ".",
    "\0",
    "\u00e9",
  ]
  const inputArb = fc
    .array(fc.constantFrom(...pool), { maxLength: 24 })
    .map((chars) => chars.join(""))

  test("matches the reference decoder on arbitrary padding/whitespace/trailing-bit inputs", () => {
    fc.assert(
      fc.property(inputArb, (value) => {
        const expectedStd = refDecode(value, STD_ALPHABET, true, false)
        const expectedUrl = refDecode(value, URL_ALPHABET, false, false)
        const expectedStrict = refDecode(value, URL_ALPHABET, false, true)
        check(
          bytesEqual(decodeBase64(value), expectedStd),
          `standard mismatch for ${JSON.stringify(value)}`,
        )
        check(
          bytesEqual(decodeBase64Url(value), expectedUrl),
          `url mismatch for ${JSON.stringify(value)}`,
        )
        check(
          bytesEqual(decodeBase64UrlStrict(value), expectedStrict),
          `url-strict mismatch for ${JSON.stringify(value)}`,
        )
      }),
      { ...FC, numRuns: 250 },
    )
  })

  test("canonical encodings round-trip and whitespace or nonzero trailing bits are rejected", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 32 }), (bytes) => {
        const standard = encodeStandard(bytes)
        const url = standard.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
        check(bytesEqual(decodeBase64(standard), bytes), "standard round-trip")
        check(bytesEqual(decodeBase64Url(url), bytes), "url round-trip")
        check(bytesEqual(decodeBase64UrlStrict(url), bytes), "strict round-trip")
        check(decodeBase64(`${standard.slice(0, 1)} ${standard.slice(1)}`) === null, "space rejected")
        check(decodeBase64Url(`\n${url}`) === null, "newline rejected")
        check(decodeBase64UrlStrict(`${url}\t`) === null, "tab rejected")

        const remainder = url.length & 3
        if (remainder === 2 || remainder === 3) {
          const last = url[url.length - 1]!
          const alphabetIndex = URL_ALPHABET.indexOf(last)
          const topMask = remainder === 2 ? 0x30 : 0x3c
          const lowMask = remainder === 2 ? 0x0f : 0x03
          const mutatedIndex =
            (alphabetIndex & topMask) | ((alphabetIndex + 1) & lowMask)
          const mutated = url.slice(0, -1) + URL_ALPHABET[mutatedIndex]!
          check(mutated !== url, "trailing bits mutation changes the character")
          check(
            bytesEqual(decodeBase64Url(mutated), bytes),
            "non-strict accepts changed trailing bits with the same bytes",
          )
          check(decodeBase64UrlStrict(mutated) === null, "strict rejects changed trailing bits")
        }
      }),
      { ...FC, numRuns: 150 },
    )
  })
})

describe("security property: body UTF-8 and bounded streaming", () => {
  function syncStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
  }

  async function invokeBody(
    options: Parameters<typeof body>[0],
    req: Request,
  ): Promise<{ status: number; hits: number; body: unknown }> {
    let hits = 0
    const state: Record<string, any> = {}
    const ctx: any = { req, params: {}, state }
    const res = await body(options)(ctx, () => {
      hits++
      return new Response("ok")
    })
    return { status: res.status, hits, body: state.body }
  }

  const invalidUtf8Arb = fc
    .uint8Array({ minLength: 1, maxLength: 8 })
    .filter((bytes) => {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes)
        return false
      } catch {
        return true
      }
    })

  test("any invalid UTF-8 byte sequence is rejected for text bodies", async () => {
    await fc.assert(
      fc.asyncProperty(invalidUtf8Arb, async (bytes) => {
        const req = new Request("http://localhost/echo", {
          method: "POST",
          headers: {
            "content-type": "text/plain",
            "content-length": String(bytes.byteLength),
          },
          body: syncStream(bytes),
          duplex: "half",
        } as RequestInit & { duplex: "half" })
        const run = await invokeBody({}, req)
        check(run.status === 400, `expected 400 for [${Array.from(bytes).join(",")}]`)
        check(run.hits === 0, "handler must not run for invalid UTF-8")
      }),
      { ...FC, numRuns: 60 },
    )
  })

  test("valid UTF-8 strings round-trip and lying Content-Length stays bounded", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 20 }), async (text) => {
        const wire = ENCODER.encode(text)
        const req = new Request("http://localhost/echo", {
          method: "POST",
          headers: {
            "content-type": "text/plain",
            "content-length": String(wire.byteLength),
          },
          body: syncStream(wire),
          duplex: "half",
        } as RequestInit & { duplex: "half" })
        const run = await invokeBody({}, req)
        check(run.status === 200, "valid UTF-8 accepted")
        const expected = wire.byteLength === 0 ? undefined : new TextDecoder().decode(wire)
        check(run.body === expected, `round-trip mismatch for ${JSON.stringify(text)}`)
      }),
      { ...FC, numRuns: 60 },
    )

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 24 }),
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 30 }),
        async (actualLength, limit, declaredLength) => {
          const text = "x".repeat(actualLength)
          const wire = ENCODER.encode(text)
          let pulls = 0
          let canceled = false
          const chunks: Uint8Array[] = []
          for (let i = 0; i < wire.length; i += 4) chunks.push(wire.slice(i, i + 4))
          const source = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                const chunk = chunks[pulls]
                pulls++
                if (chunk === undefined) controller.close()
                else controller.enqueue(chunk)
              },
              cancel() {
                canceled = true
              },
            },
            { highWaterMark: 0 },
          )
          const req = new Request("http://localhost/echo", {
            method: "POST",
            headers: {
              "content-type": "text/plain",
              "content-length": String(declaredLength),
            },
            body: source,
            duplex: "half",
          } as RequestInit & { duplex: "half" })
          const run = await invokeBody({ limit }, req)
          const declaredTooLarge = declaredLength > limit
          const actualTooLarge = actualLength > limit
          if (declaredTooLarge || actualTooLarge) {
            check(run.status === 413, `expected 413 actual=${actualLength} limit=${limit} declared=${declaredLength}`)
            check(run.hits === 0, "handler must not run for oversized bodies")
            if (!declaredTooLarge && actualTooLarge) {
              check(canceled, "bounded reader must cancel the stream on overflow")
              check(
                pulls <= Math.ceil(limit / 4) + 3,
                `reader pulled too many chunks: ${pulls} for limit ${limit}`,
              )
            }
          } else {
            check(run.status === 200, `expected 200 actual=${actualLength} limit=${limit} declared=${declaredLength}`)
            check(run.hits === 1, "handler must run for accepted bodies")
            check(run.body === (actualLength === 0 ? undefined : text), "body content mismatch")
          }
        },
      ),
      { ...FC, numRuns: 100 },
    )
  })
})

describe("security property: containment, multipart, and response streams", () => {
  test("isInsideRoot matches exact-or-child containment for arbitrary roots", () => {
    const segmentArb = fc.constantFrom("a", "b", "root", "root-evil", "..", ".", "")
    const pathArb = fc
      .array(segmentArb, { maxLength: 6 })
      .map((parts) => "/" + parts.join("/"))
    fc.assert(
      fc.property(pathArb, pathArb, (path, root) => {
        const expected =
          root === "/"
            ? path.startsWith("/")
            : path === root || path.startsWith(root + "/")
        check(
          isInsideRoot(path, root) === expected,
          `isInsideRoot(${JSON.stringify(path)}, ${JSON.stringify(root)})`,
        )
      }),
      { ...FC, numRuns: 200 },
    )
  })

  test("multipart preserves field data containing boundary-like prefixes", () => {
    const boundaryArb = fc.stringMatching(/^[a-z0-9]{1,12}$/)
    const pieceArb = fc.oneof(
      fc.stringMatching(/^[A-Za-z0-9 _.]{0,10}$/),
      fc.tuple(boundaryArb).map(([b]) => `\r\n--${b}X`),
    )
    fc.assert(
      fc.property(
        boundaryArb,
        fc.array(pieceArb, { maxLength: 12 }),
        (boundary, pieces) => {
          const value = pieces.join("")
          const raw =
            `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="note"\r\n\r\n` +
            `${value}\r\n--${boundary}--\r\n`
          const parsed = parseMultipart(ENCODER.encode(raw), boundary)
          check(
            parsed.fields.note === value,
            `multipart value mismatch for boundary ${JSON.stringify(boundary)}`,
          )
        },
      ),
      { ...FC, numRuns: 80 },
    )
  })

  test("stream string chunks encode exactly like concatenated TextEncoder output", async () => {
    const chunkArb = fc.array(fc.string({ maxLength: 8 }), { maxLength: 8 })
    await fc.assert(
      fc.asyncProperty(chunkArb, async (chunks) => {
        const expected = concatBytes(chunks.map((chunk) => ENCODER.encode(chunk)))
        const fromStream = stream(
          new ReadableStream<string>({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk)
              controller.close()
            },
          }),
        )
        const streamed = new Uint8Array(await fromStream.arrayBuffer())
        check(bytesEqual(streamed, expected), "ReadableStream<string> encoding mismatch")

        const fromTextStream = textStream(
          (async function* () {
            for (const chunk of chunks) yield chunk
          })(),
        )
        const textStreamed = new Uint8Array(await fromTextStream.arrayBuffer())
        check(bytesEqual(textStreamed, expected), "textStream encoding mismatch")
      }),
      { ...FC, numRuns: 80 },
    )
  })
})
