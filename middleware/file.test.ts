import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createApp, type FileOptions } from "../index.ts"
import { file } from "./file.ts"
import { tempPath } from "../test/helpers.ts"

const base = tempPath("mushiki-file")
const root = `${base}/public`
const secretPath = `${base}/secret.txt`

beforeAll(async () => {
  Bun.spawnSync(["mkdir", "-p", `${root}/sub`, `${root}/dir`])
  await Bun.write(`${root}/hello.txt`, "hello world")
  await Bun.write(`${root}/sub/nested.txt`, "nested")
  await Bun.write(`${root}/empty.txt`, "")
  await Bun.write(`${root}/bin.dat`, new Uint8Array([0, 1, 2, 255]))
  await Bun.write(`${root}/big.txt`, "x".repeat(200_000))
  await Bun.write(`${root}/weird#name?.txt`, "weird")
  await Bun.write(secretPath, "TOP SECRET")
  Bun.spawnSync(["ln", "-s", secretPath, `${root}/escape.txt`])
  Bun.spawnSync(["ln", "-s", "..", `${root}/escape-dir`])
  Bun.spawnSync(["ln", "-s", "hello.txt", `${root}/inside.txt`])
})

afterAll(() => {
  Bun.spawnSync(["rm", "-rf", base])
})

function appFor(input: Parameters<typeof file>[0], options?: FileOptions) {
  return createApp().all("/f", file(input, options))
}

describe("file", () => {
  test("serves a path under root with exact bytes and headers", async () => {
    const app = appFor("hello.txt", { root })
    const res = await app.request("/f")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("hello world")
    expect(res.headers.get("content-type")).toContain("text/plain")
    expect(res.headers.get("content-length")).toBe("11")
    expect(res.headers.get("accept-ranges")).toBe("bytes")
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate")
    expect(res.headers.get("last-modified")).toBeTruthy()
    expect(res.headers.get("etag")).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/)

    const bin = await appFor("bin.dat", { root }).request("/f")
    expect(bin.status).toBe(200)
    expect(Array.from(new Uint8Array(await bin.arrayBuffer()))).toEqual([0, 1, 2, 255])
    expect(bin.headers.get("content-length")).toBe("4")

    const empty = await appFor("empty.txt", { root }).request("/f")
    expect(empty.status).toBe(200)
    expect(empty.headers.get("content-length")).toBe("0")
    expect(await empty.text()).toBe("")

    const big = await appFor("big.txt", { root }).request("/f")
    expect(big.status).toBe(200)
    const reader = big.body!.getReader()
    await reader.read()
    await reader.cancel()

    const weird = await appFor("weird#name?.txt", { root }).request("/f")
    expect(weird.status).toBe(200)
    expect(await weird.text()).toBe("weird")
  })

  test("accepts BunFile input without root and trusted string paths", async () => {
    const bunFile = Bun.file(`${root}/hello.txt`)
    const bunRes = await appFor(bunFile).request("/f")
    expect(bunRes.status).toBe(200)
    expect(await bunRes.text()).toBe("hello world")
    expect(bunRes.headers.get("content-type")).toContain("text/plain")

    const trusted = await appFor(secretPath, { trusted: true }).request("/f")
    expect(trusted.status).toBe(200)
    expect(await trusted.text()).toBe("TOP SECRET")

    const nested = await appFor("sub/nested.txt", { root }).request("/f")
    expect(nested.status).toBe(200)
    expect(await nested.text()).toBe("nested")
  })

  test("HEAD mirrors GET headers with an empty body", async () => {
    const app = appFor("hello.txt", { root })
    const get = await app.request("/f")
    const head = await app.request("/f", { method: "HEAD" })
    expect(head.status).toBe(200)
    expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"))
    expect(head.headers.get("content-length")).toBe("11")
    expect(head.headers.get("etag")).toBe(get.headers.get("etag"))
    expect(head.headers.get("last-modified")).toBe(get.headers.get("last-modified"))
    expect(head.headers.get("accept-ranges")).toBe("bytes")
    expect(head.headers.get("cache-control")).toBe(get.headers.get("cache-control"))
    expect(await head.text()).toBe("")
  })

  test("If-None-Match returns 304 and stale/weak tags follow HTTP semantics", async () => {
    const app = appFor("hello.txt", { root })
    const first = await app.request("/f")
    const etag = first.headers.get("etag")!
    const cached = await app.request("/f", { headers: { "if-none-match": etag } })
    expect(cached.status).toBe(304)
    expect(cached.headers.get("etag")).toBe(etag)
    expect(cached.headers.get("content-type")).toBeNull()
    expect(cached.headers.get("content-length")).toBeNull()
    expect(await cached.text()).toBe("")

    const weak = await app.request("/f", { headers: { "if-none-match": `W/${etag}` } })
    expect(weak.status).toBe(304)
    const star = await app.request("/f", { headers: { "if-none-match": "*" } })
    expect(star.status).toBe(304)
    const stale = await app.request("/f", { headers: { "if-none-match": '"stale"' } })
    expect(stale.status).toBe(200)
    expect(await stale.text()).toBe("hello world")

    const noEtagApp = appFor("hello.txt", { root, etag: false })
    const noEtag = await noEtagApp.request("/f", { headers: { "if-none-match": "*" } })
    expect(noEtag.status).toBe(200)
    expect(noEtag.headers.get("etag")).toBeNull()
  })

  test("Range requests return 206 slices and 416 for unsatisfiable ranges", async () => {
    const app = appFor("hello.txt", { root })
    const cases: [string, string, string][] = [
      ["bytes=0-0", "h", "bytes 0-0/11"],
      ["bytes=10-10", "d", "bytes 10-10/11"],
      ["bytes=-1", "d", "bytes 10-10/11"],
      ["bytes=6-", "world", "bytes 6-10/11"],
      ["bytes=6-999", "world", "bytes 6-10/11"],
    ]
    for (const [header, body, contentRange] of cases) {
      const res = await app.request("/f", { headers: { range: header } })
      expect(res.status).toBe(206)
      expect(res.headers.get("content-range")).toBe(contentRange)
      expect(res.headers.get("content-length")).toBe(String(body.length))
      expect(await res.text()).toBe(body)
    }

    for (const header of ["bytes=11-20", "bytes=-0", "bytes=5-2"]) {
      const res = await app.request("/f", { headers: { range: header } })
      expect(res.status).toBe(416)
      expect(res.headers.get("content-range")).toBe("bytes */11")
      expect(await res.text()).toBe("")
    }

    const invalid = await app.request("/f", { headers: { range: "bytes=abc" } })
    expect(invalid.status).toBe(200)
    expect(await invalid.text()).toBe("hello world")

    const emptyRange = await appFor("empty.txt", { root }).request("/f", {
      headers: { range: "bytes=0-0" },
    })
    expect(emptyRange.status).toBe(416)
    expect(emptyRange.headers.get("content-range")).toBe("bytes */0")

    const head = await app.request("/f", {
      method: "HEAD",
      headers: { range: "bytes=0-4" },
    })
    expect(head.status).toBe(206)
    expect(head.headers.get("content-range")).toBe("bytes 0-4/11")
    expect(head.headers.get("content-length")).toBe("5")
    expect(await head.text()).toBe("")

    const first = await app.request("/f")
    const etag = first.headers.get("etag")!
    const conditional = await app.request("/f", {
      headers: { "if-none-match": etag, range: "bytes=0-0" },
    })
    expect(conditional.status).toBe(304)
  })

  test("cache headers, custom content type, and custom headers", async () => {
    const cached = await appFor("hello.txt", {
      root,
      maxAge: 3600,
      immutable: true,
      headers: { "x-file": "yes" },
    }).request("/f")
    expect(cached.headers.get("cache-control")).toBe("public, max-age=3600, immutable")
    expect(cached.headers.get("x-file")).toBe("yes")

    const immutableNoAge = await appFor("hello.txt", {
      root,
      immutable: true,
    }).request("/f")
    expect(immutableNoAge.headers.get("cache-control")).toBe("public, max-age=0, immutable")

    const explicit = await appFor("hello.txt", {
      root,
      cacheControl: "private, max-age=5",
    }).request("/f")
    expect(explicit.headers.get("cache-control")).toBe("private, max-age=5")

    const overridden = await appFor("hello.txt", {
      root,
      contentType: "application/x-custom",
      headers: { "content-type": "text/x-override", "x-extra": "1" },
    }).request("/f")
    expect(overridden.headers.get("content-type")).toBe("text/x-override")
    expect(overridden.headers.get("x-extra")).toBe("1")

    const customType = await appFor("hello.txt", {
      root,
      contentType: "application/x-custom",
    }).request("/f")
    expect(customType.headers.get("content-type")).toBe("application/x-custom")
  })

  test("Content-Disposition supports download/inline filenames safely", async () => {
    const download = await appFor("hello.txt", { root, download: true }).request("/f")
    expect(download.headers.get("content-disposition")).toBe(
      `attachment; filename="hello.txt"; filename*=UTF-8''hello.txt`,
    )

    const inline = await appFor("hello.txt", { root, inline: true }).request("/f")
    expect(inline.headers.get("content-disposition")).toBe(
      `inline; filename="hello.txt"; filename*=UTF-8''hello.txt`,
    )

    const inlineNamed = await appFor("hello.txt", {
      root,
      inline: "view.pdf",
    }).request("/f")
    expect(inlineNamed.headers.get("content-disposition")).toBe(
      `inline; filename="view.pdf"; filename*=UTF-8''view.pdf`,
    )

    const filenameOnly = await appFor("hello.txt", {
      root,
      filename: "report.pdf",
    }).request("/f")
    expect(filenameOnly.headers.get("content-disposition")).toBe(
      `inline; filename="report.pdf"; filename*=UTF-8''report.pdf`,
    )

    const unicode = await appFor("hello.txt", {
      root,
      download: "résumé\r\nX-Evil: 1.pdf",
    }).request("/f")
    const disposition = unicode.headers.get("content-disposition")!
    expect(disposition).not.toContain("\r")
    expect(disposition).not.toContain("\n")
    expect(disposition).toContain(`filename="r_sum___X-Evil: 1.pdf"`)
    expect(disposition).toContain(
      `filename*=UTF-8''r%C3%A9sum%C3%A9__X-Evil%3A%201.pdf`,
    )

    const pathName = await appFor("hello.txt", {
      root,
      download: "../evil\\file.txt",
    }).request("/f")
    const pathDisposition = pathName.headers.get("content-disposition")!
    expect(pathDisposition).not.toContain("/")
    expect(pathDisposition).not.toContain("\\")
    expect(pathDisposition).toContain(`filename=".._evil_file.txt"`)

    const overridden = await appFor("hello.txt", {
      root,
      download: true,
      headers: { "content-disposition": "inline" },
    }).request("/f")
    expect(overridden.headers.get("content-disposition")).toBe("inline")
    const bunFileDownload = await appFor(Bun.file(`${root}/hello.txt`), {
      download: true,
    }).request("/f")
    expect(bunFileDownload.headers.get("content-disposition")).toBe(
      `attachment; filename="hello.txt"; filename*=UTF-8''hello.txt`,
    )

    const bunFileInline = await appFor(Bun.file(`${root}/hello.txt`), {
      inline: true,
    }).request("/f")
    expect(bunFileInline.headers.get("content-disposition")).toBe(
      `inline; filename="hello.txt"; filename*=UTF-8''hello.txt`,
    )
  })

  test("root containment rejects traversal and invalid paths without leaking paths", async () => {
    const paths = [
      "../secret.txt",
      "/etc/passwd",
      "sub/../../secret.txt",
      "a\\b",
      "a\0b",
      "",
      "./hello.txt",
      "a//b",
      "sub/",
    ]
    for (const path of paths) {
      const res = await appFor(path, { root }).request("/f")
      expect(res.status).toBe(400)
      const body = await res.text()
      expect(body).not.toContain(base)
      expect(body).not.toContain(root)
      expect(body).not.toContain("TOP SECRET")
    }
  })

  test("missing files, directories, and escaping symlinks are 404 without disclosure", async () => {
    for (const path of [
      "missing.txt",
      "..%2fsecret.txt",
      "dir",
      "sub",
      "escape.txt",
      "escape-dir/secret.txt",
    ]) {
      const res = await appFor(path, { root }).request("/f")
      expect(res.status).toBe(404)
      const body = await res.text()
      expect(body).not.toContain(base)
      expect(body).not.toContain(root)
      expect(body).not.toContain("secret.txt")
      expect(body).not.toContain("TOP SECRET")
    }

    const inside = await appFor("inside.txt", { root }).request("/f")
    expect(inside.status).toBe(200)
    expect(await inside.text()).toBe("hello world")

    const bunDir = await appFor(Bun.file(`${root}/dir`)).request("/f")
    expect(bunDir.status).toBe(404)
    const bunMissing = await appFor(Bun.file(`${root}/missing.txt`)).request("/f")
    expect(bunMissing.status).toBe(404)

    const trustedMissing = await appFor(`${root}/missing.txt`, {
      trusted: true,
    }).request("/f")
    expect(trustedMissing.status).toBe(404)
    const trustedInvalid = await appFor("bad\0path", { trusted: true }).request("/f")
    expect(trustedInvalid.status).toBe(400)
  })

  test("symlink retargeting is re-checked on every request", async () => {
    const linkPath = `${root}/retarget.txt`
    const insidePath = `${root}/retarget-inside.txt`
    const otherInsidePath = `${root}/retarget-other.txt`
    const outsidePath = `${base}/retarget-secret.txt`
    await Bun.write(insidePath, "inside-data")
    await Bun.write(otherInsidePath, "other-data")
    await Bun.write(outsidePath, "escape-data")
    Bun.spawnSync(["touch", "-r", insidePath, outsidePath])
    Bun.spawnSync(["ln", "-sf", "retarget-inside.txt", linkPath])
    const app = appFor("retarget.txt", { root })

    const inside = await app.request("/f")
    expect(inside.status).toBe(200)
    expect(await inside.text()).toBe("inside-data")

    Bun.spawnSync(["ln", "-sf", outsidePath, linkPath])
    const escaped = await app.request("/f")
    expect(escaped.status).toBe(404)
    expect(await escaped.text()).not.toContain("escape-data")

    Bun.spawnSync(["ln", "-sf", "retarget-other.txt", linkPath])
    const retargeted = await app.request("/f")
    expect(retargeted.status).toBe(200)
    expect(await retargeted.text()).toBe("other-data")
  })

  test("non-GET/HEAD methods return 405 with Allow", async () => {
    const res = await appFor("hello.txt", { root }).request("/f", { method: "POST" })
    expect(res.status).toBe(405)
    expect(res.headers.get("allow")).toBe("GET, HEAD")
    expect(await res.text()).not.toContain(base)
  })

  test("unexpected stat failures go through onError", async () => {
    const original = Bun.file
    let errorSeen: unknown
    const app = createApp()
      .onError((error) => {
        errorSeen = error
        return new Response("handled", { status: 502 })
      })
      .all("/f", file("broken.txt", { root }))
    ;(Bun as any).file = (path: any, ...rest: any[]) => {
      if (typeof path === "string" && path.endsWith("/broken.txt")) {
        return {
          type: "text/plain",
          stat: async () => {
            throw new Error("stat failed")
          },
          slice() {},
          stream: () => new ReadableStream(),
        }
      }
      return (original as any)(path, ...rest)
    }
    try {
      const res = await app.request("/f")
      expect(res.status).toBe(502)
      expect(await res.text()).toBe("handled")
      expect((errorSeen as Error).message).toBe("stat failed")
    } finally {
      ;(Bun as any).file = original
    }
  })

  test("regular files swapped to outside symlinks after warm cache are rejected", async () => {
    const insidePath = `${root}/swap-file.txt`
    const outsidePath = `${base}/swap-file-secret.txt`
    await Bun.write(insidePath, "inside-data")
    await Bun.write(outsidePath, "escape-data")
    Bun.spawnSync(["touch", "-r", insidePath, outsidePath])
    const app = appFor("swap-file.txt", { root })
    expect(await (await app.request("/f")).text()).toBe("inside-data")
    expect(await (await app.request("/f")).text()).toBe("inside-data")

    Bun.spawnSync(["rm", insidePath])
    Bun.spawnSync(["ln", "-s", outsidePath, insidePath])
    const escaped = await app.request("/f")
    expect(escaped.status).toBe(404)
    expect(await escaped.text()).not.toContain("escape-data")
  })

  test("Bun.resolveSync cache cannot bypass containment on cold requests", async () => {
    const insidePath = `${root}/cold-file-cache.txt`
    const outsidePath = `${base}/cold-file-secret.txt`
    await Bun.write(insidePath, "inside-data")
    await Bun.write(outsidePath, "escape-data")
    Bun.spawnSync(["touch", "-r", insidePath, outsidePath])
    expect(Bun.resolveSync(insidePath, "/")).toBe(insidePath)
    Bun.spawnSync(["rm", insidePath])
    Bun.spawnSync(["ln", "-s", outsidePath, insidePath])
    const escaped = await appFor("cold-file-cache.txt", { root }).request("/f")
    expect(escaped.status).toBe(404)
    expect(await escaped.text()).not.toContain("escape-data")
  })

  test("ancestor directory swaps after warm cache cannot escape root", async () => {
    const dirPath = `${root}/file-swap-dir`
    const outsideDir = `${base}/file-swap-outside`
    Bun.spawnSync(["mkdir", "-p", dirPath, outsideDir])
    await Bun.write(`${dirPath}/target.txt`, "inside-data")
    await Bun.write(`${outsideDir}/target.txt`, "escape-data")
    Bun.spawnSync(["touch", "-r", `${dirPath}/target.txt`, `${outsideDir}/target.txt`])
    const app = appFor("file-swap-dir/target.txt", { root })
    expect(await (await app.request("/f")).text()).toBe("inside-data")

    Bun.spawnSync(["mv", dirPath, `${outsideDir}/moved`])
    Bun.spawnSync(["ln", "-s", `${outsideDir}/moved`, dirPath])
    const moved = await app.request("/f")
    expect(moved.status).toBe(404)
    expect(await moved.text()).not.toContain("escape-data")

    const replacedDir = `${root}/file-replaced-dir`
    const replacedOutside = `${base}/file-replaced-outside`
    Bun.spawnSync(["mkdir", "-p", replacedDir, replacedOutside])
    await Bun.write(`${replacedDir}/target.txt`, "inside-data")
    await Bun.write(`${replacedOutside}/target.txt`, "escape-data")
    Bun.spawnSync([
      "touch",
      "-r",
      `${replacedDir}/target.txt`,
      `${replacedOutside}/target.txt`,
    ])
    const replacedApp = appFor("file-replaced-dir/target.txt", { root })
    expect(await (await replacedApp.request("/f")).text()).toBe("inside-data")
    Bun.spawnSync(["rm", "-rf", replacedDir])
    Bun.spawnSync(["ln", "-s", replacedOutside, replacedDir])
    const replaced = await replacedApp.request("/f")
    expect(replaced.status).toBe(404)
    expect(await replaced.text()).not.toContain("escape-data")
  })

  test("warm file requests avoid spawning realpath", async () => {
    const app = appFor("hello.txt", { root })
    expect(await (await app.request("/f")).text()).toBe("hello world")
    const original = Bun.spawnSync
    let spawns = 0
    ;(Bun as any).spawnSync = (...args: any[]) => {
      if (Array.isArray(args[0]) && args[0][0] === "realpath") spawns++
      return (original as any)(...args)
    }
    try {
      for (let i = 0; i < 3; i++) {
        const res = await app.request("/f")
        expect(res.status).toBe(200)
        expect(await res.text()).toBe("hello world")
      }
    } finally {
      ;(Bun as any).spawnSync = original
    }
    expect(spawns).toBe(0)
  })

  test("validates input, options, root, and conflicting disposition", () => {
    expect(() => file(null as any)).toThrow(TypeError)
    expect(() => file(123 as any)).toThrow(TypeError)
    expect(() => file("hello.txt")).toThrow(TypeError)
    expect(() => file("hello.txt", null as any)).toThrow(TypeError)
    expect(() => file("hello.txt", { root: "" })).toThrow(TypeError)
    expect(() => file("hello.txt", { root: 1 as any })).toThrow(TypeError)
    expect(() => file("hello.txt", { root, download: true, inline: true })).toThrow(
      TypeError,
    )
    expect(() => file("hello.txt", { root, download: false, inline: true })).not.toThrow()
    expect(() => file("hello.txt", { root, etag: false })).not.toThrow()
  })
})
