/**
 * Pure anchor resolution/application helpers for the mutation harness.
 *
 * Exact matching is the fast default: the find string must occur exactly once.
 * When it does not occur at all, a conservative indentation/whitespace-normalized
 * fallback matches whole source lines ignoring leading/trailing whitespace,
 * requires a unique match, and re-indents the replacement from the matched
 * source block. Anything ambiguous or unsafe fails closed as stale.
 */

export type AnchorMode = "exact" | "normalized"

export type AnchorFailure =
  | { ok: false; reason: "missing"; occurrences: 0 }
  | { ok: false; reason: "not-unique"; occurrences: number }
  | { ok: false; reason: "ambiguous-normalized"; occurrences: number }
  | { ok: false; reason: "unsafe-replacement"; detail: string }
  | { ok: false; reason: "identical" }

export type AnchorResolution =
  | {
      ok: true
      mode: AnchorMode
      start: number
      end: number
      replacement: string
    }
  | AnchorFailure

export type AppliedAnchor =
  | { ok: true; source: string; mode: AnchorMode }
  | AnchorFailure

type SourceLine = {
  text: string
  start: number
  end: number
  eol: string
}

function splitSourceLines(source: string): SourceLine[] {
  const lines: SourceLine[] = []
  let start = 0
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch !== "\n" && ch !== "\r") continue
    let eol: string = ch
    let next = i + 1
    if (ch === "\r" && source[i + 1] === "\n") {
      eol = "\r\n"
      next = i + 2
    }
    lines.push({ text: source.slice(start, i), start, end: i, eol })
    start = next
    i = next - 1
  }
  if (start < source.length) {
    lines.push({
      text: source.slice(start),
      start,
      end: source.length,
      eol: "",
    })
  }
  return lines
}

function splitAnchorLines(text: string): string[] {
  return text.split(/\r\n|\n|\r/)
}

function leadingWhitespace(line: string): string {
  return /^[ \t]*/.exec(line)![0]
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let index = 0
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count++
    index++
  }
  return count
}

function resolveNormalized(
  source: string,
  find: string,
  replace: string,
): AnchorResolution {
  const sourceLines = splitSourceLines(source)
  const findLines = splitAnchorLines(find)
  const normalizedFind = findLines.map((line) => line.trim())
  const matchCount = findLines.length

  let matchedStart = -1
  let occurrences = 0
  for (let i = 0; i + matchCount <= sourceLines.length; i++) {
    let matches = true
    for (let j = 0; j < matchCount; j++) {
      if (sourceLines[i + j]!.text.trim() !== normalizedFind[j]!) {
        matches = false
        break
      }
    }
    if (!matches) continue
    occurrences++
    if (matchedStart === -1) matchedStart = i
  }

  if (occurrences === 0) return { ok: false, reason: "missing", occurrences: 0 }
  if (occurrences > 1) {
    return { ok: false, reason: "ambiguous-normalized", occurrences }
  }

  const matchedLines = sourceLines.slice(matchedStart, matchedStart + matchCount)
  const indentation = new Map<string, string>()
  for (let j = 0; j < matchCount; j++) {
    const findLine = findLines[j]!
    if (findLine.trim() === "") continue
    const findIndent = leadingWhitespace(findLine)
    const sourceIndent = leadingWhitespace(matchedLines[j]!.text)
    const seen = indentation.get(findIndent)
    if (seen !== undefined && seen !== sourceIndent) {
      return {
        ok: false,
        reason: "unsafe-replacement",
        detail: `inconsistent source indentation for ${JSON.stringify(findIndent)}`,
      }
    }
    indentation.set(findIndent, sourceIndent)
  }

  const replacementLines: string[] = []
  for (const line of splitAnchorLines(replace)) {
    if (line.trim() === "") {
      replacementLines.push("")
      continue
    }
    const replaceIndent = leadingWhitespace(line)
    const exact = indentation.get(replaceIndent)
    if (exact !== undefined) {
      replacementLines.push(exact + line.slice(replaceIndent.length))
      continue
    }

    let prefix: string | null = null
    for (const findIndent of indentation.keys()) {
      if (
        replaceIndent.startsWith(findIndent) &&
        (prefix === null || findIndent.length > prefix.length)
      ) {
        prefix = findIndent
      }
    }
    if (prefix === null) {
      return {
        ok: false,
        reason: "unsafe-replacement",
        detail: `replacement indentation ${JSON.stringify(replaceIndent)} is not derived from the anchor`,
      }
    }
    const mapped = indentation.get(prefix)!
    replacementLines.push(
      mapped + replaceIndent.slice(prefix.length) + line.slice(replaceIndent.length),
    )
  }

  const eol = matchedLines.find((line) => line.eol !== "")?.eol ?? "\n"
  const replacement = replacementLines.join(eol)
  const start = matchedLines[0]!.start
  const end = matchedLines[matchedLines.length - 1]!.end
  if (replacement === source.slice(start, end)) {
    return { ok: false, reason: "identical" }
  }
  return { ok: true, mode: "normalized", start, end, replacement }
}

/** Resolve a mutant anchor without mutating the source. */
export function resolveAnchor(
  source: string,
  find: string,
  replace: string,
): AnchorResolution {
  if (find.length === 0) return { ok: false, reason: "missing", occurrences: 0 }

  const first = source.indexOf(find)
  if (first !== -1) {
    const second = source.indexOf(find, first + 1)
    if (second !== -1) {
      return {
        ok: false,
        reason: "not-unique",
        occurrences: countOccurrences(source, find),
      }
    }
    const end = first + find.length
    if (source.slice(first, end) === replace) {
      return { ok: false, reason: "identical" }
    }
    return { ok: true, mode: "exact", start: first, end, replacement: replace }
  }

  return resolveNormalized(source, find, replace)
}

/** Apply a mutant anchor at exact source offsets, preserving all other text. */
export function applyAnchor(
  source: string,
  find: string,
  replace: string,
): AppliedAnchor {
  const resolution = resolveAnchor(source, find, replace)
  if (!resolution.ok) return resolution
  const next =
    source.slice(0, resolution.start) +
    resolution.replacement +
    source.slice(resolution.end)
  return { ok: true, source: next, mode: resolution.mode }
}
