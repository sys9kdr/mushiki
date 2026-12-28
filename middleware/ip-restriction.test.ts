import { describe, expect, test } from "bun:test"
import { createApp, type IpRestrictionOptions } from "../index.ts"
import { clientIp } from "./client-ip.ts"
import { ipRestriction } from "./ip-restriction.ts"
import { runMiddleware, withServer } from "../test/helpers.ts"

async function call(
  options: IpRestrictionOptions | undefined,
  clientIpValue?: string,
  path = "/resource",
): Promise<Response> {
  const middleware = ipRestriction(options)
  const { response } = await runMiddleware(middleware, {
    req: new Request(`http://test.local${path}`),
    ...(clientIpValue === undefined ? {} : { clientIp: clientIpValue }),
  })
  return response
}

async function allowed(
  options: IpRestrictionOptions,
  ip: string | undefined,
): Promise<boolean> {
  return (await call(options, ip)).status === 200
}

describe("ipRestriction construction", () => {
  test("rejects invalid options and list shapes", () => {
    expect(() => ipRestriction(null as any)).toThrow(TypeError)
    expect(() => ipRestriction("x" as any)).toThrow(TypeError)
    expect(() => ipRestriction({ allowList: "10.0.0.0/8" as any })).toThrow(TypeError)
    expect(() => ipRestriction({ denyList: "10.0.0.0/8" as any })).toThrow(TypeError)
    expect(() => ipRestriction({ allowList: [1 as any] })).toThrow(TypeError)
    expect(() => ipRestriction({ denyList: [null as any] })).toThrow(TypeError)
    expect(() => ipRestriction({ allowMissingIp: "yes" as any })).toThrow(TypeError)
    expect(() => ipRestriction({ onDenied: "nope" as any })).toThrow(TypeError)
  })

  test("rejects malformed IPv4 and CIDR rules", () => {
    const bad = [
      "",
      " ",
      "1.2.3",
      "1.2.3.4.5",
      "256.0.0.1",
      "01.2.3.4",
      "1.02.3.4",
      "1.2.3.04",
      "1.2.3.4 ",
      "1.2.3.4.",
      ".1.2.3",
      "1..2.3",
      "1.2.3.-1",
      "example.com",
      "1.2.3.4:80",
      "1.2.3.4/",
      "1.2.3.4/33",
      "1.2.3.4/-1",
      "1.2.3.4/abc",
      "1.2.3.4/24/1",
      "1.2.3.4/+24",
    ]
    for (const rule of bad) {
      expect(() => ipRestriction({ allowList: [rule] })).toThrow(TypeError)
      expect(() => ipRestriction({ denyList: [rule] })).toThrow(TypeError)
    }
  })

  test("rejects malformed IPv6 and CIDR rules", () => {
    const bad = [
      ":",
      ":::",
      "1::2::3",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3:4:5:6:7:8::",
      "1::2:3:4:5:6:7:8",
      "12345::1",
      "gggg::1",
      "::1%eth0",
      "[::1]",
      "::ffff:1.2.3.999",
      "::ffff:01.2.3.4",
      "192.0.2.1::",
      "1:2:3:4:5:6:192.0.2.1:7",
      "1:2:3:4:5:6:7:192.0.2.1",
      "::1/129",
      "::/129",
      "::1/",
      "::1/abc",
      "::1/64/1",
      "2001:db8::/9999",
    ]
    for (const rule of bad) {
      expect(() => ipRestriction({ allowList: [rule] })).toThrow(TypeError)
      expect(() => ipRestriction({ denyList: [rule] })).toThrow(TypeError)
    }
  })

  test("validates every rule even after a wildcard", () => {
    expect(() => ipRestriction({ allowList: ["*", "not-an-ip"] })).toThrow(TypeError)
    expect(() => ipRestriction({ denyList: ["10.0.0.0/8", "*", "10.0.0.0/99"] })).toThrow(
      TypeError,
    )
  })
})

describe("ipRestriction IPv4", () => {
  test("single address allow and deny lists", async () => {
    expect(await allowed({ allowList: ["203.0.113.7"] }, "203.0.113.7")).toBe(true)
    expect(await allowed({ allowList: ["203.0.113.7"] }, "203.0.113.8")).toBe(false)
    expect(await allowed({ denyList: ["203.0.113.7"] }, "203.0.113.7")).toBe(false)
    expect(await allowed({ denyList: ["203.0.113.7"] }, "203.0.113.8")).toBe(true)
  })

  test("CIDR boundaries include network and broadcast, exclude neighbors", async () => {
    const options = { allowList: ["192.0.2.0/24"] }
    expect(await allowed(options, "192.0.2.0")).toBe(true)
    expect(await allowed(options, "192.0.2.1")).toBe(true)
    expect(await allowed(options, "192.0.2.255")).toBe(true)
    expect(await allowed(options, "192.0.1.255")).toBe(false)
    expect(await allowed(options, "192.0.3.0")).toBe(false)

    const nonByte = { allowList: ["192.168.1.128/25"] }
    expect(await allowed(nonByte, "192.168.1.128")).toBe(true)
    expect(await allowed(nonByte, "192.168.1.255")).toBe(true)
    expect(await allowed(nonByte, "192.168.1.127")).toBe(false)
    expect(await allowed(nonByte, "192.168.2.0")).toBe(false)
  })

  test("/0 and /32 prefixes", async () => {
    expect(await allowed({ allowList: ["0.0.0.0/0"] }, "203.0.113.9")).toBe(true)
    expect(await allowed({ denyList: ["0.0.0.0/0"] }, "203.0.113.9")).toBe(false)
    expect(await allowed({ allowList: ["198.51.100.4/32"] }, "198.51.100.4")).toBe(true)
    expect(await allowed({ allowList: ["198.51.100.4/32"] }, "198.51.100.5")).toBe(false)
  })

  test("empty allowList/denyList and no rules allow valid IPs", async () => {
    expect(await allowed({}, "203.0.113.7")).toBe(true)
    expect(await allowed({ allowList: [], denyList: [] }, "203.0.113.7")).toBe(true)
    expect(await allowed({ allowList: [] }, "203.0.113.7")).toBe(true)
  })
})

describe("ipRestriction IPv6", () => {
  test("single addresses match equivalent spellings and casing", async () => {
    const options = { allowList: ["2001:db8::1"] }
    expect(await allowed(options, "2001:db8::1")).toBe(true)
    expect(await allowed(options, "2001:0DB8:0000:0000:0000:0000:0000:0001")).toBe(true)
    expect(await allowed(options, "2001:db8::2")).toBe(false)
    expect(await allowed({ allowList: ["::1"] }, "0:0:0:0:0:0:0:1")).toBe(true)
    expect(await allowed({ allowList: ["::"] }, "0:0:0:0:0:0:0:0")).toBe(true)
    expect(await allowed({ allowList: ["1::"] }, "1:0:0:0:0:0:0:0")).toBe(true)
  })

  test("CIDR boundaries and prefix masks", async () => {
    const options = { allowList: ["2001:db8::/32"] }
    expect(await allowed(options, "2001:db8::")).toBe(true)
    expect(await allowed(options, "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff")).toBe(true)
    expect(await allowed(options, "2001:db9::1")).toBe(false)
    expect(await allowed(options, "2001:db7:ffff::1")).toBe(false)

    const narrow = { allowList: ["2001:db8:8000::/33"] }
    expect(await allowed(narrow, "2001:db8:8000::")).toBe(true)
    expect(await allowed(narrow, "2001:db8:ffff::1")).toBe(true)
    expect(await allowed(narrow, "2001:db8:7fff::1")).toBe(false)

    expect(await allowed({ allowList: ["::/0"] }, "2001:db8::1")).toBe(true)
    expect(await allowed({ denyList: ["::/0"] }, "2001:db8::1")).toBe(false)
    expect(await allowed({ allowList: ["2001:db8::1/128"] }, "2001:db8::1")).toBe(true)
    expect(await allowed({ allowList: ["2001:db8::1/128"] }, "2001:db8::2")).toBe(false)
  })

  test("embedded IPv4 and mixed-width prefix masks", async () => {
    const options = { allowList: ["2001:db8::192.0.2.1"] }
    expect(await allowed(options, "2001:db8::c000:201")).toBe(true)
    expect(await allowed(options, "2001:db8::192.0.2.2")).toBe(false)

    const mixed = { allowList: ["2001:db8::/48"] }
    expect(await allowed(mixed, "2001:db8:0:ffff::1")).toBe(true)
    expect(await allowed(mixed, "2001:db8:1::1")).toBe(false)
  })

  test("IPv4-mapped IPv6 matches the IPv4 form in both directions", async () => {
    expect(await allowed({ allowList: ["192.0.2.1"] }, "::ffff:192.0.2.1")).toBe(true)
    expect(await allowed({ allowList: ["::ffff:192.0.2.1"] }, "192.0.2.1")).toBe(true)
    expect(await allowed({ allowList: ["::ffff:c000:201"] }, "192.0.2.1")).toBe(true)
    expect(await allowed({ allowList: ["::ffff:c000:201"] }, "192.0.2.2")).toBe(false)

    const mappedCidr = { allowList: ["::ffff:192.0.2.0/120"] }
    expect(await allowed(mappedCidr, "192.0.2.5")).toBe(true)
    expect(await allowed(mappedCidr, "::ffff:192.0.2.5")).toBe(true)
    expect(await allowed(mappedCidr, "192.0.3.1")).toBe(false)
    expect(await allowed({ allowList: ["::ffff:0:0/96"] }, "203.0.113.9")).toBe(true)

    // Prefix < 96 stays an IPv6 range; plain IPv4 clients do not match it.
    const broadMapped = { allowList: ["::ffff:0:0/95"] }
    expect(await allowed(broadMapped, "203.0.113.9")).toBe(false)
    expect(await allowed(broadMapped, "::ffff:203.0.113.9")).toBe(true)
    expect(await allowed({ allowList: ["::/0"] }, "203.0.113.9")).toBe(false)
  })
})

describe("ipRestriction rule precedence and wildcards", () => {
  test("deny wins over allow when both match", async () => {
    const options = {
      allowList: ["10.0.0.0/8"],
      denyList: ["10.1.0.0/16", "10.2.3.4"],
    }
    expect(await allowed(options, "10.9.9.9")).toBe(true)
    expect(await allowed(options, "10.1.2.3")).toBe(false)
    expect(await allowed(options, "10.2.3.4")).toBe(false)
    expect(await allowed(options, "192.0.2.1")).toBe(false)
  })

  test("wildcard rules and deny-over-allow with *", async () => {
    expect(await allowed({ allowList: ["*"] }, "203.0.113.7")).toBe(true)
    expect(await allowed({ allowList: ["*"] }, "2001:db8::1")).toBe(true)
    expect(await allowed({ denyList: ["*"] }, "203.0.113.7")).toBe(false)
    expect(await allowed({ denyList: ["*"] }, "2001:db8::1")).toBe(false)
    expect(await allowed({ allowList: ["*"], denyList: ["203.0.113.0/24"] }, "203.0.113.7")).toBe(
      false,
    )
    expect(await allowed({ allowList: ["*"], denyList: ["203.0.113.0/24"] }, "203.0.114.7")).toBe(
      true,
    )
  })
})

describe("ipRestriction missing IP and responses", () => {
  test("missing, empty, and unparseable client IPs are denied by default", async () => {
    for (const ip of [undefined, "", "not-an-ip", "1.2.3.999", "01.2.3.4", "::gg"]) {
      let called = 0
      const middleware = ipRestriction({ allowList: ["*"] })
      const { response } = await runMiddleware(middleware, {
        ...(ip === undefined ? {} : { clientIp: ip }),
        terminal: () => {
          called++
          return new Response("ok")
        },
      })
      expect(response.status).toBe(403)
      expect(called).toBe(0)
    }
  })

  test("missing IP is denied even with no configured rules unless allowMissingIp", async () => {
    expect((await call(undefined, undefined)).status).toBe(403)
    expect((await call({ allowList: [] }, undefined)).status).toBe(403)
    expect((await call({ allowMissingIp: true }, undefined)).status).toBe(200)
    expect((await call({ allowList: ["*"], allowMissingIp: true }, "")).status).toBe(200)
    expect((await call({ allowList: ["10.0.0.0/8"], allowMissingIp: true }, "bad")).status).toBe(
      200,
    )
    expect((await call({ denyList: ["*"], allowMissingIp: true }, undefined)).status).toBe(200)
  })

  test("default denial is a plain 403 without IP or path leakage", async () => {
    const res = await call(
      { allowList: ["10.0.0.0/8"] },
      "198.51.100.9",
      "/secret/admin/path",
    )
    expect(res.status).toBe(403)
    const body = await res.text()
    expect(JSON.parse(body)).toEqual({
      error: { code: "forbidden", message: "Forbidden" },
    })
    expect(body).not.toContain("198.51.100.9")
    expect(body).not.toContain("secret")
  })

  test("custom onDenied receives ctx and ip, supports async, and validates the response", async () => {
    let seenIp: string | undefined = "unset"
    let seenPath = ""
    const middleware = ipRestriction({
      allowList: ["10.0.0.0/8"],
      onDenied: async (ctx, ip) => {
        seenIp = ip
        seenPath = new URL(ctx.req.url).pathname
        await Bun.sleep(1)
        return Response.json({ blocked: true }, { status: 429 })
      },
    })
    const { response } = await runMiddleware(middleware, {
      clientIp: "198.51.100.9",
      req: new Request("http://test.local/blocked"),
    })
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ blocked: true })
    expect(seenIp).toBe("198.51.100.9")
    expect(seenPath).toBe("/blocked")

    const missing = ipRestriction({
      onDenied: (_ctx, ip) => {
        seenIp = ip
        return new Response("no ip", { status: 403 })
      },
    })
    const missingRes = await runMiddleware(missing, {})
    expect(missingRes.response.status).toBe(403)
    expect(seenIp).toBeUndefined()

    const syncBad = ipRestriction({ allowList: ["10.0.0.0/8"], onDenied: (() => "bad") as any })
    await expect(
      runMiddleware(syncBad, { clientIp: "198.51.100.9" }),
    ).rejects.toThrow(TypeError)
    const asyncBad = ipRestriction({
      allowList: ["10.0.0.0/8"],
      onDenied: (async () => "bad") as any,
    })
    await expect(
      runMiddleware(asyncBad, { clientIp: "198.51.100.9" }),
    ).rejects.toThrow(TypeError)
  })

  test("allowed requests continue with async downstream", async () => {
    const middleware = ipRestriction({ allowList: ["192.0.2.0/24"] })
    const { response } = await runMiddleware(middleware, {
      clientIp: "192.0.2.10",
      terminal: async () => {
        await Bun.sleep(1)
        return new Response("next", { status: 201 })
      },
    })
    expect(response.status).toBe(201)
    expect(await response.text()).toBe("next")
  })
})

describe("ipRestriction with clientIp() and real sockets", () => {
  test("spoofed X-Forwarded-For cannot bypass without trustProxy", async () => {
    const app = createApp()
      .use(ipRestriction({ allowList: ["203.0.113.7"] }))
      .get("/", () => new Response("ok"))
    await withServer(app, async (server) => {
      const res = await server.fetch("/", {
        headers: { "x-forwarded-for": "203.0.113.7" },
      })
      expect(res.status).toBe(403)
    })
  })

  test("trustProxy honors the resolved client IP only", async () => {
    const app = createApp()
      .use(clientIp({ trustProxy: 1 }))
      .use(ipRestriction({ allowList: ["203.0.113.7"] }))
      .get("/", () => new Response("ok"))
    await withServer(app, async (server) => {
      const ok = await server.fetch("/", {
        headers: { "x-forwarded-for": "203.0.113.7" },
      })
      expect(ok.status).toBe(200)

      const prepended = await server.fetch("/", {
        headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.7" },
      })
      expect(prepended.status).toBe(200)

      const other = await server.fetch("/", {
        headers: { "x-forwarded-for": "198.51.100.3" },
      })
      expect(other.status).toBe(403)
    })
  })

  test("socket IP is checked and mapped loopback matches IPv4 CIDR", async () => {
    const app = createApp()
      .use(ipRestriction({ denyList: ["127.0.0.0/8"] }))
      .get("/", () => new Response("ok"))
    await withServer(app, async (server) => {
      const res = await server.fetch("/", {
        headers: { "x-forwarded-for": "203.0.113.7" },
      })
      expect(res.status).toBe(403)
    })
  })
})
