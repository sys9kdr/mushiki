/**
 * Package publishing contract check.
 *
 *   bun run pack:check
 *
 * Packs the package with `npm pack` (running `prepack` to generate `dist/*.d.ts`),
 * then verifies the tarball contract in a clean temporary project:
 * 1. Tarball contents match `files` (no tests, declarations present, every
 *    `exports` target ships).
 * 2. Installing the tarball produces no peer-dependency warnings and does not
 *    pull in TypeScript.
 * 3. A TypeScript `nodenext` fixture imports the root, every middleware
 *    subpath, and `./package.json`, and typechecks with `tsc --noEmit`.
 * 4. Bun runs the fixture as a hello-world smoke test.
 * 5. An unlisted subpath (no wildcard leakage) fails resolution in both tsc
 *    and Bun.
 */
const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")

type RunResult = { stdout: string; stderr: string; exitCode: number }

async function run(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<RunResult> {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

function fail(message: string, result?: RunResult): never {
  console.error(`pack-check: ${message}`)
  if (result) {
    if (result.stdout.trim()) console.error(`stdout:\n${result.stdout.slice(-2000)}`)
    if (result.stderr.trim()) console.error(`stderr:\n${result.stderr.slice(-2000)}`)
  }
  process.exit(1)
}

function assert(condition: unknown, message: string, result?: RunResult): asserts condition {
  if (!condition) fail(message, result)
}

type PackageJson = {
  name: string
  version: string
  exports: Record<string, string | { types?: string; bun?: string; default?: string }>
}

type PackResult = {
  filename: string
  size: number
  unpackedSize: number
  files: { path: string }[]
}

/** Public subpaths: the tiny entry plus every middleware module except internal helpers. */
const SUBPATHS: Record<string, string> = {
  tiny: "createApp",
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

/** Entry-point subpaths that are not middleware modules. */
const SUBPATH_FILES: Record<string, string> = {
  tiny: "tiny.ts",
}

/** JSX/SSR runtime subpaths (explicitly exported like middleware subpaths). */
const JSX_SUBPATHS: Record<string, { file: string; symbols: string[] }> = {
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

const pkg = JSON.parse(await Bun.file(`${ROOT}/package.json`).text()) as PackageJson
const expectedTarball = `${pkg.name.replace(/^@/, "").replace("/", "-")}-${pkg.version}.tgz`

const tmpResult = await run(["mktemp", "-d"])
assert(tmpResult.exitCode === 0, "mktemp failed", tmpResult)
const tmp = tmpResult.stdout.trim()

try {
  const pack = await run(["npm", "pack", "--json", "--pack-destination", tmp], {
    env: { ...process.env, NO_COLOR: "1" },
  })
  if (pack.exitCode !== 0) fail("npm pack failed", pack)
  // `npm pack --json` prefixes lifecycle-script output on stdout; the JSON
  // report begins on the first line that starts with `[` (npm <= 11, array) or
  // `{` (npm 12+, object keyed by package name).
  const packLines = pack.stdout.split("\n")
  const jsonStart = packLines.findIndex((line) => {
    const trimmed = line.trimStart()
    return trimmed.startsWith("[") || trimmed.startsWith("{")
  })
  let packed: PackResult[]
  try {
    if (jsonStart === -1) throw new Error("no JSON report")
    const parsed = JSON.parse(packLines.slice(jsonStart).join("\n")) as PackResult[] | Record<string, PackResult>
    packed = Array.isArray(parsed) ? parsed : Object.values(parsed)
  } catch {
    fail("npm pack did not return JSON", pack)
  }
  assert(Array.isArray(packed) && packed.length === 1, "npm pack returned unexpected output")
  const info = packed[0]!
  assert(info.filename === expectedTarball, `unexpected tarball filename: ${info.filename}`)
  const tarball = `${tmp}/${info.filename}`
  const files = new Set(info.files.map((file) => file.path))

  // --- 1. Tarball contents ------------------------------------------------
  const tests = [...files].filter(
    (path) =>
      path.startsWith("test/") ||
      path.startsWith("test-d/") ||
      /(^|\/)middleware\/.*\.test\.ts$/.test(path) ||
      /\.(test|oracle\.test)\.[cm]?tsx?$/.test(path),
  )
  assert(tests.length === 0, `tarball contains test files: ${tests.join(", ")}`)

  for (const required of [
    "package.json",
    "index.ts",
    "tiny.ts",
    "dist/index.d.ts",
    "dist/tiny.d.ts",
    "README.md",
    "LICENSE",
  ]) {
    assert(files.has(required), `tarball is missing ${required}`)
  }
  assert(
    [...files].some((path) => path.startsWith("docs/") && path.endsWith(".md")),
    "tarball is missing docs/*.md",
  )
  for (const name of Object.keys(SUBPATHS)) {
    const source = SUBPATH_FILES[name] ?? `middleware/${name}.ts`
    const declaration = `dist/${source.replace(/\.ts$/, ".d.ts")}`
    assert(files.has(source), `tarball is missing ${source}`)
    assert(files.has(declaration), `tarball is missing ${declaration}`)
  }
  for (const [name, spec] of Object.entries(JSX_SUBPATHS)) {
    assert(files.has(spec.file), `tarball is missing ${spec.file}`)
    const declaration = `dist/${spec.file.replace(/\.ts$/, ".d.ts")}`
    assert(files.has(declaration), `tarball is missing ${declaration}`)
  }

  // Every exports target must exist in the tarball and in the local tree.
  const exportedSubpaths = Object.keys(pkg.exports)
  for (const name of [...Object.keys(SUBPATHS), ...Object.keys(JSX_SUBPATHS)]) {
    assert(exportedSubpaths.includes(`./${name}`), `package.json exports is missing ./${name}`)
  }
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    const targets = typeof target === "string" ? [target] : [target.types, target.bun, target.default]
    for (const value of targets) {
      if (!value) continue
      const relative = value.replace(/^\.\//, "")
      assert(files.has(relative), `exports[${subpath}] target ${value} is not in the tarball`)
      assert(await Bun.file(`${ROOT}/${relative}`).exists(), `exports[${subpath}] target ${value} is missing locally`)
    }
  }

  // --- 2. Clean install ---------------------------------------------------
  const fixture = `${tmp}/fixture`
  const mkdir = await run(["mkdir", "-p", fixture])
  assert(mkdir.exitCode === 0, "failed to create fixture directory", mkdir)
  await Bun.write(
    `${fixture}/package.json`,
    JSON.stringify({ name: "mushiki-pack-fixture", private: true, type: "module" }, null, 2) + "\n",
  )

  const install = await run(
    ["npm", "install", tarball, "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: fixture, env: { ...process.env, NO_COLOR: "1" } },
  )
  if (install.exitCode !== 0) fail("npm install of tarball failed", install)
  const installOutput = `${install.stdout}\n${install.stderr}`
  assert(
    !/npm (warn|WARN)|ERESOLVE|peer dep/i.test(installOutput),
    `npm install emitted warnings:\n${installOutput}`,
  )
  assert(
    !(await Bun.file(`${fixture}/node_modules/typescript/package.json`).exists()),
    "typescript was installed as a dependency/peer",
  )
  assert(
    (await Bun.file(`${fixture}/node_modules/${pkg.name}/package.json`).exists()),
    "package was not installed into node_modules",
  )

  // TypeScript needs Bun's ambient types; reuse the repository's @types/bun
  // without adding network dependencies to the fixture.
  const linkTypes = await run(["ln", "-s", `${ROOT}/node_modules/@types`, `${fixture}/node_modules/@types`])
  assert(linkTypes.exitCode === 0, "failed to link @types into fixture", linkTypes)

  const tscBin = `${ROOT}/node_modules/typescript/bin/tsc`
  const tsconfig = {
    compilerOptions: {
      target: "ESNext",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      verbatimModuleSyntax: true,
      resolveJsonModule: true,
      types: ["bun"],
      jsx: "react-jsx",
      jsxImportSource: "mushiki/jsx",
    },
    include: ["main.ts", "main.tsx"],
  }
  await Bun.write(`${fixture}/tsconfig.json`, JSON.stringify(tsconfig, null, 2) + "\n")

  // --- 3. TypeScript nodenext fixture ------------------------------------
  const subpathImports = Object.entries(SUBPATHS)
    .map(([name, symbol]) =>
      name === "tiny"
        ? `import { ${symbol} as tiny_${symbol} } from "${pkg.name}/${name}"`
        : `import { ${symbol} } from "${pkg.name}/${name}"`,
    )
    .join("\n")
  const symbolList = Object.entries(SUBPATHS)
    .map(([name, symbol]) => (name === "tiny" ? `tiny_${symbol}` : symbol))
    .join(", ")
  const jsxImports = Object.entries(JSX_SUBPATHS)
    .map(([name, spec]) => {
      const alias = name.replace(/[^A-Za-z0-9]/g, "_")
      const symbols = spec.symbols.map((symbol) => `${symbol} as ${alias}_${symbol}`)
      return `import { ${symbols.join(", ")} } from "${pkg.name}/${name}"`
    })
    .join("\n")
  const jsxSymbolList = Object.entries(JSX_SUBPATHS)
    .flatMap(([name, spec]) => {
      const alias = name.replace(/[^A-Za-z0-9]/g, "_")
      return spec.symbols.map((symbol) => `${alias}_${symbol}`)
    })
    .join(", ")
  const jsxSymbolCount = Object.values(JSX_SUBPATHS).reduce(
    (count, spec) => count + spec.symbols.length,
    0,
  )
  await Bun.write(
    `${fixture}/main.ts`,
    `import { createApp, type Context, type Handler, type Middleware } from "${pkg.name}"
import pkg from "${pkg.name}/package.json" with { type: "json" }
${subpathImports}
${jsxImports}

const subpathExports: Record<string, unknown> = { ${symbolList} }
if (Object.keys(subpathExports).length !== ${Object.keys(SUBPATHS).length}) {
  throw new Error("missing subpath export")
}
const jsxExports: Record<string, unknown> = { ${jsxSymbolList} }
if (Object.keys(jsxExports).length !== ${jsxSymbolCount}) {
  throw new Error("missing jsx subpath export")
}
if (pkg.name !== ${JSON.stringify(pkg.name)}) {
  throw new Error(\`unexpected package name: \${pkg.name}\`)
}

const handler: Handler = (ctx: Context) => Response.json({ hello: "world", path: new URL(ctx.req.url).pathname })
const middleware: Middleware = (ctx, next) => next(ctx)
const app = createApp().use(cors()).use(helmet()).use(middleware).get("/hello", handler)

const res = await app.request("/hello", { headers: { origin: "https://example.com" } })
if (res.status !== 200) throw new Error(\`unexpected status: \${res.status}\`)
if (res.headers.get("access-control-allow-origin") !== "*") {
  throw new Error("cors middleware did not run")
}
if (res.headers.get("x-content-type-options") !== "nosniff") {
  throw new Error("helmet middleware did not run")
}
const payload = (await res.json()) as { hello: string; path: string }
if (payload.hello !== "world" || payload.path !== "/hello") {
  throw new Error(\`unexpected body: \${JSON.stringify(payload)}\`)
}
const tinyApp = tiny_createApp().get("/tiny", () => new Response("tiny"))
const tinyConfig = tinyApp.toBun()
const tinyRes = await tinyConfig.routes["/tiny"].GET(new Request("http://localhost/tiny"))
if (tinyRes.status !== 200 || (await tinyRes.text()) !== "tiny") {
  throw new Error("tiny entry did not serve its route")
}
const jsxResponse = jsx_htmlResponse(jsx_jsx("div", { children: ["<x>", jsx_jsx("span", { children: "ok" })] }))
if (jsxResponse.headers.get("content-type") !== "text/html; charset=utf-8") {
  throw new Error("unexpected jsx content-type")
}
if ((await jsxResponse.text()) !== "<div>&lt;x&gt;<span>ok</span></div>") {
  throw new Error("unexpected jsx output")
}
const templateBody = await (await jsx_htmlResponse(jsx_html\`<p>\${"<x>"}</p>\`)).text()
if (templateBody !== "<p>&lt;x&gt;</p>") {
  throw new Error("unexpected html template output")
}
const jsxStream = await new Response(
  jsx_renderToReadableStream(jsx_jsxs("div", { children: ["a", "b"] })),
).text()
if (jsxStream !== "<div>ab</div>") throw new Error("unexpected jsx stream output")
void jsx_renderToString
void jsx_raw
void jsx_markdown
void jsx_Fragment
void jsx_jsx_runtime_jsx
void jsx_jsx_runtime_jsxs
void jsx_jsx_runtime_Fragment
void jsx_jsx_dev_runtime_jsxDEV
console.log("pack-check smoke ok")
`,
  )
  await Bun.write(
    `${fixture}/main.tsx`,
    `import { htmlResponse } from "${pkg.name}/jsx"

const view = (
  <main className="page" data-kind="smoke">
    <h1>{"<hello>"}</h1>
    <input disabled value="x" />
  </main>
)
const body = await htmlResponse(view).text()
const expected = '<main class="page" data-kind="smoke"><h1>&lt;hello&gt;</h1><input disabled="" value="x"/></main>'
if (body !== expected) throw new Error(\`unexpected jsx transform output: \${body}\`)
console.log("pack-check jsx ok")
`,
  )

  const typecheck = await run(["bun", tscBin, "--noEmit", "-p", `${fixture}/tsconfig.json`], {
    cwd: fixture,
  })
  if (typecheck.exitCode !== 0) fail("fixture typecheck failed under nodenext", typecheck)

  // --- 4. Bun runtime smoke ----------------------------------------------
  const smoke = await run(["bun", "main.ts"], { cwd: fixture })
  if (smoke.exitCode !== 0) fail("fixture smoke run failed", smoke)
  assert(
    smoke.stdout.includes("pack-check smoke ok"),
    "fixture smoke did not print success marker",
    smoke,
  )
  const jsxSmoke = await run(["bun", "main.tsx"], { cwd: fixture })
  if (jsxSmoke.exitCode !== 0) fail("fixture JSX smoke run failed", jsxSmoke)
  assert(
    jsxSmoke.stdout.includes("pack-check jsx ok"),
    "fixture JSX smoke did not print success marker",
    jsxSmoke,
  )

  // --- 5. Unlisted subpaths fail resolution ------------------------------
  await Bun.write(
    `${fixture}/bad.ts`,
    `import { SINGLE_NEXT } from "${pkg.name}/internal"\nvoid SINGLE_NEXT\n`,
  )
  const badTypecheck = await run(
    [
      "bun",
      tscBin,
      "--noEmit",
      "--target",
      "ESNext",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--strict",
      "--skipLibCheck",
      "--types",
      "bun",
      "bad.ts",
    ],
    { cwd: fixture },
  )
  assert(badTypecheck.exitCode !== 0, "unlisted subpath unexpectedly typechecked")
  const badRuntime = await run(["bun", "-e", `await import("${pkg.name}/internal")`], {
    cwd: fixture,
  })
  assert(badRuntime.exitCode !== 0, "unlisted subpath unexpectedly resolved at runtime")

  console.log(
    `pack-check: ${info.filename} (${(info.size / 1024).toFixed(1)} KiB gzipped, ` +
      `${files.size} files, ${(info.unpackedSize / 1024).toFixed(1)} KiB unpacked)`,
  )
  console.log(
    `pack-check: ${Object.keys(SUBPATHS).length + Object.keys(JSX_SUBPATHS).length} subpaths + root ` +
      `typechecked under nodenext, Bun smoke passed, no tests shipped, no install warnings`,
  )
} finally {
  await run(["rm", "-rf", tmp])
}
