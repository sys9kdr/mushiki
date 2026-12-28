/**
 * Type-level tests for the MCP runtime endpoint helpers.
 * Checked with `bun run test:types` and the root typecheck; nothing runs.
 */
import { createApp, type Context, type Handler, type McpEndpointApp, type McpEndpointForwardHeaders, type McpEndpointOptions, type McpRequestContext, type McpRequestHandler, type McpServerInfo } from "../index.ts"
import { createMcpHandler as createRootMcpHandler, mcpEndpoint as rootMcpEndpoint } from "../middleware/mcp-endpoint.ts"
import {
  createMcpHandler,
  mcpEndpoint,
  type McpEndpointOptions as SubpathMcpEndpointOptions,
} from "../middleware/mcp-endpoint.ts"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const app = createApp().get("/users/:id", () => Response.json({ id: "1" }))

const serverInfo: McpServerInfo = {
  name: "demo",
  version: "1.0.0",
  title: "Demo",
  websiteUrl: "https://example.com",
  icons: [{ src: "https://example.com/icon.png" }],
}
const forwardHeaders: McpEndpointForwardHeaders[] = [
  ["authorization", "cookie"],
  true,
  false,
  (name, value) => name === "authorization" && value.length > 0,
]
const options: McpEndpointOptions = {
  path: "/mcp",
  jsonPath: "/mcp.json",
  name: "demo",
  version: "1.0.0",
  serverInfo: { name: "demo", version: "1.0.0" },
  instructions: "Use tools",
  protocolVersion: "2025-06-18",
  includeHidden: false,
  namePrefix: "api_",
  filter: (inspection, method, meta) =>
    inspection.path.length > 0 && method.length > 0 && meta?.hidden !== true,
  maxBodyBytes: 1024,
  maxResponseBytes: 2048,
  forwardHeaders: ["authorization"],
}
const readonlyForwardHeaders = ["authorization", "x-custom"] as const
const readonlyOptions: McpEndpointOptions = {
  forwardHeaders: readonlyForwardHeaders,
}
void readonlyOptions
const sameOptions: SubpathMcpEndpointOptions = options
void sameOptions
void serverInfo
void forwardHeaders

const plugin = mcpEndpoint(options)
const chained: typeof app = app.plugin(plugin)
void chained
const rootPlugin: typeof plugin = rootMcpEndpoint()
void rootPlugin

const handler: McpRequestHandler = createMcpHandler(app, { path: "/manual" })
const rootHandler: McpRequestHandler = createRootMcpHandler(app)
const asRouteHandler: Handler = handler
void rootHandler
void asRouteHandler

const requestResponse: Promise<Response> = handler(new Request("http://localhost/mcp"))
const contextResponse: Promise<Response> = handler({ req: new Request("http://localhost/mcp") })
const context: Context = {
  req: new Request("http://localhost/mcp"),
  params: {},
  state: {},
  signal: new AbortController().signal,
  path: "/mcp",
  query: new URLSearchParams(),
}
const contextInput: McpRequestContext = context
const fromContext: Promise<Response> = handler(contextInput)
void requestResponse
void contextResponse
void fromContext

const endpointApp: McpEndpointApp = app
void endpointApp
type _HandlerResult = Expect<Equal<ReturnType<McpRequestHandler>, Promise<Response>>>

// Invalid options are rejected.
// @ts-expect-error path must be a string
mcpEndpoint({ path: 1 })
// @ts-expect-error jsonPath must be a string
mcpEndpoint({ jsonPath: 1 })
// @ts-expect-error maxBodyBytes must be a number
mcpEndpoint({ maxBodyBytes: "1" })
// @ts-expect-error maxResponseBytes must be a number
mcpEndpoint({ maxResponseBytes: "1" })
// @ts-expect-error includeHidden must be a boolean
mcpEndpoint({ includeHidden: "yes" })
// @ts-expect-error namePrefix must be a string
mcpEndpoint({ namePrefix: 1 })
// @ts-expect-error filter must be a function
mcpEndpoint({ filter: "no" })
// @ts-expect-error forwardHeaders must be a supported policy
mcpEndpoint({ forwardHeaders: 1 })
// @ts-expect-error serverInfo.name must be a string
mcpEndpoint({ serverInfo: { name: 1 } })
// @ts-expect-error instructions must be a string
mcpEndpoint({ instructions: 1 })
