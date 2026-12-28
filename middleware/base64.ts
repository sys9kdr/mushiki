/**
 * Shared base64/base64url decoders backed by native `Uint8Array.fromBase64`.
 *
 * The native decoder is forgiving about ASCII whitespace, so each helper
 * rejects whitespace explicitly and keeps the strict validation rules relied
 * on by auth, JWT, and session tokens. All malformed input returns null.
 */

type Base64Options = { alphabet: "base64" | "base64url" }
const Base64 = Uint8Array as unknown as {
  fromBase64(value: string, options: Base64Options): Uint8Array
}
const WHITESPACE = /[\t\n\f\r ]/

export function decodeBase64(value: string): Uint8Array | null {
  try {
    const length = value.length
    if (length === 0 || (length & 3) === 1) return null
    let end = length
    let padding = 0
    while (end > 0 && value.charCodeAt(end - 1) === 61) {
      end--
      padding++
    }
    if (padding > 2 || (padding > 0 && (length & 3) !== 0) || end === 0) return null
    if (WHITESPACE.test(value)) return null
    return Base64.fromBase64(value, { alphabet: "base64" })
  } catch {
    return null
  }
}

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
const BASE64URL_VALUES = new Uint8Array(128).fill(255)
for (let i = 0; i < BASE64URL_ALPHABET.length; i++) {
  BASE64URL_VALUES[BASE64URL_ALPHABET.charCodeAt(i)] = i
}

function decodeBase64UrlInternal(value: string, strictTrailingBits: boolean): Uint8Array | null {
  try {
    const length = value.length
    if (length === 0 || (length & 3) === 1) return null
    if (value.includes("=") || WHITESPACE.test(value)) return null
    if (strictTrailingBits) {
      const remainder = length & 3
      if (remainder === 2) {
        const last = BASE64URL_VALUES[value.charCodeAt(length - 1)] ?? 255
        if ((last & 0x0f) !== 0) return null
      } else if (remainder === 3) {
        const last = BASE64URL_VALUES[value.charCodeAt(length - 1)] ?? 255
        if ((last & 0x03) !== 0) return null
      }
    }
    return Base64.fromBase64(value, { alphabet: "base64url" })
  } catch {
    return null
  }
}

export function decodeBase64Url(value: string): Uint8Array | null {
  return decodeBase64UrlInternal(value, false)
}

export function decodeBase64UrlStrict(value: string): Uint8Array | null {
  return decodeBase64UrlInternal(value, true)
}
