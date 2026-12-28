import { describe, test } from "bun:test"
import fc from "fast-check"
import { resolveClientIp } from "../../middleware/client-ip.ts"
import { csrf } from "../../middleware/csrf.ts"
import { FC, check } from "./support.ts"


describe("csrf decision reference", () => {
  const hostArb = fc.stringMatching(/^[a-z0-9-]{1,10}\.[a-z]{2,5}$/)
  const schemeArb = fc.constantFrom("http", "https")
  const ownOriginArb = fc.tuple(schemeArb, hostArb).map(([s, h]) => `${s}://${h}`)
  const headerChoice = <T extends string>(values: T[]) =>
    fc.option(fc.constantFrom(...values), { nil: null })

  test("safe/unsafe decision matches Origin > Sec-Fetch-Site > Referer > missing reference", async () => {
    await fc.assert(
      fc.asyncProperty(
        ownOriginArb,
        fc.uniqueArray(hostArb, { minLength: 0, maxLength: 2 }).map((hs) => hs.map((h) => `https://${h}`)),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"),
        fc.option(fc.constantFrom("same", "allowed", "foreign", "null", "dup"), { nil: null }),
        headerChoice(["same-origin", "none", "same-site", "cross-site", "bogus", " Same-Origin "]),
        fc.option(fc.constantFrom("same", "allowed", "foreign", "malformed", "dup"), { nil: null }),
        async (ownOrigin, allowedOrigins, allowMissingOrigin, allowSameSite, method, originKind, secFetchSite, refererKind) => {
          const ownUrl = `${ownOrigin}/target`
          const headers = new Headers()
          if (originKind !== null) {
            headers.set(
              "origin",
              originKind === "same" ? ownOrigin
              : originKind === "allowed" ? (allowedOrigins[0] ?? ownOrigin)
              : originKind === "foreign" ? "https://evil.example"
              : originKind === "null" ? "null"
              : `${ownOrigin}, https://evil.example`,
            )
          }
          if (secFetchSite !== null) headers.set("sec-fetch-site", secFetchSite)
          if (refererKind !== null) {
            headers.set(
              "referer",
              refererKind === "same" ? `${ownUrl}?q=1`
              : refererKind === "allowed" ? `${allowedOrigins[0] ?? ownOrigin}/x`
              : refererKind === "foreign" ? "https://evil.example/path"
              : refererKind === "malformed" ? "http://["
              : `${ownUrl}, https://evil.example/x`,
            )
          }
          // Reference per middleware/csrf.ts documented precedence.
          const safe = method === "GET" || method === "HEAD" || method === "OPTIONS"
          let expected: boolean
          if (safe) expected = true
          else {
            const origin = headers.get("origin")
            const allowed = new Set(allowedOrigins)
            if (origin !== null && (origin === "null" || /[\s,]/.test(origin))) expected = false
            else if (origin !== null) expected = origin === ownOrigin || allowed.has(origin)
            else if (secFetchSite !== null) {
              const v = secFetchSite.trim().toLowerCase()
              expected = v === "same-origin" || v === "none" ? true : v === "same-site" ? allowSameSite : false
            } else if (refererKind !== null) {
              const referer = headers.get("referer")!
              if (/\s/.test(referer)) expected = false
              else {
                try {
                  const ro = new URL(referer).origin
                  expected = ro === ownOrigin || allowed.has(ro)
                } catch {
                  expected = false
                }
              }
            } else expected = allowMissingOrigin
          }
          const mw = csrf({ allowedOrigins, allowMissingOrigin, allowSameSite })
          const ctx: any = { req: new Request(ownUrl, { method, headers }), params: {}, state: {} }
          let hits = 0
          const res = await mw(ctx, () => { hits++; return new Response("ok") })
          check((res.status === 200) === expected, `method=${method} expected=${expected} status=${res.status} headers=${JSON.stringify([...headers])}`)
          check((hits === 1) === expected, `handler hit mismatch`)
        },
      ),
      { ...FC, numRuns: 150 },
    )
  })
})

describe("client-ip IPv6 canonicalization", () => {
  const group = () => fc.integer({ min: 0, max: 0xffff }).map((n) => n.toString(16))
  test("equivalent IPv6 spellings collapse to one canonical value", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 0xffff }), { minLength: 8, maxLength: 8 }),
        (groups) => {
          // Build expanded and compressed spellings from the same 8 groups.
          const expanded = groups.map((g) => g.toString(16)).join(":")
          const upper = groups.map((g) => g.toString(16).toUpperCase()).join(":")
          let bestStart = -1, bestLen = 0
          for (let i = 0; i < 8; ) {
            if (groups[i] !== 0) { i++; continue }
            let j = i
            while (j < 8 && groups[j] === 0) j++
            if (j - i > bestLen) { bestStart = i; bestLen = j - i }
            i = j
          }
          const hex = groups.map((g) => g.toString(16))
          const compressed = bestLen >= 2
            ? `${hex.slice(0, bestStart).join(":")}::${hex.slice(bestStart + bestLen).join(":")}`
            : expanded
          const headers = (ip: string) => new Headers({ "x-forwarded-for": ip })
          const a = resolveClientIp("::1", headers(expanded), true)
          const b = resolveClientIp("::1", headers(upper), true)
          const c = resolveClientIp("::1", headers(compressed), true)
          check(a !== undefined, "expanded accepted")
          check(a === b && b === c, `canonical mismatch: ${expanded} -> ${a}, ${upper} -> ${b}, ${compressed} -> ${c}`)
          // Canonical form must itself be accepted and stable.
          const again = resolveClientIp("::1", headers(a!), true)
          check(again === a, "canonical form is idempotent")
        },
      ),
      { ...FC, numRuns: 150 },
    )
  })
})
