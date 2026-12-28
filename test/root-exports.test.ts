import { describe, expect, test } from "bun:test"
import * as root from "../index.ts"
import {
  INTERNAL_MIDDLEWARE_HELPERS,
  JSX_SUBPATHS,
  MIDDLEWARE_SUBPATHS,
} from "../scripts/manifest.ts"

const CORE_RUNTIME_EXPORTS = [
  "App",
  "abortableStream",
  "bindSignal",
  "createApp",
  "createAppWithOptions",
  "defineRoutes",
  "forkContext",
  "onCancel",
  "onClose",
  "onFinish",
  "waitUntil",
] as const

describe("root export surface", () => {
  test("root exposes core runtime exports only", () => {
    expect(Object.keys(root).sort()).toEqual([...CORE_RUNTIME_EXPORTS].sort())
    for (const symbol of CORE_RUNTIME_EXPORTS) {
      expect((root as Record<string, unknown>)[symbol]).toBeDefined()
    }
  })

  test("middleware and helper runtime values are subpath-only", () => {
    const removed = [
      "cors",
      "helmet",
      "body",
      "logger",
      "validate",
      "validateRequest",
      "validateResponse",
      "json",
      "text",
      "html",
      "redirect",
      "stream",
      "textStream",
      "HttpError",
      "errorResponse",
      "isHttpError",
      "cron",
      "parseCron",
      "definePlugin",
      "withHeaders",
      "cookie",
      "setCookie",
      "combine",
      "derive",
      "observe",
      "requestId",
      "createMetrics",
      "serveStatic",
      "staticDir",
      "file",
      "sse",
    ]
    for (const symbol of removed) {
      expect((root as Record<string, unknown>)[symbol]).toBeUndefined()
    }
  })

  test("every middleware subpath still exports its public symbol", async () => {
    for (const [subpath, symbol] of Object.entries(MIDDLEWARE_SUBPATHS)) {
      const mod = (await import(`../middleware/${subpath}.ts`)) as Record<string, unknown>
      expect(mod[symbol], `${subpath} should export ${symbol}`).toBeDefined()
    }
  })

  test("middleware manifest covers every runtime middleware module once", async () => {
    const publicNames = Object.keys(MIDDLEWARE_SUBPATHS)
    const helpers = [...INTERNAL_MIDDLEWARE_HELPERS]
    const helperSet = new Set<string>(helpers)
    expect(new Set(publicNames).size).toBe(publicNames.length)
    expect(helperSet.size).toBe(helpers.length)
    expect(publicNames.some((name) => helperSet.has(name))).toBe(false)

    const files: string[] = []
    for await (const name of new Bun.Glob("*.ts").scan({
      cwd: `${import.meta.dir}/../middleware`,
    })) {
      if (name.endsWith(".test.ts") || name.endsWith(".test.tsx")) continue
      files.push(name.replace(/\.ts$/, ""))
    }
    expect(files.sort()).toEqual([...publicNames, ...helpers].sort())
  })

  test("package exports match the manifest without wildcard leakage", async () => {
    const pkg = JSON.parse(
      await Bun.file(`${import.meta.dir}/../package.json`).text(),
    ) as { exports: Record<string, unknown> }
    const expected = [
      ".",
      "./package.json",
      ...Object.keys(MIDDLEWARE_SUBPATHS).map((name) => `./${name}`),
      ...Object.keys(JSX_SUBPATHS).map((name) => `./${name}`),
    ].sort()
    expect(Object.keys(pkg.exports).sort()).toEqual(expected)
  })
})
