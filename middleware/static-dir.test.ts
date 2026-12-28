import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createApp, type Middleware } from "../index.ts"
import { staticDir } from "./static-dir.ts"
import { serveStaticDirRoute } from "../middleware/static-dir.ts"
import { STATIC_DIR_HANDLER } from "../middleware/symbols.ts"
import { tempPath, withServer } from "../test/helpers.ts"

const base = tempPath("mushiki-static-dir")
const root = `${base}/public`
const secretPath = `${base}/secret.txt`

beforeAll(async () => {
  Bun.spawnSync(["mkdir", "-p", `${root}/sub`, `${root}/dir`, `${root}/empty-dir`])
  await Bun.write(`${root}/hello.txt`, "hello world")
  await Bun.write(`${root}/sub/nested.txt`, "nested")
  await Bun.write(`${root}/dir/index.html`, "<h1>dir index</h1>")
  await Bun.write(`${root}/index.html`, "<h1>home</h1>")
  await Bun.write(`${root}/empty.txt`, "")
  await Bun.write(`${root}/bin.dat`, new Uint8Array([0, 1, 2, 255]))
  await Bun.write(`${root}/hello world.txt`, "space")
  await Bun.write(`${root}/café.txt`, "utf8")
  await Bun.write(`${root}/hash#name.txt`, "hash")
  await Bun.write(`${root}/q?name.txt`, "query")
  await Bun.write(`${root}/.env`, "DOTENV")
  await Bun.write(secretPath, "TOP SECRET")
  Bun.spawnSync(["ln", "-s", secretPath, `${root}/escape.txt`])
  Bun.spawnSync(["ln", "-s", "..", `${root}/escape-dir`])
  Bun.spawnSync(["ln", "-s", "hello.txt", `${root}/inside.txt`])
  Bun.spawnSync(["ln", "-s", "sub", `${root}/inside-dir`])
})

afterAll(() => {
  Bun.spawnSync(["rm", "-rf", base])
})

const withHeader: Middleware = async (_ctx, next) => {
  const res = await next()
  const headers = new Headers(res.headers)
  headers.set("x-middleware", "ran")
  return new Response(res.body, { status: res.status, headers })
}

describe("staticDir helper", () => {
  test("returns Bun directory route values and validates options", () => {
    expect(staticDir(root)).toEqual({ dir: root })
    expect(staticDir(root, { statCache: false })).toEqual({ dir: root, statCache: false })
    expect(staticDir(root, { statCache: true })).toEqual({ dir: root, statCache: true })
    expect(() => staticDir("")).toThrow(TypeError)
    expect(() => staticDir(1 as any)).toThrow(TypeError)
    expect(() => staticDir(root, null as any)).toThrow(TypeError)
    expect(() => staticDir(root, { statCache: "yes" as any })).toThrow(TypeError)
  })

  test("zero-middleware route value passes through toBun() untouched", () => {
    const value = staticDir(root)
    const app = createApp().get("/assets/*", value)
    const config = app.toBun()
    expect(config.routes["/assets/*"].GET).toBe(value)
    expect(config.routes["/assets/*"].HEAD).toBe(value)
    expect(typeof config.routes["/assets/*"].OPTIONS).toBe("function")
  })

  test("brands route values with the JS fallback handler without changing shape", () => {
    const value = staticDir(root)
    expect(Object.keys(value)).toEqual(["dir"])
    expect(JSON.stringify(value)).toBe(JSON.stringify({ dir: root }))
    expect((value as unknown as Record<symbol, unknown>)[STATIC_DIR_HANDLER]).toBe(
      serveStaticDirRoute,
    )
  })

  test("raw { dir } route values use the loaded static-dir fallback", async () => {
    const raw = { dir: root }
    const native = createApp().get("/native/*", raw)
    expect(native.toBun().routes["/native/*"].GET).toBe(raw)
    expect(await (await native.request("/native/hello.txt")).text()).toBe("hello world")

    const wrapped = createApp()
      .use(withHeader)
      .get("/wrapped/*", raw)
    const res = await wrapped.request("/wrapped/hello.txt")
    expect(res.status).toBe(200)
    expect(res.headers.get("x-middleware")).toBe("ran")
    expect(await res.text()).toBe("hello world")
  })

  test("rejects non-wildcard route paths at registration", () => {
    expect(() => createApp().get("/assets", staticDir(root))).toThrow('must end with "/*"')
  })

  test("existing static route values still validate", () => {
    expect(() => createApp().get("/x", null as any)).toThrow(TypeError)
    expect(() => createApp().get("/x", 1 as any)).toThrow(TypeError)
  })
})

describe("staticDir native Bun.serve behavior", () => {
  test("serves files, headers, HEAD, conditional GET, and ranges", async () => {
    const app = createApp()
      .get("/assets/*", staticDir(root))
      .notFound(() => new Response("fallback", { status: 404 }))
    await withServer(app, async (server) => {
      const res = await server.fetch("/assets/hello.txt")
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("hello world")
      expect(res.headers.get("content-type")).toContain("text/plain")
      expect(res.headers.get("content-length")).toBe("11")
      expect(res.headers.get("accept-ranges")).toBe("bytes")
      expect(res.headers.get("last-modified")).toBeTruthy()
      expect(res.headers.get("cache-control")).toBeNull()
      const etag = res.headers.get("etag")
      expect(etag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/)
      const lastModified = res.headers.get("last-modified")!

      const head = await server.fetch("/assets/hello.txt", { method: "HEAD" })
      expect(head.status).toBe(200)
      expect(head.headers.get("content-length")).toBe("11")
      expect(head.headers.get("etag")).toBe(etag)
      expect(await head.text()).toBe("")

      for (const header of [etag!, etag!.replace(/^W\//, ""), "*"]) {
        const cached = await server.fetch("/assets/hello.txt", {
          headers: { "if-none-match": header },
        })
        expect(cached.status).toBe(304)
        expect(cached.headers.get("etag")).toBe(etag)
        expect(await cached.text()).toBe("")
      }
      const stale = await server.fetch("/assets/hello.txt", {
        headers: { "if-none-match": '"stale"' },
      })
      expect(stale.status).toBe(200)

      const ims = await server.fetch("/assets/hello.txt", {
        headers: { "if-modified-since": lastModified },
      })
      expect(ims.status).toBe(304)
      const staleIms = await server.fetch("/assets/hello.txt", {
        headers: { "if-modified-since": "Thu, 01 Jan 1970 00:00:00 GMT" },
      })
      expect(staleIms.status).toBe(200)

      const range = await server.fetch("/assets/hello.txt", {
        headers: { range: "bytes=0-4" },
      })
      expect(range.status).toBe(206)
      expect(range.headers.get("content-range")).toBe("bytes 0-4/11")
      expect(range.headers.get("content-length")).toBe("5")
      expect(await range.text()).toBe("hello")

      const suffix = await server.fetch("/assets/hello.txt", {
        headers: { range: "bytes=-5" },
      })
      expect(suffix.status).toBe(206)
      expect(await suffix.text()).toBe("world")

      const headRange = await server.fetch("/assets/hello.txt", {
        method: "HEAD",
        headers: { range: "bytes=0-1" },
      })
      expect(headRange.status).toBe(206)
      expect(headRange.headers.get("content-length")).toBe("2")
      expect(await headRange.text()).toBe("")

      const unsatisfiable = await server.fetch("/assets/hello.txt", {
        headers: { range: "bytes=100-200" },
      })
      expect(unsatisfiable.status).toBe(416)
      expect(unsatisfiable.headers.get("content-range")).toBe("bytes */11")
      expect(await unsatisfiable.text()).toBe("")

      const empty = await server.fetch("/assets/empty.txt")
      expect(empty.status).toBe(200)
      expect(empty.headers.get("content-length")).toBe("0")
      expect(await empty.text()).toBe("")

      const bin = await server.fetch("/assets/bin.dat")
      expect(Array.from(new Uint8Array(await bin.arrayBuffer()))).toEqual([0, 1, 2, 255])

      const space = await server.fetch("/assets/hello%20world.txt")
      expect(await space.text()).toBe("space")
      const unicode = await server.fetch("/assets/caf%C3%A9.txt")
      expect(await unicode.text()).toBe("utf8")
      const hash = await server.fetch("/assets/hash%23name.txt")
      expect(await hash.text()).toBe("hash")
      const query = await server.fetch("/assets/q%3Fname.txt")
      expect(await query.text()).toBe("query")
      const withQuery = await server.fetch("/assets/hello.txt?x=1")
      expect(withQuery.status).toBe(200)
      expect(await withQuery.text()).toBe("hello world")
    })
  })

  test("index.html, trailing-slash redirect, 404, dotfiles, and fallback", async () => {
    const app = createApp()
      .get("/assets/*", staticDir(root))
      .notFound(() => new Response("fallback", { status: 404 }))
    await withServer(app, async (server) => {
      const home = await server.fetch("/assets/")
      expect(home.status).toBe(200)
      expect(await home.text()).toBe("<h1>home</h1>")

      const dirIndex = await server.fetch("/assets/dir/")
      expect(dirIndex.status).toBe(200)
      expect(await dirIndex.text()).toBe("<h1>dir index</h1>")

      const redirect = await server.fetch("/assets/dir?x=1&y=2", { redirect: "manual" })
      expect(redirect.status).toBe(301)
      expect(redirect.headers.get("location")).toBe("/assets/dir/?x=1&y=2")

      const missing = await server.fetch("/assets/missing.txt")
      expect(missing.status).toBe(404)
      expect(await missing.text()).toBe("")

      const emptyDir = await server.fetch("/assets/empty-dir/")
      expect(emptyDir.status).toBe(404)

      const dotfile = await server.fetch("/assets/.env")
      expect(dotfile.status).toBe(200)
      expect(await dotfile.text()).toBe("DOTENV")

      const noWildcard = await server.fetch("/assets")
      expect(noWildcard.status).toBe(404)
      expect(await noWildcard.text()).toBe("fallback")
    })
  })

  test("rejects traversal, non-canonical paths, and symlink escapes", async () => {
    const app = createApp()
      .get("/assets/*", staticDir(root))
      .notFound(() => new Response("fallback", { status: 404 }))
    await withServer(app, async (server) => {
      for (const path of [
        "/assets/..%2fsecret.txt",
        "/assets/sub%2fnested.txt",
        "/assets/hello%2etxt",
        "/assets/%61hello.txt",
        "/assets/bad%zz.txt",
        "/assets/truncated%2",
        "/assets//hello.txt",
        "/assets/escape.txt",
        "/assets/escape-dir/secret.txt",
      ]) {
        const res = await server.fetch(path)
        expect(res.status).toBe(404)
        expect(await res.text()).not.toContain("TOP SECRET")
      }
      const escapeDir = await server.fetch("/assets/escape-dir", { redirect: "manual" })
      expect(escapeDir.status).toBe(301)
      // Bun clamps `..` symlinks to the route root, so this serves the root
      // index rather than anything outside `dir`.
      const clamped = await server.fetch("/assets/escape-dir/")
      expect(clamped.status).toBe(200)
      expect(await clamped.text()).toBe("<h1>home</h1>")

      const inside = await server.fetch("/assets/inside.txt")
      expect(inside.status).toBe(200)
      expect(await inside.text()).toBe("hello world")
      const insideDir = await server.fetch("/assets/inside-dir/nested.txt")
      expect(insideDir.status).toBe(200)
      expect(await insideDir.text()).toBe("nested")
    })
  })

  test("statCache: false and trailing-slash dir work", async () => {
    const app = createApp()
      .get("/assets/*", staticDir(`${root}/`, { statCache: false }))
      .get("/root/*", staticDir("/", { statCache: false }))
    const config = app.toBun()
    expect(config.routes["/assets/*"].GET).toEqual({ dir: `${root}/`, statCache: false })
    await withServer(app, async (server) => {
      const res = await server.fetch("/assets/hello.txt")
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("hello world")
    })
  })

  test("middleware-wrapped staticDir runs the chain and serves via JS fallback", async () => {
    const app = createApp()
      .use(withHeader)
      .get("/assets/*", staticDir(root))
      .notFound(() => new Response("fallback", { status: 404 }))
    const config = app.toBun()
    expect(typeof config.routes["/assets/*"].GET).toBe("function")
    await withServer(app, async (server) => {
      const res = await server.fetch("/assets/hello.txt")
      expect(res.status).toBe(200)
      expect(res.headers.get("x-middleware")).toBe("ran")
      expect(await res.text()).toBe("hello world")

      const cached = await server.fetch("/assets/hello.txt", {
        headers: { "if-none-match": res.headers.get("etag")! },
      })
      expect(cached.status).toBe(304)
      expect(cached.headers.get("x-middleware")).toBe("ran")

      const range = await server.fetch("/assets/hello.txt", {
        headers: { range: "bytes=0-4" },
      })
      expect(range.status).toBe(206)
      expect(await range.text()).toBe("hello")

      const index = await server.fetch("/assets/")
      expect(index.status).toBe(200)
      expect(await index.text()).toBe("<h1>home</h1>")

      const redirect = await server.fetch("/assets/dir", { redirect: "manual" })
      expect(redirect.status).toBe(301)
      expect(redirect.headers.get("location")).toBe("/assets/dir/")

      const missing = await server.fetch("/assets/missing.txt")
      expect(missing.status).toBe(404)
      expect(missing.headers.get("x-middleware")).toBe("ran")
    })
  })

  test("route-level middleware short-circuits and can reject before serving", async () => {
    const app = createApp().get(
      "/assets/*",
      async (_ctx, next) => {
        const res = await next()
        const headers = new Headers(res.headers)
        headers.set("x-route-mw", "ran")
        return new Response(res.body, { status: res.status, headers })
      },
      staticDir(root),
    )
    await withServer(app, async (server) => {
      const res = await server.fetch("/assets/hello.txt")
      expect(res.status).toBe(200)
      expect(res.headers.get("x-route-mw")).toBe("ran")
      expect(await res.text()).toBe("hello world")
    })

    const guarded = createApp()
      .use(() => new Response("denied", { status: 401 }))
      .get("/assets/*", staticDir(root))
    await withServer(guarded, async (server) => {
      const res = await server.fetch("/assets/hello.txt")
      expect(res.status).toBe(401)
      expect(await res.text()).toBe("denied")
    })
  })
})

describe("staticDir app.request() fallback", () => {
  test("matches native file, conditional, range, index, redirect, and 404 behavior", async () => {
    const app = createApp()
      .get("/assets/*", staticDir(root))
      .notFound(() => new Response("fallback", { status: 404 }))

    const res = await app.request("/assets/hello.txt")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("hello world")
    expect(res.headers.get("content-type")).toContain("text/plain")
    expect(res.headers.get("content-length")).toBe("11")
    expect(res.headers.get("accept-ranges")).toBe("bytes")
    expect(res.headers.get("cache-control")).toBeNull()
    const etag = res.headers.get("etag")!
    expect(etag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/)
    const lastModified = res.headers.get("last-modified")!

    const head = await app.request("/assets/hello.txt", { method: "HEAD" })
    expect(head.status).toBe(200)
    expect(head.headers.get("content-length")).toBe("11")
    expect(await head.text()).toBe("")

    const cached = await app.request("/assets/hello.txt", {
      headers: { "if-none-match": etag },
    })
    expect(cached.status).toBe(304)
    expect(cached.headers.get("etag")).toBe(etag)
    expect(await cached.text()).toBe("")

    const weak = await app.request("/assets/hello.txt", {
      headers: { "if-none-match": `${etag}, "other"` },
    })
    expect(weak.status).toBe(304)

    const star = await app.request("/assets/hello.txt", {
      headers: { "if-none-match": "*" },
    })
    expect(star.status).toBe(304)

    const stale = await app.request("/assets/hello.txt", {
      headers: { "if-none-match": '"stale"' },
    })
    expect(stale.status).toBe(200)

    const ims = await app.request("/assets/hello.txt", {
      headers: { "if-modified-since": lastModified },
    })
    expect(ims.status).toBe(304)

    const staleIms = await app.request("/assets/hello.txt", {
      headers: { "if-modified-since": "Thu, 01 Jan 1970 00:00:00 GMT" },
    })
    expect(staleIms.status).toBe(200)

    const badIms = await app.request("/assets/hello.txt", {
      headers: { "if-modified-since": "not a date" },
    })
    expect(badIms.status).toBe(200)

    const precedence = await app.request("/assets/hello.txt", {
      headers: { "if-none-match": '"stale"', "if-modified-since": lastModified },
    })
    expect(precedence.status).toBe(200)

    const range = await app.request("/assets/hello.txt", {
      headers: { range: "bytes=0-4" },
    })
    expect(range.status).toBe(206)
    expect(range.headers.get("content-range")).toBe("bytes 0-4/11")
    expect(range.headers.get("content-length")).toBe("5")
    expect(await range.text()).toBe("hello")

    const suffix = await app.request("/assets/hello.txt", {
      headers: { range: "bytes=-5" },
    })
    expect(suffix.status).toBe(206)
    expect(await suffix.text()).toBe("world")

    const openEnded = await app.request("/assets/hello.txt", {
      headers: { range: "bytes=6-" },
    })
    expect(openEnded.status).toBe(206)
    expect(await openEnded.text()).toBe("world")

    const clamped = await app.request("/assets/hello.txt", {
      headers: { range: "bytes=0-1000" },
    })
    expect(clamped.status).toBe(206)
    expect(clamped.headers.get("content-range")).toBe("bytes 0-10/11")

    const unsatisfiable = await app.request("/assets/hello.txt", {
      headers: { range: "bytes=100-200" },
    })
    expect(unsatisfiable.status).toBe(416)
    expect(unsatisfiable.headers.get("content-range")).toBe("bytes */11")
    expect(unsatisfiable.headers.get("content-length")).toBe("0")
    expect(await unsatisfiable.text()).toBe("")

    for (const header of ["bytes=abc", "bytes=5-2", "bytes=0-1,3-4", "items=0-1"]) {
      const res = await app.request("/assets/hello.txt", { headers: { range: header } })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("hello world")
    }

    const emptyRange = await app.request("/assets/empty.txt", {
      headers: { range: "bytes=0-0" },
    })
    expect(emptyRange.status).toBe(416)
    expect(emptyRange.headers.get("content-range")).toBe("bytes */0")

    const headRange = await app.request("/assets/hello.txt", {
      method: "HEAD",
      headers: { range: "bytes=0-1" },
    })
    expect(headRange.status).toBe(206)
    expect(headRange.headers.get("content-length")).toBe("2")
    expect(await headRange.text()).toBe("")

    const home = await app.request("/assets/")
    expect(home.status).toBe(200)
    expect(await home.text()).toBe("<h1>home</h1>")

    const dirIndex = await app.request("/assets/dir/")
    expect(dirIndex.status).toBe(200)
    expect(await dirIndex.text()).toBe("<h1>dir index</h1>")

    const redirect = await app.request("/assets/dir?x=1")
    expect(redirect.status).toBe(301)
    expect(redirect.headers.get("location")).toBe("/assets/dir/?x=1")

    const missing = await app.request("/assets/missing.txt")
    expect(missing.status).toBe(404)
    expect(await missing.text()).toBe("")

    const dotfile = await app.request("/assets/.env")
    expect(dotfile.status).toBe(200)
    expect(await dotfile.text()).toBe("DOTENV")

    const noWildcard = await app.request("/assets")
    expect(noWildcard.status).toBe(404)
    expect(await noWildcard.text()).toBe("fallback")
  })

  test("fallback rejects traversal, non-canonical paths, symlink escapes, and files with trailing slash", async () => {
    const app = createApp()
      .get("/assets/*", staticDir(root))
      .notFound(() => new Response("fallback", { status: 404 }))
    for (const path of [
      "/assets/..%2fsecret.txt",
      "/assets/sub%2fnested.txt",
      "/assets/hello%2etxt",
      "/assets/%61hello.txt",
      "/assets/bad%zz.txt",
      "/assets/truncated%2",
      "/assets//hello.txt",
      "/assets/escape.txt",
      "/assets/escape-dir/secret.txt",
      "/assets/escape-dir/",
      "/assets/hello.txt/",
      "/assets/empty-dir/",
      "/assets/sub/",
    ]) {
      const res = await app.request(path)
      expect(res.status).toBe(404)
      expect(await res.text()).not.toContain("TOP SECRET")
    }
    const inside = await app.request("/assets/inside.txt")
    expect(inside.status).toBe(200)
    expect(await inside.text()).toBe("hello world")
    const insideDir = await app.request("/assets/inside-dir/nested.txt")
    expect(insideDir.status).toBe(200)
    expect(await insideDir.text()).toBe("nested")
    const escapeDir = await app.request("/assets/escape-dir")
    expect(escapeDir.status).toBe(301)
  })

  test("fallback handles space/unicode/encoded punctuation, empty files, and statCache: false", async () => {
    const app = createApp()
      .get("/assets/*", staticDir(`${root}/`, { statCache: false }))
      .get("/*", staticDir(root))
    expect(await (await app.request("/assets/hello%20world.txt")).text()).toBe("space")
    expect(await (await app.request("/assets/caf%C3%A9.txt")).text()).toBe("utf8")
    expect(await (await app.request("/assets/hash%23name.txt")).text()).toBe("hash")
    expect(await (await app.request("/assets/q%3Fname.txt")).text()).toBe("query")

    const empty = await app.request("/assets/empty.txt")
    expect(empty.status).toBe(200)
    expect(empty.headers.get("content-length")).toBe("0")
    expect(await empty.text()).toBe("")

    const bin = await app.request("/assets/bin.dat")
    expect(Array.from(new Uint8Array(await bin.arrayBuffer()))).toEqual([0, 1, 2, 255])

    const rootWildcard = await app.request("/hello.txt")
    expect(rootWildcard.status).toBe(200)
    expect(await rootWildcard.text()).toBe("hello world")
  })

  test("fallback warm responses reuse headers and detect file changes, deletion, and directories", async () => {
    const app = createApp().get("/warm/*", staticDir(root))

    const first = await app.request("/warm/hello.txt")
    expect(first.status).toBe(200)
    const etag = first.headers.get("etag")!
    const cached = await app.request("/warm/hello.txt", {
      headers: { "if-none-match": etag },
    })
    expect(cached.status).toBe(304)
    expect(cached.headers.get("content-type")).toContain("text/plain")
    expect(cached.headers.get("content-length")).toBeNull()
    expect(cached.headers.get("accept-ranges")).toBeNull()

    const range = await app.request("/warm/hello.txt", {
      headers: { range: "bytes=0-4" },
    })
    expect(range.status).toBe(206)
    expect(range.headers.get("content-length")).toBe("5")
    const after = await app.request("/warm/hello.txt")
    expect(after.status).toBe(200)
    expect(after.headers.get("content-length")).toBe("11")
    expect(after.headers.get("accept-ranges")).toBe("bytes")
    expect(after.headers.get("content-type")).toContain("text/plain")
    expect(after.headers.get("etag")).toBe(etag)
    expect(await after.text()).toBe("hello world")

    const mutablePath = `${root}/warm-mutable.txt`
    await Bun.write(mutablePath, "first")
    const before = await app.request("/warm/warm-mutable.txt")
    expect(await before.text()).toBe("first")
    const beforeEtag = before.headers.get("etag")!
    const nextBody = "second-longer-content"
    await Bun.write(mutablePath, nextBody)
    const changed = await app.request("/warm/warm-mutable.txt")
    expect(changed.status).toBe(200)
    expect(await changed.text()).toBe(nextBody)
    expect(changed.headers.get("etag")).not.toBe(beforeEtag)

    const deletePath = `${root}/warm-delete.txt`
    await Bun.write(deletePath, "gone")
    expect((await app.request("/warm/warm-delete.txt")).status).toBe(200)
    Bun.spawnSync(["rm", deletePath])
    expect((await app.request("/warm/warm-delete.txt")).status).toBe(404)

    const dirPath = `${root}/warm-dir-case.txt`
    await Bun.write(dirPath, "file")
    expect((await app.request("/warm/warm-dir-case.txt")).status).toBe(200)
    Bun.spawnSync(["rm", dirPath])
    Bun.spawnSync(["mkdir", dirPath])
    const redirect = await app.request("/warm/warm-dir-case.txt", { redirect: "manual" })
    expect(redirect.status).toBe(301)
    expect(redirect.headers.get("location")).toBe("/warm/warm-dir-case.txt/")
    expect((await app.request("/warm/warm-dir-case.txt/")).status).toBe(404)
    Bun.spawnSync(["rmdir", dirPath])
  })

  test("fallback warm cache detects symlink retargets", async () => {
    const linkPath = `${root}/warm-link.txt`
    const insidePath = `${root}/warm-inside.txt`
    const otherInsidePath = `${root}/warm-other.txt`
    const outsidePath = `${base}/warm-secret.txt`
    await Bun.write(insidePath, "inside-data")
    await Bun.write(otherInsidePath, "other-data")
    await Bun.write(outsidePath, "escape-data")
    Bun.spawnSync(["touch", "-r", insidePath, outsidePath])
    Bun.spawnSync(["ln", "-sf", "warm-inside.txt", linkPath])

    const app = createApp().get("/warm/*", staticDir(root))
    const inside = await app.request("/warm/warm-link.txt")
    expect(inside.status).toBe(200)
    expect(await inside.text()).toBe("inside-data")

    Bun.spawnSync(["ln", "-sf", outsidePath, linkPath])
    const escaped = await app.request("/warm/warm-link.txt")
    expect(escaped.status).toBe(404)
    expect(await escaped.text()).not.toContain("escape-data")

    Bun.spawnSync(["ln", "-sf", "warm-other.txt", linkPath])
    const retargeted = await app.request("/warm/warm-link.txt")
    expect(retargeted.status).toBe(200)
    expect(await retargeted.text()).toBe("other-data")
  })

  test("fallback rejects percent-encoded literal path bytes but serves them literally", async () => {
    const literal =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~!$&'()*+,;=:@"
    await Bun.write(`${root}/${literal}`, "literal")
    const app = createApp().get("/assets/*", staticDir(root))
    const direct = await app.request(`/assets/${literal}`)
    expect(direct.status).toBe(200)
    expect(await direct.text()).toBe("literal")
    for (let code = 0x21; code <= 0x7e; code++) {
      const char = String.fromCharCode(code)
      if (!literal.includes(char)) continue
      const hex = code.toString(16).padStart(2, "0")
      const encoded = await app.request(`/assets/%${hex}hello.txt`)
      expect(encoded.status).toBe(404)
    }
  })

  test("fallback returns 404 for missing paths without throwing", async () => {
    const app = createApp().get("/assets/*", staticDir(root))
    for (const path of [
      "/assets/missing-sentinel.txt",
      "/assets/missing-dir/file.txt",
      "/assets/missing-dir/",
    ]) {
      const res = await app.request(path)
      expect(res.status).toBe(404)
      expect(await res.text()).toBe("")
    }
  })

  test("fallback handles missing roots and defensive non-matching requests", async () => {
    const missingRoot = createApp().get("/gone/*", staticDir(`${base}/does-not-exist`))
    expect((await missingRoot.request("/gone/file.txt")).status).toBe(404)

    const route = staticDir(root)
    expect((await serveStaticDirRoute(route, new Request("http://x/other/a.txt"), "/assets/*")).status).toBe(404)
    expect((await serveStaticDirRoute(route, new Request("http://x/assets/a.txt"), "/:id/*")).status).toBe(404)
    expect((await serveStaticDirRoute(route, new Request("http://x/assets/hello.txt"), "/assets")).status).toBe(404)
  })

  test("fallback rejects regular files swapped to outside symlinks after warm cache", async () => {
    const insidePath = `${root}/dir-swap-file.txt`
    const outsidePath = `${base}/dir-swap-file-secret.txt`
    await Bun.write(insidePath, "inside-data")
    await Bun.write(outsidePath, "escape-data")
    Bun.spawnSync(["touch", "-r", insidePath, outsidePath])
    const app = createApp().get("/swap/*", staticDir(root))
    expect(await (await app.request("/swap/dir-swap-file.txt")).text()).toBe("inside-data")
    expect(await (await app.request("/swap/dir-swap-file.txt")).text()).toBe("inside-data")

    Bun.spawnSync(["rm", insidePath])
    Bun.spawnSync(["ln", "-s", outsidePath, insidePath])
    const escaped = await app.request("/swap/dir-swap-file.txt")
    expect(escaped.status).toBe(404)
    expect(await escaped.text()).not.toContain("escape-data")
  })

  test("fallback Bun.resolveSync cache cannot bypass containment on cold requests", async () => {
    const insidePath = `${root}/dir-cold-cache.txt`
    const outsidePath = `${base}/dir-cold-secret.txt`
    await Bun.write(insidePath, "inside-data")
    await Bun.write(outsidePath, "escape-data")
    Bun.spawnSync(["touch", "-r", insidePath, outsidePath])
    expect(Bun.resolveSync(insidePath, "/")).toBe(insidePath)
    Bun.spawnSync(["rm", insidePath])
    Bun.spawnSync(["ln", "-s", outsidePath, insidePath])
    const app = createApp().get("/cold/*", staticDir(root))
    const escaped = await app.request("/cold/dir-cold-cache.txt")
    expect(escaped.status).toBe(404)
    expect(await escaped.text()).not.toContain("escape-data")
  })

  test("fallback rejects directory index and root swaps after warm cache", async () => {
    const dirPath = `${root}/swap-index-dir`
    const outsideDir = `${base}/swap-index-outside`
    Bun.spawnSync(["mkdir", "-p", dirPath, outsideDir])
    await Bun.write(`${dirPath}/index.html`, "inside-index")
    await Bun.write(`${outsideDir}/index.html`, "escape-index")
    Bun.spawnSync(["touch", "-r", `${dirPath}/index.html`, `${outsideDir}/index.html`])
    const app = createApp().get("/index/*", staticDir(root))
    expect(await (await app.request("/index/swap-index-dir/")).text()).toBe("inside-index")
    expect(await (await app.request("/index/swap-index-dir/")).text()).toBe("inside-index")

    Bun.spawnSync(["mv", dirPath, `${outsideDir}/moved`])
    Bun.spawnSync(["ln", "-s", `${outsideDir}/moved`, dirPath])
    const moved = await app.request("/index/swap-index-dir/")
    expect(moved.status).toBe(404)
    expect(await moved.text()).not.toContain("escape-index")

    const swapRoot = `${base}/swap-root`
    const swapOutside = `${base}/swap-root-outside`
    Bun.spawnSync(["mkdir", "-p", swapRoot, swapOutside])
    await Bun.write(`${swapRoot}/hello.txt`, "inside-data")
    await Bun.write(`${swapOutside}/hello.txt`, "escape-data")
    Bun.spawnSync(["touch", "-r", `${swapRoot}/hello.txt`, `${swapOutside}/hello.txt`])
    const rootApp = createApp().get("/root/*", staticDir(swapRoot))
    expect(await (await rootApp.request("/root/hello.txt")).text()).toBe("inside-data")
    Bun.spawnSync(["mv", swapRoot, `${swapOutside}/moved`])
    Bun.spawnSync(["ln", "-s", `${swapOutside}/moved`, swapRoot])
    const escaped = await rootApp.request("/root/hello.txt")
    expect(escaped.status).toBe(404)
    expect(await escaped.text()).not.toContain("escape-data")
  })

  test("fallback warm files and directory indexes avoid spawning realpath", async () => {
    const app = createApp().get("/perf/*", staticDir(root))
    expect(await (await app.request("/perf/hello.txt")).text()).toBe("hello world")
    expect(await (await app.request("/perf/")).text()).toBe("<h1>home</h1>")
    expect(await (await app.request("/perf/dir/")).text()).toBe("<h1>dir index</h1>")
    const original = Bun.spawnSync
    let spawns = 0
    ;(Bun as any).spawnSync = (...args: any[]) => {
      if (Array.isArray(args[0]) && args[0][0] === "realpath") spawns++
      return (original as any)(...args)
    }
    try {
      for (let i = 0; i < 3; i++) {
        const fileRes = await app.request("/perf/hello.txt")
        expect(fileRes.status).toBe(200)
        expect(await fileRes.text()).toBe("hello world")
        const rootIndex = await app.request("/perf/")
        expect(rootIndex.status).toBe(200)
        expect(await rootIndex.text()).toBe("<h1>home</h1>")
        const dirIndex = await app.request("/perf/dir/")
        expect(dirIndex.status).toBe(200)
        expect(await dirIndex.text()).toBe("<h1>dir index</h1>")
      }
    } finally {
      ;(Bun as any).spawnSync = original
    }
    expect(spawns).toBe(0)
  })

  test("fallback middleware-wrapped route runs middleware and serves content", async () => {
    const app = createApp()
      .use(withHeader)
      .get("/assets/*", staticDir(root))
    const res = await app.request("/assets/hello.txt")
    expect(res.status).toBe(200)
    expect(res.headers.get("x-middleware")).toBe("ran")
    expect(await res.text()).toBe("hello world")

    const missing = await app.request("/assets/missing.txt")
    expect(missing.status).toBe(404)
    expect(missing.headers.get("x-middleware")).toBe("ran")
  })
})
