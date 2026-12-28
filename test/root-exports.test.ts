import { describe, expect, test } from "bun:test"
import * as root from "../index.ts"
import { MIDDLEWARE_SUBPATHS } from "../scripts/manifest.ts"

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
})
