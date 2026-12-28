/**
 * Documentation drift check (no dependencies).
 *
 *   bun run docs:check
 *
 * Deterministically validates README.md, docs/*.md, and
 * .github/npm-name-support-request.md:
 * - relative markdown links/images exist (external URLs and anchors ignored);
 * - fenced code blocks are balanced;
 * - inline-code repo file references exist;
 * - English-only guard (CJK/kana/Hangul text rejected; non-ASCII symbols are
 *   allowed);
 * - no test-count statements in docs;
 * - `mushiki/<subpath>` references match `package.json#exports` (or the
 *   documented unlisted-subpath example);
 * - root imports from `mushiki` use only core runtime exports (type-only and
 *   mixed `type` imports are allowed);
 * - `bun run <script>` references match `package.json#scripts`;
 * - npm package-name statements, tarball names, and release-tag URLs match
 *   `package.json#name` and `package.json#version`.
 *
 * Exits 1 with `file:line` messages when any check fails.
 */
import { ROOT_RUNTIME_EXPORTS } from "./manifest.ts"

export type DocsIssue = {
  file: string
  line: number
  rule: string
  message: string
}

export type PackageMetadata = {
  name: string
  version: string
  exports?: Record<string, unknown>
  scripts?: Record<string, string>
}

/**
 * Intentional mentions of subpaths that are documented as NOT exported. Keep
 * this list tiny and explicit so stale public references are still caught.
 */
export const ALLOWED_UNEXPORTED_SUBPATH_REFS: Record<string, string> = {
  "docs/publishing.md:mushiki/internal": "documented as an example of an unlisted subpath",
}

const CJK_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF66-\uFF9D]/u

const TEST_COUNT_PATTERNS = [
  /\b\d[\d,]*\s+tests?\b/gi,
  /\b\d[\d,]*\s+pass(?:ing|ed)?\b/gi,
]

const ROOT_FILE_REFERENCES = new Set([
  "README.md",
  "package.json",
  "LICENSE",
  "index.ts",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  "tsconfig.build.json",
  "coverage.json",
])

const REPO_PATH_PREFIXES = [
  "scripts/",
  "docs/",
  "examples/",
  "bench/",
  "test/",
  "test-d/",
  "middleware/",
  "jsx/",
  ".github/",
  ".githooks/",
  ".agents/",
]

const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/
const SUBPATH_REF_PATTERN = /(?<![A-Za-z0-9_./-])mushiki\/([A-Za-z0-9._/-]+)/g

type FenceState = { line: number; char: string; length: number }

function splitLines(text: string): string[] {
  return text.split(/\r?\n/)
}

function analyzeFences(lines: string[]): { fenced: boolean[]; unclosed: FenceState | null } {
  const fenced = new Array<boolean>(lines.length).fill(false)
  let open: FenceState | null = null
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const match = FENCE_PATTERN.exec(line)
    if (match) {
      const marker = match[1]!
      const char = marker[0]!
      const length = marker.length
      if (!open) {
        open = { line: index + 1, char, length }
        fenced[index] = true
        continue
      }
      if (char === open.char && length >= open.length && match[2]!.trim() === "") {
        fenced[index] = true
        open = null
        continue
      }
    }
    if (open) fenced[index] = true
  }
  return { fenced, unclosed: open }
}

export function checkCodeFences(file: string, text: string): DocsIssue[] {
  const lines = splitLines(text)
  const { unclosed } = analyzeFences(lines)
  if (!unclosed) return []
  return [
    {
      file,
      line: unclosed.line,
      rule: "fence",
      message: `unclosed code fence (${unclosed.char.repeat(unclosed.length)})`,
    },
  ]
}

function maskInlineCode(line: string): string {
  let result = ""
  let index = 0
  while (index < line.length) {
    if (line[index] !== "`") {
      result += line[index]!
      index++
      continue
    }
    let run = 0
    while (line[index + run] === "`") run++
    const marker = "`".repeat(run)
    const close = line.indexOf(marker, index + run)
    if (close === -1) {
      result += marker
      index += run
      continue
    }
    result += " ".repeat(close + run - index)
    index = close + run
  }
  return result
}

function inlineCodeSpans(line: string): string[] {
  const spans: string[] = []
  let index = 0
  while (index < line.length) {
    if (line[index] !== "`") {
      index++
      continue
    }
    let run = 0
    while (line[index + run] === "`") run++
    const marker = "`".repeat(run)
    const close = line.indexOf(marker, index + run)
    if (close === -1) {
      index += run
      continue
    }
    spans.push(line.slice(index + run, close))
    index = close + run
  }
  return spans
}

function parseLinkTarget(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  if (value.startsWith("<")) {
    const end = value.indexOf(">")
    if (end === -1) return null
    return value.slice(1, end)
  }
  const match = /^(\S+)/.exec(value)
  return match ? match[1]! : null
}

function isExternalOrAnchor(target: string): boolean {
  return (
    target.startsWith("#") ||
    target.startsWith("//") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)
  )
}

function normalizePath(path: string): string {
  const parts: string[] = []
  for (const part of path.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return parts.join("/")
}

function dirname(file: string): string {
  const slash = file.lastIndexOf("/")
  return slash === -1 ? "" : file.slice(0, slash)
}

export async function checkMarkdownLinks(
  file: string,
  text: string,
  root: string,
  availableFiles?: ReadonlySet<string>,
): Promise<DocsIssue[]> {
  const lines = splitLines(text)
  const { fenced } = analyzeFences(lines)
  const issues: DocsIssue[] = []
  const checkTarget = async (line: number, target: string | null) => {
    if (!target || isExternalOrAnchor(target)) return
    const withoutFragment = target.split("#")[0]!.split("?")[0]!
    if (!withoutFragment) return
    let decoded = withoutFragment
    try {
      decoded = decodeURIComponent(withoutFragment)
    } catch {
      // Keep the raw target so the missing-file report stays actionable.
    }
    const relative = decoded.startsWith("/")
      ? normalizePath(decoded.slice(1))
      : normalizePath(`${dirname(file)}/${decoded}`)
    if (!relative) return
    const exists = availableFiles
      ? availableFiles.has(relative)
      : await Bun.file(`${root}/${relative}`).exists()
    if (!exists) {
      issues.push({
        file,
        line,
        rule: "link",
        message: `broken local link/image target "${target}" (resolved to ${relative})`,
      })
    }
  }

  for (let index = 0; index < lines.length; index++) {
    if (fenced[index]) continue
    const masked = maskInlineCode(lines[index]!)
    const lineNumber = index + 1
    for (const match of masked.matchAll(/!?\[[^\]]*\]\(([^)\n]+)\)/g)) {
      await checkTarget(lineNumber, parseLinkTarget(match[1]!))
    }
    const reference = /^ {0,3}\[([^\]]+)\]:\s*(<[^>]+>|\S+)/.exec(masked)
    if (reference) {
      const raw = reference[2]!
      const target = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw
      await checkTarget(lineNumber, target)
    }
  }
  return issues
}

export function checkEnglishOnly(file: string, text: string): DocsIssue[] {
  const issues: DocsIssue[] = []
  const lines = splitLines(text)
  for (let index = 0; index < lines.length; index++) {
    const match = CJK_PATTERN.exec(lines[index]!)
    if (!match) continue
    issues.push({
      file,
      line: index + 1,
      rule: "english",
      message: `non-English character "${match[0]}" in English-only docs`,
    })
  }
  return issues
}

export function checkTestCounts(file: string, text: string): DocsIssue[] {
  const issues: DocsIssue[] = []
  const lines = splitLines(text)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    for (const pattern of TEST_COUNT_PATTERNS) {
      for (const match of line.matchAll(pattern)) {
        issues.push({
          file,
          line: index + 1,
          rule: "test-count",
          message: `test-count statement "${match[0]}" is not allowed in docs`,
        })
      }
    }
  }
  return issues
}

export function exportSubpaths(pkg: PackageMetadata): Set<string> {
  const subpaths = new Set<string>()
  const exports = pkg.exports
  if (!exports || typeof exports !== "object" || Array.isArray(exports)) return subpaths
  for (const key of Object.keys(exports)) {
    if (key.startsWith("./")) subpaths.add(key.slice(2))
  }
  return subpaths
}

export function checkSubpathRefs(
  file: string,
  text: string,
  subpaths: ReadonlySet<string>,
): DocsIssue[] {
  const issues: DocsIssue[] = []
  const lines = splitLines(text)
  for (let index = 0; index < lines.length; index++) {
    const masked = lines[index]!.replace(/\bhttps?:\/\/\S+/g, (url) => " ".repeat(url.length))
    for (const match of masked.matchAll(SUBPATH_REF_PATTERN)) {
      const subpath = match[1]!.replace(/[.,;:]+$/, "")
      if (subpaths.has(subpath)) continue
      const reference = `mushiki/${subpath}`
      if (`${file}:${reference}` in ALLOWED_UNEXPORTED_SUBPATH_REFS) continue
      issues.push({
        file,
        line: index + 1,
        rule: "subpath",
        message: `"${reference}" is not listed in package.json#exports`,
      })
    }
  }
  return issues
}

export function checkRootImports(
  file: string,
  text: string,
  allowed: ReadonlySet<string> = new Set(ROOT_RUNTIME_EXPORTS),
): DocsIssue[] {
  const issues: DocsIssue[] = []
  const pattern = /\bimport\s+(type\s+)?\{([^}]*)\}\s+from\s+["']mushiki["']/g
  for (const match of text.matchAll(pattern)) {
    if (match[1]) continue
    const line = text.slice(0, match.index).split(/\r?\n/).length
    for (const raw of match[2]!.split(",")) {
      let specifier = raw.trim()
      if (!specifier || specifier.startsWith("type ")) continue
      specifier = specifier.split(/\s+as\s+/)[0]!.trim()
      if (!specifier || allowed.has(specifier)) continue
      issues.push({
        file,
        line,
        rule: "root-import",
        message: `"${specifier}" is not a root runtime export; import it from its "mushiki/<subpath>" subpath`,
      })
    }
  }
  return issues
}

export function checkCommandRefs(
  file: string,
  text: string,
  scripts: ReadonlySet<string>,
): DocsIssue[] {
  const issues: DocsIssue[] = []
  const lines = splitLines(text)
  for (let index = 0; index < lines.length; index++) {
    for (const match of lines[index]!.matchAll(/\bbun run ([A-Za-z0-9:_][A-Za-z0-9:_-]*)/g)) {
      const name = match[1]!
      if (scripts.has(name)) continue
      issues.push({
        file,
        line: index + 1,
        rule: "command",
        message: `unknown package.json script "${name}" in "bun run ${name}"`,
      })
    }
  }
  return issues
}

export function checkPackageMetadata(
  file: string,
  text: string,
  pkg: PackageMetadata,
): DocsIssue[] {
  const issues: DocsIssue[] = []
  const lines = splitLines(text)
  const expectedTarballName = pkg.name.replace(/^@/, "").replace(/\//g, "-")

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const lineNumber = index + 1

    for (const match of line.matchAll(
      /published\s+(?:to|on)\s+npm\s+as\s+(?:\*\*)?`([^`]+)`(?:\*\*)?/gi,
    )) {
      const name = match[1]!.trim()
      if (name !== pkg.name) {
        issues.push({
          file,
          line: lineNumber,
          rule: "package-name",
          message: `published npm name "${name}" does not match package.json#name "${pkg.name}"`,
        })
      }
    }

    for (const match of line.matchAll(
      /`package\.json#name`\s+(?:as|stays|is|remains|to be)\s+`([^`]+)`/gi,
    )) {
      const name = match[1]!.trim()
      if (name !== pkg.name) {
        issues.push({
          file,
          line: lineNumber,
          rule: "package-name",
          message: `documented package.json#name "${name}" does not match "${pkg.name}"`,
        })
      }
    }

    for (const match of line.matchAll(
      /(?<![A-Za-z0-9@._-])([A-Za-z0-9@._-]+)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz\b/g,
    )) {
      const name = match[1]!
      const version = match[2]!
      if (name !== expectedTarballName) {
        issues.push({
          file,
          line: lineNumber,
          rule: "tarball",
          message:
            `tarball name "${name}-${version}.tgz" does not match ` +
            `"${expectedTarballName}-${pkg.version}.tgz"`,
        })
      } else if (version !== pkg.version) {
        issues.push({
          file,
          line: lineNumber,
          rule: "tarball",
          message:
            `tarball version "${version}" does not match package.json#version "${pkg.version}"`,
        })
      }
    }

    for (const match of line.matchAll(/releases\/download\/v([^/\s)`]+)\//g)) {
      const version = match[1]!
      if (version !== pkg.version) {
        issues.push({
          file,
          line: lineNumber,
          rule: "release-tag",
          message: `release tag "v${version}" does not match package.json#version "${pkg.version}"`,
        })
      }
    }
  }
  return issues
}

function isRepoFileReference(value: string): boolean {
  if (!value || /\s/.test(value)) return false
  if (/[<>*{}?]/.test(value)) return false
  if (value.startsWith("./") || value.startsWith("/") || value.endsWith("/")) return false
  if (value.includes("..")) return false
  return (
    ROOT_FILE_REFERENCES.has(value) ||
    REPO_PATH_PREFIXES.some((prefix) => value.startsWith(prefix))
  )
}

export async function checkLocalFileReferences(
  file: string,
  text: string,
  root: string,
): Promise<DocsIssue[]> {
  const lines = splitLines(text)
  const { fenced } = analyzeFences(lines)
  const issues: DocsIssue[] = []
  for (let index = 0; index < lines.length; index++) {
    if (fenced[index]) continue
    for (const span of inlineCodeSpans(lines[index]!)) {
      const value = span.trim()
      if (!isRepoFileReference(value)) continue
      if (!(await Bun.file(`${root}/${value}`).exists())) {
        issues.push({
          file,
          line: index + 1,
          rule: "file-ref",
          message: `broken local file reference "${value}"`,
        })
      }
    }
  }
  return issues
}

export async function collectDocFiles(root: string): Promise<string[]> {
  const files = ["README.md"]
  const docs: string[] = []
  for await (const name of new Bun.Glob("*.md").scan({ cwd: `${root}/docs` })) {
    docs.push(`docs/${name}`)
  }
  docs.sort()
  files.push(...docs)
  const npmRequest = ".github/npm-name-support-request.md"
  if (await Bun.file(`${root}/${npmRequest}`).exists()) files.push(npmRequest)
  return files
}

export async function checkDocsAtRoot(
  root: string,
): Promise<{ files: string[]; issues: DocsIssue[] }> {
  const files = await collectDocFiles(root)
  const issues: DocsIssue[] = []
  let pkg: PackageMetadata
  try {
    const parsed = JSON.parse(await Bun.file(`${root}/package.json`).text()) as Partial<PackageMetadata>
    if (
      typeof parsed.name !== "string" ||
      typeof parsed.version !== "string" ||
      !parsed.exports ||
      typeof parsed.exports !== "object" ||
      Array.isArray(parsed.exports)
    ) {
      issues.push({
        file: "package.json",
        line: 1,
        rule: "package-json",
        message: "package.json must contain string name/version and an exports object",
      })
      return { files, issues }
    }
    pkg = parsed as PackageMetadata
  } catch (error) {
    issues.push({
      file: "package.json",
      line: 1,
      rule: "package-json",
      message: `package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    })
    return { files, issues }
  }

  const subpaths = exportSubpaths(pkg)
  const scripts = new Set(
    pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts)
      ? Object.keys(pkg.scripts)
      : [],
  )
  for (const file of files) {
    const text = await Bun.file(`${root}/${file}`).text()
    issues.push(...checkCodeFences(file, text))
    issues.push(...checkEnglishOnly(file, text))
    issues.push(...checkTestCounts(file, text))
    issues.push(...checkSubpathRefs(file, text, subpaths))
    issues.push(...checkRootImports(file, text))
    if (pkg.scripts) issues.push(...checkCommandRefs(file, text, scripts))
    issues.push(...checkPackageMetadata(file, text, pkg))
    issues.push(...(await checkMarkdownLinks(file, text, root)))
    issues.push(...(await checkLocalFileReferences(file, text, root)))
  }
  issues.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.rule.localeCompare(b.rule) ||
      a.message.localeCompare(b.message),
  )
  return { files, issues }
}

export async function main(
  root = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, ""),
  log: (message: string) => void = console.log,
  error: (message: string) => void = console.error,
): Promise<number> {
  const { files, issues } = await checkDocsAtRoot(root)
  if (issues.length > 0) {
    for (const issue of issues) {
      error(`${issue.file}:${issue.line}: [${issue.rule}] ${issue.message}`)
    }
    error(`docs: ${issues.length} problem(s)`)
    return 1
  }
  log(`docs: ok (${files.length} markdown files)`)
  return 0
}

if (import.meta.main) process.exit(await main())
