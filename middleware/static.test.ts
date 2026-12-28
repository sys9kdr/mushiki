import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createApp, type ServeStaticOptions } from "../index.ts"
import { authenticate } from "./auth.ts"
import { serveStatic } from "./static.ts"
import { tempPath } from "../test/helpers.ts"

const base = tempPath("mushiki-static")
const root = `${base}/public`
const secretPath = `${base}/secret.txt`

beforeAll(async () => {
  Bun.spawnSync(["mkdir", "-p", `${root}/sub`, `${root}/dir`])
  await Bun.write(`${root}/hello.txt`, "hello world")
  await Bun.write(`${root}/sub/nested.txt`, "nested")
  await Bun.write(`${root}/index.html`, "<h1>home</h1>")
  await Bun.write(`${root}/empty.txt`, "")
  await Bun.write(`${root}/bin.dat`, new Uint8Array([0, 1, 2, 255]))
  await Bun.write(`${root}/big.txt`, "x".repeat(200_000))
  await Bun.write(`${root}/weird#name?.txt`, "weird")
  await Bun.write(`${root}/.env`, "DOTENV")
  await Bun.write(secretPath, "TOP SECRET")
  Bun.spawnSync(["ln", "-s", secretPath, `${root}/escape.txt`])
  Bun.spawnSync(["ln", "-s", "..", `${root}/escape-dir`])
  Bun.spawnSync(["ln", "-s", "hello.txt", `${root}/inside.txt`])
})

afterAll(() => {
  Bun.spawnSync(["rm", "-rf", base])
})

function makeApp(overrides: Partial<ServeStaticOptions> = {}) {
  return createApp()
    .use(serveStatic({ root, prefix: "/static", ...overrides }))
    .get("/api", () => new Response("api"))
}

describe("serveStatic", () => {
  test("GET serves exact bytes, content headers, and ETag", async () => {
    const res = await makeApp().request("/static/hello.txt")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("hello world")
    expect(res.headers.get("content-type")).toContain("text/plain")
    expect(res.headers.get("content-length")).toBe("11")
    expect(res.headers.get("accept-ranges")).toBe("bytes")
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate")
    expect(res.headers.get("last-modified")).toBeTruthy()
    const etag = res.headers.get("etag")
    expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/)
  })

  test("serves binary bytes and empty files", async () => {
    const bin = await makeApp().request("/static/bin.dat")
    expect(bin.status).toBe(200)
    expect(Array.from(new Uint8Array(await bin.arrayBuffer()))).toEqual([0, 1, 2, 255])
    expect(bin.headers.get("content-length")).toBe("4")

    const empty = await makeApp().request("/static/empty.txt")
    expect(empty.status).toBe(200)
    expect(empty.headers.get("content-length")).toBe("0")
    expect(await empty.text()).toBe("")

    const big = await makeApp().request("/static/big.txt")
    expect(big.status).toBe(200)
    expect((await big.text()).length).toBe(200_000)

    const cancelled = await makeApp().request("/static/big.txt")
    const reader = cancelled.body!.getReader()
    await reader.read()
    await reader.cancel()
  })

  test("HEAD mirrors GET headers with an empty body", async () => {
    const app = makeApp()
    const get = await app.request("/static/hello.txt")
    const head = await app.request("/static/hello.txt", { method: "HEAD" })
    expect(head.status).toBe(200)
    expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"))
    expect(head.headers.get("content-length")).toBe("11")
    expect(head.headers.get("etag")).toBe(get.headers.get("etag"))
    expect(head.headers.get("cache-control")).toBe(get.headers.get("cache-control"))
    expect(await head.text()).toBe("")
  })

  test("If-None-Match returns 304 and stale/weak tags follow HTTP semantics", async () => {
    const app = makeApp()
    const first = await app.request("/static/hello.txt")
    const etag = first.headers.get("etag")!
    const cached = await app.request("/static/hello.txt", {
      headers: { "if-none-match": etag },
    })
    expect(cached.status).toBe(304)
    expect(cached.headers.get("etag")).toBe(etag)
    expect(await cached.text()).toBe("")

    const weak = await app.request("/static/hello.txt", {
      headers: { "if-none-match": `W/${etag}` },
    })
    expect(weak.status).toBe(304)

    const star = await app.request("/static/hello.txt", {
      headers: { "if-none-match": "*" },
    })
    expect(star.status).toBe(304)

    const stale = await app.request("/static/hello.txt", {
      headers: { "if-none-match": '"stale"' },
    })
    expect(stale.status).toBe(200)
    expect(await stale.text()).toBe("hello world")
  })

  test("Range requests return 206 slices and 416 for unsatisfiable ranges", async () => {
    const app = makeApp()
    const cases: [string, string, string][] = [
      ["bytes=0-0", "h", "bytes 0-0/11"],
      ["bytes=10-10", "d", "bytes 10-10/11"],
      ["bytes=-1", "d", "bytes 10-10/11"],
      ["bytes=6-", "world", "bytes 6-10/11"],
      ["bytes=6-999", "world", "bytes 6-10/11"],
    ]
    for (const [header, body, contentRange] of cases) {
      const res = await app.request("/static/hello.txt", { headers: { range: header } })
      expect(res.status).toBe(206)
      expect(res.headers.get("content-range")).toBe(contentRange)
      expect(res.headers.get("content-length")).toBe(String(body.length))
      expect(await res.text()).toBe(body)
    }

    for (const header of ["bytes=11-20", "bytes=-0", "bytes=5-2"]) {
      const res = await app.request("/static/hello.txt", { headers: { range: header } })
      expect(res.status).toBe(416)
      expect(res.headers.get("content-range")).toBe("bytes */11")
      expect(await res.text()).toBe("")
    }

    const invalid = await app.request("/static/hello.txt", {
      headers: { range: "bytes=abc" },
    })
    expect(invalid.status).toBe(200)
    expect(await invalid.text()).toBe("hello world")

    const emptyRange = await app.request("/static/empty.txt", {
      headers: { range: "bytes=0-0" },
    })
    expect(emptyRange.status).toBe(416)
    expect(emptyRange.headers.get("content-range")).toBe("bytes */0")
  })

  test("Range works on HEAD and with conditional headers", async () => {
    const app = makeApp()
    const head = await app.request("/static/hello.txt", {
      method: "HEAD",
      headers: { range: "bytes=0-4" },
    })
    expect(head.status).toBe(206)
    expect(head.headers.get("content-range")).toBe("bytes 0-4/11")
    expect(head.headers.get("content-length")).toBe("5")
    expect(await head.text()).toBe("")

    const first = await app.request("/static/hello.txt")
    const etag = first.headers.get("etag")!
    const both = await app.request("/static/hello.txt", {
      headers: { "if-none-match": etag, range: "bytes=0-0" },
    })
    expect(both.status).toBe(304)
  })

  test("missing files, directories, and dotfiles are 404 without path disclosure", async () => {
    const app = makeApp()
    const missing = await app.request("/static/missing.txt")
    expect(missing.status).toBe(404)
    const missingBody = await missing.text()
    expect(missingBody).not.toContain(base)
    expect(missingBody).not.toContain("public")
    expect(missingBody).not.toContain("hello.txt")

    const dir = await app.request("/static/sub")
    expect(dir.status).toBe(404)
    expect(await dir.text()).not.toContain("nested.txt")

    const dirSlash = await app.request("/static/dir/")
    expect(dirSlash.status).toBe(404)

    const index = await app.request("/static/")
    expect(index.status).toBe(200)
    expect(await index.text()).toBe("<h1>home</h1>")

    const dotfile = await app.request("/static/.env")
    expect(dotfile.status).toBe(404)
    expect(await dotfile.text()).not.toContain("DOTENV")

    const dotfileAllowed = makeApp({ dotfiles: "allow" })
    expect(await (await dotfileAllowed.request("/static/.env")).text()).toBe("DOTENV")

    const dotfileDenied = makeApp({ dotfiles: "deny" })
    expect((await dotfileDenied.request("/static/.env")).status).toBe(404)
  })

  test("traversal, encoded variants, absolute paths, and null bytes never escape root", async () => {
    const app = makeApp()
    const paths = [
      "/static/../secret.txt",
      "/static/%2e%2e%2fsecret.txt",
      "/static/%2E%2E%5Csecret.txt",
      "/static/..%5csecret.txt",
      "/static/%00hello.txt",
      "/static//etc/passwd",
      "/static/%2fetc%2fpasswd",
      "/static/a%5cb",
      "/static/%252e%252e%252fsecret.txt",
      "/static/%ZZ",
      "/static/a//b",
    ]
    for (const path of paths) {
      const res = await app.request(path)
      expect([400, 404]).toContain(res.status)
      const body = await res.text()
      expect(body).not.toContain("TOP SECRET")
    }
  })

  test("leading double slashes normalize like Bun.serve", async () => {
    const app = createApp().use(serveStatic({ root, prefix: "/" }))
    const res = await app.request("//hello.txt")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("hello world")
  })

  test("fast pathname handles queries and falls back to URL normalization for dot segments", async () => {
    const app = makeApp()
    const query = await app.request("/static/hello.txt?next=../secret.txt&x=%2e%2e")
    expect(query.status).toBe(200)
    expect(await query.text()).toBe("hello world")

    // Dot segments and encoded dots keep standard URL normalization.
    const normalized = await app.request("/static/sub/../hello.txt")
    expect(normalized.status).toBe(200)
    expect(await normalized.text()).toBe("hello world")

    const escaped = await app.request("/static/%2e%2e/secret.txt")
    expect([400, 404]).toContain(escaped.status)
    expect(await escaped.text()).not.toContain("TOP SECRET")
  })

  test("symlinks inside root pointing outside are rejected, inside symlinks work", async () => {
    const app = makeApp()
    const escape = await app.request("/static/escape.txt")
    expect([403, 404]).toContain(escape.status)
    expect(await escape.text()).not.toContain("TOP SECRET")

    const escapeDir = await app.request("/static/escape-dir/secret.txt")
    expect([403, 404]).toContain(escapeDir.status)
    expect(await escapeDir.text()).not.toContain("TOP SECRET")

    const inside = await app.request("/static/inside.txt")
    expect(inside.status).toBe(200)
    expect(await inside.text()).toBe("hello world")
  })

  test("scoped auth protects static files before bytes are served", async () => {
    const app = createApp()
      .use("/static", authenticate((token) => (token === "ok" ? { name: "a" } : null)))
      .use(serveStatic({ root, prefix: "/static" }))
    const denied = await app.request("/static/hello.txt")
    expect(denied.status).toBe(401)
    expect(await denied.text()).not.toContain("hello world")
    const allowed = await app.request("/static/hello.txt", {
      headers: { authorization: "Bearer ok" },
    })
    expect(allowed.status).toBe(200)
    expect(await allowed.text()).toBe("hello world")
  })

  test("read failure goes through onError instead of a partial 200", async () => {
    const original = Bun.file
    let errorSeen: unknown
    const app = createApp()
      .onError((error) => {
        errorSeen = error
        return new Response("handled", { status: 502 })
      })
      .use(serveStatic({ root, prefix: "/static" }))
    ;(Bun as any).file = (path: any, ...rest: any[]) => {
      if (typeof path === "string" && path.endsWith("/hello.txt")) {
        return {
          type: "text/plain",
          stat: async () => ({ isFile: () => true, size: 11, mtimeMs: 1 }),
          stream: () =>
            new ReadableStream({
              pull(controller) {
                controller.error(new Error("disk read failed"))
              },
            }),
        }
      }
      if (typeof path === "string" && path.endsWith("/sub/nested.txt")) {
        return {
          type: "text/plain",
          stat: async () => {
            throw new Error("stat failed")
          },
          stream: () => new ReadableStream(),
        }
      }
      return (original as any)(path, ...rest)
    }
    try {
      const res = await app.request("/static/hello.txt")
      expect(res.status).toBe(502)
      expect(await res.text()).toBe("handled")
      expect((errorSeen as Error).message).toBe("disk read failed")

      errorSeen = undefined
      const statRes = await app.request("/static/sub/nested.txt")
      expect(statRes.status).toBe(502)
      expect((errorSeen as Error).message).toBe("stat failed")
    } finally {
      ;(Bun as any).file = original
    }
  })

  test("non-static routes and 404 behavior remain unchanged", async () => {
    const app = createApp()
      .notFound(() => new Response("custom 404", { status: 404 }))
      .use(serveStatic({ root, prefix: "/static" }))
      .get("/api", () => new Response("api"))
    expect(await (await app.request("/api")).text()).toBe("api")
    expect(await (await app.request("/missing")).text()).toBe("custom 404")
    expect(await (await app.request("/static/missing.txt")).text()).toBe("custom 404")
    const headApi = await app.request("/api", { method: "HEAD" })
    expect(headApi.status).toBe(200)
    expect(await headApi.text()).toBe("")
  })

  test("cache headers, custom headers, and route-handler usage", async () => {
    const cached = makeApp({
      maxAge: 3600,
      immutable: true,
      headers: { "x-static": "yes" },
    })
    const res = await cached.request("/static/hello.txt")
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600, immutable")
    expect(res.headers.get("x-static")).toBe("yes")

    const immutableNoAge = makeApp({ immutable: true })
    expect(
      (await immutableNoAge.request("/static/hello.txt")).headers.get("cache-control"),
    ).toBe("public, max-age=0, immutable")

    const explicit = makeApp({ cacheControl: "private, max-age=5" })
    expect(
      (await explicit.request("/static/hello.txt")).headers.get("cache-control"),
    ).toBe("private, max-age=5")

    const dynamic = makeApp({
      cacheControl: (path) =>
        path.endsWith(".txt") ? "private, max-age=60" : "public, max-age=10",
    })
    const dynamicRes = await dynamic.request("/static/sub/nested.txt")
    expect(dynamicRes.headers.get("cache-control")).toBe("private, max-age=60")

    const routeApp = createApp().get(
      "/files/*",
      serveStatic(root, { prefix: "/files" }),
    )
    const routeRes = await routeApp.request("/files/hello.txt")
    expect(routeRes.status).toBe(200)
    expect(await routeRes.text()).toBe("hello world")
    expect((await routeApp.request("/files/nope.txt")).status).toBe(404)
    expect((await routeApp.request("/files/hello.txt", { method: "HEAD" })).status).toBe(200)

    const allApp = createApp().all("/files/*", serveStatic(root, { prefix: "/files" }))
    expect((await allApp.request("/files/hello.txt", { method: "POST" })).status).toBe(404)
  })

  test("warm responses reuse cached headers without cross-request mutation", async () => {
    const app = makeApp({ maxAge: 60, headers: { "x-static": "warm" } })
    const first = await app.request("/static/hello.txt")
    expect(first.status).toBe(200)
    expect(first.headers.get("content-length")).toBe("11")
    expect(first.headers.get("cache-control")).toBe("public, max-age=60")
    expect(first.headers.get("x-static")).toBe("warm")
    const etag = first.headers.get("etag")!

    const cached = await app.request("/static/hello.txt", {
      headers: { "if-none-match": etag },
    })
    expect(cached.status).toBe(304)
    expect(cached.headers.get("content-type")).toBeNull()
    expect(cached.headers.get("content-length")).toBeNull()
    expect(cached.headers.get("x-static")).toBe("warm")

    const range = await app.request("/static/hello.txt", {
      headers: { range: "bytes=0-4" },
    })
    expect(range.status).toBe(206)
    expect(range.headers.get("content-length")).toBe("5")
    expect(range.headers.get("x-static")).toBe("warm")

    const after = await app.request("/static/hello.txt")
    expect(after.status).toBe(200)
    expect(after.headers.get("content-type")).toContain("text/plain")
    expect(after.headers.get("content-length")).toBe("11")
    expect(after.headers.get("cache-control")).toBe("public, max-age=60")
    expect(after.headers.get("x-static")).toBe("warm")
    expect(after.headers.get("etag")).toBe(etag)
    expect(await after.text()).toBe("hello world")
  })

  test("dynamic cacheControl and headers resolvers stay per-request", async () => {
    let counter = 0
    const app = makeApp({
      cacheControl: () => `private, max-age=${++counter}`,
      headers: () => ({ "x-seq": String(counter) }),
    })
    const first = await app.request("/static/hello.txt")
    const second = await app.request("/static/hello.txt")
    expect(first.headers.get("cache-control")).toBe("private, max-age=1")
    expect(first.headers.get("x-seq")).toBe("1")
    expect(second.headers.get("cache-control")).toBe("private, max-age=2")
    expect(second.headers.get("x-seq")).toBe("2")
  })

  test("special filenames, root normalization, and custom notFound", async () => {
    const weird = await makeApp().request("/static/weird%23name%3F.txt")
    expect(weird.status).toBe(200)
    expect(await weird.text()).toBe("weird")

    const normalizedRoot = makeApp({ root: `${root}/sub/..` })
    expect(await (await normalizedRoot.request("/static/hello.txt")).text()).toBe(
      "hello world",
    )

    const custom404 = makeApp({
      notFound: () => new Response("gone", { status: 404 }),
      fallthrough: false,
    })
    expect(await (await custom404.request("/static/missing.txt")).text()).toBe("gone")

    const badNotFound = createApp()
      .onError(() => new Response("caught", { status: 502 }))
      .use(
        serveStatic({
          root,
          prefix: "/static",
          fallthrough: false,
          notFound: () => "nope" as any,
        }),
      )
    expect((await badNotFound.request("/static/missing.txt")).status).toBe(502)
  })

  test("cached metadata invalidates when files change, disappear, or become directories", async () => {
    const app = makeApp()
    const filePath = `${root}/mutable.txt`
    await Bun.write(filePath, "first")
    const first = await app.request("/static/mutable.txt")
    expect(await first.text()).toBe("first")
    const etag = first.headers.get("etag")!
    const warm = await app.request("/static/mutable.txt")
    expect(await warm.text()).toBe("first")

    const nextBody = "second-longer-content"
    await Bun.write(filePath, nextBody)
    const changed = await app.request("/static/mutable.txt")
    expect(changed.status).toBe(200)
    expect(await changed.text()).toBe(nextBody)
    expect(changed.headers.get("content-length")).toBe(String(nextBody.length))
    expect(changed.headers.get("etag")).not.toBe(etag)

    const stale = await app.request("/static/mutable.txt", {
      headers: { "if-none-match": etag },
    })
    expect(stale.status).toBe(200)
    expect(await stale.text()).toBe(nextBody)

    Bun.spawnSync(["rm", filePath])
    expect((await app.request("/static/mutable.txt")).status).toBe(404)

    Bun.spawnSync(["mkdir", filePath])
    expect((await app.request("/static/mutable.txt")).status).toBe(404)
    Bun.spawnSync(["rmdir", filePath])
  })

  test("symlink retarget after caching cannot escape root", async () => {
    const linkPath = `${root}/retarget.txt`
    const insidePath = `${root}/retarget-inside.txt`
    const otherInsidePath = `${root}/retarget-other.txt`
    const outsidePath = `${base}/retarget-secret.txt`
    await Bun.write(insidePath, "inside-data")
    await Bun.write(otherInsidePath, "other-data")
    await Bun.write(outsidePath, "escape-data")
    Bun.spawnSync(["touch", "-r", insidePath, outsidePath])
    Bun.spawnSync(["ln", "-sf", "retarget-inside.txt", linkPath])
    const app = makeApp()
    const inside = await app.request("/static/retarget.txt")
    expect(inside.status).toBe(200)
    expect(await inside.text()).toBe("inside-data")

    Bun.spawnSync(["ln", "-sf", outsidePath, linkPath])
    const escaped = await app.request("/static/retarget.txt")
    expect([403, 404]).toContain(escaped.status)
    expect(await escaped.text()).not.toContain("escape-data")

    Bun.spawnSync(["ln", "-sf", "retarget-other.txt", linkPath])
    const retargeted = await app.request("/static/retarget.txt")
    expect(retargeted.status).toBe(200)
    expect(await retargeted.text()).toBe("other-data")
  })

  test("open permission failure goes through onError", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return
    const filePath = `${root}/unreadable.txt`
    await Bun.write(filePath, "secret")
    Bun.spawnSync(["chmod", "000", filePath])
    let errorSeen: unknown
    const app = createApp()
      .onError((error) => {
        errorSeen = error
        return new Response("handled", { status: 502 })
      })
      .use(serveStatic({ root, prefix: "/static" }))
    try {
      const res = await app.request("/static/unreadable.txt")
      expect(res.status).toBe(502)
      expect(await res.text()).toBe("handled")
      expect((errorSeen as { code?: string }).code).toBe("EACCES")
    } finally {
      Bun.spawnSync(["chmod", "644", filePath])
      Bun.spawnSync(["rm", "-f", filePath])
    }
  })

  test("regular files swapped to outside symlinks after warm cache are rejected", async () => {
    const filePath = `${root}/swap-regular.txt`
    const outsidePath = `${base}/swap-regular-secret.txt`
    await Bun.write(filePath, "inside-data")
    await Bun.write(outsidePath, "escape-data")
    Bun.spawnSync(["touch", "-r", filePath, outsidePath])
    const app = makeApp()
    const warm = await app.request("/static/swap-regular.txt")
    expect(warm.status).toBe(200)
    expect(await warm.text()).toBe("inside-data")
    expect(await (await app.request("/static/swap-regular.txt")).text()).toBe("inside-data")

    Bun.spawnSync(["rm", filePath])
    Bun.spawnSync(["ln", "-s", outsidePath, filePath])
    const escaped = await app.request("/static/swap-regular.txt")
    expect([403, 404]).toContain(escaped.status)
    expect(await escaped.text()).not.toContain("escape-data")
  })

  test("Bun.resolveSync cache cannot bypass containment on cold requests", async () => {
    const filePath = `${root}/cold-resolve-cache.txt`
    const outsidePath = `${base}/cold-resolve-secret.txt`
    await Bun.write(filePath, "inside-data")
    await Bun.write(outsidePath, "escape-data")
    Bun.spawnSync(["touch", "-r", filePath, outsidePath])
    expect(Bun.resolveSync(filePath, "/")).toBe(filePath)
    Bun.spawnSync(["rm", filePath])
    Bun.spawnSync(["ln", "-s", outsidePath, filePath])
    const escaped = await makeApp().request("/static/cold-resolve-cache.txt")
    expect([403, 404]).toContain(escaped.status)
    expect(await escaped.text()).not.toContain("escape-data")
  })

  test("ancestor directory swaps after warm cache cannot escape root", async () => {
    const dirPath = `${root}/swap-ancestor`
    const outsideDir = `${base}/swap-ancestor-outside`
    Bun.spawnSync(["mkdir", "-p", dirPath, outsideDir])
    await Bun.write(`${dirPath}/file.txt`, "inside-data")
    await Bun.write(`${outsideDir}/file.txt`, "escape-data")
    Bun.spawnSync(["touch", "-r", `${dirPath}/file.txt`, `${outsideDir}/file.txt`])
    const app = makeApp()
    expect(await (await app.request("/static/swap-ancestor/file.txt")).text()).toBe(
      "inside-data",
    )

    Bun.spawnSync(["mv", dirPath, `${outsideDir}/moved`])
    Bun.spawnSync(["ln", "-s", `${outsideDir}/moved`, dirPath])
    const moved = await app.request("/static/swap-ancestor/file.txt")
    expect([403, 404]).toContain(moved.status)
    expect(await moved.text()).not.toContain("escape-data")

    const replacedDir = `${root}/swap-replaced`
    const replacedOutside = `${base}/swap-replaced-outside`
    Bun.spawnSync(["mkdir", "-p", replacedDir, replacedOutside])
    await Bun.write(`${replacedDir}/file.txt`, "inside-data")
    await Bun.write(`${replacedOutside}/file.txt`, "escape-data")
    Bun.spawnSync(["touch", "-r", `${replacedDir}/file.txt`, `${replacedOutside}/file.txt`])
    expect(await (await app.request("/static/swap-replaced/file.txt")).text()).toBe(
      "inside-data",
    )
    Bun.spawnSync(["rm", "-rf", replacedDir])
    Bun.spawnSync(["ln", "-s", replacedOutside, replacedDir])
    const replaced = await app.request("/static/swap-replaced/file.txt")
    expect([403, 404]).toContain(replaced.status)
    expect(await replaced.text()).not.toContain("escape-data")
  })

  test("warm static requests avoid spawning realpath", async () => {
    const app = makeApp()
    const first = await app.request("/static/hello.txt")
    expect(await first.text()).toBe("hello world")
    const original = Bun.spawnSync
    let spawns = 0
    ;(Bun as any).spawnSync = (...args: any[]) => {
      if (Array.isArray(args[0]) && args[0][0] === "realpath") spawns++
      return (original as any)(...args)
    }
    try {
      for (let i = 0; i < 3; i++) {
        const res = await app.request("/static/hello.txt")
        expect(res.status).toBe(200)
        expect(await res.text()).toBe("hello world")
      }
    } finally {
      ;(Bun as any).spawnSync = original
    }
    expect(spawns).toBe(0)
  })

  test("validates options", () => {
    expect(() => serveStatic(null as any)).toThrow(TypeError)
    expect(() => serveStatic({ root: "" })).toThrow(TypeError)
    expect(() => serveStatic({ root, prefix: "static" })).toThrow(TypeError)
    expect(() => serveStatic({ root, index: false as any })).not.toThrow()
    expect(() => serveStatic({ root, index: "" as any })).toThrow(TypeError)
    expect(() => serveStatic({ root, index: "../x" })).toThrow(TypeError)
    expect(() => serveStatic({ root, maxAge: -1 })).toThrow(TypeError)
    expect(() => serveStatic({ root, cacheControl: 1 as any })).toThrow(TypeError)
    expect(() => serveStatic({ root, immutable: "yes" as any })).toThrow(TypeError)
    expect(() => serveStatic({ root, etag: "yes" as any })).toThrow(TypeError)
    expect(() => serveStatic({ root, headers: null as any })).toThrow(TypeError)
    expect(() => serveStatic({ root, dotfiles: "bad" as any })).toThrow(TypeError)
    expect(() => serveStatic({ root, fallthrough: "yes" as any })).toThrow(TypeError)
    expect(() => serveStatic({ root, notFound: "x" as any })).toThrow(TypeError)
  })
})
