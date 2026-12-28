import { describe, expect, test } from "bun:test"
import { createApp, onFinish } from "../index.ts"
import { withHeaders } from "../middleware/headers.ts"
import { helmet } from "../middleware/helmet.ts"
import { createMetrics } from "../middleware/metrics.ts"
import { staticDir } from "../middleware/static-dir.ts"
import { expectHeader, expectStatus, expectText, tempPath, withServer } from "./helpers.ts"

async function silenced<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error
  console.error = () => {}
  try {
    return await fn()
  } finally {
    console.error = original
  }
}

describe("app.finalize single exit", () => {
  test("failed plugin rolls back finalize and responseHeaders registrations", async () => {
    const app = createApp()
      .finalize((_ctx, response) => withHeaders(response, { "x-existing": "1" }))
      .get("/ok", () => new Response("ok"))
    expect(() =>
      app.plugin((pluginApp) => {
        pluginApp.finalize((_ctx, response) => {
          response.headers.set("x-failed-finalize", "1")
          return response
        })
        pluginApp.responseHeaders({ "x-failed-headers": "1" })
        throw new Error("finalize-plugin-boom")
      }),
    ).toThrow("finalize-plugin-boom")
    const response = await app.request("/ok")
    expectStatus(response, 200)
    expectHeader(response, "x-existing", "1")
    expectHeader(response, "x-failed-finalize", null)
    expectHeader(response, "x-failed-headers", null)
    expect(await response.text()).toBe("ok")
  })

  test("runs exactly once on 200, 404, thrown handler, onError fallback, HEAD, and OPTIONS", async () => {
    const seen: string[] = []
    const app = createApp()
      .onError((error) => {
        if (error instanceof Error && error.message === "handled-boom") {
          return new Response("handled", { status: 502 })
        }
        throw error
      })
      .finalize((ctx, response) => {
        seen.push(`${ctx.req.method} ${new URL(ctx.req.url).pathname}`)
        return withHeaders(response, { "x-finalized": "1" })
      })
      .get("/ok", () => new Response("ok"))
      .get("/boom", () => {
        throw new Error("boom")
      })
      .get("/handled", () => {
        throw new Error("handled-boom")
      })
      .get("/on-error-boom", () => {
        throw new Error("on-error-boom")
      })

    await silenced(async () => {
      const ok = await app.request("/ok")
      expectStatus(ok, 200)
      expectHeader(ok, "x-finalized", "1")
      await expectText(ok, "ok")

      const missing = await app.request("/missing")
      expectStatus(missing, 404)
      expectHeader(missing, "x-finalized", "1")
      expectHeader(missing, "cache-control", "no-store")
      await expectText(missing, "Not Found")

      const handled = await app.request("/handled")
      expectStatus(handled, 502)
      expectHeader(handled, "x-finalized", "1")
      expectHeader(handled, "cache-control", "no-store")
      await expectText(handled, "handled")

      const boom = await app.request("/boom")
      expectStatus(boom, 500)
      expectHeader(boom, "x-finalized", "1")
      expectHeader(boom, "cache-control", "no-store")

      const fallback = await app.request("/on-error-boom")
      expectStatus(fallback, 500)
      expectHeader(fallback, "x-finalized", "1")

      const head = await app.request("/ok", { method: "HEAD" })
      expectStatus(head, 200)
      expectHeader(head, "x-finalized", "1")
      await expectText(head, "")

      const options = await app.request("/ok", { method: "OPTIONS" })
      expectStatus(options, 404)
      expectHeader(options, "x-finalized", "1")
    })

    expect(seen).toEqual([
      "GET /ok",
      "GET /missing",
      "GET /handled",
      "GET /boom",
      "GET /on-error-boom",
      "HEAD /ok",
      "OPTIONS /ok",
    ])
  })

  test("covers custom notFound, notFound throws, and static Response/BunFile/staticDir routes", async () => {
    const seen: string[] = []
    const staticResponse = new Response("static-body", {
      status: 201,
      headers: { "x-original": "1" },
    })
    const dir = tempPath("mushiki-finalize")
    Bun.spawnSync(["mkdir", "-p", dir])
    await Bun.write(`${dir}/hello.txt`, "dir-body")
    try {
      const app = createApp()
        .notFound(() => new Response("custom-404", { status: 404 }))
        .finalize((ctx, response) => {
          seen.push(new URL(ctx.req.url).pathname)
          return withHeaders(response, { "x-finalized": "1" })
        })
        .get("/static", staticResponse)
        .get("/file", Bun.file("package.json"))
        .get("/assets/*", staticDir(dir))

      const staticRes = await app.request("/static")
      expectStatus(staticRes, 201)
      expectHeader(staticRes, "x-finalized", "1")
      expectHeader(staticRes, "x-original", "1")
      await expectText(staticRes, "static-body")
      // The shared static Response is cloned per request and never mutated.
      expect(staticResponse.headers.get("x-finalized")).toBeNull()

      const fileRes = await app.request("/file")
      expectStatus(fileRes, 200)
      expectHeader(fileRes, "x-finalized", "1")
      expect((await fileRes.text()).length).toBeGreaterThan(0)

      const dirRes = await app.request("/assets/hello.txt")
      expectStatus(dirRes, 200)
      expectHeader(dirRes, "x-finalized", "1")
      await expectText(dirRes, "dir-body")

      const missing = await app.request("/missing")
      expectStatus(missing, 404)
      expectHeader(missing, "x-finalized", "1")
      await expectText(missing, "custom-404")

      const notFoundApp = createApp()
        .notFound(() => {
          throw new Error("not-found-boom")
        })
        .finalize((_ctx, response) => withHeaders(response, { "x-finalized": "1" }))
        .get("/", () => new Response("ok"))
      await silenced(async () => {
        const res = await notFoundApp.request("/missing")
        expectStatus(res, 500)
        expectHeader(res, "x-finalized", "1")
      })

      expect(seen).toEqual(["/static", "/file", "/assets/hello.txt", "/missing"])
    } finally {
      Bun.spawnSync(["rm", "-rf", dir])
    }
  })

  test("error-callback finalizers receive the initial state", async () => {
    const seen: string[] = []
    const app = createApp<{ requestId: string }>(() => ({ requestId: "seed" }))
      .onError(() => new Response("handled", { status: 500 }))
      .finalize((ctx, response) => {
        seen.push(ctx.state.requestId)
        return response
      })
      .get("/", () => new Response("ok"))
    const config = app.toBun()
    const res = await config.error(new Error("outside-route"))
    expectStatus(res, 500)
    expect(seen).toEqual(["seed"])
  })

  test("can mutate in place, return a replacement, and runs finalizers in order", async () => {
    const order: string[] = []
    const app = createApp()
      .use(async (ctx, next) => {
        order.push("mw-before")
        const res = await next()
        order.push("mw-after")
        res.headers.set("x-middleware", "1")
        return res
      })
      .finalize((_ctx, response) => {
        order.push("finalize-1")
        return withHeaders(response, { "x-order": "1" })
      })
      .finalize((_ctx, response) => {
        order.push("finalize-2")
        response.headers.set("x-order", "2")
        return undefined
      })
      .get("/", () => {
        order.push("handler")
        return new Response("ok", { headers: { "x-handler": "1" } })
      })

    const res = await app.request("/")
    expectStatus(res, 200)
    expectHeader(res, "x-middleware", "1")
    expectHeader(res, "x-handler", "1")
    expectHeader(res, "x-order", "2")
    await expectText(res, "ok")
    expect(order).toEqual(["mw-before", "handler", "mw-after", "finalize-1", "finalize-2"])
  })

  test("runs after middleware throws post-next and after short-circuit responses", async () => {
    let calls = 0
    const app = createApp()
      .use(async (_ctx, next) => {
        await next()
        throw new Error("post-next")
      })
      .finalize((_ctx, response) => {
        calls++
        return withHeaders(response, { "x-finalized": "1" })
      })
      .get("/", () => new Response("ok"))

    await silenced(async () => {
      const res = await app.request("/")
      expectStatus(res, 500)
      expectHeader(res, "x-finalized", "1")
    })
    expect(calls).toBe(1)

    const shortApp = createApp()
      .use(() => new Response("short", { status: 418 }))
      .finalize((_ctx, response) => {
        calls++
        return withHeaders(response, { "x-finalized": "1" })
      })
      .get("/", () => new Response("never"))
    const shortRes = await shortApp.request("/")
    expectStatus(shortRes, 418)
    expectHeader(shortRes, "x-finalized", "1")
    await expectText(shortRes, "short")
    expect(calls).toBe(2)
  })

  test("supports async finalizers and replacement responses", async () => {
    const app = createApp()
      .finalize(async (_ctx, response) => {
        await Bun.sleep(1)
        return withHeaders(response, { "x-async": "1" })
      })
      .finalize(async (_ctx, response) => {
        await Bun.sleep(1)
        return new Response(response.body, {
          status: 201,
          headers: response.headers,
        })
      })
      .get("/", () => new Response("async-ok"))

    const res = await app.request("/")
    expectStatus(res, 201)
    expectHeader(res, "x-async", "1")
    await expectText(res, "async-ok")
  })

  test("finalize throwing, rejecting, or returning a non-Response yields bare 500 without onError recursion", async () => {
    for (const mode of ["throw", "reject", "non-response"] as const) {
      let onErrorCalls = 0
      let laterFinalizerCalls = 0
      const logged: unknown[][] = []
      const app = createApp()
        .onError(() => {
          onErrorCalls++
          return new Response("should-not-run", { status: 599 })
        })
        .finalize((_ctx, response) => {
          if (mode === "throw") throw new Error("finalize-boom")
          if (mode === "reject") return Promise.reject(new Error("finalize-reject"))
          return "not a response" as unknown as Response
        })
        .finalize((_ctx, response) => {
          laterFinalizerCalls++
          return withHeaders(response, { "x-later": "1" })
        })
        .get("/", () => new Response("ok"))

      const original = console.error
      console.error = (...args: unknown[]) => {
        logged.push(args)
      }
      try {
        const res = await app.request("/")
        expectStatus(res, 500)
        expectHeader(res, "cache-control", "no-store")
        expectHeader(res, "x-later", null)
        await expectText(res, "Internal Server Error")
      } finally {
        console.error = original
      }
      expect(onErrorCalls).toBe(0)
      expect(laterFinalizerCalls).toBe(0)
      expect(logged.length).toBeGreaterThan(0)
    }
  })

  test("adds no-store to a finalize-returned error response and keeps it on 404", async () => {
    const app = createApp()
      .finalize((ctx, response) => {
        if (new URL(ctx.req.url).pathname === "/replace") {
          return new Response("replaced", { status: 503 })
        }
        return withHeaders(response, { "x-finalized": "1" })
      })
      .get("/replace", () => new Response("ok"))
      .get("/missing", () => new Response("missing", { status: 404 }))

    const replaced = await app.request("/replace")
    expectStatus(replaced, 503)
    expectHeader(replaced, "cache-control", "no-store")
    await expectText(replaced, "replaced")

    const missing = await app.request("/missing")
    expectStatus(missing, 404)
    expectHeader(missing, "cache-control", "no-store")
    expectHeader(missing, "x-finalized", "1")
  })

  test("app.responseHeaders applies static and callback patches to every exit", async () => {
    const app = createApp()
      .responseHeaders({ "x-static": "1", "x-override": "first" })
      .responseHeaders(async (ctx) => ({
        "x-path": new URL(ctx.req.url).pathname,
        "x-override": "second",
      }))
      .get("/ok", () => new Response("ok"))
      .get("/boom", () => {
        throw new Error("boom")
      })

    await silenced(async () => {
      const ok = await app.request("/ok")
      expectHeader(ok, "x-static", "1")
      expectHeader(ok, "x-override", "second")
      expectHeader(ok, "x-path", "/ok")

      const missing = await app.request("/missing")
      expectStatus(missing, 404)
      expectHeader(missing, "x-static", "1")
      expectHeader(missing, "x-path", "/missing")

      const boom = await app.request("/boom")
      expectStatus(boom, 500)
      expectHeader(boom, "x-static", "1")
      expectHeader(boom, "x-override", "second")
      expectHeader(boom, "x-path", "/boom")
    })

    expect(() => createApp().responseHeaders(null as any)).toThrow(TypeError)
    expect(() => createApp().finalize(null as any)).toThrow(TypeError)
  })

  test("responseHeaders callback patches preserve Set-Cookie, immutable headers, and 204 rules", async () => {
    const app = createApp()
      .responseHeaders(async (ctx) => ({
        "x-path": new URL(ctx.req.url).pathname,
        "content-type": "text/plain",
        "set-cookie": ["a=1", "b=2"],
      }))
      .get("/ok", () => new Response("ok", { headers: [["set-cookie", "existing=1"]] }))
      .get("/empty", () => new Response(null, { status: 204 }))
      .get("/immutable", () => {
        const res = new Response("immutable", {
          headers: [
            ["set-cookie", "existing=1"],
            ["set-cookie", "existing2=2"],
          ],
        })
        const headers = res.headers as any
        headers.set = () => {
          throw new Error("immutable")
        }
        headers.append = () => {
          throw new Error("immutable")
        }
        headers.delete = () => {
          throw new Error("immutable")
        }
        return res
      })

    const ok = await app.request("/ok")
    expectStatus(ok, 200)
    expectHeader(ok, "x-path", "/ok")
    expectHeader(ok, "content-type", "text/plain")
    expect(ok.headers.getSetCookie()).toEqual(["existing=1", "a=1", "b=2"])
    await expectText(ok, "ok")

    const empty = await app.request("/empty")
    expectStatus(empty, 204)
    expectHeader(empty, "x-path", "/empty")
    expectHeader(empty, "content-type", null)
    expect(empty.headers.getSetCookie()).toEqual(["a=1", "b=2"])
    expect(empty.body).toBeNull()

    const immutable = await app.request("/immutable")
    expectStatus(immutable, 200)
    expectHeader(immutable, "x-path", "/immutable")
    expectHeader(immutable, "content-type", "text/plain")
    expect(immutable.headers.getSetCookie()).toEqual([
      "existing=1",
      "existing2=2",
      "a=1",
      "b=2",
    ])
    await expectText(immutable, "immutable")
  })

  test("responseHeaders callback accepts thenable patches and rejects invalid patches", async () => {
    const thenable = {
      then(resolve: (value: Record<string, string>) => void) {
        resolve({ "x-thenable": "yes" })
      },
    }
    const app = createApp()
      .responseHeaders((() => thenable) as any)
      .get("/", () => new Response("ok"))
    const res = await app.request("/")
    expectStatus(res, 200)
    expectHeader(res, "x-thenable", "yes")

    const invalid = createApp()
      .responseHeaders(() => ({ "bad header": "1" }))
      .get("/", () => new Response("ok"))
    await silenced(async () => {
      const failed = await invalid.request("/")
      expectStatus(failed, 500)
      expectHeader(failed, "cache-control", "no-store")
    })
  })

  test("metrics records the status at finalize exit and finalize failure records 500", async () => {
    const metrics = createMetrics()
    const app = createApp()
      .use(metrics)
      .finalize((_ctx, response) => {
        if (response.status === 200) {
          return new Response(response.body, { status: 503, headers: response.headers })
        }
        return response
      })
      .get("/ok", () => new Response("ok"))
      .get("/boom", () => {
        throw new Error("boom")
      })

    await silenced(async () => {
      expectStatus(await app.request("/ok"), 503)
      expectStatus(await app.request("/boom"), 500)
    })
    const text = metrics.render()
    expect(text).toContain('method="GET",route="/ok",status="503"} 1')
    expect(text).toContain('method="GET",route="/boom",status="500"} 1')
    expect(text).not.toContain('route="/ok",status="200"')

    const failingMetrics = createMetrics()
    const failing = createApp()
      .use(failingMetrics)
      .finalize(() => {
        throw new Error("finalize-boom")
      })
      .get("/fail", () => new Response("ok"))
    await silenced(async () => {
      expectStatus(await failing.request("/fail"), 500)
    })
    expect(failingMetrics.render()).toContain('method="GET",route="/fail",status="500"} 1')
  })

  test("lifecycle onFinish observes the finalized status and streaming body is not cloned", async () => {
    let finishedStatus: number | undefined
    const enc = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode("a"))
        controller.enqueue(enc.encode("b"))
        controller.close()
      },
    })
    let bodySame = false
    const app = createApp()
      .use((ctx, next) => {
        onFinish(ctx, (_ctx, info) => {
          finishedStatus = info.status
        })
        return next(ctx)
      })
      .finalize((_ctx, response) => {
        bodySame = response.body === stream
        return withHeaders(response, { "x-finalized": "1" })
      })
      .get("/stream", () => new Response(stream))

    const res = await app.request("/stream")
    expectHeader(res, "x-finalized", "1")
    await expectText(res, "ab")
    expect(bodySame).toBe(true)
    expect(finishedStatus).toBe(200)

    let statusAfterFinalize: number | undefined
    const statusApp = createApp()
      .use((ctx, next) => {
        onFinish(ctx, (_ctx, info) => {
          statusAfterFinalize = info.status
        })
        return next(ctx)
      })
      .finalize((_ctx, response) =>
        new Response(response.body, { status: 201, headers: response.headers }),
      )
      .get("/", () => new Response("ok"))
    const statusRes = await statusApp.request("/")
    await statusRes.text()
    expect(statusAfterFinalize).toBe(201)
  })

  test("concurrent requests are isolated and app.request matches a real server", async () => {
    const app = createApp()
      .finalize(async (ctx, response) => {
        await Bun.sleep(Number(new URL(ctx.req.url).pathname.slice(2)) % 3)
        return withHeaders(response, {
          "x-path": new URL(ctx.req.url).pathname,
          "x-finalized": "1",
        })
      })
      .get("/ok", () => new Response("ok"))
      .get("/boom", () => {
        throw new Error("boom")
      })

    const idApp = createApp()
      .finalize(async (ctx, response) => {
        await Bun.sleep(Number(ctx.params.id ?? 0) % 3)
        return withHeaders(response, {
          "x-path": new URL(ctx.req.url).pathname,
        })
      })
      .get("/r/:id", ({ params }) => new Response(params.id ?? ""))

    const responses = await Promise.all(
      Array.from({ length: 18 }, (_, i) => idApp.request(`/r/${i}`)),
    )
    for (let i = 0; i < responses.length; i++) {
      const res = responses[i]!
      expectHeader(res, "x-path", `/r/${i}`)
      await expectText(res, String(i))
    }

    await withServer(app, async (server) => {
      const cases: { path: string; init?: RequestInit; status: number; body?: string }[] = [
        { path: "/ok", status: 200, body: "ok" },
        { path: "/missing", status: 404, body: "Not Found" },
        { path: "/boom", status: 500 },
        { path: "/ok", init: { method: "HEAD" }, status: 200, body: "" },
        { path: "/ok", init: { method: "OPTIONS" }, status: 404, body: "Not Found" },
      ]
      await silenced(async () => {
        for (const c of cases) {
          const inProcess = await app.request(c.path, c.init)
          const wire = await server.fetch(c.path, c.init)
          expectStatus(inProcess, c.status)
          expectStatus(wire, c.status)
          expectHeader(wire, "x-finalized", inProcess.headers.get("x-finalized"))
          expectHeader(wire, "x-path", inProcess.headers.get("x-path"))
          if (c.body !== undefined) {
            await expectText(inProcess, c.body)
            await expectText(wire, c.body)
          } else {
            await inProcess.text()
            await wire.text()
          }
        }
      })
    })
  })

  test("finalizers added after toBun do not mutate an existing snapshot", async () => {
    const app = createApp().get("/", () => new Response("ok"))
    const config = app.toBun()
    app.finalize((_ctx, response) => withHeaders(response, { "x-late": "1" }))
    const res = await config.routes["/"]!.GET!(new Request("http://localhost/"))
    expectHeader(res, "x-late", null)
    const fresh = await app.request("/")
    expectHeader(fresh, "x-late", "1")
  })

  test("toBun().error (errors outside a route request) is finalized too", async () => {
    const app = createApp()
      .finalize((_ctx, response) => withHeaders(response, { "x-finalized": "1" }))
      .get("/", () => new Response("ok"))
    const config = app.toBun()
    await silenced(async () => {
      const res = await config.error(new Error("outside-request"))
      expectStatus(res, 500)
      expectHeader(res, "x-finalized", "1")
    })
  })

  test("HTMLBundle static routes with finalize throw instead of silently skipping it", () => {
    const app = createApp()
      .finalize((_ctx, response) => response)
      .get("/h", { index: "index.html" } as any)
    expect(() => app.toBun()).toThrow("HTMLBundle")
  })
})

describe("helmet finalize coverage", () => {
  test("app.use(helmet()) adds security headers to 500 and 404 responses", async () => {
    const app = createApp()
      .use(helmet())
      .get("/boom", () => {
        throw new Error("boom")
      })
    await silenced(async () => {
      const boom = await app.request("/boom")
      expectStatus(boom, 500)
      expectHeader(boom, "x-content-type-options", "nosniff")
      expectHeader(boom, "x-frame-options", "SAMEORIGIN")
      expect(boom.headers.get("content-security-policy")).toContain("default-src 'self'")
      expectHeader(boom, "cache-control", "no-store")
      await boom.text()
    })
    const missing = await app.request("/missing")
    expectStatus(missing, 404)
    expectHeader(missing, "x-content-type-options", "nosniff")
    await missing.text()
  })

  test("handler-set security headers still win on error responses", async () => {
    const app = createApp()
      .use(helmet())
      .onError(() =>
        new Response("err", {
          status: 500,
          headers: { "referrer-policy": "strict-origin" },
        }),
      )
      .get("/boom", () => {
        throw new Error("boom")
      })
    const res = await app.request("/boom")
    expectStatus(res, 500)
    expectHeader(res, "referrer-policy", "strict-origin")
    expectHeader(res, "x-content-type-options", "nosniff")
    await res.text()
  })

  test("scoped and route-level helmet still cover errors within their scope", async () => {
    const scoped = createApp()
      .use("/api", helmet())
      .get("/api/boom", () => {
        throw new Error("api-boom")
      })
      .get("/boom", () => {
        throw new Error("boom")
      })
    await silenced(async () => {
      const api = await scoped.request("/api/boom")
      expectHeader(api, "x-content-type-options", "nosniff")
      await api.text()
      const root = await scoped.request("/boom")
      expectHeader(root, "x-content-type-options", null)
      await root.text()
    })

    const route = createApp()
      .get(
        "/secure",
        helmet(),
        () => {
          throw new Error("route-boom")
        },
      )
      .get("/plain", () => new Response("ok"))
    await silenced(async () => {
      const secure = await route.request("/secure")
      expectStatus(secure, 500)
      expectHeader(secure, "x-content-type-options", "nosniff")
      await secure.text()
      const plain = await route.request("/plain")
      expectHeader(plain, "x-content-type-options", null)
      await plain.text()
    })
  })
})
