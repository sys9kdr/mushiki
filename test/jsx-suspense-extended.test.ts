// Extended Suspense streaming coverage: deterministic out-of-order boundary
// resolution, swap-script integrity, and boundary id allocation.
import { describe, expect, test } from "bun:test"
import {
  Suspense,
  jsx,
  renderToReadableStream,
  renderToString,
  type SyncNode,
} from "../jsx/index.ts"
import { mulberry32 } from "./helpers.ts"

const decoder = new TextDecoder()

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  let out = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  return out + decoder.decode()
}

function swapScript(id: number): string {
  return (
    `<script>(function(){var t=document.getElementById("mushiki-t-${id}"),` +
    `p=document.getElementById("mushiki-b-${id}");` +
    `if(t&&p){p.replaceWith(t.content);t.remove()}})()</script>`
  )
}

describe("Suspense extended streaming", () => {
  test("out-of-order boundaries resolve independently in seeded order", async () => {
    const rng = mulberry32(0x5a5be)
    for (let iteration = 0; iteration < 16; iteration++) {
      const count = 3
      const resolvers: Array<(node: SyncNode) => void> = []
      const components = Array.from({ length: count }, (_, index) => {
        let resolve!: (node: SyncNode) => void
        const gate = new Promise<SyncNode>((r) => {
          resolve = r
        })
        resolvers.push(resolve)
        const Component = async () => gate
        return { Component, index }
      })
      const stream = renderToReadableStream(
        jsx("div", {
          children: components.map(({ Component, index }) =>
            jsx(Suspense, {
              fallback: `fallback-${index}`,
              children: jsx(Component, null),
            }),
          ),
        }),
      )
      const reader = stream.getReader()
      const first = decoder.decode((await reader.read()).value)
      const expectedInitial =
        "<div>" +
        components
          .map(
            ({ index }) =>
              `<template id="mushiki-t-${index + 1}"></template>` +
              `<span id="mushiki-b-${index + 1}">fallback-${index}</span>`,
          )
          .join("") +
        "</div>"
      expect(first).toBe(expectedInitial)

      const order = [0, 1, 2]
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1))
        ;[order[i], order[j]] = [order[j]!, order[i]!]
      }
      const resolved = new Map<number, string>()
      for (const index of order) {
        const content = `<b>done-${index}</b>`
        resolved.set(index, content)
        resolvers[index]!(jsx("b", { children: `done-${index}` }))
        const chunk = decoder.decode((await reader.read()).value)
        const id = index + 1
        expect(chunk).toContain(
          `<template id="mushiki-t-${id}">${content}</template>`,
        )
        expect(chunk).toContain(swapScript(id))
        for (let other = 0; other < count; other++) {
          if (other === index) continue
          expect(chunk).not.toContain(`mushiki-t-${other + 1}`)
        }
      }
      expect((await reader.read()).done).toBe(true)

      let final = first
      for (let index = 0; index < count; index++) {
        const id = index + 1
        final = final.replace(
          `<template id="mushiki-t-${id}"></template>`,
          "",
        )
        final = final.replace(
          `<span id="mushiki-b-${id}">fallback-${index}</span>`,
          resolved.get(index)!,
        )
      }
      expect(final).toBe(
        "<div>" +
          Array.from({ length: count }, (_, i) => `<b>done-${i}</b>`).join("") +
          "</div>",
      )
    }
  })

  test("synchronous boundaries render inline without consuming async boundary ids", async () => {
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
          jsx(Suspense, {
            fallback: "ignored",
            children: jsx("em", { children: "sync" }),
          }),
          jsx(Suspense, { fallback: "loading", children: jsx(Slow, null) }),
        ],
      }),
    )
    const reader = stream.getReader()
    const first = decoder.decode((await reader.read()).value)
    expect(first).toBe(
      '<div><em>sync</em><template id="mushiki-t-1"></template>' +
        '<span id="mushiki-b-1">loading</span></div>',
    )
    resolve(jsx("strong", { children: "async" }))
    const second = decoder.decode((await reader.read()).value)
    expect(second).toContain(
      '<template id="mushiki-t-1"><strong>async</strong></template>',
    )
    expect(second).toContain(swapScript(1))
    expect((await reader.read()).done).toBe(true)
  })

  test("nested synchronous parent streams inner boundary independently", async () => {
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
    expect(outerChunk).toContain(swapScript(1))
    expect(outerChunk).not.toContain('document.getElementById("mushiki-t-2")')
    resolveInner(jsx("b", { children: "inner" }))
    const innerChunk = decoder.decode((await reader.read()).value)
    expect(innerChunk).toContain(
      '<template id="mushiki-t-2"><b>inner</b></template>',
    )
    expect(innerChunk).toContain(swapScript(2))
    expect((await reader.read()).done).toBe(true)
  })

  test("renderToReadableStream matches renderToString for sync Suspense trees", async () => {
    const tree = jsx("main", {
      children: [
        jsx(Suspense, { fallback: "loading", children: jsx("h1", { children: "Title" }) }),
        jsx(Suspense, { fallback: "loading", children: jsx("p", { children: "Body" }) }),
      ],
    })
    expect(renderToString(tree)).toBe("<main><h1>Title</h1><p>Body</p></main>")
    expect(await readAll(renderToReadableStream(tree))).toBe(
      renderToString(tree),
    )
  })
})
