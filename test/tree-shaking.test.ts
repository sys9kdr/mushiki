import { afterAll, describe, expect, test } from "bun:test"
import { tempPath } from "./helpers.ts"

const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = tempPath(prefix)
  tempDirs.push(dir)
  Bun.spawnSync(["mkdir", "-p", dir])
  return dir
}

afterAll(() => {
  for (const dir of tempDirs) Bun.spawnSync(["rm", "-rf", dir])
})

async function buildBundle(
  name: string,
  entryCode: string,
): Promise<{ output: string; path: string; dir: string }> {
  const dir = makeTempDir(name)
  const entry = `${dir}/entry.ts`
  await Bun.write(entry, entryCode)
  const result = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    minify: true,
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    outdir: `${dir}/out`,
  })
  if (!result.success || result.outputs.length === 0) {
    throw new Error(result.logs.map((log) => log.message).join("\n"))
  }
  const path = result.outputs[0]!.path
  return { output: await Bun.file(path).text(), path, dir }
}

async function runRunner(dir: string, code: string): Promise<any> {
  const runner = `${dir}/runner.ts`
  await Bun.write(runner, code)
  const proc = Bun.spawnSync(["bun", runner], {
    stdout: "pipe",
    stderr: "pipe",
  })
  if (proc.exitCode !== 0) {
    const stderr = new TextDecoder().decode(proc.stderr)
    const stdout = new TextDecoder().decode(proc.stdout)
    throw new Error(`runner failed (${proc.exitCode}):\n${stdout}\n${stderr}`)
  }
  const stdout = new TextDecoder().decode(proc.stdout).trim()
  return JSON.parse(stdout)
}

describe("tree-shaking root-minimal bundle", () => {
  test("omits static-dir/http-error heavy code while routes, errors, and responseHeaders work", async () => {
    const { output, path, dir } = await buildBundle(
      "mushiki-root-minimal",
      `import { createApp } from ${JSON.stringify(`${ROOT}/index.ts`)}
const app = createApp()
  .responseHeaders(async () => ({
    "x-callback": "1",
    "set-cookie": ["a=1", "b=2"],
  }))
  .get("/", () => new Response("ok"))
  .get("/boom", () => {
    throw new Error("secret-boom")
  })
export { app }
`,
    )

    expect(output).not.toContain("staticDir dir must be a non-empty string")
    expect(output).not.toContain("HttpError status must be an integer")
    expect(output).not.toContain("Payment Required")

    const result = await runRunner(
      dir,
      `const { app } = await import(${JSON.stringify(path)})
console.error = () => {}
const ok = await app.request("/")
const okText = await ok.text()
const boom = await app.request("/boom")
console.log(JSON.stringify({
  okStatus: ok.status,
  okText,
  callback: ok.headers.get("x-callback"),
  cookies: ok.headers.getSetCookie(),
  boomStatus: boom.status,
  cacheControl: boom.headers.get("cache-control"),
  boomBody: await boom.json(),
}))
`,
    )
    expect(result.okStatus).toBe(200)
    expect(result.okText).toBe("ok")
    expect(result.callback).toBe("1")
    expect(result.cookies).toEqual(["a=1", "b=2"])
    expect(result.boomStatus).toBe(500)
    expect(result.cacheControl).toBe("no-store")
    expect(result.boomBody).toMatchObject({
      error: {
        code: "internal_error",
        message: "secret-boom",
        stack: expect.stringContaining("secret-boom"),
      },
    })
  })

  test("raw { dir } routes stay Bun-native but need the static-dir module for JS fallback", async () => {
    const dir = makeTempDir("mushiki-bundle-static-dir")
    const publicDir = `${dir}/public`
    Bun.spawnSync(["mkdir", "-p", publicDir])
    await Bun.write(`${publicDir}/hello.txt`, "hello")

    const raw = await buildBundle(
      "mushiki-raw-dir",
      `import { createApp } from ${JSON.stringify(`${ROOT}/index.ts`)}
const raw = { dir: ${JSON.stringify(publicDir)} }
const nativeApp = createApp().get("/native/*", raw)
const wrappedApp = createApp()
  .use(async (_ctx, next) => next())
  .get("/wrapped/*", raw)
export { nativeApp, wrappedApp }
`,
    )
    const rawResult = await runRunner(
      raw.dir,
      `const { nativeApp, wrappedApp } = await import(${JSON.stringify(raw.path)})
console.error = () => {}
const config = nativeApp.toBun()
const route = config.routes["/native/*"].GET
let nativeError = ""
try {
  await nativeApp.request("/native/hello.txt")
} catch (error) {
  nativeError = error instanceof Error ? error.message : String(error)
}
const wrapped = await wrappedApp.request("/wrapped/hello.txt")
console.log(JSON.stringify({
  routeDir: route.dir,
  routeType: typeof route,
  nativeError,
  wrappedStatus: wrapped.status,
  wrappedBody: await wrapped.text(),
}))
`,
    )
    expect(rawResult.routeDir).toBe(publicDir)
    expect(rawResult.routeType).toBe("object")
    expect(rawResult.nativeError).toContain("requires importing staticDir")
    expect(rawResult.wrappedStatus).toBe(500)
    expect(rawResult.wrappedBody).toContain("requires importing staticDir")

    const branded = await buildBundle(
      "mushiki-static-dir-imported",
      `import { createApp } from ${JSON.stringify(`${ROOT}/index.ts`)}
import { staticDir } from ${JSON.stringify(`${ROOT}/middleware/static-dir.ts`)}
const app = createApp().get("/assets/*", staticDir(${JSON.stringify(publicDir)}))
export { app }
`,
    )
    expect(branded.output).toContain("staticDir dir must be a non-empty string")
    const brandedResult = await runRunner(
      branded.dir,
      `const { app } = await import(${JSON.stringify(branded.path)})
const res = await app.request("/assets/hello.txt")
console.log(JSON.stringify({ status: res.status, body: await res.text() }))
`,
    )
    expect(brandedResult.status).toBe(200)
    expect(brandedResult.body).toBe("hello")
  })

  test("default handler renders a foreign-copy HttpError through the symbol method", async () => {
    const foreignBuild = await buildBundle(
      "mushiki-http-error-copy",
      `export { HttpError, isHttpError, errorResponse } from ${JSON.stringify(
        `${ROOT}/middleware/http-error.ts`,
      )}\n`,
    )
    const result = await runRunner(
      foreignBuild.dir,
      `import { createApp } from ${JSON.stringify(`${ROOT}/index.ts`)}
import {
  HttpError,
  isHttpError as rootIsHttpError,
} from ${JSON.stringify(`${ROOT}/middleware/http-error.ts`)}
const foreign = await import(${JSON.stringify(foreignBuild.path)})
const foreignError = new foreign.HttpError(404, "Foreign missing", {
  code: "foreign_missing",
  headers: { "x-foreign": "1" },
})
const app = createApp().get("/foreign", () => {
  throw foreignError
})
console.error = () => {}
const res = await app.request("/foreign")
console.log(JSON.stringify({
  distinct: foreign.HttpError !== HttpError,
  rootIs: rootIsHttpError(foreignError),
  foreignIs: foreign.isHttpError(new HttpError(400, "root")),
  status: res.status,
  foreignHeader: res.headers.get("x-foreign"),
  contentType: res.headers.get("content-type"),
  cacheControl: res.headers.get("cache-control"),
  body: await res.json(),
}))
`,
    )
    expect(result.distinct).toBe(true)
    expect(result.rootIs).toBe(true)
    expect(result.foreignIs).toBe(true)
    expect(result.status).toBe(404)
    expect(result.foreignHeader).toBe("1")
    expect(result.contentType).toContain("application/json")
    expect(result.cacheControl).toBe("no-store")
    expect(result.body).toEqual({
      error: { code: "foreign_missing", message: "Foreign missing" },
    })
  })
})
