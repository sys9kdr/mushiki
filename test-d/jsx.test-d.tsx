/**
 * Type-level tests for the JSX/SSR runtime. Checked with `bun run test:types`
 * and the root typecheck; nothing here runs.
 */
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
  type HTMLAttributes,
  type HtmlResponseInit,
  type JSX,
  type RawHtml,
  type Renderable,
  type RenderStreamOptions,
  type SuspenseProps,
  type SyncNode,
  type VoidHTMLAttributes,
} from "../jsx/index.ts"
import {
  Fragment as RuntimeFragment,
  Suspense as RuntimeSuspense,
  jsx as runtimeJsx,
  jsxs as runtimeJsxs,
  type JSX as RuntimeJSX,
} from "../jsx/jsx-runtime.ts"
import { jsxDEV } from "../jsx/jsx-dev-runtime.ts"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const element = jsx("div", { className: "box", children: ["hi", 1] })
const element2 = jsxs("div", { children: ["a", "b"] }, "key")
const element3 = jsxDEV("span", { children: "x" }, "k")
const elementCheck: Expect<Equal<typeof element, JSX.Element>> = true
const runtimeElementCheck: Expect<
  Equal<typeof runtimeJsx, typeof jsx>
> = true
const runtimeJsxsCheck: Expect<Equal<typeof runtimeJsxs, typeof jsxs>> = true
const fragmentCheck: Expect<Equal<typeof RuntimeFragment, typeof Fragment>> = true
const suspenseCheck: Expect<Equal<typeof RuntimeSuspense, typeof Suspense>> = true
const suspenseProps: SuspenseProps = {
  fallback: <p>loading</p>,
  children: <span>content</span>,
}
const runtimeJsxElement: RuntimeJSX.Element = element2
const syncNode: SyncNode = element
const renderable: Renderable = element3
const elementChildren: Renderable = [element, "text", 1, 2n, null, false, undefined]
void elementCheck
void runtimeElementCheck
void runtimeJsxsCheck
void fragmentCheck
void suspenseCheck
void suspenseProps
void runtimeJsxElement
void syncNode
void renderable
void elementChildren

const rawHtml: RawHtml = raw("<b>trusted</b>")
const template: RawHtml = html`<p>${"escaped"}</p>`
const md: RawHtml = markdown("**bold**", { tables: true })
const rendered: string = renderToString(element)
const renderedRaw: string = renderToString(rawHtml)
const response: Response = htmlResponse(element)
const responseInit: HtmlResponseInit = { status: 201, headers: { "x-a": "1" }, method: "HEAD" }
const responseWithInit: Response = htmlResponse(template, responseInit)
const stream: ReadableStream<Uint8Array> = renderToReadableStream(element)
const streamOptions: RenderStreamOptions = { signal: new AbortController().signal }
const streamWithOptions: ReadableStream<Uint8Array> = renderToReadableStream(md, streamOptions)
void rendered
void renderedRaw
void response
void responseWithInit
void stream
void streamWithOptions

const attrs: HTMLAttributes = {
  className: "x",
  style: { color: "red", fontSize: 12 },
  "data-x": 1,
  onClick: () => {},
  children: "text",
}
const rawAttrs: HTMLAttributes = {
  className: "x",
  dangerouslySetInnerHTML: { __html: "<b>trusted</b>" },
}
// @ts-expect-error HTMLAttributes cannot combine children and dangerouslySetInnerHTML
const badAttrs: HTMLAttributes = {
  children: "text",
  dangerouslySetInnerHTML: { __html: "<b>trusted</b>" },
}
void attrs
void rawAttrs
void badAttrs

const Greeting = ({ name, children }: { name: string; children?: Renderable }) => (
  <p>
    {name}
    {children}
  </p>
)
const asyncGreeting = async ({ name }: { name: string }) => <p>{name}</p>

const jsxView = (
  <>
    <Greeting name="x">
      <span style={{ color: "red" }}>child</span>
    </Greeting>
    <Suspense fallback={<p>loading</p>}>
      <asyncGreeting name="y" />
    </Suspense>
    <input disabled value="v" />
  </>
)
const jsxAsElement: JSX.Element = jsxView
const jsxAsSync: SyncNode = jsxView
const jsxAsRenderable: Renderable = jsxView
void jsxAsElement
void jsxAsSync
void jsxAsRenderable

// @ts-expect-error jsx props must be an object, null, or undefined
jsx("div", "bad")
// @ts-expect-error raw() only accepts strings
raw(1)
// @ts-expect-error markdown() only accepts strings
markdown(1)
// @ts-expect-error renderToString does not accept plain objects
renderToString({})
// @ts-expect-error htmlResponse status must be a number
htmlResponse(element, { status: "201" })
// @ts-expect-error renderToReadableStream signal must be an AbortSignal
renderToReadableStream(element, { signal: 1 })
// @ts-expect-error intrinsic style is a string or object
const badStyle = <div style={1} />
// @ts-expect-error component props are checked
const badProps = <Greeting name={1} />
void badStyle
void badProps

// Intrinsic element attribute typing: void elements, raw HTML exclusivity, and
// custom elements.
const voidElementAttrs: VoidHTMLAttributes = { className: "x", "data-x": 1 }
const voidElements = (
  <>
    <br />
    <img src="/x.png" alt="x" />
    <input disabled value="v" />
    <hr className="sep" />
  </>
)
const rawHtmlElement = <div dangerouslySetInnerHTML={{ __html: "<b>trusted</b>" }} />
const childrenElement = <div className="box">text</div>
const customElement = <my-widget data-x="1">child</my-widget>
const customRawElement = <my-widget dangerouslySetInnerHTML={{ __html: "<b>x</b>" }} />
void voidElementAttrs
void voidElements
void rawHtmlElement
void childrenElement
void customElement
void customRawElement

// @ts-expect-error void elements cannot have children
const badVoidChildren = <br>child</br>
// @ts-expect-error void elements cannot have raw HTML children
const badVoidRawChild = <input>{raw("<b>x</b>")}</input>
// @ts-expect-error void elements cannot use dangerouslySetInnerHTML
const badVoidRaw = <img dangerouslySetInnerHTML={{ __html: "x" }} />
// @ts-expect-error children and dangerouslySetInnerHTML are mutually exclusive
const badRawAndChildren = <div dangerouslySetInnerHTML={{ __html: "x" }}>child</div>
const badCustomRawAndChildren = (
  // @ts-expect-error custom elements cannot combine children and dangerouslySetInnerHTML
  <my-widget dangerouslySetInnerHTML={{ __html: "x" }}>child</my-widget>
)
// @ts-expect-error dangerouslySetInnerHTML requires a string __html value
const badRawShape = <div dangerouslySetInnerHTML={{ __html: 1 }} />
// @ts-expect-error raw HTML branch still checks known attribute types
const badRawStyle = <div dangerouslySetInnerHTML={{ __html: "x" }} style={1} />
void badVoidChildren
void badVoidRawChild
void badVoidRaw
void badRawAndChildren
void badCustomRawAndChildren
void badRawShape
void badRawStyle
