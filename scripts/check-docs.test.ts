import { describe, expect, test } from "bun:test"
import {
  ALLOWED_UNEXPORTED_SUBPATH_REFS,
  checkCodeFences,
  checkCommandRefs,
  checkDocsAtRoot,
  checkEnglishOnly,
  checkLocalFileReferences,
  checkMarkdownLinks,
  checkPackageMetadata,
  checkRootImports,
  checkSubpathRefs,
  checkTestCounts,
  collectDocFiles,
  exportSubpaths,
  main,
} from "./check-docs.ts"

const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")

function tempDir(prefix: string): string {
  const base = (
    process.env.TMPDIR ??
    process.env.TMP ??
    process.env.TEMP ??
    "/tmp"
  ).replace(/[\\/]+$/, "")
  return `${base}/${prefix}-${crypto.randomUUID()}`
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = tempDir(prefix)
  const proc = Bun.spawn(["mkdir", "-p", dir], { stdout: "ignore", stderr: "ignore" })
  await proc.exited
  return dir
}

async function removeTempDir(dir: string): Promise<void> {
  await Bun.spawn(["rm", "-rf", dir], { stdout: "ignore", stderr: "ignore" }).exited
}

describe("docs drift check", () => {
  test("passes on the current repository docs", async () => {
    const { files, issues } = await checkDocsAtRoot(ROOT)
    expect(issues).toEqual([])
    expect(files[0]).toBe("README.md")
    expect(files).toContain("docs/publishing.md")
    const logs: string[] = []
    expect(await main(ROOT, (line) => logs.push(line), (line) => logs.push(line))).toBe(0)
    expect(logs).toEqual([`docs: ok (${files.length} markdown files)`])
  })

  test("checks balanced code fences", () => {
    const balanced = [
      "```ts",
      "const x = 1",
      "```",
      "~~~text",
      "code",
      "~~~",
      "````md",
      "```",
      "still inside",
      "````",
      "```ts",
      "~~~",
      "```",
    ].join("\n")
    expect(checkCodeFences("README.md", balanced)).toEqual([])

    const unclosed = checkCodeFences("README.md", "intro\n~~~sh\necho hi\n")
    expect(unclosed).toEqual([
      {
        file: "README.md",
        line: 2,
        rule: "fence",
        message: "unclosed code fence (~~~)",
      },
    ])
  })

  test("checks relative markdown links and images", async () => {
    const dir = await makeTempDir("mushiki-docs-links")
    try {
      await Bun.write(`${dir}/README.md`, "# Root\n")
      await Bun.write(`${dir}/docs/exists.md`, "# Exists\n")
      await Bun.write(`${dir}/docs/my file.md`, "# Space\n")
      await Bun.write(`${dir}/img/pic.png`, "png")
      const text = [
        "# Links",
        "[ok](../docs/exists.md)",
        "![img](../img/pic.png)",
        "[ext](https://example.com/missing)",
        "[anchor](#top)",
        "[proto](//cdn.example/missing)",
        "[missing](../docs/missing.md)",
        "[frag](../docs/exists.md#section)",
        "[encoded](../docs/my%20file.md)",
        "[angle](<../docs/exists.md> \"title\")",
        "[title](../docs/exists.md \"title\")",
        "[spaces](   )",
        "[malformed](<unclosed)",
        "[badenc](../docs/%E0%A4%A.md)",
        "[root](/README.md)",
        "[badroot](/nope.md)",
        "[ref]: ../docs/exists.md",
        "[badref]: ../docs/nope.md",
        "`[code](../docs/missing.md)`",
        "```md",
        "[fenced](../docs/missing.md)",
        "```",
      ].join("\n")
      const issues = await checkMarkdownLinks("docs/page.md", text, dir)
      expect(issues.map((issue) => issue.line)).toEqual([7, 14, 16, 18])
      expect(issues.every((issue) => issue.rule === "link")).toBe(true)
      expect(issues[0]!.message).toContain("../docs/missing.md")
    } finally {
      await removeTempDir(dir)
    }
  })

  test("rejects CJK/kana/Hangul text but allows non-ASCII symbols", () => {
    expect(checkEnglishOnly("README.md", "Mushiki — Bun → Response ★\n")).toEqual([])
    const text = ["English", "\u65e5\u672c\u8a9e", "\ud55c\uae00", "\u3002"].join("\n")
    const issues = checkEnglishOnly("README.md", text)
    expect(issues.map((issue) => issue.line)).toEqual([2, 3, 4])
    expect(issues.every((issue) => issue.rule === "english")).toBe(true)
    expect(issues[0]!.message).toContain("non-English character")
  })

  test("rejects test-count statements", () => {
    const text = [
      "The test client is fine.",
      "There are 12 tests here.",
      "All 3 passing now.",
      "4 passed yesterday.",
      "2 test files",
    ].join("\n")
    const issues = checkTestCounts("README.md", text)
    expect(issues.map((issue) => issue.line)).toEqual([2, 3, 4, 5])
    expect(issues.every((issue) => issue.rule === "test-count")).toBe(true)
  })

  test("derives exported subpaths from package.json", () => {
    expect([
      ...exportSubpaths({
        name: "mushiki",
        version: "0.2.0",
        exports: {
          ".": "./index.ts",
          "./cors": "./middleware/cors.ts",
          "./package.json": "./package.json",
        },
      }),
    ]).toEqual(["cors", "package.json"])
    expect(exportSubpaths({ name: "mushiki", version: "0.2.0" }).size).toBe(0)
    expect(
      exportSubpaths({
        name: "mushiki",
        version: "0.2.0",
        exports: [] as unknown as Record<string, unknown>,
      }).size,
    ).toBe(0)
  })

  test("checks mushiki subpath references against exports", () => {
    const subpaths = new Set(["cors", "jsx/jsx-runtime", "package.json"])
    const text = [
      'import { cors } from "mushiki/cors"',
      'import "mushiki/jsx/jsx-runtime"',
      "`mushiki/package.json`",
      "`mushiki/cors`.",
      "`mushiki/tiny`",
      "`mushiki/<middleware>`",
      "https://github.com/sys9kdr/mushiki/releases/download/v0.2.0/mushiki-0.2.0.tgz",
      "`mushiki/internal`",
    ].join("\n")
    const issues = checkSubpathRefs("README.md", text, subpaths)
    expect(issues.map((issue) => issue.line)).toEqual([5, 8])
    expect(issues[0]!.message).toContain('"mushiki/tiny"')
    expect(checkSubpathRefs("docs/publishing.md", "`mushiki/internal`", subpaths)).toEqual([])
    expect(ALLOWED_UNEXPORTED_SUBPATH_REFS["docs/publishing.md:mushiki/internal"]).toBeDefined()
  })

  test("checks root imports use only core runtime exports", () => {
    const ok = [
      'import { createApp } from "mushiki"',
      'import { createApp, type Middleware } from "mushiki"',
      'import { onFinish as done, bindSignal } from "mushiki"',
      'import type { TypedResponse } from "mushiki"',
      'import * as root from "mushiki"',
      'import "mushiki"',
    ].join("\n")
    expect(checkRootImports("README.md", ok)).toEqual([])

    const bad = [
      'import { createApp } from "mushiki"',
      'import { cors } from "mushiki"',
      'import { createApp, helmet } from "mushiki"',
      'import { definePlugin as plugin } from "mushiki"',
    ].join("\n")
    const issues = checkRootImports("README.md", bad)
    expect(issues.map((issue) => issue.line)).toEqual([2, 3, 4])
    expect(issues.every((issue) => issue.rule === "root-import")).toBe(true)
    expect(issues[0]!.message).toContain("mushiki/<subpath>")
  })

  test("checks bun run command names against package.json scripts", () => {
    const scripts = new Set(["verify", "test:types", "new:middleware"])
    const text = [
      "bun run verify",
      "`bun run test:types`",
      "bun run new:middleware cors --dry-run",
      "bun run missing-script",
      "bun run test:types:missing",
      "bun run -- --flag",
    ].join("\n")
    const issues = checkCommandRefs("docs/publishing.md", text, scripts)
    expect(issues.map((issue) => issue.line)).toEqual([4, 5])
    expect(issues.every((issue) => issue.rule === "command")).toBe(true)
    expect(issues[0]!.message).toContain("missing-script")
  })

  test("checks local links against an explicit available-files set", async () => {
    const dir = await makeTempDir("mushiki-docs-available")
    try {
      await Bun.write(`${dir}/README.md`, "# Root\n")
      await Bun.write(`${dir}/docs/guide.md`, "# Guide\n")
      const text = ["[ok](docs/guide.md)", "[missing](docs/missing.md)"].join("\n")
      const issues = await checkMarkdownLinks(
        "README.md",
        text,
        dir,
        new Set(["README.md", "docs/guide.md"]),
      )
      expect(issues.map((issue) => issue.line)).toEqual([2])
    } finally {
      await removeTempDir(dir)
    }
  })

  test("checks package name, version, tarball, and release tag metadata", () => {
    const pkg = { name: "mushiki", version: "0.2.0" }
    const ok = [
      "Mushiki is published on npm as `mushiki`.",
      "Mushiki is published to npm as **`mushiki`**.",
      "Keep `package.json#name` as `mushiki`.",
      "`package.json#name` stays `mushiki`.",
      "bun add https://github.com/sys9kdr/mushiki/releases/download/v0.2.0/mushiki-0.2.0.tgz",
      "Local: `mushiki-<version>.tgz`",
      "npm deprecate mushiki@<version>",
    ].join("\n")
    expect(checkPackageMetadata("docs/publishing.md", ok, pkg)).toEqual([])

    const bad = [
      "Mushiki is published to npm as **`other`**.",
      "`package.json#name` stays `other`.",
      "bun add https://github.com/sys9kdr/mushiki/releases/download/v9.9.9/other-1.2.3.tgz",
      "Local: `mushiki-9.9.9.tgz`",
    ].join("\n")
    const issues = checkPackageMetadata("docs/publishing.md", bad, pkg)
    expect(issues.map((issue) => issue.rule)).toEqual([
      "package-name",
      "package-name",
      "tarball",
      "release-tag",
      "tarball",
    ])
    expect(issues.map((issue) => issue.line)).toEqual([1, 2, 3, 3, 4])
  })

  test("checks local file references in inline code", async () => {
    const dir = await makeTempDir("mushiki-docs-files")
    try {
      await Bun.write(`${dir}/README.md`, "# Root\n")
      await Bun.write(`${dir}/package.json`, "{}\n")
      await Bun.write(`${dir}/scripts/ok.ts`, "export {}\n")
      await Bun.write(`${dir}/docs/guide.md`, "# Guide\n")
      const text = [
        "`scripts/ok.ts`",
        "`scripts/missing.ts`",
        "`package.json`",
        "`middleware/*.ts`",
        "`middleware/<name>.ts`",
        "`test/`",
        "`two words`",
        "`./relative.ts`",
        "`/absolute.ts`",
        "`../parent.ts`",
        "`scripts/{a,b}.ts`",
        "`docs/guide.md`",
        "`hono/cors`",
        "```ts",
        "`scripts/fenced-missing.ts`",
        "```",
        "`LICENSE`",
      ].join("\n")
      const issues = await checkLocalFileReferences("README.md", text, dir)
      expect(issues.map((issue) => issue.line)).toEqual([2, 17])
      expect(issues.every((issue) => issue.rule === "file-ref")).toBe(true)
      expect(issues[0]!.message).toContain("scripts/missing.ts")
    } finally {
      await removeTempDir(dir)
    }
  })

  test("collects sorted docs and optional npm request file", async () => {
    const dir = await makeTempDir("mushiki-docs-collect")
    try {
      await Bun.write(`${dir}/README.md`, "# Root\n")
      await Bun.write(`${dir}/docs/b.md`, "# B\n")
      await Bun.write(`${dir}/docs/a.md`, "# A\n")
      expect(await collectDocFiles(dir)).toEqual(["README.md", "docs/a.md", "docs/b.md"])
      await Bun.write(`${dir}/.github/npm-name-support-request.md`, "# Request\n")
      expect(await collectDocFiles(dir)).toEqual([
        "README.md",
        "docs/a.md",
        "docs/b.md",
        ".github/npm-name-support-request.md",
      ])
    } finally {
      await removeTempDir(dir)
    }
  })

  test("reports aggregated issues and invalid package metadata", async () => {
    const dir = await makeTempDir("mushiki-docs-root")
    try {
      await Bun.write(
        `${dir}/package.json`,
        JSON.stringify({
          name: "mushiki",
          version: "0.2.0",
          exports: { ".": "./index.ts", "./cors": "./middleware/cors.ts" },
          scripts: { verify: "true" },
        }),
      )
      await Bun.write(`${dir}/README.md`, "# Root\n[guide](docs/guide.md)\n`package.json`\n")
      await Bun.write(
        `${dir}/docs/guide.md`,
        [
          "Published on npm as `mushiki`.",
          "3 tests and 4 passed",
          "\u65e5",
          "`mushiki/tiny` 3 tests",
          "[broken](missing.md)",
          "`scripts/missing.ts`",
          "`mushiki-9.9.9.tgz`",
          "```ts",
        ].join("\n"),
      )
      const result = await checkDocsAtRoot(dir)
      expect(result.files).toEqual(["README.md", "docs/guide.md"])
      expect(new Set(result.issues.map((issue) => issue.rule))).toEqual(
        new Set(["test-count", "english", "subpath", "link", "file-ref", "tarball", "fence"]),
      )
      expect(result.issues.map((issue) => issue.file)).toContain("docs/guide.md")
      const errors: string[] = []
      expect(await main(dir, () => {}, (line) => errors.push(line))).toBe(1)
      expect(errors.some((line) => line.startsWith("docs/guide.md:"))).toBe(true)
      expect(errors.at(-1)).toContain("problem(s)")

      await Bun.write(`${dir}/package.json`, "{")
      const invalidJson = await checkDocsAtRoot(dir)
      expect(invalidJson.issues).toHaveLength(1)
      expect(invalidJson.issues[0]!.rule).toBe("package-json")
      expect(invalidJson.issues[0]!.message).toContain("not valid JSON")

      await Bun.write(
        `${dir}/package.json`,
        JSON.stringify({ name: "mushiki", version: "0.2.0", exports: [] }),
      )
      const invalidShape = await checkDocsAtRoot(dir)
      expect(invalidShape.issues).toHaveLength(1)
      expect(invalidShape.issues[0]!.rule).toBe("package-json")
      expect(invalidShape.issues[0]!.message).toContain("exports object")
    } finally {
      await removeTempDir(dir)
    }
  })
})
