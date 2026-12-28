import { describe, expect, test } from "bun:test"
import { tempPath } from "../test/helpers.ts"
import {
  DEFAULT_SIZE_BUDGET,
  formatScaffoldResult,
  middlewareSymbol,
  parseCliArgs,
  renderMiddlewareSource,
  renderMiddlewareTest,
  runNewMiddlewareCli,
  scaffoldMiddleware,
  validateMiddlewareName,
  validateSymbol,
  wiringChecklist,
} from "./new-middleware.ts"

const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")

async function cleanup(dir: string): Promise<void> {
  await Bun.spawn(["rm", "-rf", dir]).exited
}

async function createFixture(): Promise<string> {
  const dir = tempPath("mushiki-new-middleware")
  await Bun.write(
    `${dir}/scripts/manifest.ts`,
    [
      "export const MIDDLEWARE_SUBPATHS: Record<string, string> = {",
      '  cors: "cors",',
      "}",
      "",
      "export const JSX_SUBPATHS: Record<string, { file: string; symbols: string[] }> = {}",
      "",
      'export const INTERNAL_MIDDLEWARE_HELPERS = ["core"] as const',
      "",
    ].join("\n"),
  )
  await Bun.write(
    `${dir}/scripts/size.ts`,
    [
      "type Budget = { min: number; gzip: number }",
      "export const BUDGETS: Record<string, Budget> = {",
      '  "root-minimal": { min: 64, gzip: 32 },',
      "  cors: { min: 3500, gzip: 1600 },",
      "}",
      "",
    ].join("\n"),
  )
  await Bun.write(
    `${dir}/package.json`,
    `${JSON.stringify(
      {
        name: "fixture",
        type: "module",
        exports: {
          ".": {
            types: "./dist/index.d.ts",
            bun: "./index.ts",
            default: "./index.ts",
          },
          "./package.json": "./package.json",
          "./cors": {
            types: "./dist/middleware/cors.d.ts",
            bun: "./middleware/cors.ts",
            default: "./middleware/cors.ts",
          },
        },
      },
      null,
      2,
    )}\n`,
  )
  await Bun.write(`${dir}/index.ts`, 'export { cors } from "./middleware/cors.ts"\n')
  await Bun.write(`${dir}/middleware/cors.ts`, "export function cors() {}\n")
  return dir
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const files = [
    "middleware/foo-bar.ts",
    "middleware/foo-bar.test.ts",
    "scripts/manifest.ts",
    "package.json",
    "index.ts",
    "scripts/size.ts",
  ]
  const entries = await Promise.all(
    files.map(async (file) => [file, await Bun.file(`${dir}/${file}`).text()] as const),
  )
  return Object.fromEntries(entries)
}

describe("new middleware scaffold", () => {
  test("derives symbols and validates names and symbols", () => {
    expect(middlewareSymbol("foo")).toBe("foo")
    expect(middlewareSymbol("foo-bar")).toBe("fooBar")
    expect(middlewareSymbol("foo-2-bar")).toBe("foo2Bar")

    expect(() => validateMiddlewareName("foo")).not.toThrow()
    expect(() => validateMiddlewareName("foo-bar")).not.toThrow()
    expect(() => validateMiddlewareName("foo2-bar3")).not.toThrow()

    for (const bad of [
      "",
      "Foo",
      "foo_bar",
      "foo/bar",
      "foo--bar",
      "-foo",
      "foo-",
      "1foo",
      "foo.bar",
      "foo bar",
    ]) {
      expect(() => validateMiddlewareName(bad)).toThrow(/invalid middleware name/)
    }
    for (const reserved of ["cors", "core", "jsx", "index", "package.json", "default", "class"]) {
      expect(() => validateMiddlewareName(reserved)).toThrow()
    }

    expect(() => validateSymbol("fooBar")).not.toThrow()
    for (const bad of ["", "1foo", "foo-bar", "default", "class", "foo bar"]) {
      expect(() => validateSymbol(bad)).toThrow(/invalid export symbol/)
    }
  })

  test("renders the middleware and test scaffolds", () => {
    const source = renderMiddlewareSource("foo-bar", "fooBar")
    expect(source).toContain('import type { Middleware } from "../index.ts"')
    expect(source).toContain('import { markSingleNext } from "./internal.ts"')
    expect(source).toContain("export function fooBar(): Middleware")
    expect(source).toContain("return markSingleNext((ctx, next) => next(ctx))")
    expect(source).toContain("mushiki/foo-bar")

    const testSource = renderMiddlewareTest("foo-bar", "fooBar")
    expect(testSource).toContain('import { fooBar } from "./foo-bar.ts"')
    expect(testSource).toContain('import { runMiddleware } from "../test/helpers.ts"')
    expect(testSource).toContain('describe("foo-bar"')

    const checklist = wiringChecklist("foo-bar", "fooBar")
    expect(checklist.join("\n")).toContain("README.md")
    expect(checklist.join("\n")).toContain("test-d/tsconfig.json")
    expect(checklist.join("\n")).toContain("scripts/size.ts")
    expect(checklist.join("\n")).toContain("scripts/pack-check.ts")
    expect(checklist.join("\n")).toContain("bench/")
  })

  test("dry-run reports the plan without writing files or wiring", async () => {
    const dir = await createFixture()
    try {
      const before = {
        manifest: await Bun.file(`${dir}/scripts/manifest.ts`).text(),
        packageJson: await Bun.file(`${dir}/package.json`).text(),
        index: await Bun.file(`${dir}/index.ts`).text(),
        size: await Bun.file(`${dir}/scripts/size.ts`).text(),
      }
      const result = await scaffoldMiddleware({
        root: dir,
        name: "foo-bar",
        dryRun: true,
      })
      expect(result).toMatchObject({
        name: "foo-bar",
        symbol: "fooBar",
        dryRun: true,
        files: ["middleware/foo-bar.ts", "middleware/foo-bar.test.ts"],
        updated: ["scripts/manifest.ts", "package.json", "index.ts", "scripts/size.ts"],
      })
      expect(await Bun.file(`${dir}/middleware/foo-bar.ts`).exists()).toBe(false)
      expect(await Bun.file(`${dir}/middleware/foo-bar.test.ts`).exists()).toBe(false)
      expect(await Bun.file(`${dir}/scripts/manifest.ts`).text()).toBe(before.manifest)
      expect(await Bun.file(`${dir}/package.json`).text()).toBe(before.packageJson)
      expect(await Bun.file(`${dir}/index.ts`).text()).toBe(before.index)
      expect(await Bun.file(`${dir}/scripts/size.ts`).text()).toBe(before.size)

      const output = formatScaffoldResult(result)
      expect(output).toContain("dry-run foo-bar (fooBar)")
      expect(output).toContain("would create: middleware/foo-bar.ts")
      expect(output).toContain("would update: package.json")
    } finally {
      await cleanup(dir)
    }
  })

  test("creates files and updates manifest, exports, root export, and size budget", async () => {
    const dir = await createFixture()
    try {
      const result = await scaffoldMiddleware({ root: dir, name: "foo-bar" })
      expect(result.dryRun).toBe(false)
      expect(result.files).toEqual(["middleware/foo-bar.ts", "middleware/foo-bar.test.ts"])
      expect(result.updated).toEqual([
        "scripts/manifest.ts",
        "package.json",
        "index.ts",
        "scripts/size.ts",
      ])

      const source = await Bun.file(`${dir}/middleware/foo-bar.ts`).text()
      expect(source).toBe(renderMiddlewareSource("foo-bar", "fooBar"))
      const testSource = await Bun.file(`${dir}/middleware/foo-bar.test.ts`).text()
      expect(testSource).toBe(renderMiddlewareTest("foo-bar", "fooBar"))

      const manifest = await Bun.file(`${dir}/scripts/manifest.ts`).text()
      expect(manifest).toContain('  "foo-bar": "fooBar",\n}')
      expect(manifest.indexOf('"foo-bar"')).toBeGreaterThan(manifest.indexOf('cors: "cors"'))

      const pkg = JSON.parse(await Bun.file(`${dir}/package.json`).text()) as {
        exports: Record<string, unknown>
      }
      expect(pkg.exports["./foo-bar"]).toEqual({
        types: "./dist/middleware/foo-bar.d.ts",
        bun: "./middleware/foo-bar.ts",
        default: "./middleware/foo-bar.ts",
      })

      const index = await Bun.file(`${dir}/index.ts`).text()
      expect(index).toContain('export { fooBar } from "./middleware/foo-bar.ts"\n')

      const size = await Bun.file(`${dir}/scripts/size.ts`).text()
      expect(size).toContain(
        `  "foo-bar": { min: ${DEFAULT_SIZE_BUDGET.min}, gzip: ${DEFAULT_SIZE_BUDGET.gzip} },\n}`,
      )

      // Smoke-run the generated test scaffold with the real shared helper.
      await Bun.write(
        `${dir}/middleware/internal.ts`,
        "export function markSingleNext<T>(fn: T): T {\n  return fn\n}\n",
      )
      await Bun.write(`${dir}/test/helpers.ts`, await Bun.file(`${ROOT}/test/helpers.ts`).text())
      const proc = Bun.spawn(["bun", "test", "middleware/foo-bar.test.ts"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      expect(exitCode, `${stdout}\n${stderr}`).toBe(0)
    } finally {
      await cleanup(dir)
    }
  })

  test("supports a custom symbol and refuses conflicting scaffolds without changes", async () => {
    const dir = await createFixture()
    try {
      const custom = await scaffoldMiddleware({
        root: dir,
        name: "foo-bar",
        symbol: "customFoo",
      })
      expect(custom.symbol).toBe("customFoo")
      expect(await Bun.file(`${dir}/middleware/foo-bar.ts`).text()).toContain(
        "export function customFoo(): Middleware",
      )

      const before = await snapshot(dir)
      await expect(scaffoldMiddleware({ root: dir, name: "foo-bar" })).rejects.toThrow(
        /refusing to overwrite existing scaffold\/wiring/,
      )
      expect(await snapshot(dir)).toEqual(before)

      await Bun.write(`${dir}/middleware/existing.ts`, "// existing middleware\n")
      const beforeConflict = await snapshot(dir)
      await expect(scaffoldMiddleware({ root: dir, name: "existing" })).rejects.toThrow(
        /middleware\/existing\.ts already exists/,
      )
      expect(await Bun.file(`${dir}/middleware/existing.test.ts`).exists()).toBe(false)
      expect(await Bun.file(`${dir}/scripts/manifest.ts`).text()).toBe(
        beforeConflict["scripts/manifest.ts"]!,
      )
    } finally {
      await cleanup(dir)
    }
  })

  test("reports missing files, invalid package wiring, and missing blocks", async () => {
    const missingDir = tempPath("mushiki-new-middleware-missing")
    try {
      await Bun.write(`${missingDir}/.keep`, "")
      await expect(scaffoldMiddleware({ root: missingDir, name: "foo" })).rejects.toThrow(
        /missing scripts\/manifest\.ts/,
      )
    } finally {
      await cleanup(missingDir)
    }

    const dir = await createFixture()
    try {
      await Bun.write(`${dir}/package.json`, "{not json")
      await expect(scaffoldMiddleware({ root: dir, name: "foo" })).rejects.toThrow(
        /package\.json is not valid JSON/,
      )

      await Bun.write(`${dir}/package.json`, '{"name":"fixture","exports":[]}\n')
      await expect(scaffoldMiddleware({ root: dir, name: "foo" })).rejects.toThrow(
        /package\.json#exports must be an object/,
      )

      await Bun.write(`${dir}/package.json`, '{"name":"fixture","exports":{}}\n')
      await Bun.write(`${dir}/scripts/manifest.ts`, "export const SOMETHING_ELSE = {}\n")
      await expect(scaffoldMiddleware({ root: dir, name: "foo" })).rejects.toThrow(
        /could not find "export const MIDDLEWARE_SUBPATHS/,
      )
    } finally {
      await cleanup(dir)
    }
  })

  test("parses CLI arguments and reports usage/errors", async () => {
    expect(parseCliArgs(["foo"], "/repo")).toEqual({
      name: "foo",
      symbol: undefined,
      root: "/repo",
      dryRun: false,
      help: false,
    })
    expect(parseCliArgs(["foo", "--", "--dry-run"], "/repo")).toEqual({
      name: "foo",
      symbol: undefined,
      root: "/repo",
      dryRun: true,
      help: false,
    })
    expect(parseCliArgs(["--symbol", "bar", "--root", "/tmp/x", "foo-bar"], "/repo")).toEqual({
      name: "foo-bar",
      symbol: "bar",
      root: "/tmp/x",
      dryRun: false,
      help: false,
    })
    expect(parseCliArgs(["--help"], "/repo").help).toBe(true)

    expect(() => parseCliArgs([], "/repo")).toThrow(/missing middleware name/)
    expect(() => parseCliArgs(["foo", "bar"], "/repo")).toThrow(/unexpected extra argument/)
    expect(() => parseCliArgs(["foo", "--unknown"], "/repo")).toThrow(/unknown option/)
    expect(() => parseCliArgs(["foo", "--root"], "/repo")).toThrow(/--root requires a value/)
    expect(() => parseCliArgs(["foo", "--symbol"], "/repo")).toThrow(/--symbol requires a value/)

    const dir = await createFixture()
    try {
      const out: string[] = []
      const err: string[] = []
      const io = {
        stdout: (text: string) => out.push(text),
        stderr: (text: string) => err.push(text),
      }

      expect(await runNewMiddlewareCli(["--help"], io, dir)).toBe(0)
      expect(out.join("")).toContain("Usage: bun run new:middleware <name>")

      out.length = 0
      expect(await runNewMiddlewareCli(["foo-bar", "--root", dir, "--dry-run"], io, dir)).toBe(0)
      expect(out.join("")).toContain("would create: middleware/foo-bar.ts")
      expect(err).toEqual([])
      expect(await Bun.file(`${dir}/middleware/foo-bar.ts`).exists()).toBe(false)

      out.length = 0
      expect(await runNewMiddlewareCli(["foo-bar", "--root", dir], io, dir)).toBe(0)
      expect(out.join("")).toContain("created: middleware/foo-bar.ts")
      expect(err).toEqual([])

      err.length = 0
      expect(await runNewMiddlewareCli(["Bad_Name", "--root", dir], io, dir)).toBe(1)
      expect(err.join("")).toContain("new-middleware: invalid middleware name")

      err.length = 0
      expect(await runNewMiddlewareCli(["foo-bar", "--root", dir], io, dir)).toBe(1)
      expect(err.join("")).toContain("refusing to overwrite existing scaffold/wiring")
    } finally {
      await cleanup(dir)
    }
  })
})
