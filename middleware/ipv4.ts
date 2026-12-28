/**
 * Shared strict IPv4 parser used by client-ip and ip-restriction.
 *
 * Internal module: not part of the public package exports. Leading zeros are
 * rejected to avoid octal/decimal ambiguity; embedded IPv4 in IPv6 addresses
 * is parsed through the range form.
 */

/** Parse a strict dotted-quad IPv4 slice into a big-endian unsigned 32-bit number. */
export function parseIpv4Range(value: string, start: number, end: number): number | null {
  let result = 0
  let part = 0
  let digits = 0
  let first = 0
  let n = 0
  for (let i = start; i < end; i++) {
    const code = value.charCodeAt(i)
    if (code === 46) {
      if (digits === 0) return null
      result = result * 256 + n
      part++
      if (part === 4) return null
      n = 0
      digits = 0
      continue
    }
    if (code < 48 || code > 57) return null
    if (digits === 0) {
      first = code
      // No leading zeros: "010.0.0.1" is octal to some parsers, decimal to
      // others; keep one strict rule across security checks.
      if (first === 48 && i + 1 < end && value.charCodeAt(i + 1) !== 46) {
        return null
      }
    }
    n = n * 10 + (code - 48)
    if (n > 255) return null
    digits++
  }
  if (digits === 0 || part !== 3) return null
  return (result * 256 + n) >>> 0
}

/** Parse a strict dotted-quad IPv4 string into a big-endian unsigned 32-bit number. */
export function parseIpv4(value: string): number | null {
  return parseIpv4Range(value, 0, value.length)
}
