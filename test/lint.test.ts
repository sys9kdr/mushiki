import { describe, expect, test } from "bun:test"
import { tempPath } from "./helpers.ts"

const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")

async function runLint(root?: string) {
  const cmd = ["bun", "scripts/lint.ts"]
  if (root) cmd.push("--root", root)
  const proc = Bun.spawn(cmd, { cwd: ROOT, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

describe("runtime policy lint", () => {
  test("passes on the current repository", async () => {
    const result = await runLint()
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("lint: ok")
  })

  test("rejects Node imports, require, Buffer, internals, and runtime deps", async () => {
    const dir = tempPath("mushiki-lint")
    await Bun.spawn(["mkdir", "-p", `${dir}/middleware`, `${dir}/jsx`]).exited
    try {
      await Bun.write(
        `${dir}/package.json`,
        JSON.stringify({
          dependencies: { "left-pad": "1.0.0" },
          optionalDependencies: ["x"],
          peerDependencies: { hono: "1.0.0" },
        }),
      )
      await Bun.write(
        `${dir}/index.ts`,
        [
          'import fs from "node:fs"',
          'import path from "path"',
          'import "./ok.ts"',
          'export { x } from "./middleware/x.ts"',
          "const a = require('fs')",
          "const b = Buffer.from('x')",
          "const c = process.binding('fs')",
          'const d = import("node:url")',
          "const e = ArrayBuffer.byteLength",
          '// Buffer require("x") process.binding("fs")',
          "const f = `${process.env.X} // not a comment`",
          "const g = value as any",
          "const h = value as unknown as string",
          "// @ts-ignore",
          "switch (value) { case 1: break }",
        ].join("\n"),
      )
      await Bun.write(`${dir}/middleware/ok.ts`, 'import type { X } from "../index.ts"\nexport type Y = X\n')
      await Bun.write(`${dir}/jsx/index.ts`, "export const jsx = 1\n")

      const result = await runLint(dir)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain("[bun-native-import]")
      expect(result.stderr).toContain("[no-require]")
      expect(result.stderr).toContain("[no-buffer]")
      expect(result.stderr).toContain("[no-node-internals]")
      expect(result.stderr).toContain("[no-runtime-deps]")
      expect(result.stderr).toContain("[types-only-peers]")
      expect(result.stderr).toContain("[no-any-assertion]")
      expect(result.stderr).toContain("[no-double-assertion]")
      expect(result.stderr).toContain("[no-ts-directive]")
      expect(result.stderr).toContain("[switch-requires-default]")
      expect(result.stderr).not.toContain("ok.ts:")
    } finally {
      await Bun.spawn(["rm", "-rf", dir]).exited
    }
  })
})
