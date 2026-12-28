import { describe, expect, test } from "bun:test"
import { createApp, type Context, type ProxyMiddlewareOptions } from "../index.ts"
import { clientIp } from "./client-ip.ts"
import { proxy, proxyMiddleware } from "./proxy.ts"
import { runMiddleware, testContext, withServer } from "../test/helpers.ts"

type Upstream = {
  server: Bun.Server<any>
  port: number
  baseUrl: string
  host: string
}

async function withUpstream<T>(
  handler: (req: Request) => Response | Promise<Response>,
  fn: (upstream: Upstream) => Promise<T>,
): Promise<T> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })
  const port = server.port!
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    return await fn({ server, port, baseUrl, host: `127.0.0.1:${port}` })
  } finally {
    server.stop(true)
  }
}

const refusedFetch = (() =>
  Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch

function echoHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of headers) out[name.toLowerCase()] = value
  return out
}

describe("proxy", () => {
  test("forwards method, query, body, end-to-end headers, status, and statusText", async () => {
    await withUpstream(
      async (req) => {
        const body = await req.text()
        const url = new URL(req.url)
        return new Response(
          JSON.stringify({
            method: req.method,
            path: url.pathname,
            search: url.search,
            body,
            host: req.headers.get("host"),
            headers: echoHeaders(req.headers),
          }),
          {
            status: 201,
            statusText: "Created",
            headers: {
              "content-type": "application/json",
              "x-upstream": "yes",
            },
          },
        )
      },
      async (up) => {
        const res = await proxy(`${up.baseUrl}/echo?a=1&b=2`, {
          method: "POST",
          body: "hello upstream",
          headers: {
            "x-custom": "value",
            cookie: "sid=abc",
            authorization: "Bearer token",
          },
        })
        expect(res.status).toBe(201)
        expect(res.statusText).toBe("Created")
        expect(res.headers.get("x-upstream")).toBe("yes")
        const json = (await res.json()) as {
          method: string
          path: string
          search: string
          body: string
          host: string
          headers: Record<string, string>
        }
        expect(json.method).toBe("POST")
        expect(json.path).toBe("/echo")
        expect(json.search).toBe("?a=1&b=2")
        expect(json.body).toBe("hello upstream")
        expect(json.host).toBe(up.host)
        expect(json.headers["x-custom"]).toBe("value")
        expect(json.headers.cookie).toBe("sid=abc")
        expect(json.headers.authorization).toBe("Bearer token")
        expect(json.headers["accept-encoding"]).toBe("identity")
      },
    )
  })

  test("low-level proxy does not forward headers unless explicitly given", async () => {
    await withUpstream(
      (req) =>
        Response.json({
          headers: echoHeaders(req.headers),
          host: req.headers.get("host"),
        }),
      async (up) => {
        const res = await proxy(`${up.baseUrl}/`, {
          headers: { "x-only": "1" },
        })
        const json = (await res.json()) as { headers: Record<string, string>; host: string }
        expect(json.headers["x-only"]).toBe("1")
        expect(json.headers.authorization).toBeUndefined()
        expect(json.headers.cookie).toBeUndefined()
        expect(json.host).toBe(up.host)
      },
    )
  })

  test("proxy(ctx, target) forwards ctx.req headers/body and strips sensitive headers on request", async () => {
    await withUpstream(
      async (req) => {
        const body = await req.text()
        return Response.json({
          method: req.method,
          path: new URL(req.url).pathname,
          body,
          headers: echoHeaders(req.headers),
        })
      },
      async (up) => {
        const req = new Request("http://public.example/incoming?x=1", {
          method: "POST",
          headers: {
            cookie: "sid=abc",
            authorization: "Bearer token",
            host: "public.example",
            "x-keep": "yes",
          },
          body: "payload",
        })
        const ctx = testContext({ req })
        const res = await proxy(ctx, `${up.baseUrl}/target`, {
          headers: { cookie: null, authorization: null },
        })
        const json = (await res.json()) as {
          method: string
          path: string
          body: string
          headers: Record<string, string>
        }
        expect(json.method).toBe("POST")
        expect(json.path).toBe("/target")
        expect(json.body).toBe("payload")
        expect(json.headers["x-keep"]).toBe("yes")
        expect(json.headers.cookie).toBeUndefined()
        expect(json.headers.authorization).toBeUndefined()
        expect(json.headers.host).toBe(up.host)
      },
    )
  })

  test("proxy(target, Request) uses the Request as the source", async () => {
    await withUpstream(
      async (req) =>
        Response.json({
          method: req.method,
          body: await req.text(),
          headers: echoHeaders(req.headers),
        }),
      async (up) => {
        const source = new Request("http://public.example/source", {
          method: "PUT",
          headers: { "x-from-request": "yes" },
          body: "from-request",
        })
        const res = await proxy(`${up.baseUrl}/sink`, source)
        const json = (await res.json()) as {
          method: string
          body: string
          headers: Record<string, string>
        }
        expect(json.method).toBe("PUT")
        expect(json.body).toBe("from-request")
        expect(json.headers["x-from-request"]).toBe("yes")
      },
    )
  })

  test("explicit method/body override the source request and drop stale content-length", async () => {
    await withUpstreamOverride()
  })

  test("merges Headers, array, and object extra headers and supports null deletion", async () => {
    await withUpstream(
      (req) =>
        Response.json({
          headers: echoHeaders(req.headers),
        }),
      async (up) => {
        const source = new Request("http://public.example/", {
          headers: {
            "x-delete": "gone",
            "x-keep": "old",
            "x-array": "old",
          },
        })
        const extra = new Headers()
        extra.append("x-multi", "a")
        extra.append("x-multi", "b")
        extra.set("x-headers", "yes")
        const res1 = await proxy(`${up.baseUrl}/`, {
          request: source,
          headers: extra,
        })
        const json1 = (await res1.json()) as { headers: Record<string, string> }
        expect(json1.headers["x-headers"]).toBe("yes")
        expect(json1.headers["x-multi"]).toContain("a")
        expect(json1.headers["x-multi"]).toContain("b")

        const source2 = new Request("http://public.example/", {
          headers: { "x-delete": "gone", "x-keep": "old" },
        })
        const res2 = await proxy(`${up.baseUrl}/`, {
          request: source2,
          headers: [
            ["x-array", "one"],
            ["x-array", "two"],
            ["x-delete", "still-gone"],
          ],
        })
        const json2 = (await res2.json()) as { headers: Record<string, string> }
        expect(json2.headers["x-array"]).toContain("one")
        expect(json2.headers["x-array"]).toContain("two")
        expect(json2.headers["x-delete"]).toBe("still-gone")

        const source3 = new Request("http://public.example/", {
          headers: { "x-delete": "gone", "x-keep": "old" },
        })
        const res3 = await proxy(`${up.baseUrl}/`, {
          request: source3,
          headers: { "x-delete": null, "x-keep": undefined, "x-object": "yes" },
        })
        const json3 = (await res3.json()) as { headers: Record<string, string> }
        expect(json3.headers["x-delete"]).toBeUndefined()
        expect(json3.headers["x-keep"]).toBeUndefined()
        expect(json3.headers["x-object"]).toBe("yes")
      },
    )
  })

  test("streams request bodies without buffering", async () => {
    let releaseUpload!: () => void
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve
    })
    let firstChunkReceived!: () => void
    const gotFirstChunk = new Promise<void>((resolve) => {
      firstChunkReceived = resolve
    })
    let upstreamBody = ""
    await withUpstream(
      async (req) => {
        const reader = req.body!.getReader()
        const decoder = new TextDecoder()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          upstreamBody += decoder.decode(value, { stream: true })
          if (upstreamBody.includes("part1")) firstChunkReceived()
        }
        upstreamBody += decoder.decode()
        return new Response("uploaded")
      },
      async (up) => {
        const encoder = new TextEncoder()
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode("part1"))
            await uploadGate
            controller.enqueue(encoder.encode("part2"))
            controller.close()
          },
        })
        const pending = proxy(`${up.baseUrl}/upload`, {
          method: "POST",
          body,
          headers: { "content-type": "text/plain" },
        })
        await gotFirstChunk
        releaseUpload()
        const res = await pending
        expect(await res.text()).toBe("uploaded")
        expect(upstreamBody).toBe("part1part2")
      },
    )
  })

  test("streams response bodies without buffering", async () => {
    let releaseResponse!: () => void
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve
    })
    await withUpstream(
      () => {
        const encoder = new TextEncoder()
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode("first"))
            await responseGate
            controller.enqueue(encoder.encode("second"))
            controller.close()
          },
        })
        return new Response(body, { headers: { "content-type": "text/plain" } })
      },
      async (up) => {
        const res = await proxy(`${up.baseUrl}/stream`)
        const reader = res.body!.getReader()
        const decoder = new TextDecoder()
        try {
          const first = await reader.read()
          expect(first.done).toBe(false)
          expect(decoder.decode(first.value)).toBe("first")
        } finally {
          releaseResponse()
        }
        const chunks: string[] = []
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          chunks.push(decoder.decode(value, { stream: true }))
        }
        chunks.push(decoder.decode())
        expect(chunks.join("")).toBe("second")
      },
    )
  })

  test("passes large request and response bodies through intact", async () => {
    const responsePayload = new Uint8Array(2 * 1024 * 1024)
    for (let i = 0; i < responsePayload.length; i++) responsePayload[i] = i & 0xff
    await withUpstream(
      async (req) => {
        if (new URL(req.url).pathname === "/download") {
          return new Response(responsePayload, {
            headers: { "content-type": "application/octet-stream" },
          })
        }
        const bytes = new Uint8Array(await req.arrayBuffer())
        return Response.json({ length: bytes.byteLength, first: bytes[0], last: bytes.at(-1) })
      },
      async (up) => {
        const download = await proxy(`${up.baseUrl}/download`)
        const bytes = new Uint8Array(await download.arrayBuffer())
        expect(bytes.byteLength).toBe(responsePayload.byteLength)
        expect(bytes[0]).toBe(0)
        expect(bytes[1]).toBe(1)
        expect(bytes[responsePayload.byteLength - 1]).toBe(responsePayload[responsePayload.byteLength - 1])

        const upload = new Uint8Array(1024 * 1024)
        upload[0] = 7
        upload[upload.length - 1] = 9
        const res = await proxy(`${up.baseUrl}/upload`, { method: "POST", body: upload })
        expect(await res.json()).toEqual({
          length: upload.byteLength,
          first: 7,
          last: 9,
        })
      },
    )
  })

  test("strips hop-by-hop headers and Connection-nominated headers on requests", async () => {
    await withUpstream(
      (req) => Response.json({ headers: echoHeaders(req.headers) }),
      async (up) => {
        const req = new Request("http://public.example/", {
          headers: {
            connection: "keep-alive, x-hop, bad token",
            "x-hop": "secret",
            "keep-alive": "timeout=5",
            "proxy-authorization": "Basic abc",
            "proxy-foo": "bar",
            "proxy-connection": "keep-alive",
            te: "trailers",
            trailer: "x-trail",
            "transfer-encoding": "chunked",
            upgrade: "h2c",
            host: "evil.example",
            "x-forwarded-for": "1.2.3.4",
            "x-forwarded-host": "evil.example",
            "x-forwarded-proto": "https",
            forwarded: "for=1.2.3.4",
            "x-end-to-end": "keep",
          },
        })
        const ctx = testContext({ req })
        const res = await proxy(ctx, `${up.baseUrl}/`)
        const json = (await res.json()) as { headers: Record<string, string> }
        expect(json.headers.connection === undefined || json.headers.connection === "keep-alive").toBe(true)
        for (const name of [
          "x-hop",
          "keep-alive",
          "proxy-authorization",
          "proxy-foo",
          "proxy-connection",
          "te",
          "trailer",
          "transfer-encoding",
          "upgrade",
          "x-forwarded-for",
          "x-forwarded-host",
          "x-forwarded-proto",
          "forwarded",
        ]) {
          expect(json.headers[name]).toBeUndefined()
        }
        expect(json.headers.host).toBe(up.host)
        expect(json.headers["x-end-to-end"]).toBe("keep")
      },
    )
  })

  test("strips hop-by-hop headers injected through low-level headers option", async () => {
    await withUpstream(
      (req) => Response.json({ headers: echoHeaders(req.headers) }),
      async (up) => {
        const res = await proxy(`${up.baseUrl}/`, {
          headers: {
            connection: "x-injected",
            "x-injected": "secret",
            "keep-alive": "timeout=5",
            "proxy-custom": "bar",
            te: "trailers",
            upgrade: "h2c",
            "x-ok": "yes",
          },
        })
        const json = (await res.json()) as { headers: Record<string, string> }
        expect(json.headers.connection === undefined || json.headers.connection === "keep-alive").toBe(true)
        expect(json.headers["x-injected"]).toBeUndefined()
        expect(json.headers["keep-alive"]).toBeUndefined()
        expect(json.headers["proxy-custom"]).toBeUndefined()
        expect(json.headers.te).toBeUndefined()
        expect(json.headers.upgrade).toBeUndefined()
        expect(json.headers["x-ok"]).toBe("yes")
      },
    )
  })

  test("strips hop-by-hop headers and Connection-nominated headers on responses", async () => {
    await withUpstream(
      () => {
        const headers = new Headers({
          connection: "x-resp-hop, close",
          "x-resp-hop": "secret",
          "keep-alive": "timeout=5",
          "proxy-authenticate": "Basic",
          "proxy-custom": "bar",
          te: "trailers",
          trailer: "x-trail",
          upgrade: "h2c",
          "x-end-to-end": "keep",
        })
        return new Response("body", { status: 200, headers })
      },
      async (up) => {
        const res = await proxy(`${up.baseUrl}/`)
        expect(res.status).toBe(200)
        expect(await res.text()).toBe("body")
        for (const name of [
          "connection",
          "x-resp-hop",
          "keep-alive",
          "proxy-authenticate",
          "proxy-custom",
          "te",
          "trailer",
          "upgrade",
        ]) {
          expect(res.headers.get(name)).toBeNull()
        }
        expect(res.headers.get("x-end-to-end")).toBe("keep")
      },
    )
  })

  test("preserves multiple Set-Cookie headers", async () => {
    await withUpstream(
      () => {
        const headers = new Headers()
        headers.append("set-cookie", "a=1; Path=/; HttpOnly")
        headers.append("set-cookie", "b=2; Path=/; SameSite=Lax")
        headers.set("x-extra", "1")
        return new Response("ok", { headers })
      },
      async (up) => {
        const res = await proxy(`${up.baseUrl}/`)
        expect(res.headers.getSetCookie()).toEqual([
          "a=1; Path=/; HttpOnly",
          "b=2; Path=/; SameSite=Lax",
        ])
        expect(res.headers.get("x-extra")).toBe("1")
      },
    )
  })

  test("handles Accept-Encoding and strips stale Content-Encoding after Bun decodes", async () => {
    const gzipped = Bun.gzipSync(new TextEncoder().encode("hello gzip"))
    await withUpstream(
      (req) => {
        const url = new URL(req.url)
        if (url.pathname === "/identity-encoding") {
          return new Response("plain", {
            headers: { "content-encoding": "identity", "content-length": "5" },
          })
        }
        if (url.pathname === "/compressed") {
          return new Response(gzipped, {
            headers: {
              "content-encoding": "gzip",
              "content-length": String(gzipped.byteLength),
              "content-md5": "stale",
              "content-type": "text/plain",
            },
          })
        }
        return Response.json({ acceptEncoding: req.headers.get("accept-encoding") })
      },
      async (up) => {
        const ctx = testContext({
          req: new Request("http://public.example/", {
            headers: { "accept-encoding": "gzip, br" },
          }),
        })
        const res1 = await proxy(ctx, `${up.baseUrl}/echo-ae`)
        expect(await res1.json()).toEqual({ acceptEncoding: "identity" })

        const res2 = await proxy(`${up.baseUrl}/compressed`, {
          headers: { "accept-encoding": "gzip" },
        })
        expect(res2.headers.get("content-encoding")).toBeNull()
        expect(res2.headers.get("content-length")).toBeNull()
        expect(res2.headers.get("content-md5")).toBeNull()
        expect(await res2.text()).toBe("hello gzip")

        const res3 = await proxy(`${up.baseUrl}/compressed`, {
          acceptEncoding: "gzip",
        })
        expect(await res3.text()).toBe("hello gzip")

        const res4 = await proxy(`${up.baseUrl}/identity-encoding`)
        expect(res4.headers.get("content-encoding")).toBe("identity")
        expect(res4.headers.get("content-length")).toBe("5")
        expect(await res4.text()).toBe("plain")
      },
    )
  })

  test("maps upstream failures to 502 and supports custom status/callback", async () => {
    const ctx = testContext()
    const res = await proxy(ctx, "http://127.0.0.1:1/unreachable", {
      fetch: refusedFetch,
    })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({
      error: { code: "bad_gateway", message: "Bad Gateway" },
    })
    expect(res.headers.get("cache-control")).toBe("no-store")

    const custom = await proxy("http://127.0.0.1:1/", {
      fetch: refusedFetch,
      errorStatus: 503,
      onError: (error, info) => {
        expect(error).toBeInstanceOf(Error)
        expect(info.url.href).toBe("http://127.0.0.1:1/")
        return new Response("custom error", { status: 503 })
      },
    })
    expect(custom.status).toBe(503)
    expect(await custom.text()).toBe("custom error")

    const asyncCustom = await proxy("http://127.0.0.1:1/", {
      fetch: refusedFetch,
      onError: async () => new Response("async error", { status: 500 }),
    })
    expect(asyncCustom.status).toBe(500)
    expect(await asyncCustom.text()).toBe("async error")

    const fallback = await proxy("http://127.0.0.1:1/", {
      fetch: refusedFetch,
      errorStatus: 501,
      onError: () => {
        throw new Error("callback failed")
      },
    })
    expect(fallback.status).toBe(501)
    expect(await fallback.json()).toEqual({
      error: { code: "not_implemented", message: "Bad Gateway" },
    })

    const invalid = await proxy("http://127.0.0.1:1/", {
      fetch: refusedFetch,
      onError: () => ({}) as unknown as Response,
    })
    expect(invalid.status).toBe(502)
    expect(await invalid.json()).toEqual({
      error: { code: "bad_gateway", message: "Bad Gateway" },
    })
  })

  test("strips hop-by-hop response headers returned by a custom fetch", async () => {
    const headers = new Headers({
      connection: "x-nominated, close",
      "x-nominated": "secret",
      "keep-alive": "timeout=5",
      "proxy-authenticate": "Basic",
      "proxy-custom": "bar",
      te: "trailers",
      trailer: "x-trail",
      "transfer-encoding": "chunked",
      upgrade: "h2c",
      "x-end-to-end": "keep",
    })
    headers.append("set-cookie", "a=1")
    headers.append("set-cookie", "b=2")
    const res = await proxy("http://upstream.invalid/", {
      fetch: (async () => new Response("ok", { headers })) as unknown as typeof fetch,
    })
    expect(await res.text()).toBe("ok")
    expect(res.headers.get("x-end-to-end")).toBe("keep")
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"])
    for (const name of [
      "connection",
      "x-nominated",
      "keep-alive",
      "proxy-authenticate",
      "proxy-custom",
      "te",
      "trailer",
      "transfer-encoding",
      "upgrade",
    ]) {
      expect(res.headers.get(name)).toBeNull()
    }
  })

  test("maps upstream timeouts to 504, aborts upstream, and supports custom status/callback", async () => {
    let upstreamAborted!: () => void
    const aborted = new Promise<void>((resolve) => {
      upstreamAborted = resolve
    })
    await withUpstream(
      (req) => {
        req.signal.addEventListener("abort", () => upstreamAborted(), { once: true })
        return new Promise<Response>(() => {})
      },
      async (up) => {
        const res = await proxy(`${up.baseUrl}/slow`, { timeoutMs: 40 })
        expect(res.status).toBe(504)
        expect(await res.json()).toEqual({
          error: { code: "gateway_timeout", message: "Gateway Timeout" },
        })
        expect(res.headers.get("cache-control")).toBe("no-store")
        const winner = await Promise.race([
          aborted.then(() => "aborted"),
          new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 1000)),
        ])
        expect(winner).toBe("aborted")

        const custom = await proxy(`${up.baseUrl}/slow`, {
          timeoutMs: 40,
          timeoutStatus: 503,
          onTimeout: () => new Response("timed out", { status: 503 }),
        })
        expect(custom.status).toBe(503)
        expect(await custom.text()).toBe("timed out")

        const asyncCustom = await proxy(`${up.baseUrl}/slow`, {
          timeoutMs: 40,
          onTimeout: async () => new Response("async timeout", { status: 504 }),
        })
        expect(asyncCustom.status).toBe(504)
        expect(await asyncCustom.text()).toBe("async timeout")

        const fallback = await proxy(`${up.baseUrl}/slow`, {
          timeoutMs: 40,
          onTimeout: () => {
            throw new Error("callback failed")
          },
        })
        expect(fallback.status).toBe(504)
        expect(await fallback.json()).toEqual({
          error: { code: "gateway_timeout", message: "Gateway Timeout" },
        })
      },
    )
  })

  test("abort signals cancel upstream fetch and map to 499", async () => {
    let upstreamAborted!: () => void
    const aborted = new Promise<void>((resolve) => {
      upstreamAborted = resolve
    })
    let calls = 0
    await withUpstream(
      (req) => {
        calls++
        req.signal.addEventListener("abort", () => upstreamAborted(), { once: true })
        return new Promise<Response>(() => {})
      },
      async (up) => {
        const controller = new AbortController()
        const ctx = testContext({ signal: controller.signal })
        const pending = proxy(ctx, `${up.baseUrl}/slow`)
        await new Promise((resolve) => setTimeout(resolve, 30))
        controller.abort()
        const res = await pending
        expect(res.status).toBe(499)
        expect(await res.json()).toEqual({
          error: { code: "client_closed_request", message: "Client Closed Request" },
        })
        const winner = await Promise.race([
          aborted.then(() => "aborted"),
          new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 1000)),
        ])
        expect(winner).toBe("aborted")
        expect(calls).toBe(1)

        const preAborted = new AbortController()
        preAborted.abort()
        const ctx2 = testContext({ signal: preAborted.signal })
        const res2 = await proxy(ctx2, `${up.baseUrl}/slow`)
        expect(res2.status).toBe(499)
        expect(calls).toBe(1)

        const lowLevel = new AbortController()
        lowLevel.abort()
        const res3 = await proxy(`${up.baseUrl}/slow`, {
          signal: lowLevel.signal,
          abortStatus: 408,
        })
        expect(res3.status).toBe(408)
        expect(calls).toBe(1)
      },
    )
  })

  test("redirect policy defaults to manual and is configurable", async () => {
    await withUpstream(
      (req) => {
        const url = new URL(req.url)
        if (url.pathname === "/redirect") {
          return new Response(null, {
            status: 302,
            headers: { location: "/final" },
          })
        }
        return new Response("final")
      },
      async (up) => {
        const manual = await proxy(`${up.baseUrl}/redirect`)
        expect(manual.status).toBe(302)
        expect(manual.headers.get("location")).toBe("/final")

        const followed = await proxy(`${up.baseUrl}/redirect`, { redirect: "follow" })
        expect(followed.status).toBe(200)
        expect(await followed.text()).toBe("final")

        const errored = await proxy(`${up.baseUrl}/redirect`, { redirect: "error" })
        expect(errored.status).toBe(502)
      },
    )
  })

  test("allowlist validates every redirect hop when following redirects", async () => {
    const internal = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("INTERNAL-SECRET"),
    })
    try {
      await withUpstream(
        (req) => {
          const url = new URL(req.url)
          if (url.pathname === "/escape") {
            return new Response(null, {
              status: 302,
              headers: { location: `http://127.0.0.1:${internal.port}/secret` },
            })
          }
          if (url.pathname === "/redirect") {
            return new Response(null, { status: 302, headers: { location: "/final" } })
          }
          return new Response("final")
        },
        async (up) => {
          const escaped = await proxy(`${up.baseUrl}/escape`, {
            redirect: "follow",
            allowlist: [up.baseUrl],
          })
          expect(escaped.status).toBe(403)
          expect(await escaped.text()).not.toContain("INTERNAL-SECRET")

          const followed = await proxy(`${up.baseUrl}/redirect`, {
            redirect: "follow",
            allowlist: [up.baseUrl],
          })
          expect(followed.status).toBe(200)
          expect(await followed.text()).toBe("final")
        },
      )
    } finally {
      internal.stop(true)
    }
  })

  test("strips credential and configured sensitive headers on cross-origin redirects", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const calls: Array<{
        url: string
        method: string
        headers: Record<string, string>
        body: unknown
      }> = []
      const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          headers: echoHeaders(new Headers(init?.headers)),
          body: init?.body,
        })
        if (calls.length === 1) {
          return new Response("redirect", {
            status,
            headers: { location: "https://b.example/next" },
          })
        }
        return new Response("done")
      }) as unknown as typeof fetch
      const res = await proxy("https://a.example/start", {
        method: "POST",
        body: "payload",
        headers: {
          authorization: "Bearer secret",
          "proxy-authorization": "Basic abc",
          cookie: "sid=1",
          "x-api-key": "key-1",
          "x-keep": "yes",
          "content-type": "text/plain",
          "content-language": "en",
          "content-location": "/start",
        },
        redirect: "follow",
        allowlist: ["https://a.example", "https://b.example"],
        sensitiveHeaders: ["x-api-key"],
        fetch: fakeFetch,
      })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("done")
      expect(calls).toHaveLength(2)
      expect(calls[0]!.url).toBe("https://a.example/start")
      expect(calls[0]!.headers.authorization).toBe("Bearer secret")
      expect(calls[0]!.headers.cookie).toBe("sid=1")
      expect(calls[0]!.headers["x-api-key"]).toBe("key-1")
      expect(calls[0]!.headers["proxy-authorization"]).toBeUndefined()
      expect(calls[1]!.url).toBe("https://b.example/next")
      expect(calls[1]!.headers.authorization).toBeUndefined()
      expect(calls[1]!.headers["proxy-authorization"]).toBeUndefined()
      expect(calls[1]!.headers.cookie).toBeUndefined()
      expect(calls[1]!.headers["x-api-key"]).toBeUndefined()
      expect(calls[1]!.headers["x-keep"]).toBe("yes")
      if (status === 307 || status === 308) {
        expect(calls[1]!.method).toBe("POST")
        expect(calls[1]!.body).toBe("payload")
        expect(calls[1]!.headers["content-type"]).toBe("text/plain")
        expect(calls[1]!.headers["content-language"]).toBe("en")
        expect(calls[1]!.headers["content-location"]).toBe("/start")
      } else {
        expect(calls[1]!.method).toBe("GET")
        expect(calls[1]!.body).toBeUndefined()
        expect(calls[1]!.headers["content-type"]).toBeUndefined()
        expect(calls[1]!.headers["content-language"]).toBeUndefined()
        expect(calls[1]!.headers["content-location"]).toBeUndefined()
      }
    }
  })

  test("preserves credentials on same-origin redirects", async () => {
    const calls: Array<Record<string, string>> = []
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push(echoHeaders(new Headers(init?.headers)))
      if (url === "https://a.example/start") {
        return new Response(null, { status: 302, headers: { location: "/next" } })
      }
      return new Response("done")
    }) as unknown as typeof fetch
    const res = await proxy("https://a.example/start", {
      headers: {
        authorization: "Bearer secret",
        cookie: "sid=1",
        "x-api-key": "key-1",
      },
      redirect: "follow",
      allowlist: ["https://a.example"],
      sensitiveHeaders: ["x-api-key"],
      fetch: fakeFetch,
    })
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(2)
    expect(calls[1]!.authorization).toBe("Bearer secret")
    expect(calls[1]!.cookie).toBe("sid=1")
    expect(calls[1]!["x-api-key"]).toBe("key-1")
  })

  test("sensitiveHeaders applies to cross-origin follow without an allowlist", async () => {
    const calls: Array<Record<string, string>> = []
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push(echoHeaders(new Headers(init?.headers)))
      if (String(input) === "https://a.example/start") {
        return new Response(null, { status: 302, headers: { location: "https://b.example/next" } })
      }
      return new Response("done")
    }) as unknown as typeof fetch
    const res = await proxy("https://a.example/start", {
      headers: { authorization: "Bearer secret", "x-api-key": "key-1", "x-keep": "yes" },
      redirect: "follow",
      sensitiveHeaders: ["x-api-key"],
      fetch: fakeFetch,
    })
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(2)
    expect(calls[1]!.authorization).toBeUndefined()
    expect(calls[1]!["x-api-key"]).toBeUndefined()
    expect(calls[1]!["x-keep"]).toBe("yes")
  })

  test("blockPrivateAddresses rejects private literals before fetching", async () => {
    const calls: string[] = []
    const fakeFetch = (async (input: string | URL | Request) => {
      calls.push(String(input))
      return new Response("ok")
    }) as unknown as typeof fetch
    for (const target of [
      "http://127.0.0.1/",
      "http://10.0.0.5/",
      "http://169.254.169.254/latest",
      "http://192.168.1.1/",
      "http://100.64.0.1/",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
    ]) {
      const res = await proxy(target, { blockPrivateAddresses: true, fetch: fakeFetch })
      expect(res.status).toBe(403)
    }
    expect(calls).toEqual([])

    const publicIpv4 = await proxy("https://93.184.216.34/", {
      blockPrivateAddresses: true,
      fetch: fakeFetch,
    })
    expect(publicIpv4.status).toBe(200)
    const publicIpv6 = await proxy("https://[2606:4700:4700::1111]/", {
      blockPrivateAddresses: true,
      fetch: fakeFetch,
    })
    expect(publicIpv6.status).toBe(200)
    expect(calls).toEqual([
      "https://93.184.216.34/",
      "https://[2606:4700:4700::1111]/",
    ])
  })

  test("blockPrivateAddresses validates resolved hosts on every redirect hop", async () => {
    const calls: string[] = []
    const lookupHost = async (hostname: string): Promise<readonly string[]> => {
      if (hostname === "public.example") return ["93.184.216.34"]
      if (hostname === "private.example") return ["10.1.2.3"]
      if (hostname === "mixed.example") return ["93.184.216.34", "127.0.0.1"]
      throw new Error("dns failure")
    }
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input)
      calls.push(url)
      if (url === "https://public.example/start") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://private.example/secret" },
        })
      }
      return new Response("ok")
    }) as unknown as typeof fetch

    const privateRes = await proxy("https://private.example/", {
      blockPrivateAddresses: true,
      lookupHost,
      fetch: fakeFetch,
    })
    expect(privateRes.status).toBe(403)
    const mixedRes = await proxy("https://mixed.example/", {
      blockPrivateAddresses: true,
      lookupHost,
      fetch: fakeFetch,
    })
    expect(mixedRes.status).toBe(403)
    expect(calls).toEqual([])

    const allowed = await proxy("https://public.example/ok", {
      blockPrivateAddresses: true,
      lookupHost,
      fetch: fakeFetch,
    })
    expect(allowed.status).toBe(200)
    expect(calls).toEqual(["https://public.example/ok"])

    calls.length = 0
    const redirected = await proxy("https://public.example/start", {
      redirect: "follow",
      allowlist: ["https://public.example", "https://private.example"],
      blockPrivateAddresses: true,
      lookupHost,
      fetch: fakeFetch,
    })
    expect(redirected.status).toBe(403)
    expect(calls).toEqual(["https://public.example/start"])

    calls.length = 0
    const noAllowlist = await proxy("https://public.example/start", {
      redirect: "follow",
      blockPrivateAddresses: true,
      lookupHost,
      fetch: fakeFetch,
    })
    expect(noAllowlist.status).toBe(403)
    expect(calls).toEqual(["https://public.example/start"])

    const failure = await proxy("https://missing.example/", {
      blockPrivateAddresses: true,
      lookupHost,
      fetch: fakeFetch,
      onError: (error) => new Response(`dns:${(error as Error).message}`, { status: 502 }),
    })
    expect(failure.status).toBe(502)
    expect(await failure.text()).toBe("dns:dns failure")
  })

  test("cancels intermediate redirect bodies on redirect failures", async () => {
    let canceled = 0
    const makeBody = () =>
      new ReadableStream<Uint8Array>({
        cancel() {
          canceled++
        },
      })
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith("/loop")) {
        return new Response(makeBody(), {
          status: 302,
          headers: { location: "/loop" },
        })
      }
      if (url.endsWith("/bad")) {
        return new Response(makeBody(), {
          status: 302,
          headers: { location: "file:///etc/passwd" },
        })
      }
      return new Response("ok")
    }) as unknown as typeof fetch

    const loop = await proxy("https://a.example/loop", {
      redirect: "follow",
      allowlist: ["https://a.example"],
      fetch: fakeFetch,
    })
    expect(loop.status).toBe(502)
    expect(canceled).toBe(11)

    canceled = 0
    const bad = await proxy("https://a.example/bad", {
      redirect: "follow",
      allowlist: ["https://a.example"],
      fetch: fakeFetch,
    })
    expect(bad.status).toBe(502)
    expect(canceled).toBe(1)
  })

  test("passes through 204/205/304 and HEAD responses without bodies", async () => {
    await withUpstream(
      (req) => {
        const url = new URL(req.url)
        if (url.pathname === "/204") {
          return new Response(null, { status: 204, headers: { "x-status": "204" } })
        }
        if (url.pathname === "/205") {
          return new Response(null, { status: 205, headers: { "x-status": "205" } })
        }
        if (url.pathname === "/304") {
          return new Response(null, { status: 304, headers: { etag: '"v1"' } })
        }
        return new Response("head-body", { headers: { "x-status": "200" } })
      },
      async (up) => {
        const r204 = await proxy(`${up.baseUrl}/204`)
        expect(r204.status).toBe(204)
        expect(r204.body).toBeNull()
        expect(r204.headers.get("x-status")).toBe("204")

        const r205 = await proxy(`${up.baseUrl}/205`)
        expect(r205.status).toBe(205)
        expect(r205.body).toBeNull()

        const r304 = await proxy(`${up.baseUrl}/304`)
        expect(r304.status).toBe(304)
        expect(r304.body).toBeNull()
        expect(r304.headers.get("etag")).toBe('"v1"')

        const head = await proxy(`${up.baseUrl}/head`, { method: "HEAD" })
        expect(head.status).toBe(200)
        expect(head.body).toBeNull()
        expect(head.headers.get("x-status")).toBe("200")
      },
    )
  })

  test("supports custom fetch and maps synchronous throws to 502", async () => {
    const res = await proxy("http://upstream.invalid/", {
      fetch: (() => {
        throw new Error("boom")
      }) as unknown as typeof fetch,
      onError: (error) => new Response(`caught: ${(error as Error).message}`, { status: 502 }),
    })
    expect(res.status).toBe(502)
    expect(await res.text()).toBe("caught: boom")
  })

  test("allows building the upstream URL with buildUrl and validates its protocol", async () => {
    await withUpstream(
      (req) => new Response(new URL(req.url).pathname + new URL(req.url).search),
      async (up) => {
        const res = await proxy(`${up.baseUrl}/ignored`, {
          buildUrl: (target, req) => `${target.origin}/built/${new URL(req.url).searchParams.get("id")}`,
          headers: { "x-a": "1" },
        })
        // No source request: buildUrl sees a synthetic request for the target URL.
        expect(await res.text()).toBe("/built/null")

        const ctx = testContext({ req: new Request("http://public.example/thing?id=42") })
        const res2 = await proxy(ctx, `${up.baseUrl}/ignored`, {
          buildUrl: (target, req) => `${target.origin}/built/${new URL(req.url).searchParams.get("id")}`,
        })
        expect(await res2.text()).toBe("/built/42")

        const bad = await proxy(`${up.baseUrl}/`, {
          buildUrl: () => "file:///etc/passwd",
        })
        expect(bad.status).toBe(502)
      },
    )
  })
})

async function withUpstreamOverride(): Promise<void> {
  await withUpstream(
    async (req) =>
      Response.json({
        method: req.method,
        body: await req.text(),
        contentLength: req.headers.get("content-length"),
      }),
    async (up) => {
      const source = new Request("http://public.example/", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "original",
      })
      const res = await proxy(`${up.baseUrl}/override`, {
        request: source,
        method: "PUT",
        body: "override",
      })
      const json = (await res.json()) as {
        method: string
        body: string
        contentLength: string | null
      }
      expect(json.method).toBe("PUT")
      expect(json.body).toBe("override")
      if (json.contentLength !== null) expect(json.contentLength).toBe("8")
    },
  )
}

describe("forwarded headers", () => {
  test("never trusts inbound X-Forwarded-* by default", async () => {
    await withUpstream(
      (req) => Response.json({ headers: echoHeaders(req.headers) }),
      async (up) => {
        const req = new Request("http://public.example/", {
          headers: {
            "x-forwarded-for": "6.6.6.6",
            "x-forwarded-host": "evil.example",
            "x-forwarded-proto": "https",
            forwarded: "for=6.6.6.6;proto=https",
          },
        })
        const ctx = testContext({ req })
        const res = await proxy(ctx, `${up.baseUrl}/`)
        const json = (await res.json()) as { headers: Record<string, string> }
        expect(json.headers["x-forwarded-for"]).toBeUndefined()
        expect(json.headers["x-forwarded-host"]).toBeUndefined()
        expect(json.headers["x-forwarded-proto"]).toBeUndefined()
        expect(json.headers.forwarded).toBeUndefined()
      },
    )
  })

  test("sets explicit forwarded values and function resolvers", async () => {
    await withUpstream(
      (req) => Response.json({ headers: echoHeaders(req.headers) }),
      async (up) => {
        const ctx = testContext({
          req: new Request("http://public.example/"),
          clientIp: "198.51.100.7",
        })
        const res = await proxy(ctx, `${up.baseUrl}/`, {
          forwarded: {
            for: (c) => c.clientIp,
            host: "api.example.test",
            proto: "https",
          },
        })
        const json = (await res.json()) as { headers: Record<string, string> }
        expect(json.headers["x-forwarded-for"]).toBe("198.51.100.7")
        expect(json.headers["x-forwarded-host"]).toBe("api.example.test")
        expect(json.headers["x-forwarded-proto"]).toBe("https")

        const res2 = await proxy(`${up.baseUrl}/`, {
          forwarded: { for: "203.0.113.9" },
        })
        const json2 = (await res2.json()) as { headers: Record<string, string> }
        expect(json2.headers["x-forwarded-for"]).toBe("203.0.113.9")
        expect(json2.headers["x-forwarded-host"]).toBeUndefined()
        expect(json2.headers["x-forwarded-proto"]).toBeUndefined()
      },
    )
  })

  test("forwarded: true derives from ctx.clientIp and request URL", async () => {
    await withUpstream(
      (req) => Response.json({ headers: echoHeaders(req.headers) }),
      async (up) => {
        const ctx = testContext({
          req: new Request("https://public.example/path", {
            headers: { "x-forwarded-for": "6.6.6.6" },
          }),
          clientIp: "198.51.100.7",
        })
        const res = await proxy(ctx, `${up.baseUrl}/`, { forwarded: true })
        const json = (await res.json()) as { headers: Record<string, string> }
        expect(json.headers["x-forwarded-for"]).toBe("198.51.100.7")
        expect(json.headers["x-forwarded-host"]).toBe("public.example")
        expect(json.headers["x-forwarded-proto"]).toBe("https")

        const httpCtx = testContext({ req: new Request("http://public.example/") })
        const res2 = await proxy(httpCtx, `${up.baseUrl}/`, { forwarded: true })
        const json2 = (await res2.json()) as { headers: Record<string, string> }
        expect(json2.headers["x-forwarded-for"]).toBeUndefined()
        expect(json2.headers["x-forwarded-proto"]).toBe("http")
      },
    )
  })

  test("rejects control characters in forwarded values", async () => {
    await withUpstream(
      () => new Response("ok"),
      async (up) => {
        await expect(
          proxy(`${up.baseUrl}/`, {
            forwarded: { for: "1.2.3.4\r\nX-Injected: yes" },
          }),
        ).rejects.toThrow(TypeError)
        await expect(
          proxy(`${up.baseUrl}/`, {
            forwarded: { for: () => 123 as unknown as string },
          }),
        ).rejects.toThrow(TypeError)
      },
    )
  })
})

describe("proxyMiddleware", () => {
  test("forwards matching prefix paths, preserves query, and falls through otherwise", async () => {
    await withUpstream(
      (req) => {
        const url = new URL(req.url)
        return new Response(`${url.pathname}${url.search}`)
      },
      async (up) => {
        const app = createApp()
          .use(proxyMiddleware({ target: `${up.baseUrl}/base/`, prefix: "/api" }))
          .get("/local", () => new Response("local"))
        const res = await app.request("/api/users?x=1")
        expect(await res.text()).toBe("/base/users?x=1")
        expect(await (await app.request("/api")).text()).toBe("/base/")
        expect(await (await app.request("/api/")).text()).toBe("/base/")
        expect(await (await app.request("/api//evil")).text()).toBe("/base/evil")
        expect(await (await app.request("/local")).text()).toBe("local")
      },
    )
  })

  test("snapshots headers and forwarded options at construction", async () => {
    await withUpstream(
      (req) => Response.json({ headers: echoHeaders(req.headers) }),
      async (up) => {
        const headersConfig: Record<string, string> = { "x-from-object": "one" }
        const forwardedConfig = { for: "203.0.113.9" }
        const mw = proxyMiddleware({
          target: up.baseUrl,
          prefix: "/api",
          headers: headersConfig,
          forwarded: forwardedConfig,
        })
        headersConfig["x-from-object"] = "two"
        forwardedConfig.for = "6.6.6.6"
        const res = await runMiddleware(mw, {
          req: new Request("http://public.example/api/echo"),
        })
        const json = (await res.response.json()) as { headers: Record<string, string> }
        expect(json.headers["x-from-object"]).toBe("one")
        expect(json.headers["x-forwarded-for"]).toBe("203.0.113.9")

        const extra = new Headers()
        extra.set("x-from-headers", "one")
        const headersMw = proxyMiddleware({
          target: up.baseUrl,
          prefix: "/api",
          headers: extra,
        })
        extra.set("x-from-headers", "two")
        const res2 = await runMiddleware(headersMw, {
          req: new Request("http://public.example/api/echo"),
        })
        const json2 = (await res2.response.json()) as { headers: Record<string, string> }
        expect(json2.headers["x-from-headers"]).toBe("one")
      },
    )
  })

  test("merges target query with request query", async () => {
    await withUpstream(
      (req) => new Response(new URL(req.url).search),
      async (up) => {
        const mw = proxyMiddleware({ target: `${up.baseUrl}/base?key=1`, prefix: "/api" })
        const { response } = await runMiddleware(mw, {
          req: new Request("http://public.example/api/users?x=2"),
        })
        expect(await response.text()).toBe("?key=1&x=2")
      },
    )
  })

  test("supports methods filter, fallthrough false, and target resolvers", async () => {
    await withUpstream(
      (req) => new Response(`${req.method} ${new URL(req.url).pathname}`),
      async (up) => {
        const mw = proxyMiddleware({
          target: (ctx) => {
            const url = new URL(ctx.req.url)
            return url.pathname.startsWith("/skip") ? undefined : up.baseUrl
          },
          prefix: "/api",
          methods: ["get", "POST"],
        })
        const get = await runMiddleware(mw, {
          req: new Request("http://public.example/api/thing"),
        })
        expect(await get.response.text()).toBe("GET /thing")

        const post = await runMiddleware(mw, {
          req: new Request("http://public.example/api/thing", { method: "POST" }),
        })
        expect(await post.response.text()).toBe("POST /thing")

        const skippedMethod = await runMiddleware(mw, {
          req: new Request("http://public.example/api/thing", { method: "DELETE" }),
          terminal: () => new Response("next"),
        })
        expect(await skippedMethod.response.text()).toBe("next")

        const noMatch = await runMiddleware(mw, {
          req: new Request("http://public.example/other"),
          terminal: () => new Response("next"),
        })
        expect(await noMatch.response.text()).toBe("next")

        const noTarget = await runMiddleware(mw, {
          req: new Request("http://public.example/skip/thing"),
          terminal: () => new Response("next"),
        })
        // prefix /api does not match /skip; use a matching prefix resolver case:
        expect(await noTarget.response.text()).toBe("next")

        const resolverFallthrough = proxyMiddleware({
          target: () => undefined,
          prefix: "/api",
        })
        const fell = await runMiddleware(resolverFallthrough, {
          req: new Request("http://public.example/api/thing"),
          terminal: () => new Response("next"),
        })
        expect(await fell.response.text()).toBe("next")

        const strict = proxyMiddleware({
          target: up.baseUrl,
          prefix: "/api",
          fallthrough: false,
        })
        const notFound = await runMiddleware(strict, {
          req: new Request("http://public.example/other"),
        })
        expect(notFound.response.status).toBe(404)
        expect(await notFound.response.json()).toEqual({
          error: { code: "not_found", message: "Not Found" },
        })

        const strictResolver = proxyMiddleware({
          target: () => undefined,
          prefix: "/api",
          fallthrough: false,
        })
        const notFound2 = await runMiddleware(strictResolver, {
          req: new Request("http://public.example/api/thing"),
        })
        expect(notFound2.response.status).toBe(404)
      },
    )
  })

  test("prefix matching falls back to URL parsing for dot segments and encoded dots", async () => {
    const mw = proxyMiddleware({
      target: "http://127.0.0.1:1",
      prefix: "/api",
      fetch: refusedFetch,
    })
    const fakeReq = (url: string) =>
      ({
        url,
        method: "GET",
        headers: new Headers(),
        signal: new AbortController().signal,
      }) as unknown as Request
    const dots = await runMiddleware(mw, {
      req: fakeReq("http://public.example/api/%2e%2e/secret"),
      terminal: () => new Response("next"),
    })
    expect(await dots.response.text()).toBe("next")

    const backslash = await runMiddleware(mw, {
      req: fakeReq("http://public.example/other\\thing"),
      terminal: () => new Response("next"),
    })
    expect(await backslash.response.text()).toBe("next")

    const queryOnly = await runMiddleware(mw, {
      req: new Request("http://public.example?x=1"),
      terminal: () => new Response("next"),
    })
    expect(await queryOnly.response.text()).toBe("next")

    const root = proxyMiddleware({
      target: "http://127.0.0.1:1",
      prefix: "/",
      fetch: refusedFetch,
    })
    const rootMiss = await runMiddleware(root, {
      req: new Request("http://public.example/anything"),
    })
    expect(rootMiss.response.status).toBe(502)
  })

  test("supports buildUrl and allowlist on the final URL", async () => {
    await withUpstream(
      (req) => new Response(`${new URL(req.url).pathname} ${req.headers.get("x-via") ?? ""}`),
      async (up) => {
        const mw = proxyMiddleware({
          target: up.baseUrl,
          prefix: "/api",
          allowlist: [up.baseUrl, /allowed\.test$/],
          buildUrl: (target, req, ctx) => {
            const id = new URL(req.url).pathname.split("/").at(-1)
            return `${target.origin}/items/${id}`
          },
          headers: { "x-via": "buildUrl" },
        })
        const ok = await runMiddleware(mw, {
          req: new Request("http://public.example/api/42"),
        })
        expect(await ok.response.text()).toBe("/items/42 buildUrl")

        const deniedMw = proxyMiddleware({
          target: up.baseUrl,
          prefix: "/api",
          allowlist: ["https://other.example"],
        })
        const denied = await runMiddleware(deniedMw, {
          req: new Request("http://public.example/api/42"),
        })
        expect(denied.response.status).toBe(403)
        expect(await denied.response.json()).toEqual({
          error: { code: "forbidden", message: "Forbidden" },
        })
        expect(denied.response.headers.get("cache-control")).toBe("no-store")

        const regexMw = proxyMiddleware({
          target: up.baseUrl,
          prefix: "/api",
          allowlist: [/^http:\/\/127\.0\.0\.1:\d+\//],
        })
        const regexRes = await runMiddleware(regexMw, {
          req: new Request("http://public.example/api/x"),
        })
        expect(regexRes.response.status).toBe(200)

        const fnMw = proxyMiddleware({
          target: up.baseUrl,
          prefix: "/api",
          allowlist: [(url) => url.port === String(up.port)],
        })
        const fnRes = await runMiddleware(fnMw, {
          req: new Request("http://public.example/api/x"),
        })
        expect(fnRes.response.status).toBe(200)

        const emptyMw = proxyMiddleware({
          target: up.baseUrl,
          prefix: "/api",
          allowlist: [],
        })
        const empty = await runMiddleware(emptyMw, {
          req: new Request("http://public.example/api/x"),
        })
        expect(empty.response.status).toBe(403)
      },
    )
  })

  test("works end-to-end under Bun.serve with clientIp trust proxy, cookies, and streaming", async () => {
    let upstreamCookies = 0
    await withUpstream(
      async (req) => {
        const body = await req.text()
        if (new URL(req.url).pathname === "/stream") {
          const encoder = new TextEncoder()
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode("a"))
                controller.enqueue(encoder.encode("b"))
                controller.close()
              },
            }),
          )
        }
        upstreamCookies++
        const headers = new Headers()
        headers.append("set-cookie", "one=1; Path=/")
        headers.append("set-cookie", "two=2; Path=/")
        return new Response(
          JSON.stringify({
            xff: req.headers.get("x-forwarded-for"),
            host: req.headers.get("host"),
            cookie: req.headers.get("cookie"),
            body,
          }),
          { headers },
        )
      },
      async (up) => {
        const app = createApp()
          .use(clientIp({ trustProxy: 1 }))
          .use(
            proxyMiddleware({
              target: up.baseUrl,
              prefix: "/api",
              forwarded: true,
            }),
          )
          .get("/local", () => new Response("local"))
        await withServer(app, async (server) => {
          const res = await server.fetch("/api/echo?x=1", {
            method: "POST",
            headers: {
              "x-forwarded-for": "6.6.6.6, 198.51.100.7",
              cookie: "sid=abc",
            },
            body: "hello",
          })
          expect(res.status).toBe(200)
          expect(res.headers.getSetCookie()).toEqual(["one=1; Path=/", "two=2; Path=/"])
          const json = (await res.json()) as {
            xff: string
            host: string
            cookie: string
            body: string
          }
          expect(json.xff).toBe("198.51.100.7")
          expect(json.host).toBe(up.host)
          expect(json.cookie).toBe("sid=abc")
          expect(json.body).toBe("hello")
          expect(upstreamCookies).toBe(1)

          const stream = await server.fetch("/api/stream")
          expect(await stream.text()).toBe("ab")
          expect(await (await server.fetch("/local")).text()).toBe("local")
        })
      },
    )
  })

  test("client disconnect cancels upstream request through ctx.signal", async () => {
    let upstreamReceived!: () => void
    const received = new Promise<void>((resolve) => {
      upstreamReceived = resolve
    })
    let upstreamAborted!: () => void
    const aborted = new Promise<void>((resolve) => {
      upstreamAborted = resolve
    })
    await withUpstream(
      (req) => {
        upstreamReceived()
        req.signal.addEventListener("abort", () => upstreamAborted(), { once: true })
        return new Promise<Response>(() => {})
      },
      async (up) => {
        const app = createApp().use(
          proxyMiddleware({ target: up.baseUrl, prefix: "/api" }),
        )
        await withServer(app, async (server) => {
          const controller = new AbortController()
          const pending = fetch(`${server.baseUrl}/api/slow`, { signal: controller.signal }).catch(
            (error) => error,
          )
          await received
          controller.abort()
          await pending
          const winner = await Promise.race([
            aborted.then(() => "aborted"),
            new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 1000)),
          ])
          expect(winner).toBe("aborted")
        })
      },
    )
  })
})

describe("proxy option validation", () => {
  const base = "http://127.0.0.1:1"

  test("proxyMiddleware validates options at construction", () => {
    expect(() => proxyMiddleware(null as unknown as ProxyMiddlewareOptions)).toThrow(TypeError)
    expect(() => proxyMiddleware({} as unknown as ProxyMiddlewareOptions)).toThrow(TypeError)
    expect(() =>
      proxyMiddleware({ target: "ftp://example.com" }),
    ).toThrow(TypeError)
    expect(() =>
      proxyMiddleware({ target: "not a url" }),
    ).toThrow(TypeError)
    expect(() =>
      proxyMiddleware({ target: 123 as unknown as string }),
    ).toThrow(TypeError)
    expect(() =>
      proxyMiddleware({ target: base, prefix: "api" }),
    ).toThrow(TypeError)
    expect(() =>
      proxyMiddleware({ target: base, prefix: "/api?x=1" }),
    ).toThrow(TypeError)
    expect(() =>
      proxyMiddleware({ target: base, fallthrough: "yes" as unknown as boolean }),
    ).toThrow(TypeError)
    expect(() =>
      proxyMiddleware({ target: base, methods: "GET" as unknown as string[] }),
    ).toThrow(TypeError)
    expect(() =>
      proxyMiddleware({ target: base, methods: [""] }),
    ).toThrow(TypeError)
  })

  test("validates shared proxy options", async () => {
    expect(() => proxy(base, null as unknown as never)).toThrow(TypeError)
    expect(() => proxy(123 as unknown as string)).toThrow(TypeError)
    expect(() => proxy({} as unknown as Context, base)).toThrow(TypeError)
    expect(() => proxy(testContext(), base, "bad" as unknown as never)).toThrow(TypeError)
    expect(() => proxy(testContext(), undefined as unknown as string)).toThrow(TypeError)
    const noTarget = await proxy(testContext(), () => undefined)
    expect(noTarget.status).toBe(404)

    expect(() => proxy(base, { timeoutMs: 0 })).toThrow(TypeError)
    expect(() => proxy(base, { timeoutMs: -1 })).toThrow(TypeError)
    expect(() => proxy(base, { timeoutMs: Number.NaN })).toThrow(TypeError)
    expect(() => proxy(base, { timeoutMs: 2_147_483_648 })).toThrow(TypeError)
    expect(() => proxy(base, { redirect: "bad" as NonNullable<RequestInit["redirect"]> })).toThrow(TypeError)
    expect(() => proxy(base, { acceptEncoding: "" })).toThrow(TypeError)
    expect(() => proxy(base, { acceptEncoding: "gzip\r\nx" })).toThrow(TypeError)
    expect(() => proxy(base, { signal: {} as AbortSignal })).toThrow(TypeError)
    expect(() => proxy(base, { buildUrl: "x" as unknown as never })).toThrow(TypeError)
    expect(() => proxy(base, { fetch: "x" as unknown as never })).toThrow(TypeError)
    expect(() => proxy(base, { onError: "x" as unknown as never })).toThrow(TypeError)
    expect(() => proxy(base, { onTimeout: "x" as unknown as never })).toThrow(TypeError)
    expect(() => proxy(base, { errorStatus: 99 })).toThrow(TypeError)
    expect(() => proxy(base, { timeoutStatus: 600 })).toThrow(TypeError)
    expect(() => proxy(base, { abortStatus: 200.5 })).toThrow(TypeError)
    expect(() => proxy(base, { forwarded: "yes" as unknown as boolean })).toThrow(TypeError)
    expect(() => proxy(base, { forwarded: { for: 123 as unknown as string } })).toThrow(TypeError)
    expect(() => proxy(base, { allowlist: "http://example.com" as unknown as never })).toThrow(
      TypeError,
    )
    expect(() => proxy(base, { allowlist: ["http://example.com/path"] })).toThrow(TypeError)
    expect(() => proxy(base, { allowlist: ["ftp://example.com"] })).toThrow(TypeError)
    expect(() => proxy(base, { allowlist: ["not a url"] })).toThrow(TypeError)
    expect(() => proxy(base, { allowlist: [123 as unknown as string] })).toThrow(TypeError)
    expect(() => proxy(base, { request: {} as Request })).toThrow(TypeError)
    expect(() => proxy(base, { method: 123 as unknown as string })).toThrow(TypeError)
    expect(() => proxy(base, { sensitiveHeaders: "authorization" as unknown as string[] })).toThrow(
      TypeError,
    )
    expect(() => proxy(base, { sensitiveHeaders: [123 as unknown as string] })).toThrow(TypeError)
    expect(() => proxy(base, { sensitiveHeaders: ["bad header"] })).toThrow(TypeError)
    expect(() =>
      proxy(base, { blockPrivateAddresses: "yes" as unknown as boolean }),
    ).toThrow(TypeError)
    expect(() => proxy(base, { lookupHost: "x" as unknown as never })).toThrow(TypeError)
  })

  test("rejects invalid runtime headers and malformed target builder results", async () => {
    await expect(
      proxy(base, { headers: { "x-bad": 123 as unknown as string } }),
    ).rejects.toThrow(TypeError)
    await expect(
      proxy(base, { headers: 123 as unknown as RequestInit["headers"] }),
    ).rejects.toThrow(TypeError)
    const res = await proxy(base, {
      buildUrl: () => "ftp://example.com/x",
    })
    expect(res.status).toBe(502)
  })

  test("fallback responses handle invalid/rejected async callbacks", async () => {
    const invalid = await proxy("http://127.0.0.1:1/", {
      fetch: refusedFetch,
      onError: async () => ({}) as unknown as Response,
    })
    expect(invalid.status).toBe(502)

    const rejected = await proxy("http://127.0.0.1:1/", {
      fetch: refusedFetch,
      onTimeout: undefined,
      errorStatus: 503,
      onError: async () => {
        throw new Error("async failure")
      },
    })
    expect(rejected.status).toBe(503)
  })

  test("handles middleware paths with trailing slashes and invalid request URLs", async () => {
    const mw = proxyMiddleware({ target: base, prefix: "/api/" })
    const weird = testContext({
      req: {
        url: "not a url",
        method: "GET",
        headers: new Headers(),
        signal: new AbortController().signal,
      } as unknown as Request,
    })
    const res = await mw(weird, () => new Response("next"))
    expect(await res.text()).toBe("next")
  })
})

describe("additional proxy coverage", () => {
  test("proxy(ctx, targetFunction) and URL object targets", async () => {
    await withUpstream(
      (req) => new Response(new URL(req.url).pathname),
      async (up) => {
        const ctx = testContext()
        const viaFn = await proxy(ctx, () => new URL(`${up.baseUrl}/from-fn`))
        expect(await viaFn.text()).toBe("/from-fn")

        const viaUrl = await proxy(new URL(`${up.baseUrl}/from-url`))
        expect(await viaUrl.text()).toBe("/from-url")
      },
    )
  })

  test("middleware collapses repeated leading slashes and handles fallback dot paths", async () => {
    await withUpstream(
      (req) => new Response(new URL(req.url).pathname),
      async (up) => {
        const mw = proxyMiddleware({ target: up.baseUrl, prefix: "/api" })
        const fakeReq = (url: string) =>
          ({
            url,
            method: "GET",
            headers: new Headers(),
            signal: undefined,
          }) as unknown as Request
        const repeated = await runMiddleware(mw, {
          req: fakeReq("http://public.example//api/users"),
        })
        expect(await repeated.response.text()).toBe("/users")

        const dotted = await runMiddleware(mw, {
          req: fakeReq("http://public.example//api/%2e%2e/users"),
          terminal: () => new Response("next"),
        })
        expect(await dotted.response.text()).toBe("next")
      },
    )
  })

  test("forwarded: true ignores an unparseable request URL", async () => {
    await withUpstream(
      (req) => Response.json({ xff: req.headers.get("x-forwarded-for") }),
      async (up) => {
        const ctx = testContext({
          req: {
            url: "not a url",
            method: "GET",
            headers: new Headers(),
            signal: undefined,
          } as unknown as Request,
          clientIp: "198.51.100.7",
        })
        const res = await proxy(ctx, `${up.baseUrl}/`, { forwarded: true })
        expect(await res.json()).toEqual({ xff: null })
      },
    )
  })
})
