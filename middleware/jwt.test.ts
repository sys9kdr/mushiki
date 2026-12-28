import { describe, expect, test } from "bun:test"
import { createApp, type AuthState, type JwtClaims, type JwksOptions } from "../index.ts"
import { authorize } from "./auth.ts"
import { createJwtVerifier, jwt, verifyJwt } from "./jwt.ts"

const enc = new TextEncoder()

function bs(bytes: Uint8Array): any {
  return bytes
}

function b64url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? enc.encode(input) : input
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function toBase64(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function toPem(spki: Uint8Array): string {
  const b64 = toBase64(spki)
  const lines = b64.match(/.{1,64}/g) ?? []
  return `-----BEGIN PUBLIC KEY-----\n${lines.join("\n")}\n-----END PUBLIC KEY-----\n`
}

async function hsSigner(secret: string | Uint8Array): Promise<(input: Uint8Array) => Promise<Uint8Array>> {
  const raw = typeof secret === "string" ? enc.encode(secret) : secret
  const key = await crypto.subtle.importKey(
    "raw",
    bs(raw),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return async (input) =>
    new Uint8Array(await crypto.subtle.sign("HMAC", key, bs(input)))
}

type Signer = (input: Uint8Array) => Promise<Uint8Array>

async function signJwt(
  header: Record<string, unknown>,
  payload: unknown,
  sign: Signer,
): Promise<string> {
  const h = b64url(JSON.stringify(header))
  const p = b64url(JSON.stringify(payload))
  const signature = await sign(enc.encode(`${h}.${p}`))
  return `${h}.${p}.${b64url(signature)}`
}

async function signHs(
  payload: unknown,
  secret: string | Uint8Array,
  header: Record<string, unknown> = {},
): Promise<string> {
  const sign = await hsSigner(secret)
  return signJwt({ alg: "HS256", typ: "JWT", ...header }, payload, sign)
}

type KeyBundle = {
  pair: CryptoKeyPair
  spki: Uint8Array
  pem: string
  jwk: Record<string, unknown>
  sign: Signer
}

async function generateRsa(): Promise<KeyBundle> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    } as any,
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey))
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as Record<string, unknown>
  return {
    pair,
    spki,
    pem: toPem(spki),
    jwk,
    sign: async (input) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: "RSASSA-PKCS1-v1_5" },
          pair.privateKey,
          bs(input),
        ),
      ),
  }
}

async function generateRsaWithModulus(modulusLength: number): Promise<KeyBundle> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey))
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as Record<string, unknown>
  return {
    pair,
    spki,
    pem: toPem(spki),
    jwk,
    sign: async (input) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: "RSASSA-PKCS1-v1_5" },
          pair.privateKey,
          bs(input),
        ),
      ),
  }
}

async function generateEc(): Promise<KeyBundle> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey))
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as Record<string, unknown>
  return {
    pair,
    spki,
    pem: toPem(spki),
    jwk,
    sign: async (input) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          pair.privateKey,
          bs(input),
        ),
      ),
  }
}

async function generateEcCurve(namedCurve: string): Promise<KeyBundle> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey))
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as Record<string, unknown>
  return {
    pair,
    spki,
    pem: toPem(spki),
    jwk,
    sign: async (input) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          pair.privateKey,
          bs(input),
        ),
      ),
  }
}

let rsaPromise: Promise<KeyBundle> | undefined
let rsa2Promise: Promise<KeyBundle> | undefined
let ecPromise: Promise<KeyBundle> | undefined
let ec384Promise: Promise<KeyBundle> | undefined
const rsa = () => (rsaPromise ??= generateRsaWithModulus(2048))
const rsa2 = () => (rsa2Promise ??= generateRsaWithModulus(2048))
const ec = () => (ecPromise ??= generateEc())
const ec384 = () => (ec384Promise ??= generateEcCurve("P-384"))

function makeCtx(headers: Record<string, string> = {}, state: Record<string, any> = {}): any {
  return {
    req: new Request("http://localhost/test", { headers }),
    params: {},
    state,
  }
}

const ok = () => new Response("ok")

function fixedClock(start = 1_700_000_000_000) {
  let value = start
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms
    },
    seconds: () => value / 1000,
  }
}

function jwksResponse(keys: unknown[], init: ResponseInit = {}): Response {
  return new Response(JSON.stringify({ keys }), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  })
}

function publicJwk(bundle: KeyBundle, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...bundle.jwk, use: "sig", ...extra }
}

describe("jwt HS256 middleware", () => {
  test("accepts a valid token, sets typed state, and protects scoped routes only", async () => {
    const clock = fixedClock()
    const token = await signHs(
      { sub: "u1", role: "admin", exp: clock.seconds() + 3600, iat: clock.seconds() },
      "secret",
      { kid: "ignored-for-hs" },
    )
    const app = createApp<{ count: number; user?: JwtClaims }>({ count: 2 })
      .use("/api", jwt({ secret: "secret", now: clock.now }))
      .get("/api/me", ({ state }) => {
        const user: JwtClaims | undefined = state.user
        return Response.json({ count: state.count, sub: user?.sub, role: user?.role })
      })
      .get("/public", ({ state }) => Response.json({ user: state.user ?? null }))

    const publicRes = await app.request("/public")
    expect(publicRes.status).toBe(200)
    expect(await publicRes.json()).toEqual({ user: null })

    const missing = await app.request("/api/me")
    expect(missing.status).toBe(401)
    expect(missing.headers.get("WWW-Authenticate")).toBe("Bearer")

    const bad = await app.request("/api/me", {
      headers: { authorization: "Bearer nope" },
    })
    expect(bad.status).toBe(401)

    const good = await app.request("/api/me", {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(good.status).toBe(200)
    expect(await good.json()).toEqual({ count: 2, sub: "u1", role: "admin" })
  })

  test("custom verify maps claims, rejects null/undefined, and propagates throws", async () => {
    const clock = fixedClock()
    const token = await signHs({ sub: "u1", exp: clock.seconds() + 3600 }, "secret")
    const mapped = jwt<{ id: string }>({
      secret: "secret",
      now: clock.now,
      verify: async (claims) => ({ id: String(claims.sub) }),
    })
    const ctx = makeCtx({ authorization: `Bearer ${token}` })
    const res = await mapped(ctx, async (c: any) => Response.json(c.state.user))
    expect(await res.json()).toEqual({ id: "u1" })

    const rejected = jwt({
      secret: "secret",
      now: clock.now,
      verify: () => null,
    })
    expect(
      (await rejected(makeCtx({ authorization: `Bearer ${token}` }), ok)).status,
    ).toBe(401)

    const rejectedUndefined = jwt({
      secret: "secret",
      now: clock.now,
      verify: () => undefined,
    })
    expect(
      (await rejectedUndefined(makeCtx({ authorization: `Bearer ${token}` }), ok)).status,
    ).toBe(401)

    const throwing = jwt({
      secret: "secret",
      now: clock.now,
      verify: () => {
        throw new Error("map boom")
      },
    })
    await expect(
      throwing(makeCtx({ authorization: `Bearer ${token}` }), ok),
    ).rejects.toThrow("map boom")

    const asyncThrowing = jwt({
      secret: "secret",
      now: clock.now,
      verify: async () => {
        throw new Error("map async boom")
      },
    })
    await expect(
      asyncThrowing(makeCtx({ authorization: `Bearer ${token}` }), ok),
    ).rejects.toThrow("map async boom")
  })

  test("custom getToken and unauthorized are honored", async () => {
    const clock = fixedClock()
    const token = await signHs({ sub: "u1", exp: clock.seconds() + 3600 }, "secret")
    const mw = jwt({
      secret: "secret",
      now: clock.now,
      getToken: (req) => req.headers.get("x-jwt"),
      unauthorized: async () =>
        new Response("custom-unauthorized", {
          status: 401,
          headers: { "x-custom": "yes" },
        }),
    })
    const missing = await mw(makeCtx(), ok)
    expect(missing.status).toBe(401)
    expect(missing.headers.get("x-custom")).toBe("yes")
    expect(await missing.text()).toBe("custom-unauthorized")

    const good = await mw(makeCtx({ "x-jwt": token }), ok)
    expect(good.status).toBe(200)
  })

  test("integrates with authorize using mapped claims", async () => {
    const clock = fixedClock()
    const admin = await signHs(
      { sub: "u1", roles: ["admin"], exp: clock.seconds() + 3600 },
      "secret",
    )
    const user = await signHs(
      { sub: "u2", roles: ["user"], exp: clock.seconds() + 3600 },
      "secret",
    )
    const app = createApp<{ user?: { roles: string[] } }>()
      .use(
        "/admin",
        jwt<{ roles: string[] }>({
          secret: "secret",
          now: clock.now,
          verify: (claims) => ({ roles: claims.roles as string[] }),
        }),
        authorize((u) => u.roles.includes("admin")),
      )
      .get("/admin/panel", ({ state }) => Response.json(state.user))

    expect(
      (await app.request("/admin/panel", { headers: { authorization: `Bearer ${admin}` } }))
        .status,
    ).toBe(200)
    expect(
      (await app.request("/admin/panel", { headers: { authorization: `Bearer ${user}` } }))
        .status,
    ).toBe(403)
  })

  test("rejects missing, malformed, oversized, and non-canonical tokens", async () => {
    const clock = fixedClock()
    const sign = await hsSigner("secret")
    const valid = await signHs({ sub: "u1", exp: clock.seconds() + 3600 }, "secret")
    const verifier = createJwtVerifier({ secret: "secret", now: clock.now })
    const validHeader = b64url(JSON.stringify({ alg: "HS256" }))

    const malformed = [
      "not-a-token",
      "a.b",
      "a.b.c.d",
      "a..c",
      "a.b.",
      ".b.c",
      "***.eyJ9.c2ln",
      "e30=.eyJ9.c2ln",
      `${validHeader}.${b64url("{}")}.`,
      `${validHeader}.${b64url("{}")}.!!!`,
      `${validHeader}.${b64url("{}")}.AA`,
      `${validHeader}.${b64url("{}")}.AAAA`,
      `${validHeader}.${b64url("{}")}.${b64url(new Uint8Array(31))}`,
      // Non-canonical base64url trailing bits in header.
      `${b64url(JSON.stringify({ alg: "HS256" })).slice(0, -1)}B.${b64url("{}")}.AA`,
      `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url("{}")}.AA`,
      `${b64url(JSON.stringify(["not", "object"]))}.${b64url("{}")}.AA`,
      `${b64url("not json")}.${b64url("{}")}.AA`,
      `${b64url(JSON.stringify({ alg: "none" }))}.${b64url("{}")}.${b64url(new Uint8Array(32))}`,
      `${b64url(JSON.stringify({ alg: "none" }))}.${b64url("{}")}.`,
      `${b64url(JSON.stringify({ alg: "HS512" }))}.${b64url("{}")}.${b64url(new Uint8Array(32))}`,
      `${b64url(JSON.stringify({ alg: 256 }))}.${b64url("{}")}.${b64url(new Uint8Array(32))}`,
      `${b64url(JSON.stringify({ alg: "HS256", crit: ["exp"] }))}.${b64url("{}")}.${b64url(new Uint8Array(32))}`,
      `${b64url(JSON.stringify({ alg: "HS256", b64: false }))}.${b64url("{}")}.${b64url(new Uint8Array(32))}`,
      `${b64url(JSON.stringify({ alg: "HS256", typ: 1 }))}.${b64url("{}")}.${b64url(new Uint8Array(32))}`,
      `${b64url(JSON.stringify({ alg: "HS256", kid: "" }))}.${b64url("{}")}.${b64url(new Uint8Array(32))}`,
      `${b64url(JSON.stringify({ alg: "HS256", kid: 1 }))}.${b64url("{}")}.${b64url(new Uint8Array(32))}`,
      `${b64url(JSON.stringify({ alg: "HS256", kid: "k".repeat(257) }))}.${b64url("{}")}.${b64url(new Uint8Array(32))}`,
      `${b64url(JSON.stringify({ alg: "HS256" }))}.${"A".repeat(9000)}.${b64url(new Uint8Array(32))}`,
    ]
    for (const token of malformed) {
      expect(await verifier(token)).toBeNull()
    }
    expect(await verifier(valid)).not.toBeNull()
    expect(await verifier(null as any)).toBeNull()
    expect(await verifier("") ).toBeNull()

    const shortLimit = createJwtVerifier({
      secret: "secret",
      now: clock.now,
      maxTokenLength: 20,
    })
    expect(await shortLimit(valid)).toBeNull()

    // b64: true is allowed; typ/kid valid header accepted.
    const b64True = await signJwt(
      { alg: "HS256", b64: true, typ: "JWT", kid: "k1" },
      { exp: clock.seconds() + 3600 },
      sign,
    )
    expect(await verifier(b64True)).not.toBeNull()
  })

  test("rejects malformed payloads even with a valid signature", async () => {
    const clock = fixedClock()
    const sign = await hsSigner("secret")
    const verifier = createJwtVerifier({ secret: "secret", now: clock.now })
    const header = b64url(JSON.stringify({ alg: "HS256" }))

    const rawParts = async (payloadPart: string) => {
      const input = enc.encode(`${header}.${payloadPart}`)
      const sig = await sign(input)
      return `${header}.${payloadPart}.${b64url(sig)}`
    }

    expect(await verifier(await rawParts("A"))).toBeNull() // invalid base64url length
    expect(await verifier(await rawParts("e31"))).toBeNull() // non-canonical trailing bits
    expect(await verifier(await rawParts(b64url("not json")))).toBeNull()
    expect(await verifier(await rawParts(b64url("[]")))).toBeNull()
    expect(await verifier(await rawParts(b64url("null")))).toBeNull()
    expect(await verifier(await rawParts(b64url(JSON.stringify("str"))))).toBeNull()
  })

  test("enforces exp, nbf, iat, and clock tolerance", async () => {
    const clock = fixedClock()
    const now = clock.seconds()
    const verifier = createJwtVerifier({ secret: "secret", now: clock.now })
    const tolerant = createJwtVerifier({
      secret: "secret",
      now: clock.now,
      clockTolerance: 30,
    })

    expect(await verifier(await signHs({ exp: now + 1 }, "secret"))).not.toBeNull()
    expect(await verifier(await signHs({ exp: now }, "secret"))).toBeNull()
    expect(await verifier(await signHs({ exp: now - 1 }, "secret"))).toBeNull()
    expect(await verifier(await signHs({ exp: "soon" }, "secret"))).toBeNull()
    expect(await verifier(await signHs({ exp: null }, "secret"))).toBeNull()

    expect(await verifier(await signHs({ nbf: now }, "secret"))).not.toBeNull()
    expect(await verifier(await signHs({ nbf: now - 1 }, "secret"))).not.toBeNull()
    expect(await verifier(await signHs({ nbf: now + 1 }, "secret"))).toBeNull()
    expect(await verifier(await signHs({ nbf: "later" }, "secret"))).toBeNull()

    expect(await verifier(await signHs({ iat: now }, "secret"))).not.toBeNull()
    expect(await verifier(await signHs({ iat: now - 10 }, "secret"))).not.toBeNull()
    expect(await verifier(await signHs({ iat: now + 1 }, "secret"))).toBeNull()
    expect(await verifier(await signHs({ iat: false }, "secret"))).toBeNull()

    expect(await tolerant(await signHs({ exp: now - 10 }, "secret"))).not.toBeNull()
    expect(await tolerant(await signHs({ exp: now - 31 }, "secret"))).toBeNull()
    expect(await tolerant(await signHs({ nbf: now + 10 }, "secret"))).not.toBeNull()
    expect(await tolerant(await signHs({ nbf: now + 31 }, "secret"))).toBeNull()
    expect(await tolerant(await signHs({ iat: now + 10 }, "secret"))).not.toBeNull()
    expect(await tolerant(await signHs({ iat: now + 31 }, "secret"))).toBeNull()
  })

  test("enforces issuer, audience, required claims, and standard claim types", async () => {
    const clock = fixedClock()
    const now = clock.seconds()
    const verifier = createJwtVerifier({
      secret: "secret",
      now: clock.now,
      issuer: ["iss-a", "iss-b"],
      audience: ["api", "web"],
      requiredClaims: ["sub", "jti"],
    })

    const base = { sub: "u1", jti: "j1", exp: now + 60 }
    expect(await verifier(await signHs({ ...base, iss: "iss-a", aud: "api" }, "secret")))
      .not.toBeNull()
    expect(await verifier(await signHs({ ...base, iss: "iss-b", aud: ["other", "web"] }, "secret")))
      .not.toBeNull()
    expect(await verifier(await signHs({ ...base, iss: "iss-c", aud: "api" }, "secret")))
      .toBeNull()
    expect(await verifier(await signHs({ ...base, aud: "api" }, "secret"))).toBeNull()
    expect(await verifier(await signHs({ ...base, iss: "iss-a" }, "secret"))).toBeNull()
    expect(await verifier(await signHs({ ...base, iss: "iss-a", aud: "other" }, "secret")))
      .toBeNull()
    expect(await verifier(await signHs({ ...base, iss: "iss-a", aud: [] }, "secret")))
      .toBeNull()
    expect(await verifier(await signHs({ ...base, iss: "iss-a", aud: [1] }, "secret")))
      .toBeNull()
    expect(await verifier(await signHs({ ...base, iss: "iss-a", aud: 123 }, "secret")))
      .toBeNull()
    expect(await verifier(await signHs({ ...base, iss: 123, aud: "api" }, "secret")))
      .toBeNull()
    expect(await verifier(await signHs({ ...base, iss: "iss-a", aud: "api", sub: 1 }, "secret")))
      .toBeNull()
    expect(await verifier(await signHs({ ...base, iss: "iss-a", aud: "api", jti: 1 }, "secret")))
      .toBeNull()
    expect(await verifier(await signHs({ iss: "iss-a", aud: "api", jti: "j" }, "secret")))
      .toBeNull()
    expect(await verifier(await signHs({ sub: "u1", jti: "j", iss: "iss-a", aud: "api" }, "secret")))
      .not.toBeNull()

    const noAudIss = createJwtVerifier({ secret: "secret", now: clock.now })
    expect(await noAudIss(await signHs({ aud: ["a"], iss: "x" }, "secret"))).not.toBeNull()
    expect(await noAudIss(await signHs({ aud: 1 }, "secret"))).toBeNull()
    expect(await noAudIss(await signHs({ iss: 1 }, "secret"))).toBeNull()
    expect(await noAudIss(await signHs({ sub: 1 }, "secret"))).toBeNull()
    expect(await noAudIss(await signHs({ jti: 1 }, "secret"))).toBeNull()

    const singleIssuer = createJwtVerifier({
      secret: "secret",
      now: clock.now,
      issuer: "iss-a",
      audience: "api",
    })
    expect(await singleIssuer(await signHs({ iss: "iss-a", aud: "api" }, "secret"))).not.toBeNull()
  })

  test("rejects wrong secret, bad signatures, and supports Uint8Array secrets", async () => {
    const clock = fixedClock()
    const token = await signHs({ exp: clock.seconds() + 3600 }, "secret")
    expect(await createJwtVerifier({ secret: "other", now: clock.now })(token)).toBeNull()
    expect(
      await createJwtVerifier({ secret: enc.encode("secret"), now: clock.now })(token),
    ).not.toBeNull()

    const sign = await hsSigner("secret")
    const header = b64url(JSON.stringify({ alg: "HS256" }))
    const payload = b64url(JSON.stringify({ exp: clock.seconds() + 3600 }))
    const goodSig = await sign(enc.encode(`${header}.${payload}`))
    const flipped = new Uint8Array(goodSig)
    flipped[0] = flipped[0]! ^ 1
    const badToken = `${header}.${payload}.${b64url(flipped)}`
    expect(await createJwtVerifier({ secret: "secret", now: clock.now })(badToken)).toBeNull()
  })

  test("verifyJwt helper verifies single tokens", async () => {
    const clock = fixedClock()
    const token = await signHs({ sub: "u1", exp: clock.seconds() + 3600 }, "secret")
    expect((await verifyJwt(token, { secret: "secret", now: clock.now }))?.sub).toBe("u1")
    expect(await verifyJwt("bad", { secret: "secret", now: clock.now })).toBeNull()
  })
})

describe("jwt RS256 and ES256", () => {
  test("RS256 accepts CryptoKey, PEM, DER, and JWK public keys", async () => {
    const clock = fixedClock()
    const keys = await rsa()
    const token = await signJwt(
      { alg: "RS256", kid: "rsa-1", typ: "JWT" },
      { sub: "u1", exp: clock.seconds() + 3600 },
      keys.sign,
    )
    const options = [
      { publicKey: keys.pair.publicKey },
      { publicKey: keys.pem },
      { publicKey: keys.spki },
      { publicKey: publicKeyJwk(keys) },
    ]
    for (const option of options) {
      const verifier = createJwtVerifier({ ...option, now: clock.now })
      expect((await verifier(token))?.sub).toBe("u1")
    }
    const wrongKey = await rsa2()
    expect(
      await createJwtVerifier({ publicKey: wrongKey.pem, now: clock.now })(token),
    ).toBeNull()
    expect(
      await createJwtVerifier({ publicKey: keys.pem, algorithms: ["RS256"], now: clock.now })(
        token,
      ),
    ).not.toBeNull()
  })

  test("RS256 rejects invalid keys, alg confusion, and alg none", async () => {
    const clock = fixedClock()
    const keys = await rsa()
    const token = await signJwt(
      { alg: "RS256", kid: "rsa-1" },
      { exp: clock.seconds() + 3600 },
      keys.sign,
    )
    const badKeys: Array<{ publicKey: any }> = [
      { publicKey: "not a pem" },
      { publicKey: "-----BEGIN PUBLIC KEY-----\n!!!!\n-----END PUBLIC KEY-----" },
      { publicKey: "-----BEGIN PUBLIC KEY-----\nA\n-----END PUBLIC KEY-----" },
      { publicKey: "-----BEGIN PUBLIC KEY-----\n====\n-----END PUBLIC KEY-----" },
      { publicKey: "-----BEGIN PUBLIC KEY-----\nAAAA===\n-----END PUBLIC KEY-----" },
      { publicKey: "-----BEGIN PUBLIC KEY-----\nAA=\n-----END PUBLIC KEY-----" },
      { publicKey: "-----BEGIN PUBLIC KEY-----\nAAA=\n-----END PUBLIC KEY-----" },
      { publicKey: "-----BEGIN PUBLIC KEY-----\nAA\n-----END PUBLIC KEY-----" },
      { publicKey: new Uint8Array([1, 2, 3]) },
      { publicKey: { kty: "RSA", alg: "ES256" } },
      { publicKey: { kty: "RSA", use: "enc" } },
      { publicKey: { kty: "RSA", key_ops: ["encrypt"] } },
      { publicKey: { kty: "EC", crv: "P-256" } },
    ]
    for (const option of badKeys) {
      expect(await createJwtVerifier({ ...option, now: clock.now })(token)).toBeNull()
    }

    // alg:none and HS256 signed with the RSA public key against RS256 config.
    const noneToken = `${b64url(JSON.stringify({ alg: "none" }))}.${b64url(JSON.stringify({ exp: clock.seconds() + 3600 }))}.`
    expect(await createJwtVerifier({ publicKey: keys.pem, now: clock.now })(noneToken)).toBeNull()
    const hsKey = await hsSigner(new Uint8Array(await crypto.subtle.exportKey("spki", keys.pair.publicKey)))
    const confused = await signJwt(
      { alg: "HS256", kid: "rsa-1" },
      { exp: clock.seconds() + 3600 },
      hsKey,
    )
    expect(await createJwtVerifier({ publicKey: keys.pem, now: clock.now })(confused)).toBeNull()
    expect(
      await createJwtVerifier({
        publicKey: keys.pem,
        algorithms: ["RS256"],
        now: clock.now,
      })(confused),
    ).toBeNull()

    // An HMAC CryptoKey cannot be used as an asymmetric public key.
    const hmacKey = await crypto.subtle.importKey(
      "raw",
      bs(enc.encode("secret")),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    )
    expect(
      await createJwtVerifier({ publicKey: hmacKey, algorithms: ["RS256"], now: clock.now })(
        token,
      ),
    ).toBeNull()
    expect(
      await createJwtVerifier({ publicKey: hmacKey, now: clock.now })(token),
    ).toBeNull()
  })

  test("ES256 accepts CryptoKey, PEM, DER, and JWK public keys and rejects bad signatures", async () => {
    const clock = fixedClock()
    const keys = await ec()
    const token = await signJwt(
      { alg: "ES256", kid: "ec-1", typ: "JWT" },
      { sub: "u2", exp: clock.seconds() + 3600 },
      keys.sign,
    )
    const options = [
      { publicKey: keys.pair.publicKey },
      { publicKey: keys.pem },
      { publicKey: keys.spki },
      { publicKey: publicKeyJwk(keys) },
    ]
    for (const option of options) {
      const verifier = createJwtVerifier({ ...option, now: clock.now })
      expect((await verifier(token))?.sub).toBe("u2")
    }

    // Raw JWT ECDSA signatures must be exactly 64 bytes (r || s).
    const sign = keys.sign
    const header = b64url(JSON.stringify({ alg: "ES256" }))
    const payload = b64url(JSON.stringify({ exp: clock.seconds() + 3600 }))
    const sig = await sign(enc.encode(`${header}.${payload}`))
    const short = `${header}.${payload}.${b64url(sig.slice(0, 63))}`
    expect(await createJwtVerifier({ publicKey: keys.pem, now: clock.now })(short)).toBeNull()

    const flipped = new Uint8Array(sig)
    flipped[0] = flipped[0]! ^ 1
    expect(
      await createJwtVerifier({ publicKey: keys.pem, now: clock.now })(
        `${header}.${payload}.${b64url(flipped)}`,
      ),
    ).toBeNull()

    // RS256 token against an ES256 key is rejected by alg pinning.
    const rsToken = await signJwt(
      { alg: "RS256" },
      { exp: clock.seconds() + 3600 },
      (await rsa()).sign,
    )
    expect(await createJwtVerifier({ publicKey: keys.pem, now: clock.now })(rsToken)).toBeNull()

    // A P-384 key cannot be imported for ES256.
    const p384 = await ec384()
    expect(
      await createJwtVerifier({ publicKey: p384.pem, now: clock.now })(token),
    ).toBeNull()
  })

  test("validates asymmetric algorithm/key configuration", async () => {
    const rsaKeys = await rsa()
    const ecKeys = await ec()
    expect(() =>
      createJwtVerifier({ publicKey: rsaKeys.pair.publicKey, algorithms: ["ES256"] })
    ).toThrow()
    expect(() =>
      createJwtVerifier({ publicKey: ecKeys.pair.publicKey, algorithms: ["RS256"] })
    ).toThrow()
    expect(() =>
      createJwtVerifier({ publicKey: rsaKeys.pem, algorithms: ["HS256"] })
    ).toThrow()
    expect(() =>
      createJwtVerifier({ jwks: "https://example.test/jwks", algorithms: ["HS256"] })
    ).toThrow()
  })
})

function publicKeyJwk(bundle: KeyBundle): Record<string, unknown> {
  const alg = bundle.jwk.crv === "P-256" ? "ES256" : "RS256"
  return { ...bundle.jwk, kid: "k1", use: "sig", alg }
}

describe("jwt JWKS", () => {
  test("uses the default fetch against a real JWKS endpoint and caches by kid", async () => {
    const clock = fixedClock()
    const keys = await rsa()
    let fetches = 0
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/jwks") {
          fetches++
          return jwksResponse([
            publicJwk(keys, { kid: "rsa-1", alg: "RS256" }),
          ])
        }
        return new Response("not found", { status: 404 })
      },
    })
    try {
      const url = new URL(`http://localhost:${server.port}/jwks`)
      const token = await signJwt(
        { alg: "RS256", kid: "rsa-1" },
        { sub: "u1", exp: clock.seconds() + 3600 },
        keys.sign,
      )
      const verifier = createJwtVerifier({ jwks: url, now: clock.now })
      expect((await verifier(token))?.sub).toBe("u1")
      expect((await verifier(token))?.sub).toBe("u1")
      expect(fetches).toBe(1)

      const stringVerifier = createJwtVerifier({
        jwks: `http://localhost:${server.port}/jwks`,
        now: clock.now,
      })
      expect((await stringVerifier(token))?.sub).toBe("u1")
      expect(fetches).toBe(2)
    } finally {
      server.stop(true)
    }
  })

  test("unknown kid triggers one throttled refresh; still-unknown is 401 without a storm", async () => {
    const clock = fixedClock()
    const keys = await rsa()
    const keyA = publicJwk(keys, { kid: "a", alg: "RS256" })
    const keyB = publicJwk(keys, { kid: "b", alg: "RS256" })
    let fetches = 0
    let includeB = false
    const fetcher = async () => {
      fetches++
      return jwksResponse(includeB ? [keyA, keyB] : [keyA])
    }
    const verifier = createJwtVerifier({
      jwks: {
        url: "https://example.test/jwks",
        fetcher,
        minRefreshIntervalMs: 1000,
      },
      now: clock.now,
    })
    const tokenA = await signJwt(
      { alg: "RS256", kid: "a" },
      { exp: clock.seconds() + 3600 },
      keys.sign,
    )
    const tokenB = await signJwt(
      { alg: "RS256", kid: "b" },
      { exp: clock.seconds() + 3600 },
      keys.sign,
    )
    const tokenC = await signJwt(
      { alg: "RS256", kid: "c" },
      { exp: clock.seconds() + 3600 },
      keys.sign,
    )

    expect(await verifier(tokenA)).not.toBeNull()
    expect(fetches).toBe(1)

    // Unknown kid refreshes once and succeeds when the new key appears.
    includeB = true
    expect(await verifier(tokenB)).not.toBeNull()
    expect(fetches).toBe(2)

    // Still-unknown kid inside the refresh interval does not fetch again.
    expect(await verifier(tokenC)).toBeNull()
    expect(fetches).toBe(2)
    expect(await verifier(tokenC)).toBeNull()
    expect(fetches).toBe(2)

    // After the interval, one more refresh is allowed.
    clock.advance(1000)
    expect(await verifier(tokenC)).toBeNull()
    expect(fetches).toBe(3)
  })

  test("concurrent unknown-kid requests share one refresh (single-flight)", async () => {
    const clock = fixedClock()
    const keys = await rsa()
    const keyA = publicJwk(keys, { kid: "a", alg: "RS256" })
    const keyB = publicJwk(keys, { kid: "b", alg: "RS256" })
    let fetches = 0
    let started!: () => void
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetcher = async () => {
      fetches++
      if (fetches === 1) return jwksResponse([keyA])
      started()
      await gate
      return jwksResponse([keyA, keyB])
    }
    const verifier = createJwtVerifier({
      jwks: { url: "https://example.test/jwks", fetcher, minRefreshIntervalMs: 1000 },
      now: clock.now,
    })
    const tokenA = await signJwt(
      { alg: "RS256", kid: "a" },
      { exp: clock.seconds() + 3600 },
      keys.sign,
    )
    const tokenB = await signJwt(
      { alg: "RS256", kid: "b" },
      { exp: clock.seconds() + 3600 },
      keys.sign,
    )
    expect(await verifier(tokenA)).not.toBeNull()
    expect(fetches).toBe(1)

    const pending = [
      verifier(tokenB),
      verifier(tokenB),
      verifier(tokenB),
      verifier(tokenB),
    ]
    await startedPromise
    release()
    const results = await Promise.all(pending)
    expect(results.every((result) => result !== null)).toBe(true)
    expect(fetches).toBe(2)
  })

  test("cache TTL expiry refreshes known kids and concurrent requests share the refresh", async () => {
    const clock = fixedClock()
    const keys = await rsa()
    const keyA = publicJwk(keys, { kid: "a", alg: "RS256" })
    let fetches = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let started!: () => void
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve
    })
    const fetcher = async () => {
      fetches++
      if (fetches === 1) return jwksResponse([keyA])
      started()
      await gate
      return jwksResponse([keyA])
    }
    const verifier = createJwtVerifier({
      jwks: {
        url: "https://example.test/jwks",
        fetcher,
        cacheTtlMs: 10_000,
        minRefreshIntervalMs: 0,
      },
      now: clock.now,
    })
    const token = await signJwt(
      { alg: "RS256", kid: "a" },
      { exp: clock.seconds() + 3600 },
      keys.sign,
    )
    expect(await verifier(token)).not.toBeNull()
    expect(fetches).toBe(1)
    clock.advance(10_000)

    const pending = [verifier(token), verifier(token), verifier(token)]
    await startedPromise
    release()
    const results = await Promise.all(pending)
    expect(results.every((result) => result !== null)).toBe(true)
    expect(fetches).toBe(2)
  })

  test("fetch failures are 401, throttled, and preserve a fresh cache", async () => {
    const clock = fixedClock()
    const keys = await rsa()
    const keyA = publicJwk(keys, { kid: "a", alg: "RS256" })
    let fetches = 0
    let fail = false
    const fetcher = async () => {
      fetches++
      if (fail) throw new Error("network down")
      return jwksResponse([keyA])
    }
    const verifier = createJwtVerifier({
      jwks: {
        url: "https://example.test/jwks",
        fetcher,
        minRefreshIntervalMs: 1000,
      },
      now: clock.now,
    })
    const tokenA = await signJwt(
      { alg: "RS256", kid: "a" },
      { exp: clock.seconds() + 3600 },
      keys.sign,
    )
    const tokenB = await signJwt(
      { alg: "RS256", kid: "b" },
      { exp: clock.seconds() + 3600 },
      keys.sign,
    )
    expect(await verifier(tokenA)).not.toBeNull()
    expect(fetches).toBe(1)

    // Unknown kid triggers a refresh that fails; old key stays usable.
    fail = true
    expect(await verifier(tokenB)).toBeNull()
    expect(fetches).toBe(2)
    expect(await verifier(tokenA)).not.toBeNull()
    expect(fetches).toBe(2)
    // Unknown kid within cooldown does not retry.
    expect(await verifier(tokenB)).toBeNull()
    expect(fetches).toBe(2)

    // Expired cache cannot be used when refresh fails.
    clock.advance(6 * 60 * 1000)
    fail = false
    let responses = 0
    const failing = createJwtVerifier({
      jwks: {
        url: "https://example.test/jwks",
        fetcher: async () => {
          responses++
          return new Response("nope", { status: 500 })
        },
        minRefreshIntervalMs: 1000,
      },
      now: clock.now,
    })
    expect(await failing(tokenA)).toBeNull()
    expect(responses).toBe(1)
    expect(await failing(tokenA)).toBeNull()
    expect(responses).toBe(1)
    clock.advance(1000)
    expect(await failing(tokenA)).toBeNull()
    expect(responses).toBe(2)
  })

  test("handles malformed, oversized, timed-out, and invalid JWKS responses", async () => {
    const clock = fixedClock()
    const keys = await rsa()
    const keyA = publicJwk(keys, { kid: "a", alg: "RS256" })
    const token = await signJwt(
      { alg: "RS256", kid: "a" },
      { exp: clock.seconds() + 3600 },
      keys.sign,
    )

    const cases: Array<{ name: string; fetcher: JwksOptions["fetcher"]; maxBytes?: number; maxKeys?: number; timeoutMs?: number }> = [
      { name: "rejected", fetcher: async () => { throw new Error("boom") } },
      { name: "non-ok", fetcher: async () => new Response("nope", { status: 500 }) },
      { name: "null response", fetcher: async () => null as any },
      { name: "invalid json", fetcher: async () => new Response("not json") },
      { name: "body null", fetcher: async () => new Response(null, { status: 200 }) },
      { name: "keys not array", fetcher: async () => new Response(JSON.stringify({ keys: {} })) },
      { name: "empty keys", fetcher: async () => jwksResponse([]) },
      { name: "all invalid entries", fetcher: async () => jwksResponse([1, null, {}, { kty: "RSA", use: "enc" }]) },
      { name: "too many keys", fetcher: async () => jwksResponse([keyA, keyA, keyA]), maxKeys: 2 },
      {
        name: "content-length too large",
        fetcher: async () =>
          new Response(JSON.stringify({ keys: [keyA] }), {
            headers: { "content-length": "9999" },
          }),
        maxBytes: 100,
      },
      {
        name: "stream too large",
        fetcher: async () => new Response(JSON.stringify({ keys: [keyA] })),
        maxBytes: 10,
      },
      {
        name: "invalid utf8",
        fetcher: async () => new Response(new Uint8Array([0xff, 0xfe, 0xfd])),
      },
      {
        name: "timeout",
        fetcher: () => new Promise<Response>(() => {}),
        timeoutMs: 5,
      },
    ]

    for (const testCase of cases) {
      const options: JwksOptions = {
        url: "https://example.test/jwks",
        fetcher: testCase.fetcher,
        minRefreshIntervalMs: 0,
      }
      if (testCase.maxBytes !== undefined) options.maxBytes = testCase.maxBytes
      if (testCase.maxKeys !== undefined) options.maxKeys = testCase.maxKeys
      if (testCase.timeoutMs !== undefined) options.timeoutMs = testCase.timeoutMs
      const verifier = createJwtVerifier({ jwks: options, now: clock.now })
      expect(await verifier(token)).toBeNull()
    }

    // Invalid entries alongside a valid key are skipped.
    const mixedFetcher = async () =>
      jwksResponse([
        1,
        null,
        {},
        { kty: 1 },
        { kty: "RSA", use: "enc" },
        { kty: "RSA", key_ops: ["encrypt"] },
        { kty: "RSA", key_ops: "verify" },
        { kty: "RSA", kid: "" },
        { kty: "RSA", kid: 1 },
        { kty: "RSA", alg: 1 },
        { kty: "RSA", kid: "bad", alg: "ES256", n: "x", e: "AQAB" },
        { kty: "RSA", kid: "bad2", n: "x", e: "AQAB" },
        keyA,
      ])
    const mixed = createJwtVerifier({
      jwks: { url: "https://example.test/jwks", fetcher: mixedFetcher },
      now: clock.now,
    })
    expect(await mixed(token)).not.toBeNull()
  })

  test("supports keys without kid when unambiguous, duplicate kids, and mixed algorithms", async () => {
    const clock = fixedClock()
    const rsaKeys = await rsa()
    const ecKeys = await ec()
    const rsaJwk = publicJwk(rsaKeys, { kid: "rsa", alg: "RS256" })
    const ecJwk = publicJwk(ecKeys, { kid: "ec", alg: "ES256" })
    const rsaTokenNoKid = await signJwt(
      { alg: "RS256" },
      { exp: clock.seconds() + 3600 },
      rsaKeys.sign,
    )
    const rsaTokenKid = await signJwt(
      { alg: "RS256", kid: "rsa" },
      { exp: clock.seconds() + 3600 },
      rsaKeys.sign,
    )
    const ecTokenKid = await signJwt(
      { alg: "ES256", kid: "ec" },
      { exp: clock.seconds() + 3600 },
      ecKeys.sign,
    )
    const ecTokenNoKid = await signJwt(
      { alg: "ES256" },
      { exp: clock.seconds() + 3600 },
      ecKeys.sign,
    )

    const single = createJwtVerifier({
      jwks: {
        url: "https://example.test/jwks",
        fetcher: async () => jwksResponse([rsaJwk]),
      },
      now: clock.now,
    })
    expect(await single(rsaTokenNoKid)).not.toBeNull()

    let fetches = 0
    const multi = createJwtVerifier({
      jwks: {
        url: "https://example.test/jwks",
        fetcher: async () => {
          fetches++
          return jwksResponse([
            rsaJwk,
            { ...rsaJwk, kid: "rsa2" },
            ecJwk,
            { ...ecJwk, kid: "ec2" },
          ])
        },
        minRefreshIntervalMs: 0,
      },
      now: clock.now,
    })
    expect(await multi(rsaTokenKid)).not.toBeNull()
    expect(await multi(ecTokenKid)).not.toBeNull()
    // Without a kid, multiple keys for the same algorithm are ambiguous.
    expect(await multi(rsaTokenNoKid)).toBeNull()
    expect(await multi(ecTokenNoKid)).toBeNull()
    expect(fetches).toBeGreaterThan(0)

    // Duplicate kid entries are all tried; a valid one wins.
    const duplicate = createJwtVerifier({
      jwks: {
        url: "https://example.test/jwks",
        fetcher: async () =>
          jwksResponse([
            { kty: "RSA", kid: "rsa", alg: "RS256", n: "bad", e: "AQAB" },
            rsaJwk,
          ]),
      },
      now: clock.now,
    })
    expect(await duplicate(rsaTokenKid)).not.toBeNull()

    // JWK-level alg mismatch filters the key out.
    const algMismatch = createJwtVerifier({
      jwks: {
        url: "https://example.test/jwks",
        fetcher: async () => jwksResponse([{ ...rsaJwk, alg: "ES256" }]),
      },
      now: clock.now,
    })
    expect(await algMismatch(rsaTokenKid)).toBeNull()

    // Known kid with a bad signature is rejected without a refresh.
    let badFetches = 0
    const badSigVerifier = createJwtVerifier({
      jwks: {
        url: "https://example.test/jwks",
        fetcher: async () => {
          badFetches++
          return jwksResponse([rsaJwk])
        },
        minRefreshIntervalMs: 0,
      },
      now: clock.now,
    })
    const badToken = `${rsaTokenKid.slice(0, rsaTokenKid.lastIndexOf(".") + 1)}${b64url(new Uint8Array(256))}`
    expect(await badSigVerifier(badToken)).toBeNull()
    expect(badFetches).toBe(1)
  })

  test("validates JWKS options at construction", () => {
    expect(() => createJwtVerifier({ jwks: null as any })).toThrow()
    expect(() => createJwtVerifier({ jwks: "not a url" })).toThrow()
    expect(() => createJwtVerifier({ jwks: "ftp://example.test/jwks" })).toThrow()
    expect(() => createJwtVerifier({ jwks: { url: "https://example.test/jwks", fetcher: 1 as any } })).toThrow()
    expect(() => createJwtVerifier({ jwks: { url: "https://example.test/jwks", cacheTtlMs: 0 } })).toThrow()
    expect(() => createJwtVerifier({ jwks: { url: "https://example.test/jwks", cacheTtlMs: Number.NaN } })).toThrow()
    expect(() => createJwtVerifier({ jwks: { url: "https://example.test/jwks", minRefreshIntervalMs: -1 } })).toThrow()
    expect(() => createJwtVerifier({ jwks: { url: "https://example.test/jwks", timeoutMs: 0 } })).toThrow()
    expect(() => createJwtVerifier({ jwks: { url: "https://example.test/jwks", maxBytes: 0 } })).toThrow()
    expect(() => createJwtVerifier({ jwks: { url: "https://example.test/jwks", maxKeys: 0 } })).toThrow()
  })

  test("jwt() middleware works with JWKS and custom verify", async () => {
    const clock = fixedClock()
    const keys = await rsa()
    const keyA = publicJwk(keys, { kid: "a", alg: "RS256" })
    const token = await signJwt(
      { alg: "RS256", kid: "a" },
      { sub: "u1", exp: clock.seconds() + 3600 },
      keys.sign,
    )
    const mw = jwt<{ id: string }>({
      jwks: {
        url: "https://example.test/jwks",
        fetcher: async () => jwksResponse([keyA]),
      },
      now: clock.now,
      verify: (claims) => ({ id: String(claims.sub) }),
    })
    const ctx = makeCtx({ authorization: `Bearer ${token}` })
    const res = await mw(ctx, async (c: any) => Response.json(c.state.user))
    expect(await res.json()).toEqual({ id: "u1" })
  })
})

describe("jwt option validation", () => {
  test("rejects invalid options and key configurations", () => {
    expect(() => createJwtVerifier(null as any)).toThrow()
    expect(() => createJwtVerifier({} as any)).toThrow()
    expect(() => createJwtVerifier({ secret: "s", publicKey: "p" } as any)).toThrow()
    expect(() => createJwtVerifier({ secret: "s", jwks: "https://example.test/jwks" } as any)).toThrow()
    expect(() => createJwtVerifier({ secret: "" })).toThrow()
    expect(() => createJwtVerifier({ secret: new Uint8Array() })).toThrow()
    expect(() => createJwtVerifier({ secret: 1 as any })).toThrow()
    expect(() => createJwtVerifier({ publicKey: "" })).toThrow()
    expect(() => createJwtVerifier({ publicKey: new Uint8Array() })).toThrow()
    expect(() => createJwtVerifier({ publicKey: {} as any })).toThrow()
    expect(() => createJwtVerifier({ publicKey: 1 as any })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", algorithms: [] })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", algorithms: "HS256" as any })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", algorithms: ["HS512" as any] })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", algorithms: ["HS256", "HS256"] })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", algorithms: ["RS256"] })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", now: 1 as any })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", maxTokenLength: 0 })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", clockTolerance: -1 })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", clockTolerance: Number.NaN })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", requiredClaims: [] })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", requiredClaims: [""] })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", issuer: [] })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", issuer: [""] })).toThrow()
    expect(() => createJwtVerifier({ secret: "s", audience: 1 as any })).toThrow()
    expect(() => jwt(null as any)).toThrow()
    expect(() => jwt({} as any)).toThrow()
  })

  test("typed state widening works for default claims and custom verify", () => {
    const defaultApp = createApp().use(jwt({ secret: "s" }))
    defaultApp.get("/me", (ctx) => {
      const user: JwtClaims | undefined = ctx.state.user
      const sub: string | undefined = ctx.state.user?.sub
      void user
      void sub
      return new Response()
    })
    const customApp = createApp().use(
      jwt<{ id: string }>({ secret: "s", verify: () => ({ id: "u1" }) }),
    )
    customApp.get("/me", (ctx) => {
      const id: string | undefined = ctx.state.user?.id
      void id
      return new Response()
    })
    const state: AuthState<JwtClaims> | undefined = undefined
    void state
  })
})
