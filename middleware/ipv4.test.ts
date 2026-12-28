import { describe, expect, test } from "bun:test"
import { parseIpv4, parseIpv4Range } from "./ipv4.ts"

describe("ipv4 helpers", () => {
  test("parseIpv4 returns big-endian unsigned 32-bit values", () => {
    expect(parseIpv4("0.0.0.0")).toBe(0)
    expect(parseIpv4("127.0.0.1")).toBe(0x7f000001)
    expect(parseIpv4("192.168.1.10")).toBe(0xc0a8010a)
    expect(parseIpv4("255.255.255.255")).toBe(0xffffffff)
  })

  test("parseIpv4 rejects malformed and ambiguous addresses", () => {
    for (const value of [
      "",
      "1",
      "1.2.3",
      "1.2.3.4.5",
      "1.2.3.",
      ".1.2.3",
      "1..2.3",
      "1.2.3.256",
      "256.0.0.1",
      "010.0.0.1",
      "1.2.3.01",
      "1.2.3.00",
      "1.2.3.4 ",
      " 1.2.3.4",
      "1.2.3.-4",
      "1.2.3.+4",
      "1.2.3.a",
      "::ffff:1.2.3.4",
    ]) {
      expect(parseIpv4(value)).toBeNull()
    }
  })

  test("parseIpv4Range parses embedded IPv4 slices strictly", () => {
    expect(parseIpv4Range("x1.2.3.4y", 1, 8)).toBe(0x01020304)
    expect(parseIpv4Range("1.2.3.0", 0, 7)).toBe(0x01020300)
    expect(parseIpv4Range("1.2.3.01", 0, 8)).toBeNull()
    expect(parseIpv4Range("1.2.3.4x", 0, 8)).toBeNull()
    expect(parseIpv4Range("x1.2.3.4", 0, 8)).toBeNull()
    expect(parseIpv4Range("1.2.3.4", 2, 7)).toBeNull()
  })
})
