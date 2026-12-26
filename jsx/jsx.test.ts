import { describe, expect, test } from "bun:test"
import {
  Fragment,
  Suspense,
  html,
  htmlResponse,
  jsx,
  jsxs,
  markdown,
  raw,
  renderToReadableStream,
  renderToString,
  type JsxElement,
  type SuspenseProps,
  type SyncNode,
} from "./index.ts"

const decoder = new TextDecoder()

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return await new Response(stream).text()
}

describe("jsx runtime basics", () => {
  test("jsx and jsxs build elements, preserve key, and render children", () => {
    const node = jsx("div", { id: "a", children: "hi" }, "k")
    expect(node.key).toBe("k")
    expect(renderToString(node)).toBe('<div id="a">hi</div>')
    expect(renderToString(jsxs("div", { children: ["a", "b"] }))).toBe("<div>ab</div>")
    expect(renderToString(jsx("div", null))).toBe("<div></div>")
    expect(renderToString(jsx("div", { key: "x", children: "k" }))).toBe("<div>k</div>")
  })

  test("props validation and element type validation", () => {
    expect(() => jsx("div", [] as any)).toThrow("JSX props must be an object")
    expect(() => jsx("div", "x" as any)).toThrow("JSX props must be an object")
    expect(() => renderToString(jsx("div x", {}))).toThrow("Invalid JSX tag name")
    expect(() => renderToString(jsx("", {}))).toThrow("Invalid JSX tag name")
    expect(() => renderToString(jsx("1div", {}))).toThrow("Invalid JSX tag name")
    expect(() => renderToString(jsx(Symbol("bad") as any, {}))).toThrow(
      "Invalid JSX element type",
    )
  })

  test("primitives, nested arrays, fragments, and custom tags", () => {
    expect(renderToString("a < b & c")).toBe("a &lt; b &amp; c")
    expect(renderToString(42)).toBe("42")
    expect(renderToString(42n)).toBe("42")
    expect(renderToString(null)).toBe("")
    expect(renderToString(undefined)).toBe("")
    expect(renderToString(true)).toBe("")
    expect(renderToString(false)).toBe("")
    expect(
      renderToString(
        jsx("div", {
          children: [null, false, true, undefined, "a", 1, 2n, ["b", jsx("i", { children: "c" })]],
        }),
      ),
    ).toBe("<div>a12b<i>c</i></div>")
    expect(
      renderToString(
        jsx(Fragment, {
          children: ["a", jsx("b", { children: "c" })],
        }),
      ),
    ).toBe("a<b>c</b>")
    expect(renderToString(jsx(Fragment, null))).toBe("")
    expect(renderToString(jsx("my-widget", { children: "x" }))).toBe(
      "<my-widget>x</my-widget>",
    )
    expect(
      renderToString(
        jsx("svg", {
          viewBox: "0 0 10 10",
          children: jsx("path", { d: "M0 0" }),
        }),
      ),
    ).toBe('<svg viewBox="0 0 10 10"><path d="M0 0"></path></svg>')
  })

  test("rejects unsupported children and async nodes in sync rendering", () => {
    expect(() => renderToString((() => {}) as any)).toThrow("Unsupported JSX child: function")
    expect(() => renderToString({ foo: 1 } as any)).toThrow("Unsupported JSX child")
    expect(() => renderToString(Symbol("x") as any)).toThrow("Unsupported JSX child: symbol")
    expect(() => renderToString(Promise.resolve("x") as any)).toThrow(
      "Async JSX nodes are not supported",
    )
    expect(() => renderToString(jsx((async () => "x") as any, {}))).toThrow(
      "Async JSX nodes are not supported",
    )
  })
})

describe("escaping and raw opt-in", () => {
  test("text and attribute values are escaped with Bun.escapeHTML", () => {
    const payload = `<script>alert("x")</script>&'`
    expect(renderToString(jsx("p", { title: payload, children: payload }))).toBe(
      `<p title="${Bun.escapeHTML(payload)}">${Bun.escapeHTML(payload)}</p>`,
    )
    expect(renderToString(jsx("p", { children: "</script><img src=x onerror=alert(1)>" }))).toBe(
      "<p>&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;</p>",
    )
  })

  test("attribute names are validated and skipped when unsafe", () => {
    expect(
      renderToString(
        jsx("div", {
          "bad name": "x",
          "x=y": "z",
          'onclick="': "no",
          id: "ok",
        }),
      ),
    ).toBe('<div id="ok"></div>')
  })

  test("raw() and dangerouslySetInnerHTML are explicit opt-ins", () => {
    expect(renderToString(raw("<b>ok</b>"))).toBe("<b>ok</b>")
    expect(renderToString(jsx("div", { children: raw("<b>ok</b>") }))).toBe(
      "<div><b>ok</b></div>",
    )
    expect(
      renderToString(jsx("div", { dangerouslySetInnerHTML: { __html: "<b>ok</b>" } })),
    ).toBe("<div><b>ok</b></div>")
    expect(
      renderToString(
        jsx("div", {
          dangerouslySetInnerHTML: { __html: "<b>ok</b>" },
          children: null,
        }),
      ),
    ).toBe("<div><b>ok</b></div>")
    expect(
      renderToString(jsx("div", { dangerouslySetInnerHTML: null as any, children: "safe" })),
    ).toBe("<div>safe</div>")
    expect(() =>
      renderToString(
        jsx("div", {
          dangerouslySetInnerHTML: { __html: "<b>x</b>" },
          children: "both",
        }),
      ),
    ).toThrow("Can only set one of `children` or `props.dangerouslySetInnerHTML`.")
    expect(() =>
      renderToString(jsx("div", { dangerouslySetInnerHTML: { __html: 1 } as any })),
    ).toThrow("dangerouslySetInnerHTML must be an object with a string __html property")
    expect(() => raw(1 as any)).toThrow("raw() expects a string")
    expect(raw("<b>x</b>").toString()).toBe("<b>x</b>")
  })

  test("script and style raw-text contexts cannot be closed by text children", () => {
    const script = renderToString(
      jsx("script", {
        children: "</script><img src=x onerror=alert(1)><!--",
      }),
    )
    expect(script).toBe(
      "<script>\\u003c/script><img src=x onerror=alert(1)>\\u003c!--</script>",
    )
    expect(script.match(/<\/script>/g)).toHaveLength(1)
    expect(renderToString(jsx("SCRIPT", { children: "</SCRIPT>" }))).toBe(
      "<SCRIPT>\\u003c/SCRIPT></SCRIPT>",
    )
    expect(renderToString(jsx("script", { children: "if (a < b) run()" }))).toBe(
      "<script>if (a < b) run()</script>",
    )

    const json = JSON.stringify({ html: "</script><!--" })
    const rendered = renderToString(jsx("script", { children: json }))
    expect(rendered).toContain("\\u003c/script>")
    expect(rendered).toContain("\\u003c!--")
    const inner = rendered.slice("<script>".length, -"</script>".length)
    expect(JSON.parse(inner)).toEqual({ html: "</script><!--" })

    const style = renderToString(
      jsx("style", { children: "</style><script>alert(1)</script><!--" }),
    )
    expect(style).toBe("<style>\\3c /style><script>alert(1)</script>\\3c !--</style>")
    expect(style.match(/<\/style>/g)).toHaveLength(1)

    expect(() =>
      renderToString(jsx("script", { children: jsx("b", { children: "x" }) })),
    ).toThrow("JSX elements are not allowed inside <script>")
    expect(() =>
      renderToString(jsx("style", { children: [jsx("b", { children: "x" })] })),
    ).toThrow("JSX elements are not allowed inside <style>")
    expect(() =>
      renderToString(jsx("script", { children: jsx(() => jsx("b", {}), {}) })),
    ).toThrow("JSX elements are not allowed inside <script>")
    expect(
      renderToString(jsx("script", { children: jsx(() => "</script>", {}) })),
    ).toBe("<script>\\u003c/script></script>")
    expect(
      renderToString(jsx("script", { children: jsx(Fragment, { children: "</script>" }) })),
    ).toBe("<script>\\u003c/script></script>")
    expect(renderToString(jsx("script", { children: raw("window.x=1") }))).toBe(
      "<script>window.x=1</script>",
    )
    expect(
      renderToString(jsx("script", { dangerouslySetInnerHTML: { __html: "window.x=1" } })),
    ).toBe("<script>window.x=1</script>")
  })
})

describe("attributes and elements", () => {
  test("normalizes aliases, handles booleans, skips nullish values", () => {
    expect(
      renderToString(
        jsx("label", {
          className: "a b",
          htmlFor: "field",
          tabIndex: 2,
          "data-x": "<&>",
          "aria-hidden": true,
          "data-flag": false,
          hidden: false,
          disabled: true,
          readOnly: true,
          title: undefined,
          id: null,
          ref: () => {},
          onClick: () => {},
          children: "x",
        }),
      ),
    ).toBe(
      '<label class="a b" for="field" tabindex="2" data-x="&lt;&amp;&gt;" aria-hidden="true" data-flag="false" disabled="" readonly="">x</label>',
    )
    expect(renderToString(jsx("div", { "aria-hidden": false }))).toBe(
      '<div aria-hidden="false"></div>',
    )
    expect(renderToString(jsx("button", { onclick: "alert(1)" }))).toBe(
      '<button onclick="alert(1)"></button>',
    )
    expect(() => renderToString(jsx("div", { foo: () => {} }))).toThrow(
      "Invalid prop 'foo' of type 'function' supplied to <div>",
    )
  })

  test("arrays, object attributes, and async attributes", () => {
    expect(renderToString(jsx("div", { class: ["a", false, null, "b", 1] }))).toBe(
      '<div class="a b 1"></div>',
    )
    expect(
      renderToString(jsx("div", { "data-x": { toString: () => "<x>" } })),
    ).toBe('<div data-x="&lt;x&gt;"></div>')
    expect(renderToString(jsx("div", { "data-n": 7 }))).toBe('<div data-n="7"></div>')
    expect(() =>
      renderToString(jsx("div", { title: Promise.resolve("x") as any })),
    ).toThrow("Async attribute 'title' is not supported")
  })

  test("style strings and objects serialize predictably", () => {
    expect(renderToString(jsx("div", { style: 'color:"red"><' }))).toBe(
      '<div style="color:&quot;red&quot;&gt;&lt;"></div>',
    )
    expect(
      renderToString(
        jsx("div", {
          style: {
            color: "red",
            fontSize: 12,
            zIndex: 2,
            opacity: 0.5,
            fontWeight: 700,
            "--gap": "4px",
            marginTop: 0,
            background: "url(a;b)",
            padding: "1px;color:blue",
            border: "1px < solid",
            lineHeight: "1.2",
            content: "a\tb",
            display: "block",
            badKey: { toString: () => "x" } as any,
            broken: true,
            skipped: null,
            skipped2: false,
            inf: Infinity,
            "bad key": "x",
          },
        }),
      ),
    ).toBe(
      '<div style="color:red;font-size:12px;z-index:2;opacity:0.5;font-weight:700;--gap:4px;margin-top:0px;line-height:1.2;display:block"></div>',
    )
    expect(renderToString(jsx("div", { style: {} }))).toBe('<div style=""></div>')
  })

  test("void elements are self-closing and reject children", () => {
    expect(renderToString(jsx("br", null))).toBe("<br/>")
    expect(renderToString(jsx("img", { src: "<x>", alt: "a" }))).toBe(
      '<img src="&lt;x&gt;" alt="a"/>',
    )
    expect(renderToString(jsx("input", { children: null }))).toBe("<input/>")
    expect(renderToString(jsx("input", { children: [] }))).toBe("<input/>")
    expect(renderToString(jsx("input", { children: [null, false] }))).toBe("<input/>")
    expect(() => renderToString(jsx("br", { children: "x" }))).toThrow(
      "Void element <br> cannot have children",
    )
    expect(() =>
      renderToString(jsx("br", { dangerouslySetInnerHTML: { __html: "x" } })),
    ).toThrow("Void element <br> cannot have inner HTML")
  })

  test("components receive props and children and can return any renderable", () => {
    function Box(props: { title: string; children?: SyncNode }) {
      return jsx("section", {
        "data-title": props.title,
        children: [jsx("h1", { children: props.title }), props.children],
      })
    }
    expect(
      renderToString(jsx(Box, { title: "Hello <x>", children: jsx("p", { children: "body" }) })),
    ).toBe(
      '<section data-title="Hello &lt;x&gt;"><h1>Hello &lt;x&gt;</h1><p>body</p></section>',
    )
    expect(renderToString(jsx(() => null, {}))).toBe("")
    expect(renderToString(jsx(() => ["a", "b"], {}))).toBe("ab")
    expect(renderToString(jsx(() => 3, {}))).toBe("3")
    expect(renderToString(jsx(() => jsx("i", { children: "x" }), {}))).toBe("<i>x</i>")
    expect(() => renderToString(jsx((() => ({ bad: true })) as any, {}))).toThrow(
      "Unsupported JSX child",
    )
  })
})

describe("html tagged template", () => {
  test("escapes interpolated values and preserves trusted results", () => {
    const inner = html`<b>${"x&y"}</b>`
    expect(inner.toString()).toBe("<b>x&amp;y</b>")
    const page = html`<div class="box">${inner}${raw("<i>y</i>")}${jsx("span", {
      children: "<z>",
    })}${["a", "<b>", 1, 2n, null, false, true]}</div>`
    expect(page.toString()).toBe(
      "<div class=\"box\"><b>x&amp;y</b><i>y</i><span>&lt;z&gt;</span>a&lt;b&gt;12</div>",
    )
    expect(renderToString(html`<p>${"<script>"}</p>`)).toBe("<p>&lt;script&gt;</p>")
    expect(renderToString(jsx("div", { children: inner }))).toBe("<div><b>x&amp;y</b></div>")
    expect(html`<p>${null}${undefined}${false}</p>`.toString()).toBe("<p></p>")
  })

  test("rejects unsupported interpolation values", () => {
    expect(() => html`<p>${Promise.resolve("x")}</p>`).toThrow(
      "Async values are not supported by html()",
    )
    expect(() => html`<p>${() => "x"}</p>`).toThrow("Unsupported value in html template")
    expect(() => html`<p>${{ bad: true }}</p>`).toThrow("Unsupported value in html template")
  })
})

describe("htmlResponse", () => {
  test("returns a Response with HTML content type and supports init overrides", async () => {
    const res = htmlResponse(jsx("p", { children: "<x>" }))
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(await res.text()).toBe("<p>&lt;x&gt;</p>")

    const custom = htmlResponse(html`<p>${"ok"}</p>`, {
      status: 201,
      statusText: "Created",
      headers: { "x-a": "1", "content-type": "text/plain" },
    })
    expect(custom.status).toBe(201)
    expect(custom.statusText).toBe("Created")
    expect(custom.headers.get("x-a")).toBe("1")
    expect(custom.headers.get("content-type")).toBe("text/plain")
    expect(await custom.text()).toBe("<p>ok</p>")

    expect(htmlResponse("a < b").headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    )
    expect(await htmlResponse("a < b").text()).toBe("a &lt; b")
  })

  test("respects null-body statuses and HEAD body rules", async () => {
    for (const status of [101, 204, 205, 304]) {
      const res = htmlResponse(jsx("p", { children: "ignored" }), { status })
      expect(res.status).toBe(status)
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
      expect(await res.text()).toBe("")
    }

    let rendered = false
    function SideEffect() {
      rendered = true
      return "x"
    }
    const noContent = htmlResponse(jsx(SideEffect, {}), { status: 204 })
    expect(rendered).toBe(false)
    expect(await noContent.text()).toBe("")

    const get = htmlResponse(jsx("p", { children: "é" }))
    const getBody = await get.text()
    const head = htmlResponse(jsx("p", { children: "é" }), { method: "HEAD" })
    expect(head.status).toBe(200)
    expect(head.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(head.headers.get("content-length")).toBe(
      String(new TextEncoder().encode(getBody).byteLength),
    )
    expect(await head.text()).toBe("")

    const lowerHead = htmlResponse("x", { method: "head", headers: { "content-length": "99" } })
    expect(lowerHead.headers.get("content-length")).toBe("99")
    expect(await lowerHead.text()).toBe("")

    expect(() => htmlResponse("x", null as any)).toThrow(
      "htmlResponse init must be an object",
    )
  })
})

describe("markdown", () => {
  test("renders markdown as raw HTML with parser options", async () => {
    const md = markdown("**hi**")
    expect(md.toString()).toBe("<p><strong>hi</strong></p>\n")
    expect(renderToString(md)).toBe("<p><strong>hi</strong></p>\n")
    expect(renderToString(jsx("div", { children: markdown("**hi**") }))).toBe(
      "<div><p><strong>hi</strong></p>\n</div>",
    )
    expect(renderToString(markdown("# Hello", { headings: { ids: true } }))).toBe(
      '<h1 id="hello">Hello</h1>\n',
    )
    expect(await htmlResponse(markdown("`code`")).text()).toBe(
      "<p><code>code</code></p>\n",
    )
    expect(() => markdown(1 as any)).toThrow("markdown() expects a string")
  })

  test("documents the unsanitized raw HTML caveat", () => {
    const rawHtml = markdown("<script>alert(1)</script>")
    expect(rawHtml.toString()).toContain("<script>alert(1)</script>")
    expect(
      markdown("<script>alert(1)</script>", { noHtmlBlocks: true, noHtmlSpans: true }).toString(),
    ).toBe("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>\n")
  })
})

describe("renderToReadableStream", () => {
  test("matches renderToString for sync trees and supports raw/void/script/style", async () => {
    const cases: SyncNode[] = [
      "a < b",
      1,
      2n,
      null,
      false,
      raw("<b>raw</b>"),
      jsx("div", { children: ["a", jsx("span", { children: "<x>" }), 3] }),
      jsx("div", { dangerouslySetInnerHTML: { __html: "<i>inner</i>" } }),
      jsx("br", null),
      jsx("script", { children: "</script>" }),
      jsx("script", { children: jsx(() => "</script>", {}) }),
      jsx("style", { children: "</style>" }),
    ]
    for (const node of cases) {
      expect(await readAll(renderToReadableStream(node))).toBe(renderToString(node))
    }
    expect(await readAll(renderToReadableStream(jsx(Fragment, { children: ["a", "b"] })))).toBe(
      "ab",
    )
    expect(await readAll(renderToReadableStream(jsx(() => null, {})))).toBe("")
    expect(await readAll(renderToReadableStream(jsx(() => "sync", {})))).toBe("sync")
    expect(
      await readAll(renderToReadableStream(jsx("div", { children: Promise.resolve("p") as any }))),
    ).toBe("<div>p</div>")
  })

  test("streams prefix output before an async component resolves", async () => {
    let resolve!: (node: SyncNode) => void
    const gate = new Promise<SyncNode>((r) => {
      resolve = r
    })
    async function Slow() {
      return gate
    }
    const stream = renderToReadableStream(
      jsx("div", { children: ["a", jsx(Slow, null), "c"] }),
    )
    const reader = stream.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    const firstText = decoder.decode(first.value)
    expect(firstText).toContain("<div>a")
    resolve(jsx("b", { children: "!" }))
    let rest = ""
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      rest += decoder.decode(chunk.value, { stream: true })
    }
    rest += decoder.decode()
    expect(firstText + rest).toBe("<div>a<b>!</b>c</div>")
  })

  test("awaits promise children and async components returning arrays", async () => {
    const asyncComp = async () => ["<", jsx("b", { children: "ok" }), ">"]
    expect(
      await readAll(renderToReadableStream(jsx("div", { children: jsx(asyncComp as any, {}) }))),
    ).toBe("<div>&lt;<b>ok</b>&gt;</div>")
  })

  test("propagates sync and async render errors", async () => {
    function Thrower(): SyncNode {
      throw new Error("boom")
    }
    await expect(readAll(renderToReadableStream(jsx(Thrower, {})))).rejects.toThrow("boom")
    async function Rejecter() {
      throw new Error("async boom")
    }
    await expect(readAll(renderToReadableStream(jsx(Rejecter as any, {})))).rejects.toThrow(
      "async boom",
    )
    const invalid: [unknown, string][] = [
      [() => "x", "Unsupported JSX child: function"],
      [{ foo: 1 }, "Unsupported JSX child"],
      [jsx(Symbol("bad") as any, {}), "Invalid JSX element type"],
      [jsx("div x", {}), "Invalid JSX tag name"],
      [jsx("br", { children: "x" }), "Void element <br> cannot have children"],
      [
        jsx("br", { dangerouslySetInnerHTML: { __html: "x" } }),
        "Void element <br> cannot have inner HTML",
      ],
      [
        jsx("script", { children: jsx("b", { children: "x" }) }),
        "JSX elements are not allowed inside <script>",
      ],
      [
        jsx("script", { children: jsx(() => jsx("b", { children: "x" }), {}) }),
        "JSX elements are not allowed inside <script>",
      ],
      [
        jsx("style", { children: jsx("b", { children: "x" }) }),
        "JSX elements are not allowed inside <style>",
      ],
      [
        jsx("div", { title: Promise.resolve("x") as any }),
        "Async attribute 'title' is not supported",
      ],
    ]
    for (const [node, message] of invalid) {
      await expect(readAll(renderToReadableStream(node as any))).rejects.toThrow(message)
    }
    expect(() => renderToReadableStream("x", null as any)).toThrow(
      "renderToReadableStream options must be an object",
    )
  })

  test("cancelling stops output and ignores late rejections without leaking timers", async () => {
    let reject!: (error: Error) => void
    const gate = new Promise<SyncNode>((_, r) => {
      reject = r
    })
    async function Slow() {
      return gate
    }
    const stream = renderToReadableStream(jsx("div", { children: ["a", jsx(Slow, null), "b"] }))
    const reader = stream.getReader()
    const first = await reader.read()
    expect(decoder.decode(first.value)).toContain("<div>a")
    await reader.cancel()
    reject(new Error("late failure"))
    await Bun.sleep(1)
    await reader.closed
    expect((await reader.read()).done).toBe(true)
  })

  test("supports AbortSignal pre-abort and mid-render abort", async () => {
    const pre = new AbortController()
    pre.abort(new Error("stopped before start"))
    await expect(
      readAll(renderToReadableStream(jsx("div", {}), { signal: pre.signal })),
    ).rejects.toThrow("stopped before start")

    let resolve!: (node: SyncNode) => void
    const gate = new Promise<SyncNode>((r) => {
      resolve = r
    })
    async function Slow() {
      return gate
    }
    const controller = new AbortController()
    const stream = renderToReadableStream(
      jsx("div", { children: ["a", jsx(Slow, null), "b"] }),
      { signal: controller.signal },
    )
    const reader = stream.getReader()
    const first = await reader.read()
    expect(decoder.decode(first.value)).toContain("<div>a")
    controller.abort(new Error("mid-render stop"))
    await expect(reader.read()).rejects.toThrow("mid-render stop")
    resolve(jsx("b", {}))
    await Bun.sleep(1)

    const completed = new AbortController()
    expect(
      await readAll(renderToReadableStream("ok", { signal: completed.signal })),
    ).toBe("ok")
    completed.abort()
  })
})

describe("Suspense", () => {
  test("renders synchronous children inline and rejects async children in renderToString", async () => {
    const props: SuspenseProps = {
      fallback: jsx("p", { children: "loading" }),
      children: jsx("span", { children: "ready" }),
    }
    expect(Suspense(props)).toBe(props.children)
    expect(renderToString(jsx(Suspense, props))).toBe("<span>ready</span>")
    expect(await readAll(renderToReadableStream(jsx(Suspense, props)))).toBe(
      "<span>ready</span>",
    )
    expect(renderToString(jsx(Suspense, { fallback: "loading" }))).toBe("")
    expect(() =>
      renderToString(
        jsx(Suspense, {
          fallback: "loading",
          children: Promise.resolve("x") as any,
        }),
      ),
    ).toThrow("Async JSX nodes are not supported")
    expect(() =>
      renderToString(
        jsx(Suspense, {
          fallback: "loading",
          children: jsx((async () => "x") as any, {}),
        }),
      ),
    ).toThrow("Async JSX nodes are not supported")
  })

  test("flushes fallback and later sync output before an earlier boundary resolves", async () => {
    let resolve!: (node: SyncNode) => void
    const gate = new Promise<SyncNode>((r) => {
      resolve = r
    })
    async function Slow() {
      return gate
    }
    const stream = renderToReadableStream(
      jsx("div", {
        children: [
          "before",
          jsx(Suspense, {
            fallback: jsx("p", { children: "loading" }),
            children: jsx(Slow, null),
          }),
          "after",
        ],
      }),
    )
    const reader = stream.getReader()
    const first = decoder.decode((await reader.read()).value)
    expect(first).toBe(
      '<div>before<template id="mushiki-t-1"></template>' +
        '<span id="mushiki-b-1"><p>loading</p></span>after</div>',
    )
    resolve(jsx("b", { children: "done" }))
    let rest = ""
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      rest += decoder.decode(chunk.value, { stream: true })
    }
    rest += decoder.decode()
    expect(rest).toContain('<template id="mushiki-t-1"><b>done</b></template>')
    expect(rest).toContain('document.getElementById("mushiki-t-1")')
    expect(rest).toContain('document.getElementById("mushiki-b-1")')
    expect(rest).toContain("p.replaceWith(t.content)")
  })

  test("streams parallel boundaries out of order with unique ids", async () => {
    let resolveFirst!: (node: SyncNode) => void
    let resolveSecond!: (node: SyncNode) => void
    const firstGate = new Promise<SyncNode>((r) => {
      resolveFirst = r
    })
    const secondGate = new Promise<SyncNode>((r) => {
      resolveSecond = r
    })
    async function SlowFirst() {
      return firstGate
    }
    async function SlowSecond() {
      return secondGate
    }
    const stream = renderToReadableStream(
      jsx("div", {
        children: [
          jsx(Suspense, { fallback: "one", children: jsx(SlowFirst, null) }),
          jsx(Suspense, { fallback: "two", children: jsx(SlowSecond, null) }),
        ],
      }),
    )
    const reader = stream.getReader()
    const first = decoder.decode((await reader.read()).value)
    expect(first).toBe(
      '<div><template id="mushiki-t-1"></template><span id="mushiki-b-1">one</span>' +
        '<template id="mushiki-t-2"></template><span id="mushiki-b-2">two</span></div>',
    )
    resolveSecond(jsx("b", { children: "second" }))
    const second = decoder.decode((await reader.read()).value)
    expect(second).toContain('<template id="mushiki-t-2"><b>second</b></template>')
    expect(second).not.toContain("mushiki-t-1")
    resolveFirst(jsx("i", { children: "first" }))
    let rest = ""
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      rest += decoder.decode(chunk.value, { stream: true })
    }
    rest += decoder.decode()
    expect(rest).toContain('<template id="mushiki-t-1"><i>first</i></template>')
    expect(rest).not.toContain("mushiki-t-2")
  })

  test("streams nested boundaries after parent content is emitted", async () => {
    let resolveOuter!: (node: SyncNode) => void
    let resolveInner!: (node: SyncNode) => void
    const outerGate = new Promise<SyncNode>((r) => {
      resolveOuter = r
    })
    const innerGate = new Promise<SyncNode>((r) => {
      resolveInner = r
    })
    async function Outer() {
      return outerGate
    }
    async function Inner() {
      return innerGate
    }
    const stream = renderToReadableStream(
      jsx(Suspense, {
        fallback: "outer-fallback",
        children: jsx(Outer, null),
      }),
    )
    const reader = stream.getReader()
    expect(decoder.decode((await reader.read()).value)).toBe(
      '<template id="mushiki-t-1"></template><span id="mushiki-b-1">outer-fallback</span>',
    )
    resolveOuter(
      jsx("section", {
        children: [
          "outer",
          jsx(Suspense, {
            fallback: "inner-fallback",
            children: jsx(Inner, null),
          }),
        ],
      }),
    )
    const outerChunk = decoder.decode((await reader.read()).value)
    expect(outerChunk).toContain(
      '<template id="mushiki-t-1"><section>outer' +
        '<template id="mushiki-t-2"></template>' +
        '<span id="mushiki-b-2">inner-fallback</span></section></template>',
    )
    expect(outerChunk).toContain('document.getElementById("mushiki-t-1")')
    expect(outerChunk).not.toContain('document.getElementById("mushiki-t-2")')
    resolveInner(jsx("b", { children: "inner" }))
    const innerChunk = decoder.decode((await reader.read()).value)
    expect(innerChunk).toContain('<template id="mushiki-t-2"><b>inner</b></template>')
    expect(innerChunk).toContain('document.getElementById("mushiki-t-2")')
    expect((await reader.read()).done).toBe(true)
  })

  test("nested boundary inside a synchronous parent streams independently", async () => {
    let resolveInner!: (node: SyncNode) => void
    const innerGate = new Promise<SyncNode>((r) => {
      resolveInner = r
    })
    async function Inner() {
      return innerGate
    }
    const stream = renderToReadableStream(
      jsx("div", {
        children: [
          "a",
          jsx(Suspense, {
            fallback: "loading",
            children: jsx(Inner, null),
          }),
          "b",
        ],
      }),
    )
    const reader = stream.getReader()
    expect(decoder.decode((await reader.read()).value)).toBe(
      '<div>a<template id="mushiki-t-1"></template>' +
        '<span id="mushiki-b-1">loading</span>b</div>',
    )
    resolveInner(jsx("em", { children: "ok" }))
    const rest = decoder.decode((await reader.read()).value)
    expect(rest).toContain('<template id="mushiki-t-1"><em>ok</em></template>')
    expect((await reader.read()).done).toBe(true)
  })

  test("escapes fallback and resolved content without breaking the boundary markup", async () => {
    const payload = '</template><script>alert("x")</script>&"'
    let resolve!: (node: SyncNode) => void
    const gate = new Promise<SyncNode>((r) => {
      resolve = r
    })
    async function Slow() {
      return gate
    }
    const stream = renderToReadableStream(
      jsx(Suspense, {
        fallback: payload,
        children: jsx(Slow, null),
      }),
    )
    const reader = stream.getReader()
    const first = decoder.decode((await reader.read()).value)
    expect(first).toBe(
      '<template id="mushiki-t-1"></template>' +
        `<span id="mushiki-b-1">${Bun.escapeHTML(payload)}</span>`,
    )
    resolve(jsx("p", { title: payload, children: payload }))
    let rest = ""
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      rest += decoder.decode(chunk.value, { stream: true })
    }
    rest += decoder.decode()
    const full = first + rest
    expect(full).not.toContain('<script>alert("x")</script>')
    expect(full).not.toContain("<script>alert")
    expect(full.match(/<\/template>/g)).toHaveLength(2)
    expect(full.match(/<script>/g)).toHaveLength(1)
    expect(rest).toContain(`title="${Bun.escapeHTML(payload)}"`)
    expect(rest).toContain(Bun.escapeHTML(payload))
  })

  test("propagates boundary errors", async () => {
    let reject!: (error: Error) => void
    const gate = new Promise<SyncNode>((_, r) => {
      reject = r
    })
    async function Slow() {
      return gate
    }
    const stream = renderToReadableStream(
      jsx("div", {
        children: [
          "a",
          jsx(Suspense, { fallback: "loading", children: jsx(Slow, null) }),
          "b",
        ],
      }),
    )
    const reader = stream.getReader()
    expect(decoder.decode((await reader.read()).value)).toBe(
      '<div>a<template id="mushiki-t-1"></template>' +
        '<span id="mushiki-b-1">loading</span>b</div>',
    )
    reject(new Error("boundary boom"))
    await expect(reader.read()).rejects.toThrow("boundary boom")

    async function Rejecter(): Promise<SyncNode> {
      throw new Error("async boundary boom")
    }
    await expect(
      readAll(
        renderToReadableStream(
          jsx(Suspense, { fallback: "loading", children: jsx(Rejecter, null) }),
        ),
      ),
    ).rejects.toThrow("async boundary boom")

    function Thrower(): SyncNode {
      throw new Error("sync boundary boom")
    }
    await expect(
      readAll(
        renderToReadableStream(
          jsx(Suspense, { fallback: "loading", children: jsx(Thrower, null) }),
        ),
      ),
    ).rejects.toThrow("sync boundary boom")

    await expect(
      readAll(
        renderToReadableStream(
          jsx(Suspense, {
            fallback: Promise.resolve("x") as any,
            children: Promise.resolve("y") as any,
          }),
        ),
      ),
    ).rejects.toThrow("Suspense fallback must be synchronous")
    await expect(
      readAll(
        renderToReadableStream(
          jsx("script", {
            children: jsx(Suspense, { fallback: "x", children: "y" }),
          }),
        ),
      ),
    ).rejects.toThrow("Suspense is not allowed inside <script>")
  })

  test("cancelling or aborting stops pending boundaries and ignores late settlement", async () => {
    let resolve!: (node: SyncNode) => void
    const gate = new Promise<SyncNode>((r) => {
      resolve = r
    })
    async function Slow() {
      return gate
    }
    const stream = renderToReadableStream(
      jsx("div", {
        children: [
          "a",
          jsx(Suspense, { fallback: "loading", children: jsx(Slow, null) }),
          "b",
        ],
      }),
    )
    const reader = stream.getReader()
    expect(decoder.decode((await reader.read()).value)).toContain("loading")
    await reader.cancel()
    resolve(jsx("p", { children: "late" }))
    await Bun.sleep(1)
    await reader.closed
    expect((await reader.read()).done).toBe(true)

    let reject!: (error: Error) => void
    const abortGate = new Promise<SyncNode>((_, r) => {
      reject = r
    })
    async function SlowAbort() {
      return abortGate
    }
    const controller = new AbortController()
    const aborted = renderToReadableStream(
      jsx("div", {
        children: [
          jsx(Suspense, {
            fallback: "wait",
            children: jsx(SlowAbort, null),
          }),
          "after",
        ],
      }),
      { signal: controller.signal },
    )
    const abortReader = aborted.getReader()
    const first = decoder.decode((await abortReader.read()).value)
    expect(first).toContain("wait")
    expect(first).toContain("after")
    controller.abort(new Error("suspense abort"))
    await expect(abortReader.read()).rejects.toThrow("suspense abort")
    reject(new Error("late rejection"))
    await Bun.sleep(1)
  })
})
