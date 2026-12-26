/**
 * Bun-native server-side JSX/HTML runtime.
 *
 * This module is intentionally server-only: there is no hydration, no DOM
 * globals, and no React compatibility layer. Text and attribute values are
 * escaped with `Bun.escapeHTML()`. Inserting trusted HTML requires an explicit
 * opt-in through `raw()`, `html` template results, or
 * `dangerouslySetInnerHTML`.
 */

const ELEMENT_TYPE = "mushiki.jsx.element" as const
const RAW_TYPE = "mushiki.jsx.raw" as const

/** Fragment component used by the automatic JSX transform for `<></>`. */
export function Fragment(props: { children?: Renderable }): Renderable {
  return props.children
}

export type Key = string | number | bigint

export type ElementType = string | Component<any>

export type Component<P = any> = (props: P) => Renderable

export type Props = {
  children?: Renderable
  [key: string]: unknown
}

export type JsxElement = {
  readonly $$typeof: typeof ELEMENT_TYPE
  readonly type: ElementType
  readonly props: Props
  readonly key: Key | null
}

export type RawHtml = {
  readonly $$typeof: typeof RAW_TYPE
  readonly html: string
  toString(): string
}

export type SyncNode =
  | JsxElement
  | RawHtml
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | SyncNode[]

export type Renderable = SyncNode | Promise<SyncNode> | Renderable[]

export type SuspenseProps = {
  /** Rendered immediately while `children` are still pending. */
  fallback?: Renderable
  children?: Renderable
}

/**
 * Streaming boundary for async JSX children.
 *
 * `renderToReadableStream()` renders `fallback` immediately when `children`
 * suspend and streams the resolved content into the boundary out-of-order via
 * a hidden `<template>` and a small inline script. `renderToString()` renders
 * synchronous `children` inline (ignoring `fallback`) and throws on async
 * children, matching its other async restrictions.
 */
export function Suspense(props: SuspenseProps): Renderable {
  return props.children
}

export type StyleObject = Record<string, string | number | boolean | null | undefined>

interface BaseHTMLAttributes {
  class?: string
  className?: string
  style?: string | StyleObject
  key?: Key | null
  [attribute: string]: unknown
}

export interface HTMLAttributes extends BaseHTMLAttributes {
  children?: Renderable
  dangerouslySetInnerHTML?: { __html: string }
}

export interface VoidHTMLAttributes extends BaseHTMLAttributes {
  children?: never
  dangerouslySetInnerHTML?: never
}

/**
 * Known non-void HTML elements: either normal children or
 * `dangerouslySetInnerHTML`, never both. Custom elements and unknown tags fall
 * back to the permissive `HTMLAttributes` index signature.
 */
type IntrinsicHTMLAttributes =
  | (BaseHTMLAttributes & {
      children?: Renderable
      dangerouslySetInnerHTML?: never
    })
  | (BaseHTMLAttributes & {
      children?: never
      dangerouslySetInnerHTML: { __html: string }
    })

export namespace JSX {
  export type Element = JsxElement
  export type ElementType = string | Component<any>
  export interface ElementChildrenAttribute {
    children: {}
  }
  export interface IntrinsicAttributes {
    key?: Key | null
  }
  export interface IntrinsicElements {
    a: IntrinsicHTMLAttributes
    abbr: IntrinsicHTMLAttributes
    address: IntrinsicHTMLAttributes
    area: VoidHTMLAttributes
    article: IntrinsicHTMLAttributes
    aside: IntrinsicHTMLAttributes
    audio: IntrinsicHTMLAttributes
    b: IntrinsicHTMLAttributes
    base: VoidHTMLAttributes
    bdi: IntrinsicHTMLAttributes
    bdo: IntrinsicHTMLAttributes
    blockquote: IntrinsicHTMLAttributes
    body: IntrinsicHTMLAttributes
    br: VoidHTMLAttributes
    button: IntrinsicHTMLAttributes
    canvas: IntrinsicHTMLAttributes
    caption: IntrinsicHTMLAttributes
    cite: IntrinsicHTMLAttributes
    code: IntrinsicHTMLAttributes
    col: VoidHTMLAttributes
    colgroup: IntrinsicHTMLAttributes
    data: IntrinsicHTMLAttributes
    datalist: IntrinsicHTMLAttributes
    dd: IntrinsicHTMLAttributes
    del: IntrinsicHTMLAttributes
    details: IntrinsicHTMLAttributes
    dfn: IntrinsicHTMLAttributes
    dialog: IntrinsicHTMLAttributes
    div: IntrinsicHTMLAttributes
    dl: IntrinsicHTMLAttributes
    dt: IntrinsicHTMLAttributes
    em: IntrinsicHTMLAttributes
    embed: VoidHTMLAttributes
    fieldset: IntrinsicHTMLAttributes
    figcaption: IntrinsicHTMLAttributes
    figure: IntrinsicHTMLAttributes
    footer: IntrinsicHTMLAttributes
    form: IntrinsicHTMLAttributes
    h1: IntrinsicHTMLAttributes
    h2: IntrinsicHTMLAttributes
    h3: IntrinsicHTMLAttributes
    h4: IntrinsicHTMLAttributes
    h5: IntrinsicHTMLAttributes
    h6: IntrinsicHTMLAttributes
    head: IntrinsicHTMLAttributes
    header: IntrinsicHTMLAttributes
    hgroup: IntrinsicHTMLAttributes
    hr: VoidHTMLAttributes
    html: IntrinsicHTMLAttributes
    i: IntrinsicHTMLAttributes
    iframe: IntrinsicHTMLAttributes
    img: VoidHTMLAttributes
    input: VoidHTMLAttributes
    ins: IntrinsicHTMLAttributes
    kbd: IntrinsicHTMLAttributes
    keygen: VoidHTMLAttributes
    label: IntrinsicHTMLAttributes
    legend: IntrinsicHTMLAttributes
    li: IntrinsicHTMLAttributes
    link: VoidHTMLAttributes
    main: IntrinsicHTMLAttributes
    map: IntrinsicHTMLAttributes
    mark: IntrinsicHTMLAttributes
    menu: IntrinsicHTMLAttributes
    meta: VoidHTMLAttributes
    meter: IntrinsicHTMLAttributes
    nav: IntrinsicHTMLAttributes
    noscript: IntrinsicHTMLAttributes
    object: IntrinsicHTMLAttributes
    ol: IntrinsicHTMLAttributes
    optgroup: IntrinsicHTMLAttributes
    option: IntrinsicHTMLAttributes
    output: IntrinsicHTMLAttributes
    p: IntrinsicHTMLAttributes
    param: VoidHTMLAttributes
    picture: IntrinsicHTMLAttributes
    pre: IntrinsicHTMLAttributes
    progress: IntrinsicHTMLAttributes
    q: IntrinsicHTMLAttributes
    rp: IntrinsicHTMLAttributes
    rt: IntrinsicHTMLAttributes
    ruby: IntrinsicHTMLAttributes
    s: IntrinsicHTMLAttributes
    samp: IntrinsicHTMLAttributes
    script: IntrinsicHTMLAttributes
    search: IntrinsicHTMLAttributes
    section: IntrinsicHTMLAttributes
    select: IntrinsicHTMLAttributes
    slot: IntrinsicHTMLAttributes
    small: IntrinsicHTMLAttributes
    source: VoidHTMLAttributes
    span: IntrinsicHTMLAttributes
    strong: IntrinsicHTMLAttributes
    style: IntrinsicHTMLAttributes
    sub: IntrinsicHTMLAttributes
    summary: IntrinsicHTMLAttributes
    sup: IntrinsicHTMLAttributes
    table: IntrinsicHTMLAttributes
    tbody: IntrinsicHTMLAttributes
    td: IntrinsicHTMLAttributes
    template: IntrinsicHTMLAttributes
    textarea: IntrinsicHTMLAttributes
    tfoot: IntrinsicHTMLAttributes
    th: IntrinsicHTMLAttributes
    thead: IntrinsicHTMLAttributes
    time: IntrinsicHTMLAttributes
    title: IntrinsicHTMLAttributes
    tr: IntrinsicHTMLAttributes
    track: VoidHTMLAttributes
    u: IntrinsicHTMLAttributes
    ul: IntrinsicHTMLAttributes
    var: IntrinsicHTMLAttributes
    video: IntrinsicHTMLAttributes
    wbr: VoidHTMLAttributes
    [tagName: string]: HTMLAttributes
  }
}

export type RenderStreamOptions = {
  /** Abort rendering; the stream errors with the signal reason (or AbortError). */
  signal?: AbortSignal
}

export type HtmlResponseInit = Omit<ResponseInit, "headers"> & {
  headers?: ConstructorParameters<typeof Headers>[0]
  /**
   * Request method. When `"HEAD"`, the rendered body is omitted and
   * `content-length` is set (unless already provided).
   */
  method?: string
}

const EMPTY_PROPS: Props = Object.freeze({})

const ATTRIBUTE_ALIASES: Record<string, string> = {
  acceptCharset: "accept-charset",
  allowFullScreen: "allowfullscreen",
  autoComplete: "autocomplete",
  autoFocus: "autofocus",
  autoPlay: "autoplay",
  cellPadding: "cellpadding",
  cellSpacing: "cellspacing",
  charSet: "charset",
  className: "class",
  colSpan: "colspan",
  contentEditable: "contenteditable",
  crossOrigin: "crossorigin",
  dateTime: "datetime",
  encType: "enctype",
  fetchPriority: "fetchpriority",
  formAction: "formaction",
  frameBorder: "frameborder",
  htmlFor: "for",
  httpEquiv: "http-equiv",
  itemProp: "itemprop",
  marginHeight: "marginheight",
  marginWidth: "marginwidth",
  maxLength: "maxlength",
  minLength: "minlength",
  noModule: "nomodule",
  readOnly: "readonly",
  referrerPolicy: "referrerpolicy",
  rowSpan: "rowspan",
  spellCheck: "spellcheck",
  srcDoc: "srcdoc",
  srcSet: "srcset",
  tabIndex: "tabindex",
  useMap: "usemap",
}

const BOOLEAN_ATTRIBUTES = new Set([
  "allowfullscreen",
  "async",
  "autofocus",
  "autoplay",
  "checked",
  "controls",
  "default",
  "defer",
  "disabled",
  "download",
  "formnovalidate",
  "hidden",
  "inert",
  "ismap",
  "itemscope",
  "loop",
  "multiple",
  "muted",
  "nomodule",
  "novalidate",
  "open",
  "playsinline",
  "readonly",
  "required",
  "reversed",
  "selected",
  "shadowrootclonable",
  "shadowrootdelegatesfocus",
  "shadowrootserializable",
])

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
])

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

const TAG_NAME_RE = /^[A-Za-z][A-Za-z0-9._:-]*$/
const ATTRIBUTE_NAME_RE = /^[A-Za-z0-9_.:-]+$/
const STYLE_PROPERTY_RE = /^(?:--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/
const UNITLESS_STYLE_PROPERTIES =
  /^(?:animation-iteration-count|aspect-ratio|border-image-outset|border-image-slice|border-image-width|box-flex|box-flex-group|box-ordinal-group|column-count|columns|flex|flex-grow|flex-order|flex-shrink|font-weight|grid-area|grid-column|grid-column-end|grid-column-start|grid-row|grid-row-end|grid-row-start|line-height|line-clamp|opacity|order|orphans|tab-size|widows|z-index|zoom)$/

type Sink = {
  write(text: string): void
}

type AsyncSink = Sink & {
  flush(): void
}

type RawTextTag = "script" | "style" | null

const SUSPEND_SIGNAL = { suspended: true } as const

type SuspenseTask = () => void

type TaskScope = {
  schedule(tasks: SuspenseTask[]): void
}

type RenderAttempt = {
  tasks: SuspenseTask[]
  scope: TaskScope
}

type RenderRuntime = {
  nextBoundaryId(): number
  startBoundary(id: number, children: Renderable, rawTextTag: RawTextTag): void
}

type StreamAttemptContext = {
  scope: TaskScope
  runtime: RenderRuntime
}

function createAttempt(): RenderAttempt {
  const tasks: SuspenseTask[] = []
  return {
    tasks,
    scope: {
      schedule(next) {
        for (let i = 0; i < next.length; i++) tasks.push(next[i]!)
      },
    },
  }
}

function boundaryTemplateId(id: number): string {
  return `mushiki-t-${id}`
}

function boundaryPlaceholderId(id: number): string {
  return `mushiki-b-${id}`
}

function boundarySwapScript(id: number): string {
  const templateId = boundaryTemplateId(id)
  const placeholderId = boundaryPlaceholderId(id)
  return (
    `<script>(function(){var t=document.getElementById("${templateId}"),` +
    `p=document.getElementById("${placeholderId}");` +
    `if(t&&p){p.replaceWith(t.content);t.remove()}})()</script>`
  )
}

class RawHtmlValue implements RawHtml {
  readonly $$typeof = RAW_TYPE
  constructor(readonly html: string) {}
  toString(): string {
    return this.html
  }
}

function makeElement(
  type: ElementType,
  props: Props | null | undefined,
  key: Key | null | undefined,
): JsxElement {
  let normalized: Props
  if (props === null || props === undefined) {
    normalized = EMPTY_PROPS
  } else if (typeof props !== "object" || Array.isArray(props)) {
    throw new TypeError("JSX props must be an object")
  } else {
    normalized = props
  }
  return {
    $$typeof: ELEMENT_TYPE,
    type,
    props: normalized,
    key: key ?? null,
  }
}

/** Automatic JSX runtime entry point (`jsxImportSource: "mushiki/jsx"`). */
export function jsx(type: ElementType, props?: Props | null, key?: Key | null): JsxElement {
  return makeElement(type, props, key)
}

/** Automatic JSX runtime entry point for static multiple children. */
export function jsxs(type: ElementType, props?: Props | null, key?: Key | null): JsxElement {
  return makeElement(type, props, key)
}

/** Mark trusted HTML as raw. Never pass untrusted input to `raw()`. */
export function raw(value: string): RawHtml {
  if (typeof value !== "string") {
    throw new TypeError("raw() expects a string")
  }
  return new RawHtmlValue(value)
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

function isRawHtml(value: object): value is RawHtml {
  return (
    (value as { $$typeof?: unknown }).$$typeof === RAW_TYPE &&
    typeof (value as { html?: unknown }).html === "string"
  )
}

function isJsxElement(value: object): value is JsxElement {
  return (value as { $$typeof?: unknown }).$$typeof === ELEMENT_TYPE
}

function isEmptyNode(node: Renderable | undefined): boolean {
  if (node === null || node === undefined || typeof node === "boolean") return true
  if (Array.isArray(node)) return node.every(isEmptyNode)
  return false
}

function validateTagName(tag: string): void {
  if (!TAG_NAME_RE.test(tag)) {
    throw new TypeError(`Invalid JSX tag name: ${tag}`)
  }
}

function isValidAttributeName(name: string): boolean {
  return ATTRIBUTE_NAME_RE.test(name)
}

function serializeStyle(style: Record<string, unknown>): string {
  let result = ""
  for (const key in style) {
    if (!Object.hasOwn(style, key)) continue
    const value = style[key]
    if (value === null || value === undefined || value === false) continue
    const property = key.startsWith("--")
      ? key
      : key.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`)
    if (!STYLE_PROPERTY_RE.test(property)) continue
    let serialized: string
    if (typeof value === "number") {
      if (!Number.isFinite(value)) continue
      serialized = UNITLESS_STYLE_PROPERTIES.test(property)
        ? String(value)
        : `${value}px`
    } else if (typeof value === "string") {
      if (
        value.includes(";") ||
        /[{}<>]/.test(value) ||
        /[\u0000-\u001f\u007f]/.test(value)
      ) {
        continue
      }
      serialized = value
    } else {
      continue
    }
    result += `${result ? ";" : ""}${property}:${serialized}`
  }
  return result
}

/**
 * Serialize attributes and return explicit raw inner HTML when
 * `dangerouslySetInnerHTML` is set.
 */
function writeAttributes(props: Props, tag: string, sink: Sink): string | undefined {
  let rawInner: string | undefined
  const danger = props.dangerouslySetInnerHTML
  if (danger !== undefined && danger !== null) {
    if (
      typeof danger !== "object" ||
      typeof (danger as { __html?: unknown }).__html !== "string"
    ) {
      throw new TypeError(
        "dangerouslySetInnerHTML must be an object with a string __html property",
      )
    }
    if (!isEmptyNode(props.children)) {
      throw new Error("Can only set one of `children` or `props.dangerouslySetInnerHTML`.")
    }
    rawInner = (danger as { __html: string }).__html
  }

  for (const key in props) {
    if (!Object.hasOwn(props, key)) continue
    if (
      key === "children" ||
      key === "key" ||
      key === "ref" ||
      key === "dangerouslySetInnerHTML"
    ) {
      continue
    }
    const name = ATTRIBUTE_ALIASES[key] ?? key
    if (!isValidAttributeName(name)) continue
    const value = props[key]
    if (value === null || value === undefined) continue
    if (typeof value === "function") {
      if (/^on/i.test(name)) continue
      throw new TypeError(
        `Invalid prop '${key}' of type 'function' supplied to <${tag}>`,
      )
    }
    if (typeof value === "boolean") {
      if (BOOLEAN_ATTRIBUTES.has(name.toLowerCase())) {
        if (value) sink.write(` ${name}=""`)
        continue
      }
      sink.write(` ${name}="${value ? "true" : "false"}"`)
      continue
    }
    let serialized: string
    if (name === "style" && typeof value === "object" && !Array.isArray(value)) {
      serialized = Bun.escapeHTML(serializeStyle(value as Record<string, unknown>))
    } else if (Array.isArray(value)) {
      const joined = value
        .filter((part) => part !== null && part !== undefined && part !== false)
        .map((part) => String(part))
        .join(" ")
      serialized = Bun.escapeHTML(joined)
    } else if (typeof value === "string") {
      serialized = Bun.escapeHTML(value)
    } else if (typeof value === "number" || typeof value === "bigint") {
      serialized = Bun.escapeHTML(String(value))
    } else if (isPromiseLike(value)) {
      throw new TypeError(`Async attribute '${key}' is not supported`)
    } else {
      serialized = Bun.escapeHTML(String(value))
    }
    sink.write(` ${name}="${serialized}"`)
  }
  return rawInner
}

function escapeRawText(tag: "script" | "style", text: string): string {
  return tag === "script"
    ? text.replace(/<(?=\/script|!--)/gi, "\\u003c")
    : text.replace(/<(?=\/style|!--)/gi, "\\3c ")
}

function renderSync(
  node: Renderable,
  sink: Sink,
  rawTextTag: RawTextTag,
  streamContext?: StreamAttemptContext,
): void {
  if (node === null || node === undefined || typeof node === "boolean") return
  if (typeof node === "string") {
    sink.write(rawTextTag ? escapeRawText(rawTextTag, node) : Bun.escapeHTML(node))
    return
  }
  if (typeof node === "number" || typeof node === "bigint") {
    sink.write(String(node))
    return
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      renderSync(node[i]!, sink, rawTextTag, streamContext)
    }
    return
  }
  if (isPromiseLike(node)) {
    if (streamContext) {
      // The trial render discards this promise; attach a no-op rejection
      // handler so a late failure does not surface as an unhandled rejection.
      void Promise.resolve(node).catch(() => {})
      throw SUSPEND_SIGNAL
    }
    throw new TypeError(
      "Async JSX nodes are not supported by renderToString(); use renderToReadableStream()",
    )
  }
  if (typeof node !== "object") {
    throw new TypeError(`Unsupported JSX child: ${typeof node}`)
  }
  if (isRawHtml(node)) {
    sink.write(node.html)
    return
  }
  if (isJsxElement(node)) {
    if (rawTextTag !== null && typeof node.type === "string") {
      throw new TypeError(
        `JSX elements are not allowed inside <${rawTextTag}>; use raw() or dangerouslySetInnerHTML`,
      )
    }
    renderElementSync(node, sink, rawTextTag, streamContext)
    return
  }
  throw new TypeError("Unsupported JSX child")
}

function renderSuspenseSync(
  element: JsxElement,
  sink: Sink,
  rawTextTag: RawTextTag,
  scope: TaskScope,
  runtime: RenderRuntime,
): void {
  if (rawTextTag !== null) {
    throw new TypeError(`Suspense is not allowed inside <${rawTextTag}>`)
  }
  const props = element.props as SuspenseProps
  const trialChunks: string[] = []
  const trialSink: Sink = {
    write(text) {
      trialChunks.push(text)
    },
  }
  const attempt = createAttempt()
  try {
    renderSync(props.children as Renderable, trialSink, rawTextTag, {
      scope: attempt.scope,
      runtime,
    })
  } catch (error) {
    if (error !== SUSPEND_SIGNAL) throw error
    // Children suspended: discard the trial output and flush the fallback now.
    const id = runtime.nextBoundaryId()
    sink.write(
      `<template id="${boundaryTemplateId(id)}"></template>` +
        `<span id="${boundaryPlaceholderId(id)}">`,
    )
    const fallbackAttempt = createAttempt()
    try {
      renderSync(props.fallback as Renderable, sink, rawTextTag, {
        scope: fallbackAttempt.scope,
        runtime,
      })
    } catch (fallbackError) {
      if (fallbackError === SUSPEND_SIGNAL) {
        throw new TypeError(
          "Suspense fallback must be synchronous; async content is not supported",
        )
      }
      throw fallbackError
    }
    sink.write("</span>")
    scope.schedule(fallbackAttempt.tasks)
    scope.schedule([
      () => {
        runtime.startBoundary(id, props.children as Renderable, rawTextTag)
      },
    ])
    return
  }
  for (let i = 0; i < trialChunks.length; i++) sink.write(trialChunks[i]!)
  scope.schedule(attempt.tasks)
}

function renderElementSync(
  element: JsxElement,
  sink: Sink,
  rawTextTag: RawTextTag = null,
  streamContext?: StreamAttemptContext,
): void {
  const type = element.type
  if (type === Fragment) {
    renderSync(element.props.children, sink, rawTextTag, streamContext)
    return
  }
  if (type === Suspense) {
    if (streamContext) {
      renderSuspenseSync(
        element,
        sink,
        rawTextTag,
        streamContext.scope,
        streamContext.runtime,
      )
    } else {
      renderSync(element.props.children, sink, rawTextTag)
    }
    return
  }
  if (typeof type === "function") {
    renderSync(type(element.props), sink, rawTextTag, streamContext)
    return
  }
  if (typeof type !== "string") {
    throw new TypeError("Invalid JSX element type")
  }
  if (rawTextTag !== null) {
    throw new TypeError(
      `JSX elements are not allowed inside <${rawTextTag}>; use raw() or dangerouslySetInnerHTML`,
    )
  }
  validateTagName(type)
  const lowerTag = type.toLowerCase()
  const isVoid = VOID_ELEMENTS.has(lowerTag)
  sink.write(`<${type}`)
  const rawInner = writeAttributes(element.props, type, sink)
  if (isVoid) {
    if (rawInner !== undefined) {
      throw new TypeError(`Void element <${type}> cannot have inner HTML`)
    }
    if (!isEmptyNode(element.props.children)) {
      throw new TypeError(`Void element <${type}> cannot have children`)
    }
    sink.write("/>")
    return
  }
  sink.write(">")
  if (rawInner !== undefined) {
    sink.write(rawInner)
  } else {
    const rawTextTag =
      lowerTag === "script" || lowerTag === "style" ? lowerTag : null
    renderSync(element.props.children, sink, rawTextTag, streamContext)
  }
  sink.write(`</${type}>`)
}

async function renderAsync(
  node: Renderable,
  sink: AsyncSink,
  rawTextTag: RawTextTag,
  isCancelled: () => boolean,
  scope: TaskScope,
  runtime: RenderRuntime,
): Promise<void> {
  if (isCancelled()) return
  if (node === null || node === undefined || typeof node === "boolean") return
  if (typeof node === "string") {
    sink.write(rawTextTag ? escapeRawText(rawTextTag, node) : Bun.escapeHTML(node))
    return
  }
  if (typeof node === "number" || typeof node === "bigint") {
    sink.write(String(node))
    return
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      if (isCancelled()) return
      await renderAsync(node[i]!, sink, rawTextTag, isCancelled, scope, runtime)
    }
    return
  }
  if (isPromiseLike(node)) {
    sink.flush()
    const resolved = await node
    if (isCancelled()) return
    await renderAsync(resolved as Renderable, sink, rawTextTag, isCancelled, scope, runtime)
    return
  }
  if (typeof node !== "object") {
    throw new TypeError(`Unsupported JSX child: ${typeof node}`)
  }
  if (isRawHtml(node)) {
    sink.write(node.html)
    return
  }
  if (isJsxElement(node)) {
    if (rawTextTag !== null && typeof node.type === "string") {
      throw new TypeError(
        `JSX elements are not allowed inside <${rawTextTag}>; use raw() or dangerouslySetInnerHTML`,
      )
    }
    await renderElementAsync(node, sink, rawTextTag, isCancelled, scope, runtime)
    return
  }
  throw new TypeError("Unsupported JSX child")
}

async function renderElementAsync(
  element: JsxElement,
  sink: AsyncSink,
  rawTextTag: RawTextTag,
  isCancelled: () => boolean,
  scope: TaskScope,
  runtime: RenderRuntime,
): Promise<void> {
  const type = element.type
  if (type === Fragment) {
    await renderAsync(element.props.children, sink, rawTextTag, isCancelled, scope, runtime)
    return
  }
  if (type === Suspense) {
    renderSuspenseSync(element, sink, rawTextTag, scope, runtime)
    return
  }
  if (typeof type === "function") {
    const result = type(element.props)
    if (isPromiseLike(result)) {
      sink.flush()
      const resolved = await result
      if (isCancelled()) return
      await renderAsync(resolved as Renderable, sink, rawTextTag, isCancelled, scope, runtime)
      return
    }
    await renderAsync(result, sink, rawTextTag, isCancelled, scope, runtime)
    return
  }
  if (typeof type !== "string") {
    throw new TypeError("Invalid JSX element type")
  }
  if (rawTextTag !== null) {
    throw new TypeError(
      `JSX elements are not allowed inside <${rawTextTag}>; use raw() or dangerouslySetInnerHTML`,
    )
  }
  validateTagName(type)
  const lowerTag = type.toLowerCase()
  const isVoid = VOID_ELEMENTS.has(lowerTag)
  sink.write(`<${type}`)
  const rawInner = writeAttributes(element.props, type, sink)
  if (isVoid) {
    if (rawInner !== undefined) {
      throw new TypeError(`Void element <${type}> cannot have inner HTML`)
    }
    if (!isEmptyNode(element.props.children)) {
      throw new TypeError(`Void element <${type}> cannot have children`)
    }
    sink.write("/>")
    return
  }
  sink.write(">")
  if (rawInner !== undefined) {
    sink.write(rawInner)
  } else {
    const rawTextTag =
      lowerTag === "script" || lowerTag === "style" ? lowerTag : null
    await renderAsync(element.props.children, sink, rawTextTag, isCancelled, scope, runtime)
  }
  if (isCancelled()) return
  sink.write(`</${type}>`)
}

/**
 * Render a JSX/HTML node synchronously. Async components and Promise children
 * throw; use `renderToReadableStream()` for those.
 */
export function renderToString(node: SyncNode): string {
  if (typeof node === "string") return Bun.escapeHTML(node)
  if (typeof node === "number" || typeof node === "bigint") return String(node)
  if (node === null || node === undefined || typeof node === "boolean") return ""
  if (typeof node === "object" && !Array.isArray(node) && isRawHtml(node)) {
    return node.html
  }
  const out: string[] = []
  const sink: Sink = {
    write(text) {
      out.push(text)
    },
  }
  renderSync(node, sink, null)
  return out.join("")
}

/**
 * Render a JSX/HTML node to a Web `ReadableStream<Uint8Array>`.
 *
 * Async components and Promise children are awaited. Prefix output is flushed
 * before waiting on an async boundary, and cancelling the stream stops further
 * writes without leaving timers behind (the renderer creates none).
 *
 * `<Suspense>` boundaries render their fallback immediately and stream resolved
 * content out-of-order using a hidden `<template>` plus a small inline script
 * (which requires inline script execution in the browser/CSP).
 */
export function renderToReadableStream(
  node: Renderable,
  options: RenderStreamOptions = {},
): ReadableStream<Uint8Array> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("renderToReadableStream options must be an object")
  }
  const encoder = new TextEncoder()
  const signal = options.signal
  let cancelled = false
  let settled = false
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  let onAbort: (() => void) | undefined

  const cleanup = () => {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort)
      onAbort = undefined
    }
  }
  const abortReason = (): unknown =>
    signal?.reason !== undefined
      ? signal.reason
      : typeof DOMException === "function"
        ? new DOMException("The operation was aborted", "AbortError")
        : new Error("The operation was aborted")
  const fail = (error: unknown) => {
    if (settled) return
    settled = true
    cancelled = true
    cleanup()
    try {
      controller?.error(error)
    } catch {
      // Stream already closed/errored.
    }
  }
  const finish = () => {
    if (settled) return
    settled = true
    cleanup()
    try {
      controller?.close()
    } catch {
      // Stream already closed/errored.
    }
  }

  return new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController
      if (signal?.aborted) {
        cancelled = true
        fail(abortReason())
        return
      }
      if (signal) {
        onAbort = () => {
          if (settled) return
          cancelled = true
          fail(abortReason())
        }
        signal.addEventListener("abort", onAbort, { once: true })
      }
      let buffer = ""
      const mainSink: AsyncSink = {
        write(text) {
          buffer += text
        },
        flush() {
          if (cancelled || buffer.length === 0) return
          const chunk = buffer
          buffer = ""
          try {
            controller?.enqueue(encoder.encode(chunk))
          } catch {
            cancelled = true
          }
        },
      }
      const isCancelled = () => cancelled
      let pending = 0
      const startTask = (task: () => Promise<void>) => {
        if (cancelled) return
        pending++
        void task()
          .then(() => {
            pending--
            if (pending === 0 && !cancelled && !settled) finish()
          })
          .catch((error) => {
            pending--
            if (cancelled || settled) return
            fail(error)
          })
      }
      let boundaryCounter = 0
      const runtime: RenderRuntime = {
        nextBoundaryId() {
          return ++boundaryCounter
        },
        startBoundary(id, children, rawTextTag) {
          startTask(async () => {
            if (cancelled) return
            const parts: string[] = []
            const localSink: AsyncSink = {
              write(text) {
                parts.push(text)
              },
              flush() {},
            }
            const deferred: SuspenseTask[] = []
            const boundaryScope: TaskScope = {
              schedule(tasks) {
                for (let i = 0; i < tasks.length; i++) deferred.push(tasks[i]!)
              },
            }
            await renderAsync(
              children,
              localSink,
              rawTextTag,
              isCancelled,
              boundaryScope,
              runtime,
            )
            if (cancelled) return
            const content = parts.join("")
            mainSink.write(
              `<template id="${boundaryTemplateId(id)}">${content}</template>` +
                boundarySwapScript(id),
            )
            mainSink.flush()
            // Nested boundaries resolve only after their parent content (and
            // therefore their placeholders) has been emitted into the document.
            for (let i = 0; i < deferred.length; i++) {
              if (cancelled) return
              deferred[i]!()
            }
          })
        },
      }
      const mainScope: TaskScope = {
        schedule(tasks) {
          for (let i = 0; i < tasks.length; i++) {
            if (cancelled) return
            tasks[i]!()
          }
        },
      }
      startTask(async () => {
        await renderAsync(node, mainSink, null, isCancelled, mainScope, runtime)
        if (cancelled) return
        mainSink.flush()
      })
    },
    cancel() {
      cancelled = true
      cleanup()
    },
  })
}

/**
 * Tagged template helper for HTML with automatic escaping.
 *
 * Static template text is trusted; interpolated strings are escaped, JSX
 * nodes/arrays are rendered, and `raw()`/`html()` results pass through.
 * Returns a `RawHtml` value so it can be nested in JSX or passed to
 * `renderToString()`/`htmlResponse()`.
 */
export function html(strings: TemplateStringsArray, ...values: unknown[]): RawHtml {
  const out: string[] = []
  const sink: Sink = {
    write(text) {
      out.push(text)
    },
  }
  for (let i = 0; i < strings.length; i++) {
    out.push(strings[i]!)
    if (i < values.length) writeTemplateValue(values[i], sink)
  }
  return raw(out.join(""))
}

function writeTemplateValue(value: unknown, sink: Sink): void {
  if (value === null || value === undefined || typeof value === "boolean") return
  if (typeof value === "string") {
    sink.write(Bun.escapeHTML(value))
    return
  }
  if (typeof value === "number" || typeof value === "bigint") {
    sink.write(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) writeTemplateValue(value[i], sink)
    return
  }
  if (isPromiseLike(value)) {
    throw new TypeError("Async values are not supported by html(); await before rendering")
  }
  if (typeof value === "object" && value !== null) {
    if (isRawHtml(value)) {
      sink.write(value.html)
      return
    }
    if (isJsxElement(value)) {
      renderElementSync(value, sink)
      return
    }
  }
  throw new TypeError(`Unsupported value in html template: ${typeof value}`)
}

/**
 * Convenience `Response` with `text/html; charset=utf-8`.
 *
 * Null-body statuses (`101`, `204`, `205`, `304`) drop the body. Pass
 * `method: "HEAD"` to omit the body while keeping `content-length`.
 */
export function htmlResponse(node: SyncNode, init: HtmlResponseInit = {}): Response {
  if (init === null || typeof init !== "object") {
    throw new TypeError("htmlResponse init must be an object")
  }
  const { method, ...responseInit } = init
  const status = responseInit.status ?? 200
  const headers = new Headers(responseInit.headers)
  if (!headers.has("content-type")) {
    headers.set("content-type", "text/html; charset=utf-8")
  }
  if (NULL_BODY_STATUSES.has(status)) {
    return new Response(null, { ...responseInit, status, headers })
  }
  if (typeof method === "string" && method.toUpperCase() === "HEAD") {
    const body = renderToString(node)
    if (!headers.has("content-length")) {
      headers.set("content-length", String(new TextEncoder().encode(body).byteLength))
    }
    return new Response(null, { ...responseInit, status, headers })
  }
  return new Response(renderToString(node), { ...responseInit, status, headers })
}

/**
 * Render markdown with `Bun.markdown.html()` and return trusted raw HTML.
 *
 * SECURITY: Bun's markdown HTML output is not sanitized. Raw HTML in the input
 * passes through (unless disabled via parser options) and links/attributes are
 * not filtered. Only use this with trusted markdown, or sanitize the output /
 * disable raw HTML (`noHtmlBlocks`, `noHtmlSpans`, `tagFilter`) yourself.
 */
export function markdown(input: string, options?: Bun.markdown.Options): RawHtml {
  if (typeof input !== "string") {
    throw new TypeError("markdown() expects a string")
  }
  return raw(Bun.markdown.html(input, options))
}
