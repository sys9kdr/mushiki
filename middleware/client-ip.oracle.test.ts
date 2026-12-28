import { describe, expect, test } from "bun:test"
import { clientIp, resolveClientIp } from "./client-ip.ts"

const SOCKET = "10.0.0.1"

function headers(xff?: string): Headers {
  return new Headers(xff === undefined ? undefined : { "x-forwarded-for": xff })
}

describe("client-ip oracle", () => {
  test("invalid trustProxy throws at construction and in resolveClientIp", () => {
    for (const bad of [-1, 1.5, NaN, Infinity, "1", null] as any[]) {
      expect(() => clientIp({ trustProxy: bad })).toThrow(TypeError)
      expect(() => resolveClientIp(SOCKET, headers(), bad)).toThrow(TypeError)
    }
    expect(() => clientIp(null as any)).toThrow(TypeError)
  })

  test("default and trustProxy false/0 ignore XFF entirely", () => {
    expect(resolveClientIp(SOCKET, headers("1.2.3.4"))).toBe(SOCKET)
    expect(resolveClientIp(SOCKET, headers("1.2.3.4"), false)).toBe(SOCKET)
    expect(resolveClientIp(SOCKET, headers("1.2.3.4"), 0)).toBe(SOCKET)
    expect(resolveClientIp(undefined, headers("1.2.3.4"))).toBeUndefined()
  })

  test("trustProxy true takes the leftmost entry", () => {
    expect(resolveClientIp(SOCKET, headers("1.2.3.4, 5.6.7.8"), true)).toBe("1.2.3.4")
    expect(resolveClientIp(SOCKET, headers("1.2.3.4"), true)).toBe("1.2.3.4")
    expect(resolveClientIp(undefined, headers("1.2.3.4"), true)).toBe("1.2.3.4")
  })

  test("hop counts trust from the right; prepended entries are ignored", () => {
    // chain: [spoof, client, proxy1, socket] with 2 trusted hops
    // (proxy1 + socket peer) -> client.
    expect(resolveClientIp(SOCKET, headers("9.9.9.9, 203.0.113.7, 10.0.0.2"), 2)).toBe(
      "203.0.113.7",
    )
    expect(resolveClientIp(SOCKET, headers("9.9.9.9, 203.0.113.7"), 1)).toBe("203.0.113.7")
    // Fewer XFF entries than trusted hops: topology mismatch, fail
    // closed to the socket instead of clamping to the leftmost
    // (client-controlled) entry. Same without a socket anchor.
    expect(resolveClientIp(SOCKET, headers("203.0.113.7"), 5)).toBe(SOCKET)
    expect(resolveClientIp(SOCKET, headers("203.0.113.7, 10.0.0.2"), 5)).toBe(SOCKET)
    expect(resolveClientIp(undefined, headers("203.0.113.7"), 1)).toBeUndefined()
  })

  test("missing or empty XFF falls back to the socket IP", () => {
    for (const xff of [undefined, "", "   "]) {
      expect(resolveClientIp(SOCKET, headers(xff), true)).toBe(SOCKET)
      expect(resolveClientIp(SOCKET, headers(xff), 1)).toBe(SOCKET)
    }
  })

  test("malformed entries in the trusted suffix poison the header (fail closed)", () => {
    for (const xff of [
      "203.0.113.7, garbage",
      "203.0.113.7:1234",
      "203.0.113.7,",
      "999.1.1.1",
      "010.0.0.1", // leading zero: octal/decimal ambiguity
      "1.2.3",
      "1.2.3.4.5",
      "-1.2.3.4",
      "1.2.3.4/32",
    ]) {
      expect(resolveClientIp(SOCKET, headers(xff), true)).toBe(SOCKET)
      expect(resolveClientIp(SOCKET, headers(xff), 1)).toBe(SOCKET)
    }
    // Entries left of the resolved client are client-prepended and
    // ignored entirely under numeric trust, malformed or not: garbage
    // there must not push the client into the shared proxy bucket.
    for (const xff of ["garbage, 203.0.113.7", "unknown, 203.0.113.7", ", 203.0.113.7"]) {
      expect(resolveClientIp(SOCKET, headers(xff), 1)).toBe("203.0.113.7")
    }
    expect(resolveClientIp(SOCKET, headers("203.0.113.7,, 10.0.0.2"), 1)).toBe("10.0.0.2")
    for (const xff of ["garbage, 203.0.113.7", "unknown, 203.0.113.7", ", 203.0.113.7"]) {
      // trustProxy: true trusts the whole chain, so it still poisons.
      expect(resolveClientIp(SOCKET, headers(xff), true)).toBe(SOCKET)
    }
  })

  test("IPv6 entries validate and normalize case", () => {
    expect(resolveClientIp(SOCKET, headers("2001:DB8::1, 10.0.0.2"), 2)).toBe("2001:db8::1")
    expect(resolveClientIp(SOCKET, headers("::1"), true)).toBe("::1")
    // Canonicalized for bucketing: IPv4-mapped collapses to IPv4 and
    // expanded spellings compress, so equivalent forms share a bucket.
    expect(resolveClientIp(SOCKET, headers("::ffff:192.0.2.1"), true)).toBe("192.0.2.1")
    expect(resolveClientIp(SOCKET, headers("::ffff:c000:0201"), true)).toBe("192.0.2.1")
    expect(
      resolveClientIp(SOCKET, headers("2001:0db8:0000:0000:0000:ff00:0042:8329"), true),
    ).toBe("2001:db8::ff00:42:8329")
    expect(resolveClientIp("::ffff:10.0.0.1", headers())).toBe("10.0.0.1")
  })

  test("malformed IPv6 entries are rejected", () => {
    for (const xff of [
      "2001:db8:::1",
      "2001:db8::1::2",
      "12345::",
      "gggg::1",
      "fe80::1%eth0",
      "[2001:db8::1]",
      "1:2:3:4:5:6:7", // too few groups without ::
      "1:2:3:4:5:6:7:8:9", // too many
      "1.2.3.4::", // embedded v4 not in final position
      "::ffff:999.1.1.1",
      ":",
      ":::",
    ]) {
      expect(resolveClientIp(SOCKET, headers(xff), true)).toBe(SOCKET)
    }
  })

  test("middleware rewrites ctx.clientIp and is safe to register twice", async () => {
    const ctx: any = {
      req: new Request("http://x/", { headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.7" } }),
      params: {},
      state: {},
      clientIp: SOCKET,
    }
    const ok = async () => new Response("ok")
    await clientIp({ trustProxy: 1 })(ctx, ok)
    expect(ctx.clientIp).toBe("203.0.113.7")
    // Second run resolves from the original socket IP, not the resolved
    // value, so hop math does not drift.
    await clientIp({ trustProxy: 1 })(ctx, ok)
    expect(ctx.clientIp).toBe("203.0.113.7")
    await clientIp({ trustProxy: false })(ctx, ok)
    expect(ctx.clientIp).toBe(SOCKET)
  })

  test("middleware without a socket IP and without trust leaves clientIp undefined", async () => {
    const ctx: any = {
      req: new Request("http://x/", { headers: { "x-forwarded-for": "1.2.3.4" } }),
      params: {},
      state: {},
    }
    await clientIp()(ctx, async () => new Response("ok"))
    expect(ctx.clientIp).toBeUndefined()
  })
})
