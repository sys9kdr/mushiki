/**
 * Public subpath manifest (single source of truth for wiring metadata).
 *
 * `scripts/pack-check.ts`, `scripts/size.ts`, and `scripts/check-wiring.ts`
 * all derive their public subpath lists from this module. Keep this list in
 * sync with `package.json#exports`; `bun run wiring:check` enforces that.
 */

/**
 * Root runtime exports. The root `mushiki` entry is core-only; middleware,
 * response helpers, and other policies are exposed through explicit subpaths.
 * Shared by the root export test, docs drift check, and pack-check fixture.
 */
export const ROOT_RUNTIME_EXPORTS = [
  "App",
  "abortableStream",
  "bindSignal",
  "createApp",
  "createAppWithOptions",
  "defineRoutes",
  "forkContext",
  "onCancel",
  "onClose",
  "onFinish",
  "waitUntil",
] as const

/**
 * Public middleware subpaths: subpath name -> symbol imported from that
 * subpath by the pack-check fixture.
 */
export const MIDDLEWARE_SUBPATHS: Record<string, string> = {
  accepts: "accepts",
  auth: "authenticate",
  body: "body",
  cache: "cache",
  "cache-policy": "cachePolicy",
  client: "createClient",
  "client-ip": "clientIp",
  combine: "combine",
  compress: "compress",
  cookie: "cookie",
  cors: "cors",
  cron: "cron",
  csrf: "csrf",
  etag: "etag",
  file: "file",
  headers: "withHeaders",
  health: "health",
  "http-error": "HttpError",
  helmet: "helmet",
  "idle-timeout": "idleTimeout",
  "ip-restriction": "ipRestriction",
  jwt: "jwt",
  logger: "logger",
  llms: "generateLlmsTxt",
  mcp: "generateMcpTools",
  "mcp-endpoint": "mcpEndpoint",
  metrics: "createMetrics",
  observe: "observe",
  openapi: "generateOpenApi",
  "openapi-docs": "openApiDocs",
  overload: "createOverloadGuard",
  proxy: "proxy",
  "rate-limit": "rateLimit",
  "request-id": "requestId",
  response: "json",
  "route-meta": "setRouteMeta",
  "server-timing": "serverTiming",
  session: "session",
  sse: "sse",
  static: "serveStatic",
  "static-dir": "staticDir",
  testing: "createTestClient",
  timeout: "timeout",
  validate: "validate",
  "validate-response": "validateResponse",
  "validate-request": "validateRequest",
  derive: "derive",
  plugin: "definePlugin",
}

/** JSX/SSR runtime subpaths (explicitly exported like middleware subpaths). */
export const JSX_SUBPATHS: Record<string, { file: string; symbols: string[] }> = {
  jsx: {
    file: "jsx/index.ts",
    symbols: [
      "Fragment",
      "Suspense",
      "html",
      "htmlResponse",
      "jsx",
      "jsxs",
      "markdown",
      "raw",
      "renderToString",
      "renderToReadableStream",
    ],
  },
  "jsx/jsx-runtime": {
    file: "jsx/jsx-runtime.ts",
    symbols: ["Fragment", "Suspense", "jsx", "jsxs"],
  },
  "jsx/jsx-dev-runtime": {
    file: "jsx/jsx-dev-runtime.ts",
    symbols: ["jsxDEV"],
  },
}

/**
 * Non-public middleware modules shipped for internal runtime imports. Every
 * non-test `middleware/*.ts` must be either a public subpath above or listed
 * here; add new internal helpers explicitly so they cannot silently become
 * importable or forgotten in the export wiring.
 */
export const INTERNAL_MIDDLEWARE_HELPERS = [
  "base64",
  "content-type",
  "core",
  "error-envelope",
  "file-shared",
  "finalize",
  "internal",
  "ipv4",
  "json-schema",
  "lifecycle",
  "multipart",
  "openapi-shared",
  "response-body",
  "route-prefix",
  "scope-match",
  "symbols",
  "thenable",
] as const
