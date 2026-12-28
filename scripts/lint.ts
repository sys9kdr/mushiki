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
 * - published sources do not suppress type errors (`@ts-ignore` etc.)
 * - switches include a default branch so new union members cannot be missed
 * - `as any` / `as unknown as` assertions are not introduced (legacy
 *   occurrences in this repository are tracked as a per-file burn-down
 *   allowlist; new files and excess occurrences fail)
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

type Comment = {
  text: string
  line: number
  column: number
}

export function tokenize(source: string, comments?: Comment[]): Token[] {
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
    const startLine = line
    const startColumn = column
    const start = i
    while (i < n && source[i] !== "\n") advance()
    comments?.push({ text: source.slice(start, i), line: startLine, column: startColumn })
  }

  function skipBlockComment() {
    const startLine = line
    const startColumn = column
    const start = i
    advance(2)
    while (i < n && !(source[i] === "*" && source[i + 1] === "/")) advance()
    if (i < n) advance(2)
    comments?.push({ text: source.slice(start, i), line: startLine, column: startColumn })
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

const TYPE_DIRECTIVE_RE = /@ts-(?:ignore|expect-error|nocheck)\b/

export function lintSource(source: string, file = "<source>"): Violation[] {
  const comments: Comment[] = []
  const tokens = tokenize(source, comments)
  const violations: Violation[] = []

  const report = (token: { line: number; column: number }, rule: string, message: string) => {
    violations.push({ file, line: token.line, column: token.column, rule, message })
  }

  for (const comment of comments) {
    if (TYPE_DIRECTIVE_RE.test(comment.text)) {
      report(
        comment,
        "no-ts-directive",
        "do not suppress type errors in published source; fix the type or model the boundary explicitly",
      )
    }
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

    if (token.value === "as") {
      if (next?.type === "id" && next.value === "any") {
        report(
          token,
          "no-any-assertion",
          "avoid `as any`; narrow with a type guard or cast to a concrete shape instead",
        )
        idx++
        continue
      }
      if (
        next?.type === "id" &&
        next.value === "unknown" &&
        tokens[idx + 2]?.type === "id" &&
        tokens[idx + 2]?.value === "as"
      ) {
        report(
          token,
          "no-double-assertion",
          "avoid `as unknown as`; model the boundary with a checked type guard or concrete interface",
        )
        idx += 2
        continue
      }
    }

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
    } else if (token.value === "switch") {
      const open = tokens[idx + 1]
      if (open?.type === "punct" && open.value === "(") {
        const close = findMatching(tokens, idx + 1, "(", ")")
        const brace = close === -1 ? undefined : tokens[close + 1]
        if (brace?.type === "punct" && brace.value === "{") {
          const end = findMatching(tokens, close + 1, "{", "}")
          if (end !== -1 && !hasTopLevelDefault(tokens, close + 2, end)) {
            report(
              token,
              "switch-requires-default",
              "switch must include a default branch; handle new union members explicitly or throw/call assertNever()",
            )
          }
        }
      }
    }
  }

  return violations
}

function findMatching(
  tokens: readonly Token[],
  openIndex: number,
  open: string,
  close: string,
): number {
  let depth = 0
  for (let i = openIndex; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token.type !== "punct") continue
    if (token.value === open) depth++
    else if (token.value === close) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function hasTopLevelDefault(tokens: readonly Token[], start: number, end: number): boolean {
  let depth = 0
  for (let i = start; i < end; i++) {
    const token = tokens[i]!
    if (token.type === "punct") {
      if (token.value === "{" || token.value === "(" || token.value === "[") depth++
      else if (token.value === "}" || token.value === ")" || token.value === "]") depth--
      continue
    }
    if (
      depth === 0 &&
      token.type === "id" &&
      token.value === "default" &&
      tokens[i + 1]?.type === "punct" &&
      tokens[i + 1]?.value === ":"
    ) {
      return true
    }
  }
  return false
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

/**
 * Legacy assertion allowlist for this repository. Counts are exact ratchets:
 * adding an occurrence fails, and removing one requires lowering the count
 * (stale entries also fail) so the debt can only shrink.
 */
const LEGACY_ASSERTION_ALLOWLIST: Record<
  string,
  {
    reason: string
    "no-any-assertion"?: number
    "no-double-assertion"?: number
  }
> = {
  "index.ts": {
    reason: "runtime symbol slots, Bun server reload/upgrade boundary, context patching",
    "no-any-assertion": 22,
    "no-double-assertion": 11,
  },
  "middleware/base64.ts": {
    reason: "Uint8Array static method shim",
    "no-double-assertion": 1,
  },
  "middleware/body.ts": {
    reason: "thenable boundary and stream decompression cast",
    "no-any-assertion": 1,
    "no-double-assertion": 2,
  },
  "middleware/client.ts": {
    reason: "runtime options/routes shape discrimination and dynamic parse dispatch",
    "no-any-assertion": 3,
    "no-double-assertion": 1,
  },
  "middleware/combine.ts": {
    reason: "replacement context slot restoration",
    "no-any-assertion": 2,
  },
  "middleware/compress.ts": {
    reason: "Web CompressionStream type gap",
    "no-double-assertion": 1,
  },
  "middleware/core.ts": {
    reason: "lazy context symbol slots, prototype descriptor, context construction",
    "no-any-assertion": 5,
    "no-double-assertion": 4,
  },
  "middleware/internal.ts": {
    reason: "symbol markers on middleware functions",
    "no-any-assertion": 3,
  },
  "middleware/jwt.ts": {
    reason: "WebCrypto JWK and verified claims boundary",
    "no-any-assertion": 2,
    "no-double-assertion": 2,
  },
  "middleware/lifecycle.ts": {
    reason: "request symbol slot, lifecycle runtime slots, context/body boundaries",
    "no-any-assertion": 7,
    "no-double-assertion": 2,
  },
  "middleware/overload.ts": {
    reason: "timer unref feature detection",
    "no-double-assertion": 1,
  },
  "middleware/plugin.ts": {
    reason: "unique symbol brand on savepoint hook",
    "no-any-assertion": 1,
    "no-double-assertion": 1,
  },
  "middleware/response-body.ts": {
    reason: "Bun stream reader shape",
    "no-double-assertion": 1,
  },
  "middleware/response.ts": {
    reason: "string-stream shim reader and body boundary",
    "no-any-assertion": 1,
    "no-double-assertion": 1,
  },
  "middleware/route-meta.ts": {
    reason: "symbol metadata lookup on middleware functions",
    "no-double-assertion": 2,
  },
  "middleware/sse.ts": {
    reason: "timer unref feature detection",
    "no-double-assertion": 1,
  },
  "middleware/testing.ts": {
    reason: "client route brand check",
    "no-any-assertion": 1,
  },
  "middleware/timeout.ts": {
    reason: "timer unref feature detection",
    "no-double-assertion": 1,
  },
  "middleware/validate-request.ts": {
    reason: "legacy response-map shape bridge",
    "no-double-assertion": 1,
  },
  "middleware/validate-response.ts": {
    reason: "thenable normalization and stream reader shape",
    "no-double-assertion": 3,
  },
}

/** Published runtime sources: the root entry plus non-test files under middleware/ and jsx/. */
export async function publishedSourceFiles(root: string): Promise<string[]> {
  const files = ["index.ts"]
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
  const pkg = JSON.parse(await Bun.file(`${root}/package.json`).text()) as Record<string, unknown>
  const applyAllowlist = pkg.name === "mushiki"
  const seenAllowlistFiles = new Set<string>()
  for (const file of files) {
    const source = await Bun.file(`${root}/${file}`).text()
    const fileViolations = lintSource(source, file)
    if (!applyAllowlist) {
      violations.push(...fileViolations)
      continue
    }
    const allowance = LEGACY_ASSERTION_ALLOWLIST[file]
    if (allowance) seenAllowlistFiles.add(file)
    for (const rule of ["no-any-assertion", "no-double-assertion"] as const) {
      const matching = fileViolations.filter((violation) => violation.rule === rule)
      const allowed = allowance?.[rule] ?? 0
      if (matching.length > allowed) {
        violations.push(...matching.slice(allowed))
      } else if (matching.length < allowed) {
        violations.push({
          file,
          line: 1,
          column: 1,
          rule: "stale-assertion-allowlist",
          message: `${rule} allowance is ${allowed} but only ${matching.length} found; lower or remove the entry`,
        })
      }
    }
    for (const violation of fileViolations) {
      if (violation.rule !== "no-any-assertion" && violation.rule !== "no-double-assertion") {
        violations.push(violation)
      }
    }
  }
  if (applyAllowlist) {
    for (const file of Object.keys(LEGACY_ASSERTION_ALLOWLIST)) {
      if (!seenAllowlistFiles.has(file)) {
        violations.push({
          file,
          line: 1,
          column: 1,
          rule: "stale-assertion-allowlist",
          message: "allowlist entry no longer matches a published source with assertions; remove it",
        })
      }
    }
  }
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
