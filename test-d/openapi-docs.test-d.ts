/**
 * Type-level tests for the OpenAPI docs UI plugin and helpers.
 * Checked with `bun run test:types` and the root typecheck; nothing runs.
 */
import {
  createApp,
  openApiDocs,
  openApiDocsResponse,
  renderOpenApiDocs,
  type OpenApiDocument,
  type OpenApiDocsOptions,
  type OpenApiDocsRenderContext,
  type OpenApiDocsRenderResult,
  type OpenApiDocsResponseOptions,
  type OpenApiDocsUi,
  type Plugin,
  type RenderOpenApiDocsOptions,
} from "../index.ts"
import {
  openApiDocs as openApiDocsSubpath,
  type OpenApiDocsApp,
  type OpenApiDocsPlugin,
  type OpenApiDocsRender,
} from "../middleware/openapi-docs.ts"
import { createApp as createTinyApp, type Plugin as TinyPlugin } from "../tiny.ts"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const options: OpenApiDocsOptions = {
  path: "/reference",
  jsonPath: "/spec.json",
  title: "API Docs",
  ui: "minimal",
  info: { title: "API", version: "1.0.0", description: "Service" },
  servers: [{ url: "https://api.example.com" }],
  tags: [{ name: "items" }],
  externalDocs: { url: "https://example.com/docs" },
  includeHidden: false,
  pathPrefix: "/v1",
  headers: { "x-docs": "enabled" },
  cacheControl: "public, max-age=60",
  scalarUrl: "/assets/scalar.js",
  swaggerUrl: "/assets/swagger.js",
  swaggerCssUrl: "/assets/swagger.css",
  render: (context) => {
    const title: string = context.title
    const path: string = context.path
    const jsonPath: string = context.jsonPath
    const ui: OpenApiDocsUi = context.ui
    const document: OpenApiDocument = context.document
    void title
    void path
    void jsonPath
    void ui
    void document
    return "<main>docs</main>"
  },
}

const plugin: OpenApiDocsPlugin = openApiDocs(options)
const subpathPlugin: OpenApiDocsPlugin = openApiDocsSubpath(options)
const rootPlugin: Plugin = plugin
const tinyPlugin: TinyPlugin = plugin
void subpathPlugin
void rootPlugin
void tinyPlugin

const pluginApp = createApp().plugin(plugin)
const tinyPluginApp = createTinyApp().plugin(plugin)
void pluginApp
void tinyPluginApp

const appShape: OpenApiDocsApp = createApp()
void appShape

const render: OpenApiDocsRender = async (context) => {
  const result: OpenApiDocsRenderResult = "<main>docs</main>"
  const doc: OpenApiDocument = context.document
  void doc
  void result
  return new Response("<main>docs</main>", { headers: { "content-type": "text/html" } })
}
void render

const document: OpenApiDocument = {
  openapi: "3.1.0",
  info: { title: "API", version: "1.0.0" },
  paths: {},
}

const renderOptions: RenderOpenApiDocsOptions = {
  title: "API Docs",
  jsonPath: "/openapi.json",
  ui: "swagger",
  swaggerUrl: "/assets/swagger.js",
  swaggerCssUrl: "/assets/swagger.css",
}
const html: string = renderOpenApiDocs(document, renderOptions)
void html

const responseOptions: OpenApiDocsResponseOptions = {
  ...renderOptions,
  headers: { "x-docs": "enabled" },
  cacheControl: "no-store",
}
const response: Response = openApiDocsResponse(document, responseOptions)
void response

type _UiUnion = Expect<Equal<OpenApiDocsUi, "minimal" | "scalar" | "swagger">>
type _RenderContext = Expect<
  Equal<
    OpenApiDocsRenderContext["document"],
    OpenApiDocument
  >
>
type _OptionsExtendOpenApi = Expect<
  "info" extends keyof OpenApiDocsOptions ? true : false
>

// @ts-expect-error ui is restricted to the built-in names
openApiDocs({ ui: "redoc" })
// @ts-expect-error title must be a string
openApiDocs({ title: 1 })
// @ts-expect-error path must be a string
openApiDocs({ path: 1 })
// @ts-expect-error render must return string or Response
openApiDocs({ render: () => 1 })
// @ts-expect-error cacheControl must be a string
openApiDocs({ cacheControl: 1 })
// @ts-expect-error renderOpenApiDocs ui is restricted
renderOpenApiDocs(document, { ui: "other" })
// @ts-expect-error openApiDocsResponse headers must be HeadersInit
openApiDocsResponse(document, { headers: 1 })
