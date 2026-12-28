import { describe, expect, test } from "bun:test"
import { decodeBase64, decodeBase64Url, decodeBase64UrlStrict } from "./base64.ts"

const STANDARD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

function buildTable(alphabet: string): Uint8Array {
  const table = new Uint8Array(256).fill(255)
  for (let i = 0; i < alphabet.length; i++) {
    table[alphabet.charCodeAt(i)] = i
  }
  return table
}

const REF_STANDARD = buildTable(STANDARD_ALPHABET)
const REF_URL = buildTable(URL_ALPHABET)

// Reference implementation of the previous hand-written standard decoder.
function refStandard(value: string): Uint8Array | null {
  const length = value.length
  if (length === 0 || (length & 3) === 1) return null
  let end = length
  let padding = 0
  while (end > 0 && value.charCodeAt(end - 1) === 61) {
    end--
    padding++
  }
  if (padding > 2 || (padding > 0 && (length & 3) !== 0)) return null
  if (end === 0) return null
  const out = new Uint8Array(Math.floor((end * 3) / 4))
  let i = 0
  let o = 0
  while (i + 4 <= end) {
    const c0 = REF_STANDARD[value.charCodeAt(i)] ?? 255
    const c1 = REF_STANDARD[value.charCodeAt(i + 1)] ?? 255
    const c2 = REF_STANDARD[value.charCodeAt(i + 2)] ?? 255
    const c3 = REF_STANDARD[value.charCodeAt(i + 3)] ?? 255
    if ((c0 | c1 | c2 | c3) === 255) return null
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    out[o++] = n >>> 16
    out[o++] = (n >>> 8) & 255
    out[o++] = n & 255
    i += 4
  }
  const rem = end - i
  if (rem === 2) {
    const c0 = REF_STANDARD[value.charCodeAt(i)] ?? 255
    const c1 = REF_STANDARD[value.charCodeAt(i + 1)] ?? 255
    if ((c0 | c1) === 255) return null
    out[o++] = (c0 << 2) | (c1 >>> 4)
  } else if (rem === 3) {
    const c0 = REF_STANDARD[value.charCodeAt(i)] ?? 255
    const c1 = REF_STANDARD[value.charCodeAt(i + 1)] ?? 255
    const c2 = REF_STANDARD[value.charCodeAt(i + 2)] ?? 255
    if ((c0 | c1 | c2) === 255) return null
    const n = (c0 << 12) | (c1 << 6) | c2
    out[o++] = n >>> 10
    out[o++] = (n >>> 2) & 255
  }
  return out.slice(0, o)
}

// Reference implementation of the previous base64url decoders.
function refBase64Url(value: string, strictTrailingBits: boolean): Uint8Array | null {
  const length = value.length
  if (length === 0 || (length & 3) === 1) return null
  const out = new Uint8Array(Math.floor((length * 3) / 4))
  let i = 0
  let o = 0
  while (i + 4 <= length) {
    const c0 = REF_URL[value.charCodeAt(i)] ?? 255
    const c1 = REF_URL[value.charCodeAt(i + 1)] ?? 255
    const c2 = REF_URL[value.charCodeAt(i + 2)] ?? 255
    const c3 = REF_URL[value.charCodeAt(i + 3)] ?? 255
    if ((c0 | c1 | c2 | c3) === 255) return null
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    out[o++] = n >>> 16
    out[o++] = (n >>> 8) & 255
    out[o++] = n & 255
    i += 4
  }
  const rem = length - i
  if (rem === 2) {
    const c0 = REF_URL[value.charCodeAt(i)] ?? 255
    const c1 = REF_URL[value.charCodeAt(i + 1)] ?? 255
    if ((c0 | c1) === 255) return null
    if (strictTrailingBits && (c1 & 0x0f) !== 0) return null
    out[o++] = (c0 << 2) | (c1 >>> 4)
  } else if (rem === 3) {
    const c0 = REF_URL[value.charCodeAt(i)] ?? 255
    const c1 = REF_URL[value.charCodeAt(i + 1)] ?? 255
    const c2 = REF_URL[value.charCodeAt(i + 2)] ?? 255
    if ((c0 | c1 | c2) === 255) return null
    if (strictTrailingBits && (c2 & 0x03) !== 0) return null
    const n = (c0 << 12) | (c1 << 6) | c2
    out[o++] = n >>> 10
    out[o++] = (n >>> 2) & 255
  }
  return out.slice(0, o)
}

function assertSame(actual: Uint8Array | null, expected: Uint8Array | null, label: string): void {
  if (expected === null) {
    if (actual !== null) {
      throw new Error(`${label}: expected null, got [${Array.from(actual).join(",")}]`)
    }
    return
  }
  if (actual === null) {
    throw new Error(`${label}: expected [${Array.from(expected).join(",")}], got null`)
  }
  if (actual.length !== expected.length) {
    throw new Error(
      `${label}: expected length ${expected.length} [${Array.from(expected).join(",")}], got length ${actual.length} [${Array.from(actual).join(",")}]`,
    )
  }
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) {
      throw new Error(
        `${label}: byte ${i} expected ${expected[i]}, got ${actual[i]} (expected [${Array.from(expected).join(",")}], got [${Array.from(actual).join(",")}])`,
      )
    }
  }
}

function encodeText(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function bytesToBase64(bytes: Uint8Array, urlSafe: boolean): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  const encoded = btoa(binary)
  if (!urlSafe) return encoded
  return encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state
  }
}

describe("decodeBase64", () => {
  test("decodes standard vectors, padding, and unpadded input", () => {
    assertSame(decodeBase64("SGVsbG8="), encodeText("Hello"), "Hello padded")
    assertSame(decodeBase64("TWFu"), encodeText("Man"), "Man")
    assertSame(decodeBase64("TWE="), encodeText("Ma"), "Ma padded")
    assertSame(decodeBase64("TWE"), encodeText("Ma"), "Ma unpadded")
    assertSame(decodeBase64("TQ=="), encodeText("M"), "M padded")
    assertSame(decodeBase64("TQ"), encodeText("M"), "M unpadded")
    assertSame(decodeBase64("AA=="), new Uint8Array([0]), "zero byte")
    assertSame(decodeBase64("AAA="), new Uint8Array([0, 0]), "two zero bytes")
    assertSame(decodeBase64("AAAA"), new Uint8Array([0, 0, 0]), "three zero bytes")
    assertSame(decodeBase64("/w=="), new Uint8Array([255]), "255")
  })

  test("rejects empty, invalid length, and malformed padding", () => {
    const invalid = [
      "",
      "A",
      "AAAAA",
      "AA=",
      "AAA==",
      "A===",
      "====",
      "=",
      "==",
      "===",
      "AAAA=",
      "AAAAA===",
      "AA=A",
      "A=AA",
      "AA==AA",
      "AAAA====",
      "A=AA=",
    ]
    for (const value of invalid) {
      expect(decodeBase64(value)).toBeNull()
    }
  })

  test("preserves non-canonical trailing bits in standard base64", () => {
    assertSame(decodeBase64("AB=="), new Uint8Array([0]), "AB==")
    assertSame(decodeBase64("AB"), new Uint8Array([0]), "AB")
    assertSame(decodeBase64("AAB="), new Uint8Array([0, 0]), "AAB=")
    assertSame(decodeBase64("AAB"), new Uint8Array([0, 0]), "AAB")
    assertSame(decodeBase64("AP=="), new Uint8Array([0]), "AP==")
  })

  test("rejects whitespace, invalid characters, and url-safe alphabet characters", () => {
    const invalid = [
      "A A",
      "AA AA",
      " AA",
      "AA ",
      "AA\t",
      "AA\n",
      "AA\r",
      "AA\f",
      "\v",
      "AA\v",
      "AA\u00a0",
      "AA\u1680",
      "AA\u2003",
      "AA\u2028",
      "AA\u2029",
      "AA\ufeff",
      "AA-",
      "AA_",
      "AA.",
      "AA,",
      "AA!",
      "!AAA",
      "A!AA",
      "é",
      "AAé",
      "AA\0",
    ]
    for (const value of invalid) {
      expect(decodeBase64(value)).toBeNull()
    }
  })
})

describe("decodeBase64Url (non-strict)", () => {
  test("decodes base64url vectors and preserves permissive trailing bits", () => {
    assertSame(decodeBase64Url("SGVsbG8"), encodeText("Hello"), "Hello")
    assertSame(decodeBase64Url("TWFu"), encodeText("Man"), "Man")
    assertSame(decodeBase64Url("TWE"), encodeText("Ma"), "Ma")
    assertSame(decodeBase64Url("TQ"), encodeText("M"), "M")
    assertSame(decodeBase64Url("-w"), new Uint8Array([251]), "-w")
    assertSame(decodeBase64Url("-_"), new Uint8Array([251]), "-_ non-canonical")
    assertSame(decodeBase64Url("___"), new Uint8Array([255, 255]), "___")
    assertSame(decodeBase64Url("AB"), new Uint8Array([0]), "AB non-canonical")
    assertSame(decodeBase64Url("AAB"), new Uint8Array([0, 0]), "AAB non-canonical")
  })

  test("rejects empty, invalid length, padding, whitespace, and invalid characters", () => {
    const invalid = [
      "",
      "A",
      "AAAAA",
      "AA=",
      "AA==",
      "AAA=",
      "====",
      "=",
      "==",
      "TQ==",
      "TWE=",
      "AA=A",
      "A=AA",
      "AA==AA",
      "A A",
      " AA",
      "AA ",
      "AA\t",
      "AA\n",
      "AA\r",
      "AA\f",
      "AA\v",
      "AA\u00a0",
      "AA\u2003",
      "AA\ufeff",
      "+w",
      "//",
      "AA+",
      "AA/",
      "AA.",
      "AA!",
      "é",
      "AA\0",
    ]
    for (const value of invalid) {
      expect(decodeBase64Url(value)).toBeNull()
    }
  })
})

describe("decodeBase64UrlStrict", () => {
  test("decodes canonical base64url vectors", () => {
    assertSame(decodeBase64UrlStrict("SGVsbG8"), encodeText("Hello"), "Hello")
    assertSame(decodeBase64UrlStrict("TWFu"), encodeText("Man"), "Man")
    assertSame(decodeBase64UrlStrict("TWE"), encodeText("Ma"), "Ma")
    assertSame(decodeBase64UrlStrict("TQ"), encodeText("M"), "M")
    assertSame(decodeBase64UrlStrict("AA"), new Uint8Array([0]), "AA")
    assertSame(decodeBase64UrlStrict("AQ"), new Uint8Array([1]), "AQ")
    assertSame(decodeBase64UrlStrict("Ag"), new Uint8Array([2]), "Ag")
    assertSame(decodeBase64UrlStrict("Aw"), new Uint8Array([3]), "Aw")
    assertSame(decodeBase64UrlStrict("AAA"), new Uint8Array([0, 0]), "AAA")
    assertSame(decodeBase64UrlStrict("AAE"), new Uint8Array([0, 1]), "AAE")
    assertSame(decodeBase64UrlStrict("AAI"), new Uint8Array([0, 2]), "AAI")
    assertSame(decodeBase64UrlStrict("AAM"), new Uint8Array([0, 3]), "AAM")
    assertSame(decodeBase64UrlStrict("AAAA"), new Uint8Array([0, 0, 0]), "AAAA")
    assertSame(decodeBase64UrlStrict("-w"), new Uint8Array([251]), "-w")
    assertSame(decodeBase64UrlStrict("__A"), new Uint8Array([255, 240]), "__A")
  })

  test("rejects non-zero trailing bits in 2- and 3-character remainders", () => {
    const invalid = [
      "AB",
      "AC",
      "AP",
      "AR",
      "-_",
      "--",
      "__",
      "AAB",
      "AAC",
      "AAD",
      "___",
      "AA_",
      "AA-",
      "e31",
    ]
    for (const value of invalid) {
      expect(decodeBase64UrlStrict(value)).toBeNull()
    }
  })

  test("accepts exactly the canonical trailing characters for every remainder", () => {
    for (let value = 0; value < URL_ALPHABET.length; value++) {
      const ch = URL_ALPHABET[value]!
      const two = `A${ch}`
      assertSame(
        decodeBase64UrlStrict(two),
        value % 16 === 0 ? refBase64Url(two, true) : null,
        `2-char trailing ${value}`,
      )
      const three = `AA${ch}`
      assertSame(
        decodeBase64UrlStrict(three),
        value % 4 === 0 ? refBase64Url(three, true) : null,
        `3-char trailing ${value}`,
      )
      const four = `AAA${ch}`
      assertSame(decodeBase64UrlStrict(four), refBase64Url(four, true), `4-char trailing ${value}`)
    }
  })

  test("rejects empty, invalid length, padding, whitespace, and invalid characters", () => {
    const invalid = [
      "",
      "A",
      "AAAAA",
      "AA=",
      "AA==",
      "AAA=",
      "====",
      "=",
      "==",
      "TQ==",
      "TWE=",
      "AA=A",
      "A=AA",
      "AA==AA",
      "A A",
      " AA",
      "AA ",
      "AA\t",
      "AA\n",
      "AA\r",
      "AA\f",
      "AA\v",
      "AA\u00a0",
      "AA\u2003",
      "AA\ufeff",
      "+w",
      "//",
      "AA+",
      "AA/",
      "AA.",
      "AA!",
      "é",
      "AA\0",
    ]
    for (const value of invalid) {
      expect(decodeBase64UrlStrict(value)).toBeNull()
    }
  })
})

describe("shared base64 helper semantics", () => {
  test("all decoders return null for empty and non-string input without throwing", () => {
    const decoders = [decodeBase64, decodeBase64Url, decodeBase64UrlStrict]
    for (const decode of decoders) {
      expect(decode("")).toBeNull()
      expect(decode(null as any)).toBeNull()
      expect(decode(undefined as any)).toBeNull()
      expect(decode(0 as any)).toBeNull()
      expect(decode({} as any)).toBeNull()
    }
  })

  test("all decoders reject every ASCII whitespace character at any position", () => {
    const whitespace = [" ", "\t", "\n", "\r", "\f"]
    const decoders = [decodeBase64, decodeBase64Url, decodeBase64UrlStrict]
    for (const ws of whitespace) {
      for (const value of [`${ws}TWFu`, `TW${ws}Fu`, `TWFu${ws}`, ws]) {
        for (const decode of decoders) {
          expect(decode(value)).toBeNull()
        }
      }
    }
  })

  test("matches reference semantics exhaustively on short mixed inputs", () => {
    const pool = ["A", "B", "Q", "g", "w", "+", "/", "-", "_", "=", " ", "\n", "!"]
    const check = (value: string) => {
      assertSame(decodeBase64(value), refStandard(value), `standard ${JSON.stringify(value)}`)
      assertSame(
        decodeBase64Url(value),
        refBase64Url(value, false),
        `url ${JSON.stringify(value)}`,
      )
      assertSame(
        decodeBase64UrlStrict(value),
        refBase64Url(value, true),
        `url-strict ${JSON.stringify(value)}`,
      )
    }
    check("")
    for (const a of pool) {
      check(a)
      for (const b of pool) {
        check(a + b)
        for (const c of pool) {
          check(a + b + c)
          for (const d of pool) {
            check(a + b + c + d)
          }
        }
      }
    }
  })

  test("matches reference semantics on deterministic random fuzz inputs", () => {
    const mixed = [
      ...STANDARD_ALPHABET,
      ..."=-_!@#$%^&*()[]{}:;,.? \t\n\r\f\v",
      "\u00a0",
      "\u2003",
      "\ufeff",
      "é",
      "\0",
    ]
    const rng = makeRng(0x12345678)
    for (let n = 0; n < 4000; n++) {
      const length = rng() % 49
      const mode = rng() % 3
      let value = ""
      for (let i = 0; i < length; i++) {
        if (mode === 0) {
          value += mixed[rng() % mixed.length]!
        } else if (mode === 1) {
          value += STANDARD_ALPHABET[rng() % STANDARD_ALPHABET.length]!
        } else {
          value += URL_ALPHABET[rng() % URL_ALPHABET.length]!
        }
      }
      if (mode === 1 && rng() % 4 === 0) value += "=".repeat(rng() % 4)
      if (mode === 2 && rng() % 4 === 0) value += "=".repeat(rng() % 3)
      assertSame(decodeBase64(value), refStandard(value), `standard fuzz ${JSON.stringify(value)}`)
      assertSame(
        decodeBase64Url(value),
        refBase64Url(value, false),
        `url fuzz ${JSON.stringify(value)}`,
      )
      assertSame(
        decodeBase64UrlStrict(value),
        refBase64Url(value, true),
        `url-strict fuzz ${JSON.stringify(value)}`,
      )
    }
  })

  test("round-trips random byte payloads and rejects non-canonical url encodings strictly", () => {
    const rng = makeRng(0x9e3779b9)
    for (let n = 0; n < 200; n++) {
      const length = 1 + (rng() % 64)
      const bytes = new Uint8Array(length)
      for (let i = 0; i < length; i++) bytes[i] = rng() & 255
      const standard = bytesToBase64(bytes, false)
      assertSame(decodeBase64(standard), bytes, `standard padded ${n}`)
      assertSame(decodeBase64(standard.replace(/=+$/, "")), bytes, `standard unpadded ${n}`)
      const url = bytesToBase64(bytes, true)
      assertSame(decodeBase64Url(url), bytes, `url ${n}`)
      assertSame(decodeBase64UrlStrict(url), bytes, `url strict ${n}`)
    }
  })
})
