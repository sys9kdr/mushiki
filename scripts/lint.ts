/**
 * Deterministic runtime-policy lint (no dependencies).
 *
 *   bun run lint
 *
 * Enforces the Bun-native contract that is too easy to drift in prose:
 * - published sources (`index.ts`, `middleware/*.ts`, `jsx/*.ts`) may only
 *   import relative modules (no `node:*`, Node builtins, or packages)
 * - no `require()` and no `Buffer` global
 * - no `process.binding` / `process._linkedBinding` / `process.dlopen`
 * - `package.json` keeps runtime dependency fields empty and peer deps
 *   types-only
 *
 * Exits 1 on violations, 0 when clean.
 */

export type Violation = {
  file: string
  line: number
  column: number
  rule: string
  message: string
}

type Token = {
  type: "id" | "str" | "num" | "punct"
  value: string
  line: number
  column: number
}

export function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  let line = 1
  let column = 1
  const n = source.length

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < n; k++) {
      if (source[i] === "\n") {
        line++
        column = 1
      } else {
        column++
      }
      i++
    }
  }

  function skipLineComment() {
    while (i < n && source[i] !== "\n") advance()
  }

  function skipBlockComment() {
    advance(2)
    while (i < n && !(source[i] === "*" && source[i + 1] === "/")) advance()
    if (i < n) advance(2)
  }

  function skipQuoted(quote: string) {
    advance()
    while (i < n) {
      const ch = source[i]!
      if (ch === "\\") {
        advance(Math.min(2, n - i))
        continue
      }
      if (ch === quote) {
        advance()
        return
      }
      if (quote === "`" && ch === "$" && source[i + 1] === "{") {
        advance(2)
        skipInterpolation()
        continue
      }
      advance()
    }
  }

  function skipInterpolation() {
    let depth = 1
    while (i < n && depth > 0) {
      const ch = source[i]!
      if (ch === '"' || ch === "'" || ch === "`") {
        skipQuoted(ch)
        continue
      }
      if (ch === "/" && source[i + 1] === "/") {
        skipLineComment()
        continue
      }
      if (ch === "/" && source[i + 1] === "*") {
        skipBlockComment()
        continue
      }
      if (ch === "{") {
        depth++
        advance()
        continue
      }
      if (ch === "}") {
        depth--
        advance()
        continue
      }
      advance()
    }
  }

  while (i < n) {
    const ch = source[i]!
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance()
      continue
    }
    if (ch === "/" && source[i + 1] === "/") {
      skipLineComment()
      continue
    }
    if (ch === "/" && source[i + 1] === "*") {
      skipBlockComment()
      continue
    }
    const startLine = line
    const startColumn = column
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch
      advance()
      let value = ""
      while (i < n) {
        const c = source[i]!
        if (c === "\\") {
          const next = source[i + 1]
          if (next !== undefined) value += next
          advance(next === undefined ? 1 : 2)
          continue
        }
        if (c === quote) {
          advance()
          break
        }
        if (quote === "`" && c === "$" && source[i + 1] === "{") {
          advance(2)
          skipInterpolation()
          value += "${...}"
          continue
        }
        value += c
        advance()
      }
      tokens.push({ type: "str", value, line: startLine, column: startColumn })
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i
      while (i < n && /[A-Za-z0-9_$]/.test(source[i]!)) advance()
      tokens.push({ type: "id", value: source.slice(start, i), line: startLine, column: startColumn })
      continue
    }
    if (/[0-9]/.test(ch)) {
      const start = i
      while (i < n && /[0-9A-Za-z_.]/.test(source[i]!)) advance()
      tokens.push({ type: "num", value: source.slice(start, i), line: startLine, column: startColumn })
      continue
    }
    tokens.push({ type: "punct", value: ch, line: startLine, column: startColumn })
    advance()
  }

  return tokens
}

const NODE_INTERNAL_PROCESS_PROPS = new Set(["binding", "_linkedBinding", "dlopen"])

export function lintSource(source: string, file = "<source>"): Violation[] {
  const tokens = tokenize(source)
  const violations: Violation[] = []

  const report = (token: Token, rule: string, message: string) => {
    violations.push({ file, line: token.line, column: token.column, rule, message })
  }

  const checkSpecifier = (token: Token) => {
    if (token.value.startsWith("./") || token.value.startsWith("../")) return
    report(
      token,
      "bun-native-import",
      `non-relative import "${token.value}"; published source may only use relative modules and Bun/Web globals`,
    )
  }

  for (let idx = 0; idx < tokens.length; idx++) {
    const token = tokens[idx]!
    if (token.type !== "id") continue
    const next = tokens[idx + 1]

    if (token.value === "Buffer") {
      report(token, "no-buffer", "use Uint8Array/ArrayBuffer instead of the Node Buffer global")
    } else if (token.value === "require") {
      if (next?.type === "punct" && next.value === "(") {
        report(token, "no-require", "use static ESM imports instead of require()")
      }
    } else if (token.value === "from") {
      if (next?.type === "str") checkSpecifier(next)
    } else if (token.value === "import") {
      if (next?.type === "str") checkSpecifier(next)
      if (next?.type === "punct" && next.value === "(") {
        const arg = tokens[idx + 2]
        if (arg?.type === "str") checkSpecifier(arg)
      }
    } else if (token.value === "process") {
      const dot = tokens[idx + 1]
      const prop = tokens[idx + 2]
      if (
        dot?.type === "punct" &&
        dot.value === "." &&
        prop?.type === "id" &&
        NODE_INTERNAL_PROCESS_PROPS.has(prop.value)
      ) {
        report(prop, "no-node-internals", `process.${prop.value} is a Node.js internal API`)
      }
    }
  }

  return violations
}

export function lintPackageJson(pkg: Record<string, unknown>, file = "package.json"): Violation[] {
  const violations: Violation[] = []
  const report = (rule: string, message: string) => {
    violations.push({ file, line: 1, column: 1, rule, message })
  }

  for (const field of [
    "dependencies",
    "optionalDependencies",
    "bundledDependencies",
    "bundleDependencies",
  ]) {
    const value = pkg[field]
    if (Array.isArray(value)) {
      if (value.length > 0) report("no-runtime-deps", `${field} must stay empty; runtime dependencies are not allowed`)
    } else if (value && typeof value === "object" && Object.keys(value).length > 0) {
      report("no-runtime-deps", `${field} must stay empty; runtime dependencies are not allowed`)
    }
  }

  const peers = pkg.peerDependencies
  if (peers && typeof peers === "object") {
    for (const name of Object.keys(peers)) {
      if (!name.startsWith("@types/")) {
        report("types-only-peers", `peerDependency "${name}" is not a @types/* package; runtime peers are not allowed`)
      }
    }
  }

  return violations
}

/** Published runtime sources: root/tiny entries plus non-test files under middleware/ and jsx/. */
export async function publishedSourceFiles(root: string): Promise<string[]> {
  const files = ["index.ts"]
  if (await Bun.file(`${root}/tiny.ts`).exists()) files.push("tiny.ts")
  for (const dir of ["middleware", "jsx"]) {
    const glob = new Bun.Glob("*.ts")
    for await (const name of glob.scan({ cwd: `${root}/${dir}` })) {
      if (name.endsWith(".test.ts") || name.endsWith(".test.tsx")) continue
      files.push(`${dir}/${name}`)
    }
  }
  return files.sort()
}

export async function lintRoot(root: string): Promise<{ files: number; violations: Violation[] }> {
  const violations: Violation[] = []
  const files = await publishedSourceFiles(root)
  for (const file of files) {
    const source = await Bun.file(`${root}/${file}`).text()
    violations.push(...lintSource(source, file))
  }
  const pkg = JSON.parse(await Bun.file(`${root}/package.json`).text()) as Record<string, unknown>
  violations.push(...lintPackageJson(pkg))
  return { files: files.length, violations }
}

async function main() {
  const args = process.argv.slice(2)
  const rootIndex = args.indexOf("--root")
  const defaultRoot = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")
  const root = rootIndex >= 0 && args[rootIndex + 1] ? args[rootIndex + 1]! : defaultRoot

  const { files, violations } = await lintRoot(root)
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`${v.file}:${v.line}:${v.column} [${v.rule}] ${v.message}`)
    }
    console.error(`lint: ${violations.length} violation(s)`)
    process.exit(1)
  }
  console.log(`lint: ok (${files} published source files + package.json)`)
}

if (import.meta.main) await main()
