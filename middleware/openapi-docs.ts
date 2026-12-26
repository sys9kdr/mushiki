import type { Handler } from "./core.ts"
import type { OpenApiDocument, OpenApiOptions } from "./openapi.ts"
import { generateOpenApi } from "./openapi.ts"
import type { RouteInspection, RouteMeta } from "./route-meta.ts"

/** App surface required by the OpenAPI docs plugin (root and tiny apps). */
export type OpenApiDocsApp = {
  inspect(): RouteInspection[]
  get(path: string, handler: Handler<any>): unknown
  describe(path: string, meta: RouteMeta): unknown
}

/** Built-in documentation page renderers. */
export type OpenApiDocsUi = "minimal" | "scalar" | "swagger"

/** Context passed to a custom docs `render` callback. */
export type OpenApiDocsRenderContext = {
  /** Generated OpenAPI 3.1 document for the current app. */
  document: OpenApiDocument
  /** Resolved page title. */
  title: string
  /** Resolved docs page path, including any app basePath/group prefix. */
  path: string
  /** Resolved OpenAPI JSON path, including any app basePath/group prefix. */
  jsonPath: string
  /** Selected built-in UI name (also set when `render` is provided). */
  ui: OpenApiDocsUi
}

export type OpenApiDocsRenderResult = string | Response

export type OpenApiDocsRender = (
  context: OpenApiDocsRenderContext,
) => OpenApiDocsRenderResult | Promise<OpenApiDocsRenderResult>

/** Options for `renderOpenApiDocs()` and `openApiDocsResponse()`. */
export type RenderOpenApiDocsOptions = {
  /** Page title; defaults to `document.info.title`. */
  title?: string
  /** URL path of the OpenAPI JSON document linked from the page. */
  jsonPath?: string
  /** Built-in page renderer. Defaults to `"minimal"`. */
  ui?: OpenApiDocsUi
  /** Override the Scalar script URL (defaults to jsDelivr). */
  scalarUrl?: string
  /** Override the Swagger UI bundle URL (defaults to jsDelivr). */
  swaggerUrl?: string
  /** Override the Swagger UI stylesheet URL (defaults to jsDelivr). */
  swaggerCssUrl?: string
}

/** Options for `openApiDocsResponse()`. */
export type OpenApiDocsResponseOptions = RenderOpenApiDocsOptions & {
  /** Extra response headers applied to the HTML response. */
  headers?: Bun.HeadersInit
  /** `Cache-Control` value applied to the HTML response. */
  cacheControl?: string
}

export type OpenApiDocsOptions = OpenApiOptions & {
  /** Docs HTML route path. Defaults to `"/docs"`. */
  path?: string
  /** OpenAPI JSON route path. Defaults to `"/openapi.json"`. */
  jsonPath?: string
  /** Page title; defaults to `info.title` or `"API"`. */
  title?: string
  /** Built-in page renderer. Defaults to `"minimal"`. */
  ui?: OpenApiDocsUi
  /** Custom renderer returning HTML text or a complete `Response`. */
  render?: OpenApiDocsRender
  /** Extra headers applied to both docs responses. */
  headers?: Bun.HeadersInit
  /** `Cache-Control` value applied to both docs responses. */
  cacheControl?: string
  /** Override the Scalar script URL (defaults to jsDelivr). */
  scalarUrl?: string
  /** Override the Swagger UI bundle URL (defaults to jsDelivr). */
  swaggerUrl?: string
  /** Override the Swagger UI stylesheet URL (defaults to jsDelivr). */
  swaggerCssUrl?: string
}

/** Plugin returned by `openApiDocs()`, usable with `app.plugin(...)`. */
export type OpenApiDocsPlugin = (app: OpenApiDocsApp) => void

const DEFAULT_SCALAR_URL = "https://cdn.jsdelivr.net/npm/@scalar/api-reference"
const DEFAULT_SWAGGER_URL =
  "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"
const DEFAULT_SWAGGER_CSS_URL =
  "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character]!)
}

function safeJsString(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
}

function assertOptionsObject(value: unknown, who: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${who} must be an object`)
  }
}

function validateUi(value: unknown): OpenApiDocsUi {
  if (value === "minimal" || value === "scalar" || value === "swagger") return value
  throw new TypeError('openApiDocs ui must be "minimal", "scalar", or "swagger"')
}

function validateDocsPath(value: unknown, name: "path" | "jsonPath"): string {
  if (typeof value !== "string" || !value.startsWith("/")) {
    throw new TypeError(`openApiDocs ${name} must be a string starting with "/"`)
  }
  if (/[\r\n\t?#]/.test(value)) {
    throw new TypeError(`openApiDocs ${name} must not contain whitespace, query, or hash characters`)
  }
  const segments = value.split("/")
  for (const segment of segments) {
    if (segment.startsWith(":") || segment === "*") {
      throw new TypeError(
        `openApiDocs ${name} must be a static route path without parameters or wildcards`,
      )
    }
  }
  return value
}

function comparablePath(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path
}

function validateTitle(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new TypeError("openApiDocs title must be a string")
  return value
}

function validateStringOption(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.length === 0 || /[\r\n]/.test(value)) {
    throw new TypeError(`openApiDocs ${name} must be a non-empty string without CR/LF`)
  }
  return value
}

function resolveUrl(value: string | undefined, name: string, fallback: string): string {
  return validateStringOption(value, name) ?? fallback
}

type PreparedDocsHeaders = {
  entries: Array<[string, string]>
  cacheControl?: string
}

function prepareDocsHeaders(headers: unknown, cacheControl: unknown): PreparedDocsHeaders {
  let normalized: Headers
  try {
    normalized = new Headers(headers as Bun.HeadersInit | undefined)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new TypeError(`openApiDocs headers must be valid HeadersInit: ${message}`)
  }
  if (cacheControl !== undefined) {
    if (typeof cacheControl !== "string") {
      throw new TypeError("openApiDocs cacheControl must be a string")
    }
    if (/[\r\n]/.test(cacheControl)) {
      throw new TypeError("openApiDocs cacheControl must not contain CR/LF")
    }
  }
  return {
    entries: [...normalized],
    ...(cacheControl === undefined ? {} : { cacheControl }),
  }
}

function buildDocsHeaders(contentType: string, prepared: PreparedDocsHeaders): Headers {
  const headers = new Headers()
  headers.set("content-type", contentType)
  for (const [name, value] of prepared.entries) headers.set(name, value)
  if (prepared.cacheControl !== undefined) {
    headers.set("cache-control", prepared.cacheControl)
  }
  return headers
}

function applyDocsHeaders(response: Response, prepared: PreparedDocsHeaders): Response {
  if (prepared.entries.length === 0 && prepared.cacheControl === undefined) return response
  const headers = new Headers(response.headers)
  for (const [name, value] of prepared.entries) headers.set(name, value)
  if (prepared.cacheControl !== undefined) {
    headers.set("cache-control", prepared.cacheControl)
  }
  const status = response.status
  const bodyForbidden = status === 101 || status === 204 || status === 205 || status === 304
  try {
    return new Response(bodyForbidden ? null : response.body, {
      status,
      statusText: response.statusText,
      headers,
    })
  } catch {
    return response
  }
}

function htmlResponse(html: string, prepared: PreparedDocsHeaders): Response {
  return new Response(html, {
    headers: buildDocsHeaders("text/html; charset=utf-8", prepared),
  })
}

function jsonResponse(document: OpenApiDocument, prepared: PreparedDocsHeaders): Response {
  return new Response(JSON.stringify(document), {
    headers: buildDocsHeaders("application/json", prepared),
  })
}

function renderMinimalHtml(
  document: OpenApiDocument,
  title: string,
  jsonPath: string,
): string {
  const sections: string[] = []
  for (const [path, operations] of Object.entries(document.paths)) {
    if (operations === null || typeof operations !== "object") continue
    const items: string[] = []
    for (const [method, operation] of Object.entries(operations)) {
      if (operation === null || typeof operation !== "object") continue
      const label = operation.summary ?? operation.description
      const operationId = operation.operationId
      const detail =
        label !== undefined
          ? `<span>${escapeHtml(label)}</span>`
          : `<span class="meta">${escapeHtml(operationId)}</span>`
      items.push(
        `<li><span class="method">${escapeHtml(method.toUpperCase())}</span> ${detail}</li>`,
      )
    }
    sections.push(
      `<section><h2><code>${escapeHtml(path)}</code></h2><ul>${items.join("")}</ul></section>`,
    )
  }
  const description =
    document.info.description === undefined
      ? ""
      : `<p class="meta">${escapeHtml(document.info.description)}</p>`
  const body =
    sections.length === 0
      ? '<p class="meta">No documented operations.</p>'
      : sections.join("")
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="alternate" type="application/json" href="${escapeHtml(jsonPath)}">
<style>
:root{color-scheme:light dark}
body{font-family:system-ui,sans-serif;line-height:1.5;margin:0 auto;max-width:960px;padding:1.5rem}
header{display:flex;flex-wrap:wrap;align-items:baseline;gap:.75rem;border-bottom:1px solid #8884;padding-bottom:.75rem}
h1{font-size:1.5rem;margin:0}
h2{font-size:1rem;margin:0 0 .5rem}
section{margin-top:1.25rem}
ul{list-style:none;margin:0;padding:0}
li{padding:.25rem 0}
.method{display:inline-block;min-width:4.5rem;font-weight:600;font-family:ui-monospace,monospace}
code{font-family:ui-monospace,monospace}
.meta{opacity:.75}
</style>
</head>
<body>
<header>
<h1>${escapeHtml(title)}</h1>
<span class="meta">${escapeHtml(document.info.version)}</span>
<a href="${escapeHtml(jsonPath)}">OpenAPI JSON</a>
</header>
${description}
<main>${body}</main>
</body>
</html>
`
}

function renderScalarHtml(title: string, jsonPath: string, scalarUrl: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
</head>
<body>
<script id="api-reference" data-url="${escapeHtml(jsonPath)}"></script>
<script src="${escapeHtml(scalarUrl)}"></script>
</body>
</html>
`
}

function renderSwaggerHtml(
  title: string,
  jsonPath: string,
  swaggerUrl: string,
  swaggerCssUrl: string,
): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${escapeHtml(swaggerCssUrl)}">
</head>
<body>
<div id="swagger-ui"></div>
<script src="${escapeHtml(swaggerUrl)}"></script>
<script>
window.ui = SwaggerUIBundle({ url: ${safeJsString(jsonPath)}, dom_id: "#swagger-ui" });
</script>
</body>
</html>
`
}

/**
 * Render a self-contained HTML documentation page for an OpenAPI document.
 * The default `"minimal"` UI has no external scripts and lists paths and
 * operations with a link to the JSON document. `"scalar"` and `"swagger"` load
 * CDN scripts/styles by default, so strict CSP deployments must allow those
 * origins or override the URLs to self-hosted assets. `"minimal"` uses inline
 * CSS only (no JavaScript).
 */
export function renderOpenApiDocs(
  document: OpenApiDocument,
  options: RenderOpenApiDocsOptions = {},
): string {
  assertOptionsObject(options, "openApiDocs render options")
  if (
    document === null ||
    typeof document !== "object" ||
    document.paths === null ||
    typeof document.paths !== "object"
  ) {
    throw new TypeError("renderOpenApiDocs requires an OpenAPI document")
  }
  const title = validateTitle(options.title) ?? document.info?.title ?? "API Docs"
  const jsonPath = validateStringOption(options.jsonPath, "jsonPath") ?? "/openapi.json"
  const ui = options.ui === undefined ? "minimal" : validateUi(options.ui)
  const scalarUrl = resolveUrl(options.scalarUrl, "scalarUrl", DEFAULT_SCALAR_URL)
  const swaggerUrl = resolveUrl(options.swaggerUrl, "swaggerUrl", DEFAULT_SWAGGER_URL)
  const swaggerCssUrl = resolveUrl(
    options.swaggerCssUrl,
    "swaggerCssUrl",
    DEFAULT_SWAGGER_CSS_URL,
  )
  if (ui === "minimal") return renderMinimalHtml(document, title, jsonPath)
  if (ui === "scalar") return renderScalarHtml(title, jsonPath, scalarUrl)
  return renderSwaggerHtml(title, jsonPath, swaggerUrl, swaggerCssUrl)
}

/**
 * Build an HTML `Response` for an OpenAPI document using the same renderer and
 * header/cache rules as the `openApiDocs()` plugin.
 */
export function openApiDocsResponse(
  document: OpenApiDocument,
  options: OpenApiDocsResponseOptions = {},
): Response {
  assertOptionsObject(options, "openApiDocs response options")
  const prepared = prepareDocsHeaders(options.headers, options.cacheControl)
  return htmlResponse(renderOpenApiDocs(document, options), prepared)
}

function findCollision(inspections: readonly RouteInspection[], path: string): boolean {
  return inspections.some((inspection) => inspection.path === path)
}

function inferPrefix(resolved: string, configured: string): string | undefined {
  if (configured === "/") return resolved === "/" ? "" : resolved
  if (resolved === configured) return ""
  if (resolved.endsWith(configured)) return resolved.slice(0, resolved.length - configured.length)
  return undefined
}

function joinPrefixPath(prefix: string, path: string): string {
  if (prefix === "") return path
  if (path === "/") return prefix
  return prefix + path
}

/**
 * Register OpenAPI documentation routes on an app.
 *
 * `GET <jsonPath>` (default `"/openapi.json"`) serves the generated OpenAPI
 * document as JSON; `GET <path>` (default `"/docs"`) serves an HTML page. Both
 * routes are marked `hidden` in route metadata so they stay out of generated
 * OpenAPI, MCP, and `llms.txt` output unless `includeHidden: true` is passed.
 * Normal app middleware (global or scoped) runs for both routes, so auth or
 * rate-limit middleware can protect them.
 *
 * `ui: "minimal"` (default) is self-contained and needs no external assets.
 * `ui: "scalar"` and `ui: "swagger"` load scripts/styles from jsDelivr by
 * default; strict CSP deployments must allow those origins or point
 * `scalarUrl`/`swaggerUrl`/`swaggerCssUrl` at self-hosted assets. A custom
 * `render(context)` callback can return HTML text or a complete `Response`.
 */
export function openApiDocs(options: OpenApiDocsOptions = {}): OpenApiDocsPlugin {
  assertOptionsObject(options, "openApiDocs options")
  const path = validateDocsPath(options.path ?? "/docs", "path")
  const jsonPath = validateDocsPath(options.jsonPath ?? "/openapi.json", "jsonPath")
  if (comparablePath(path) === comparablePath(jsonPath)) {
    throw new TypeError(
      `openApiDocs path ${JSON.stringify(path)} and jsonPath ${JSON.stringify(jsonPath)} must be different`,
    )
  }
  const ui = options.ui === undefined ? "minimal" : validateUi(options.ui)
  if (options.render !== undefined && typeof options.render !== "function") {
    throw new TypeError("openApiDocs render must be a function")
  }
  const configuredTitle = validateTitle(options.title)
  const prepared = prepareDocsHeaders(options.headers, options.cacheControl)
  const scalarUrl = validateStringOption(options.scalarUrl, "scalarUrl")
  const swaggerUrl = validateStringOption(options.swaggerUrl, "swaggerUrl")
  const swaggerCssUrl = validateStringOption(options.swaggerCssUrl, "swaggerCssUrl")

  const openApiOptions: OpenApiOptions = {}
  if (options.info !== undefined) openApiOptions.info = { ...options.info }
  if (options.servers !== undefined) openApiOptions.servers = options.servers.slice()
  if (options.tags !== undefined) openApiOptions.tags = options.tags.slice()
  if (options.externalDocs !== undefined) {
    openApiOptions.externalDocs = { ...options.externalDocs }
  }
  if (options.includeHidden !== undefined) {
    openApiOptions.includeHidden = options.includeHidden
  }
  if (options.pathPrefix !== undefined) openApiOptions.pathPrefix = options.pathPrefix

  const render = options.render

  return (app) => {
    const existing = app.inspect()
    if (findCollision(existing, path)) {
      throw new TypeError(
        `openApiDocs path ${JSON.stringify(path)} collides with an existing route`,
      )
    }
    if (findCollision(existing, jsonPath)) {
      throw new TypeError(
        `openApiDocs jsonPath ${JSON.stringify(jsonPath)} collides with an existing route`,
      )
    }

    let resolvedPath = path
    let resolvedJsonPath = jsonPath

    const jsonHandler: Handler<any> = () =>
      jsonResponse(generateOpenApi(app, openApiOptions), prepared)

    const docsHandler: Handler<any> = async () => {
      const document = generateOpenApi(app, openApiOptions)
      const title = configuredTitle ?? document.info.title
      if (render !== undefined) {
        const rendered = await render({
          document,
          title,
          path: resolvedPath,
          jsonPath: resolvedJsonPath,
          ui,
        })
        if (typeof rendered === "string") return htmlResponse(rendered, prepared)
        if (rendered instanceof Response) return applyDocsHeaders(rendered, prepared)
        throw new TypeError("openApiDocs render must return a string or Response")
      }
      const html = renderOpenApiDocs(document, {
        title,
        jsonPath: resolvedJsonPath,
        ui,
        ...(scalarUrl === undefined ? {} : { scalarUrl }),
        ...(swaggerUrl === undefined ? {} : { swaggerUrl }),
        ...(swaggerCssUrl === undefined ? {} : { swaggerCssUrl }),
      })
      return htmlResponse(html, prepared)
    }

    const beforeJson = existing.length
    app.get(jsonPath, jsonHandler)
    const afterJson = app.inspect()
    const jsonInspection = afterJson[beforeJson]
    if (jsonInspection === undefined) {
      throw new TypeError("openApiDocs failed to register the OpenAPI JSON route")
    }
    resolvedJsonPath = jsonInspection.path
    if (findCollision(existing, resolvedJsonPath)) {
      throw new TypeError(
        `openApiDocs jsonPath ${JSON.stringify(jsonPath)} collides with an existing route`,
      )
    }

    const prefix = inferPrefix(resolvedJsonPath, jsonPath)
    if (prefix !== undefined) {
      const expectedPath = joinPrefixPath(prefix, path)
      if (findCollision(afterJson, expectedPath)) {
        throw new TypeError(
          `openApiDocs path ${JSON.stringify(path)} collides with an existing route`,
        )
      }
    }

    const beforeDocs = afterJson.length
    app.get(path, docsHandler)
    const afterDocs = app.inspect()
    const docsInspection = afterDocs[beforeDocs]
    if (docsInspection === undefined) {
      throw new TypeError("openApiDocs failed to register the docs route")
    }
    resolvedPath = docsInspection.path
    if (findCollision(afterJson, resolvedPath)) {
      throw new TypeError(
        `openApiDocs path ${JSON.stringify(path)} collides with an existing route`,
      )
    }

    app.describe(resolvedJsonPath, { hidden: true })
    app.describe(resolvedPath, { hidden: true })
  }
}
