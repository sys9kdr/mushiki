import { describe, expect, test } from "bun:test"
import { createApp, type Middleware, type OpenApiDocument, type StandardSchemaV1 } from "../index.ts"
import { generateLlmsTxt } from "./llms.ts"
import { generateMcpTools } from "./mcp.ts"
import { openApiDocs, openApiDocsResponse, renderOpenApiDocs } from "./openapi-docs.ts"
import { generateOpenApi } from "./openapi.ts"
import { validate } from "./validate.ts"
import { send } from "../test/helpers.ts"

describe("openApiDocs plugin", () => {
  test("serves OpenAPI JSON and a self-contained minimal HTML page by default", async () => {
    const app = createApp()
      .describe("/users/:id", { summary: "Get user", tags: ["users"] })
      .get("/users/:id", () => Response.json({ id: "1" }))
      .plugin(openApiDocs({ info: { title: "Users API", version: "2.0.0" } }))

    const jsonRes = await send(app, "/openapi.json")
    expect(jsonRes.status).toBe(200)
    expect(jsonRes.headers.get("content-type")).toBe("application/json")
    const document = (await jsonRes.json()) as OpenApiDocument
    expect(document.openapi).toBe("3.1.0")
    expect(document.info.title).toBe("Users API")
    expect(document.info.version).toBe("2.0.0")
    expect(document.paths["/users/{id}"]?.get?.summary).toBe("Get user")
    expect(document.paths["/docs"]).toBeUndefined()
    expect(document.paths["/openapi.json"]).toBeUndefined()

    const htmlRes = await send(app, "/docs")
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8")
    const html = await htmlRes.text()
    expect(html).toContain("<title>Users API</title>")
    expect(html).toContain("OpenAPI JSON")
    expect(html).toContain('href="/openapi.json"')
    expect(html).toContain("GET")
    expect(html).toContain("/users/{id}")
    expect(html).toContain("Get user")
    expect(html).not.toContain("cdn.jsdelivr.net")
    expect(html).not.toContain("<script")
  })

  test("hides docs routes from OpenAPI, MCP, and llms output", async () => {
    const app = createApp()
      .describe("/items", { summary: "List items" })
      .get("/items", () => Response.json([]))
      .plugin(openApiDocs())

    const document = generateOpenApi(app)
    expect(document.paths["/items"]).toBeDefined()
    expect(document.paths["/docs"]).toBeUndefined()
    expect(document.paths["/openapi.json"]).toBeUndefined()

    const tools = generateMcpTools(app)
    expect(tools.some((tool) => tool.name.toLowerCase().includes("docs"))).toBe(false)
    expect(tools.some((tool) => tool.name.toLowerCase().includes("openapi"))).toBe(false)

    const llms = generateLlmsTxt(app)
    expect(llms).toContain("GET /items")
    expect(llms).not.toContain("/docs")
    expect(llms).not.toContain("/openapi.json")

    const included = createApp()
      .get("/items", () => Response.json([]))
      .plugin(openApiDocs({ includeHidden: true }))
    const includedDoc = (await (await send(included, "/openapi.json")).json()) as OpenApiDocument
    expect(includedDoc.paths["/docs"]?.get).toBeDefined()
    expect(includedDoc.paths["/openapi.json"]?.get).toBeDefined()
  })

  test("forwards OpenAPI options and applies custom paths, headers, and cache control", async () => {
    const app = createApp()
      .describe("/items", { summary: "List items", tags: ["items"] })
      .get("/items", () => Response.json([]))
      .plugin(
        openApiDocs({
          path: "/reference",
          jsonPath: "/spec.json",
          title: "Custom Docs",
          info: { title: "Items API", version: "3.0.0", description: "Item service" },
          servers: [{ url: "https://api.example.com" }],
          tags: [{ name: "items", description: "Items" }],
          externalDocs: { url: "https://example.com/docs", description: "More docs" },
          pathPrefix: "/v1",
          headers: { "x-docs": "enabled" },
          cacheControl: "public, max-age=60",
        }),
      )

    const jsonRes = await send(app, "/spec.json")
    expect(jsonRes.status).toBe(200)
    expect(jsonRes.headers.get("content-type")).toBe("application/json")
    expect(jsonRes.headers.get("x-docs")).toBe("enabled")
    expect(jsonRes.headers.get("cache-control")).toBe("public, max-age=60")
    const document = (await jsonRes.json()) as OpenApiDocument
    expect(document.info).toEqual({
      title: "Items API",
      version: "3.0.0",
      description: "Item service",
    })
    expect(document.servers).toEqual([{ url: "https://api.example.com" }])
    expect(document.tags).toEqual([{ name: "items", description: "Items" }])
    expect(document.externalDocs).toEqual({
      url: "https://example.com/docs",
      description: "More docs",
    })
    expect(document.paths["/v1/items"]).toBeDefined()
    expect(document.paths["/v1/reference"]).toBeUndefined()
    expect(document.paths["/v1/spec.json"]).toBeUndefined()

    const htmlRes = await send(app, "/reference")
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(htmlRes.headers.get("x-docs")).toBe("enabled")
    expect(htmlRes.headers.get("cache-control")).toBe("public, max-age=60")
    const html = await htmlRes.text()
    expect(html).toContain("<title>Custom Docs</title>")
    expect(html).toContain('href="/spec.json"')

    expect((await send(app, "/docs")).status).toBe(404)
    expect((await send(app, "/openapi.json")).status).toBe(404)
  })

  test("supports scalar and swagger CDN shells and URL overrides", async () => {
    const scalarApp = createApp()
      .get("/x", () => new Response("ok"))
      .plugin(openApiDocs({ ui: "scalar" }))
    const scalarHtml = await (await send(scalarApp, "/docs")).text()
    expect(scalarHtml).toContain('data-url="/openapi.json"')
    expect(scalarHtml).toContain("https://cdn.jsdelivr.net/npm/@scalar/api-reference")

    const customScalarApp = createApp()
      .get("/x", () => new Response("ok"))
      .plugin(openApiDocs({ ui: "scalar", scalarUrl: "/assets/scalar.js" }))
    const customScalarHtml = await (await send(customScalarApp, "/docs")).text()
    expect(customScalarHtml).toContain('src="/assets/scalar.js"')
    expect(customScalarHtml).not.toContain("cdn.jsdelivr.net")

    const swaggerApp = createApp()
      .get("/x", () => new Response("ok"))
      .plugin(openApiDocs({ ui: "swagger" }))
    const swaggerHtml = await (await send(swaggerApp, "/docs")).text()
    expect(swaggerHtml).toContain("swagger-ui-bundle.js")
    expect(swaggerHtml).toContain("swagger-ui.css")
    expect(swaggerHtml).toContain("SwaggerUIBundle")
    expect(swaggerHtml).toContain('url: "/openapi.json"')

    const customSwaggerApp = createApp()
      .get("/x", () => new Response("ok"))
      .plugin(
        openApiDocs({
          ui: "swagger",
          swaggerUrl: "/assets/swagger.js",
          swaggerCssUrl: "/assets/swagger.css",
        }),
      )
    const customSwaggerHtml = await (await send(customSwaggerApp, "/docs")).text()
    expect(customSwaggerHtml).toContain('src="/assets/swagger.js"')
    expect(customSwaggerHtml).toContain('href="/assets/swagger.css"')
    expect(customSwaggerHtml).not.toContain("cdn.jsdelivr.net")
  })

  test("supports custom render callbacks returning HTML or Response", async () => {
    let seen: Record<string, unknown> | undefined
    const stringApp = createApp()
      .get("/x", () => new Response("ok"))
      .plugin(
        openApiDocs({
          title: "Rendered",
          headers: { "x-docs": "1" },
          cacheControl: "no-store",
          render: (context) => {
            seen = context
            return `<main>${context.title}:${context.jsonPath}</main>`
          },
        }),
      )
    const stringRes = await send(stringApp, "/docs")
    expect(stringRes.status).toBe(200)
    expect(stringRes.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(stringRes.headers.get("x-docs")).toBe("1")
    expect(stringRes.headers.get("cache-control")).toBe("no-store")
    expect(await stringRes.text()).toBe("<main>Rendered:/openapi.json</main>")
    expect(seen?.title).toBe("Rendered")
    expect(seen?.path).toBe("/docs")
    expect(seen?.jsonPath).toBe("/openapi.json")
    expect(seen?.ui).toBe("minimal")
    expect((seen?.document as OpenApiDocument).openapi).toBe("3.1.0")

    const responseApp = createApp()
      .get("/x", () => new Response("ok"))
      .plugin(
        openApiDocs({
          headers: { "x-docs": "2" },
          cacheControl: "private, max-age=0",
          render: async () =>
            new Response("custom response", {
              status: 201,
              headers: { "content-type": "text/plain", "x-custom": "yes" },
            }),
        }),
      )
    const responseRes = await send(responseApp, "/docs")
    expect(responseRes.status).toBe(201)
    expect(responseRes.headers.get("content-type")).toBe("text/plain")
    expect(responseRes.headers.get("x-custom")).toBe("yes")
    expect(responseRes.headers.get("x-docs")).toBe("2")
    expect(responseRes.headers.get("cache-control")).toBe("private, max-age=0")
    expect(await responseRes.text()).toBe("custom response")
  })

  test("normal app middleware can protect both docs routes", async () => {
    const protect: Middleware = (ctx, next) => {
      if (ctx.req.headers.get("x-docs-key") !== "secret") {
        return new Response("Unauthorized", { status: 401 })
      }
      return next(ctx)
    }
    const app = createApp()
      .use("/docs", protect)
      .use("/openapi.json", protect)
      .get("/x", () => new Response("ok"))
      .plugin(openApiDocs())

    expect((await send(app, "/docs")).status).toBe(401)
    expect((await send(app, "/openapi.json")).status).toBe(401)
    expect((await send(app, "/docs", { headers: { "x-docs-key": "secret" } })).status).toBe(200)
    expect(
      (await send(app, "/openapi.json", { headers: { "x-docs-key": "secret" } })).status,
    ).toBe(200)
  })

  test("works under an app basePath and keeps docs routes hidden", async () => {
    const app = createApp({ basePath: "/api" })
      .describe("/users", { summary: "List users" })
      .get("/users", () => Response.json([]))
      .plugin(openApiDocs({ info: { title: "API" } }))

    const jsonRes = await send(app, "/api/openapi.json")
    expect(jsonRes.status).toBe(200)
    const document = (await jsonRes.json()) as OpenApiDocument
    expect(document.paths["/api/users"]).toBeDefined()
    expect(document.paths["/api/docs"]).toBeUndefined()
    expect(document.paths["/api/openapi.json"]).toBeUndefined()

    const htmlRes = await send(app, "/api/docs")
    expect(htmlRes.status).toBe(200)
    const html = await htmlRes.text()
    expect(html).toContain('href="/api/openapi.json"')

    const collisions = createApp({ basePath: "/api" })
      .get("/docs", () => new Response("existing"))
    expect(() => collisions.plugin(openApiDocs())).toThrow(
      /path "\/docs" collides with an existing route/,
    )
  })

  test("leaves no routes registered when a prefixed collision fails", async () => {
    const docsCollision = createApp({ basePath: "/api" })
      .get("/docs", () => new Response("existing"))
    expect(() => docsCollision.plugin(openApiDocs())).toThrow(
      /path "\/docs" collides with an existing route/,
    )
    expect(docsCollision.inspect().map((route) => route.path)).toEqual(["/api/docs"])
    expect((await docsCollision.request("/api/openapi.json")).status).toBe(404)
    expect(await (await docsCollision.request("/api/docs")).text()).toBe("existing")

    const jsonCollision = createApp({ basePath: "/api" })
      .get("/openapi.json", () => new Response("existing"))
    expect(() => jsonCollision.plugin(openApiDocs())).toThrow(
      /jsonPath "\/openapi.json" collides with an existing route/,
    )
    expect(jsonCollision.inspect().map((route) => route.path)).toEqual([
      "/api/openapi.json",
    ])
    expect((await jsonCollision.request("/api/docs")).status).toBe(404)
    expect(await (await jsonCollision.request("/api/openapi.json")).text()).toBe(
      "existing",
    )

    const customCollision = createApp({ basePath: "/api" })
      .get("/reference", () => new Response("existing"))
    expect(() =>
      customCollision.plugin(
        openApiDocs({ path: "/reference", jsonPath: "/spec.json" }),
      ),
    ).toThrow(/path "\/reference" collides with an existing route/)
    expect(customCollision.inspect().map((route) => route.path)).toEqual([
      "/api/reference",
    ])
    expect((await customCollision.request("/api/spec.json")).status).toBe(404)

    const grouped = createApp()
    expect(() =>
      grouped.group("/api", (group) => {
        group.get("/docs", () => new Response("existing"))
        group.plugin(openApiDocs())
      }),
    ).toThrow(/path "\/docs" collides with an existing route/)
    expect(grouped.inspect().map((route) => route.path)).toEqual(["/api/docs"])
    expect((await grouped.request("/api/openapi.json")).status).toBe(404)
  })

  test("rejects expanded optional and trailing-slash route collisions atomically", async () => {
    const optionalDocs = createApp()
      .get("/docs/:x?", () => new Response("protected"))
    expect(() => optionalDocs.plugin(openApiDocs())).toThrow(
      /path "\/docs" collides with an existing route/,
    )
    expect(optionalDocs.inspect().map((route) => route.path)).toEqual(["/docs/:x?"])
    expect((await optionalDocs.request("/docs")).status).toBe(200)
    expect((await optionalDocs.request("/openapi.json")).status).toBe(404)

    const optionalJson = createApp()
      .get("/openapi.json/:x?", () => new Response("protected"))
    expect(() => optionalJson.plugin(openApiDocs())).toThrow(
      /jsonPath "\/openapi.json" collides with an existing route/,
    )
    expect(optionalJson.inspect().map((route) => route.path)).toEqual([
      "/openapi.json/:x?",
    ])
    expect((await optionalJson.request("/openapi.json")).status).toBe(200)
    expect((await optionalJson.request("/docs")).status).toBe(404)

    for (const trailingSlash of ["ignore", "redirect"] as const) {
      const slashJson = createApp({ trailingSlash })
        .get("/openapi.json/", () => new Response("protected"))
      expect(() => slashJson.plugin(openApiDocs())).toThrow(
        /jsonPath "\/openapi.json" collides with an existing route/,
      )
      expect(slashJson.inspect().map((route) => route.path)).toEqual([
        "/openapi.json/",
      ])
      expect((await slashJson.request("/openapi.json/")).status).toBe(200)
      expect((await slashJson.request("/docs")).status).toBe(404)

      const slashDocs = createApp({ trailingSlash })
        .get("/docs/", () => new Response("protected"))
      expect(() => slashDocs.plugin(openApiDocs())).toThrow(
        /path "\/docs" collides with an existing route/,
      )
      expect(slashDocs.inspect().map((route) => route.path)).toEqual(["/docs/"])
      expect((await slashDocs.request("/docs/")).status).toBe(200)
      expect((await slashDocs.request("/openapi.json")).status).toBe(404)
    }
  })

  test("does not treat routes outside the active basePath or group as collisions", async () => {
    const baseApp = createApp()
      .get("/docs", () => new Response("existing"))
      .get("/openapi.json", () => new Response("existing json"))
      .basePath("/api")
      .plugin(openApiDocs())

    expect(await (await baseApp.request("/docs")).text()).toBe("existing")
    expect(await (await baseApp.request("/openapi.json")).text()).toBe("existing json")
    expect((await baseApp.request("/api/docs")).status).toBe(200)
    expect((await baseApp.request("/api/openapi.json")).status).toBe(200)
    expect(baseApp.inspect().map((route) => route.path)).toEqual([
      "/docs",
      "/openapi.json",
      "/api/openapi.json",
      "/api/docs",
    ])

    const grouped = createApp().get("/docs", () => new Response("existing"))
    grouped.group("/api", (group) => {
      group.plugin(openApiDocs())
    })
    expect(await (await grouped.request("/docs")).text()).toBe("existing")
    expect((await grouped.request("/api/docs")).status).toBe(200)
    expect((await grouped.request("/api/openapi.json")).status).toBe(200)
    expect(grouped.inspect().map((route) => route.path)).toEqual([
      "/docs",
      "/api/openapi.json",
      "/api/docs",
    ])
  })

  test("uses the cheap app revision token and falls back for custom inspect providers", async () => {
    const app = createApp()
      .get("/a", () => Response.json({ a: true }))
      .plugin(openApiDocs())
    let inspectCalls = 0
    const originalInspect = app.inspect.bind(app)
    app.inspect = () => {
      inspectCalls++
      return originalInspect()
    }

    expect((await send(app, "/openapi.json")).status).toBe(200)
    expect(inspectCalls).toBe(1)
    expect((await send(app, "/docs")).status).toBe(200)
    expect((await send(app, "/openapi.json")).status).toBe(200)
    expect(inspectCalls).toBe(1)

    app.get("/b", () => Response.json({ b: true }))
    const afterRoute = (await (await send(app, "/openapi.json")).json()) as OpenApiDocument
    expect(afterRoute.paths["/b"]).toBeDefined()
    expect(inspectCalls).toBe(2)

    app.describe("/a", { summary: "Updated" })
    const afterMeta = (await (await send(app, "/openapi.json")).json()) as OpenApiDocument
    expect(afterMeta.paths["/a"]?.get?.summary).toBe("Updated")
    expect(inspectCalls).toBe(3)

    const inner = createApp().get("/a", () => Response.json({ a: true }))
    const custom = {
      inspect: () => Array.from(inner.inspect()),
      get: (path: string, handler: any) => {
        inner.get(path, handler)
        return custom
      },
      describe: (path: string, meta: any) => {
        inner.describe(path, meta)
        return custom
      },
      request: (input: string | Request, init?: RequestInit) => inner.request(input, init),
    }
    openApiDocs()(custom as any)
    const customFirst = (await (await custom.request("/openapi.json")).json()) as OpenApiDocument
    expect(customFirst.paths["/a"]?.get).toBeDefined()
    inner.get("/b", () => Response.json({ b: true }))
    const customDoc = (await (await custom.request("/openapi.json")).json()) as OpenApiDocument
    expect(customDoc.paths["/b"]).toBeDefined()
  })

  test("custom inspect providers without inspectRevision reuse cached documents", async () => {
    const inner = createApp().get("/a", () => Response.json({ a: true }))
    const seen: OpenApiDocument[] = []
    const custom = {
      inspect: () => inner.inspect(),
      get: (path: string, handler: any) => {
        inner.get(path, handler)
        return custom
      },
      describe: (path: string, meta: any) => {
        inner.describe(path, meta)
        return custom
      },
      request: (input: string | Request, init?: RequestInit) => inner.request(input, init),
    }
    openApiDocs({
      render: (context) => {
        seen.push(context.document)
        return "<main>ok</main>"
      },
    })(custom as any)
    expect(await (await custom.request("/docs")).text()).toBe("<main>ok</main>")
    expect(await (await custom.request("/docs")).text()).toBe("<main>ok</main>")
    expect(seen).toHaveLength(2)
    expect(seen[1]).toBe(seen[0])
  })

  test("rejects invalid options and route collisions clearly", () => {
    expect(() => openApiDocs(null as any)).toThrow(/options must be an object/)
    expect(() => openApiDocs([] as any)).toThrow(/options must be an object/)
    expect(() => openApiDocs({ path: "docs" })).toThrow(/path must be a string starting with "\/"/)
    expect(() => openApiDocs({ jsonPath: "spec" })).toThrow(
      /jsonPath must be a string starting with "\/"/,
    )
    expect(() => openApiDocs({ path: "/docs/:id" })).toThrow(/static route path/)
    expect(() => openApiDocs({ jsonPath: "/files/*" })).toThrow(/static route path/)
    expect(() => openApiDocs({ path: "/docs?x=1" })).toThrow(/query, or hash/)
    expect(() => openApiDocs({ path: "/docs#top" })).toThrow(/query, or hash/)
    expect(() => openApiDocs({ path: "/same", jsonPath: "/same" })).toThrow(/must be different/)
    expect(() => openApiDocs({ path: "/docs", jsonPath: "/docs/" })).toThrow(/must be different/)
    expect(() => openApiDocs({ ui: "redoc" as any })).toThrow(/ui must be/)
    expect(() => openApiDocs({ title: 1 as any })).toThrow(/title must be a string/)
    expect(() => openApiDocs({ render: 1 as any })).toThrow(/render must be a function/)
    expect(() => openApiDocs({ scalarUrl: "" })).toThrow(/non-empty/)
    expect(() => openApiDocs({ cacheControl: "no-store\r\n" })).toThrow(/CR\/LF/)
    expect(() => openApiDocs({ cacheControl: 1 as any })).toThrow(/cacheControl must be a string/)
    expect(() => openApiDocs({ headers: { "x-bad": "a\nb" } })).toThrow(/headers must be valid/)

    const docsCollision = createApp().get("/docs", () => new Response("existing"))
    expect(() => docsCollision.plugin(openApiDocs())).toThrow(
      /path "\/docs" collides with an existing route/,
    )
    expect((docsCollision.diagnostics()).length).toBe(0)

    const postCollision = createApp().post("/docs", () => new Response("existing"))
    expect(() => postCollision.plugin(openApiDocs())).toThrow(
      /path "\/docs" collides with an existing route/,
    )

    const jsonCollision = createApp().get("/openapi.json", () => new Response("existing"))
    expect(() => jsonCollision.plugin(openApiDocs())).toThrow(
      /jsonPath "\/openapi.json" collides with an existing route/,
    )
  })

  test("caches generated documents and pages until routes or metadata change", async () => {
    const schema: StandardSchemaV1<unknown, unknown> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => ({ value }),
      },
    }
    const app = createApp()
      .get("/a", () => Response.json({ a: true }))
      .plugin(openApiDocs())

    const firstJson = (await (await send(app, "/openapi.json")).json()) as OpenApiDocument
    expect(firstJson.paths["/a"]).toBeDefined()
    expect(await (await send(app, "/docs")).text()).toContain("/a")

    app.get("/b", () => Response.json({ b: true }))
    const secondJson = (await (await send(app, "/openapi.json")).json()) as OpenApiDocument
    expect(secondJson.paths["/a"]).toBeDefined()
    expect(secondJson.paths["/b"]).toBeDefined()
    expect(await (await send(app, "/docs")).text()).toContain("/b")

    app.describe("/a", { summary: "Updated A" })
    const thirdJson = (await (await send(app, "/openapi.json")).json()) as OpenApiDocument
    expect(thirdJson.paths["/a"]?.get?.summary).toBe("Updated A")
    expect(await (await send(app, "/docs")).text()).toContain("Updated A")

    app.use(
      validate(schema, {
        source: "query",
        jsonSchema: {
          type: "object",
          properties: { page: { type: "string" } },
        },
      }),
    )
    const fourthJson = (await (await send(app, "/openapi.json")).json()) as OpenApiDocument
    expect(fourthJson.paths["/a"]?.get?.parameters?.some((p) => p.name === "page")).toBe(true)
  })

  test("works when dispatched through toBun routes", async () => {
    const app = createApp()
      .get("/page", () => new Response("ok"))
      .plugin(openApiDocs())
    const routes = app.toBun().routes
    const jsonRes = await routes["/openapi.json"]!.GET(new Request("http://localhost/openapi.json"))
    expect(jsonRes.status).toBe(200)
    const document = (await jsonRes.json()) as OpenApiDocument
    expect(document.paths["/page"]).toBeDefined()
    expect(document.paths["/docs"]).toBeUndefined()
    const htmlRes = await routes["/docs"]!.GET(new Request("http://localhost/docs"))
    expect(await htmlRes.text()).toContain("/page")
  })
})

describe("renderOpenApiDocs and openApiDocsResponse", () => {
  function sampleDocument(): OpenApiDocument {
    return {
      openapi: "3.1.0",
      info: { title: "Sample API", version: "1.0.0", description: "Sample <service>" },
      paths: {
        "/items": {
          get: {
            operationId: "getItems",
            summary: "List <items>",
            responses: { "200": { description: "OK" } },
          },
        },
        "/items/:id": {
          delete: {
            operationId: "deleteItem",
            responses: { "204": { description: "Deleted" } },
          },
        },
      },
    }
  }

  test("renders minimal HTML with escaped content and operation details", () => {
    const html = renderOpenApiDocs(sampleDocument(), {
      title: "<Sample>",
      jsonPath: "/spec.json",
    })
    expect(html).toContain("<title>&lt;Sample&gt;</title>")
    expect(html).toContain("Sample &lt;service&gt;")
    expect(html).toContain("List &lt;items&gt;")
    expect(html).toContain("DELETE")
    expect(html).toContain("deleteItem")
    expect(html).toContain('href="/spec.json"')
    expect(html).not.toContain("<items>")
  })

  test("renders scalar and swagger shells with custom URLs and script-safe JSON paths", () => {
    const scalar = renderOpenApiDocs(sampleDocument(), {
      ui: "scalar",
      scalarUrl: "/assets/scalar.js",
      jsonPath: '/spec"x.json',
    })
    expect(scalar).toContain('src="/assets/scalar.js"')
    expect(scalar).toContain('data-url="/spec&quot;x.json"')
    expect(scalar).not.toContain("cdn.jsdelivr.net")

    const swagger = renderOpenApiDocs(sampleDocument(), {
      ui: "swagger",
      swaggerUrl: "/assets/swagger.js",
      swaggerCssUrl: "/assets/swagger.css",
      jsonPath: "/spec</script>.json",
    })
    expect(swagger).toContain('src="/assets/swagger.js"')
    expect(swagger).toContain('href="/assets/swagger.css"')
    expect(swagger).toContain("SwaggerUIBundle")
    expect(swagger).not.toContain("</script>.json")
    expect(swagger).toContain("\\u003c/script\\u003e.json")
  })

  test("validates render options and document shape", () => {
    expect(() => renderOpenApiDocs(null as any)).toThrow(/requires an OpenAPI document/)
    expect(() => renderOpenApiDocs(sampleDocument(), null as any)).toThrow(/must be an object/)
    expect(() => renderOpenApiDocs(sampleDocument(), { ui: "other" as any })).toThrow(/ui must be/)
    expect(() => renderOpenApiDocs(sampleDocument(), { title: 1 as any })).toThrow(
      /title must be a string/,
    )
    expect(() => renderOpenApiDocs(sampleDocument(), { jsonPath: "" })).toThrow(/non-empty/)
    expect(() => renderOpenApiDocs(sampleDocument(), { scalarUrl: "a\nb" })).toThrow(/CR\/LF/)
  })

  test("builds an HTML Response with configured headers", async () => {
    const res = openApiDocsResponse(sampleDocument(), {
      title: "Helper Docs",
      headers: { "x-helper": "yes" },
      cacheControl: "no-store",
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(res.headers.get("x-helper")).toBe("yes")
    expect(res.headers.get("cache-control")).toBe("no-store")
    const html = await res.text()
    expect(html).toContain("<title>Helper Docs</title>")
    expect(html).toContain("/items")

    expect(() => openApiDocsResponse(sampleDocument(), { headers: { "x-bad": "a\nb" } })).toThrow(
      /headers must be valid/,
    )
  })
})
