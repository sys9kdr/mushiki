import { describe, expect, test } from "bun:test"
import { applyAnchor, resolveAnchor } from "./mutation-anchors.ts"

describe("mutation anchor resolution", () => {
  test("resolves and applies an exact unique match at exact offsets", () => {
    const source = "before\nconst value = 1\nafter\n"
    const find = "const value = 1"
    const replace = "const value = 2"
    const start = source.indexOf(find)
    expect(resolveAnchor(source, find, replace)).toEqual({
      ok: true,
      mode: "exact",
      start,
      end: start + find.length,
      replacement: replace,
    })
    expect(applyAnchor(source, find, replace)).toEqual({
      ok: true,
      mode: "exact",
      source: "before\nconst value = 2\nafter\n",
    })
  })

  test("prefers an exact match even when normalized matching would be ambiguous", () => {
    const source = "  foo()\nfoo()\n"
    const resolution = resolveAnchor(source, "  foo()", "  bar()")
    expect(resolution.ok).toBe(true)
    if (!resolution.ok) return
    expect(resolution.mode).toBe("exact")
    expect(resolution.start).toBe(0)
    expect(resolution.end).toBe("  foo()".length)
    expect(resolution.replacement).toBe("  bar()")
  })

  test("rejects non-unique exact matches, including overlapping occurrences", () => {
    expect(resolveAnchor("x = 1\nx = 1\n", "x = 1", "x = 2")).toEqual({
      ok: false,
      reason: "not-unique",
      occurrences: 2,
    })
    expect(resolveAnchor("aaa", "aa", "b")).toEqual({
      ok: false,
      reason: "not-unique",
      occurrences: 2,
    })
    expect(applyAnchor("x = 1\nx = 1\n", "x = 1", "x = 2")).toEqual({
      ok: false,
      reason: "not-unique",
      occurrences: 2,
    })
  })

  test("reports missing and empty anchors", () => {
    expect(resolveAnchor("const a = 1\n", "const b = 2", "const b = 3")).toEqual({
      ok: false,
      reason: "missing",
      occurrences: 0,
    })
    expect(resolveAnchor("const a = 1\n", "", "x")).toEqual({
      ok: false,
      reason: "missing",
      occurrences: 0,
    })
    expect(applyAnchor("const a = 1\n", "const b = 2", "const b = 3")).toEqual({
      ok: false,
      reason: "missing",
      occurrences: 0,
    })
  })

  test("rejects an identical replacement", () => {
    expect(resolveAnchor("const a = 1\n", "const a = 1", "const a = 1")).toEqual({
      ok: false,
      reason: "identical",
    })
    expect(applyAnchor("const a = 1\n", "const a = 1", "const a = 1")).toEqual({
      ok: false,
      reason: "identical",
    })
    expect(resolveAnchor("foo()\n", "  foo()", "  foo()")).toEqual({
      ok: false,
      reason: "identical",
    })
  })

  test("falls back to normalized matching for a reindented multi-line block", () => {
    const source = [
      "function demo() {",
      "        if (ready) {",
      "          run()",
      "          return",
      "        }",
      "}",
      "",
    ].join("\n")
    const find = [
      "    if (ready) {",
      "      run()",
      "      return",
      "    }",
    ].join("\n")
    const replace = [
      "    if (ready) {",
      "      run()",
      "    }",
    ].join("\n")
    const start = source.indexOf("        if (ready) {")
    const end = source.indexOf("        }") + "        }".length
    const resolution = resolveAnchor(source, find, replace)
    expect(resolution).toEqual({
      ok: true,
      mode: "normalized",
      start,
      end,
      replacement: [
        "        if (ready) {",
        "          run()",
        "        }",
      ].join("\n"),
    })
    expect(applyAnchor(source, find, replace)).toEqual({
      ok: true,
      mode: "normalized",
      source: [
        "function demo() {",
        "        if (ready) {",
        "          run()",
        "        }",
        "}",
        "",
      ].join("\n"),
    })
  })

  test("normalizes single-line indentation and trailing whitespace", () => {
    const source = "head\n\tif (x) return 1   \ntail\n"
    const resolution = resolveAnchor(source, "  if (x) return 1", "  if (x) return 2")
    expect(resolution.ok).toBe(true)
    if (!resolution.ok) return
    expect(resolution.mode).toBe("normalized")
    expect(resolution.replacement).toBe("\tif (x) return 2")
    expect(applyAnchor(source, "  if (x) return 1", "  if (x) return 2")).toEqual({
      ok: true,
      mode: "normalized",
      source: "head\n\tif (x) return 2\ntail\n",
    })
  })

  test("preserves blank lines and maps deeper replacement indentation", () => {
    const source = "    alpha()\n    beta()\n"
    const resolution = resolveAnchor(
      source,
      "  alpha()\n  beta()",
      "  alpha()\n\n    gamma()",
    )
    expect(resolution.ok).toBe(true)
    if (!resolution.ok) return
    expect(resolution.replacement).toBe("    alpha()\n\n      gamma()")
  })

  test("preserves CRLF line endings in normalized replacements", () => {
    const source = "head\r\n    foo\r\n    bar\r\n    tail\r\n"
    const find = "  foo\n  bar"
    const replace = "  foo\n  baz\n  qux"
    expect(resolveAnchor(source, find, replace)).toEqual({
      ok: true,
      mode: "normalized",
      start: source.indexOf("    foo"),
      end: source.indexOf("    bar") + "    bar".length,
      replacement: "    foo\r\n    baz\r\n    qux",
    })
    expect(applyAnchor(source, find, replace)).toEqual({
      ok: true,
      mode: "normalized",
      source: "head\r\n    foo\r\n    baz\r\n    qux\r\n    tail\r\n",
    })
  })

  test("handles CR-only line endings", () => {
    const source = "head\r  foo\r  bar\rtail\r"
    const resolution = resolveAnchor(source, "  foo\n  bar", "  foo\n  bar2")
    expect(resolution.ok).toBe(true)
    if (!resolution.ok) return
    expect(resolution.mode).toBe("normalized")
    expect(resolution.replacement).toBe("  foo\r  bar2")
  })

  test("defaults to LF when a normalized block has no line ending", () => {
    const resolution = resolveAnchor("foo()", "  foo()", "  foo()\n  bar()")
    expect(resolution).toEqual({
      ok: true,
      mode: "normalized",
      start: 0,
      end: 5,
      replacement: "foo()\nbar()",
    })
  })

  test("rejects ambiguous normalized matches", () => {
    const source = "    dup()\n      dup()\n"
    expect(resolveAnchor(source, "\tdup()", "\tchanged()")).toEqual({
      ok: false,
      reason: "ambiguous-normalized",
      occurrences: 2,
    })
    expect(applyAnchor(source, "\tdup()", "\tchanged()")).toEqual({
      ok: false,
      reason: "ambiguous-normalized",
      occurrences: 2,
    })
  })

  test("rejects normalized matches whose replacement indentation is unsafe", () => {
    expect(resolveAnchor("foo()\n", "  foo()", " bar()")).toEqual({
      ok: false,
      reason: "unsafe-replacement",
      detail: 'replacement indentation " " is not derived from the anchor',
    })
  })

  test("rejects inconsistent source indentation in a normalized match", () => {
    expect(resolveAnchor("a\n  b\n", "    a\n    b", "    a\n    c")).toEqual({
      ok: false,
      reason: "unsafe-replacement",
      detail: 'inconsistent source indentation for "    "',
    })
  })

  test("applies a replacement only once and preserves surrounding text", () => {
    const source = "line 1\nline 2\nline 3\nline 4\n"
    expect(applyAnchor(source, "line 2\nline 3", "LINE 2\nLINE 3")).toEqual({
      ok: true,
      mode: "exact",
      source: "line 1\nLINE 2\nLINE 3\nline 4\n",
    })
  })
})
