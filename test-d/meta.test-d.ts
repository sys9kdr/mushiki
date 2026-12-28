/**
 * Type-level tests for route metadata, OpenAPI, MCP, and llms.txt helpers.
 * Checked with `bun run test:types` and the root typecheck; nothing runs.
 */
import { createApp, type BrandedRouteRequestBodyMeta, type BrandedRouteResponseMeta, type JsonSchema, type MiddlewareMetadata, type ResponseJsonSchemaMap, type ResponseStatusClass, type ResponseValidationMap, type ResponseValidationMetadata, type RouteInspection, type RouteMeta, type RouteMiddlewareInfo, type RouteRequestBodyMeta, type RouteResponseMeta, type RouteResponseValidation, type StandardSchemaV1, type ValidateResponseJsonSchema } from "../index.ts"
import { defineRequestBodyMeta, defineResponseMeta } from "../middleware/route-meta.ts"
import { validateRequest } from "../middleware/validate-request.ts"
import { validateResponse } from "../middleware/validate-response.ts"
import { validate, withJsonSchema } from "../middleware/validate.ts"
import { generateOpenApi, type OpenApiDocument, type OpenApiOptions } from "../middleware/openapi.ts"
import { generateLlmsTxt, type LlmsTxtOptions } from "../middleware/llms.ts"
import { generateMcpTools, type McpTool, type McpToolsOptions } from "../middleware/mcp.ts"
import {
  getMiddlewareMeta,
  getResponseValidationMeta,
  getValidationMeta,
  inspectRoutes,
  setRouteMeta,
} from "../middleware/route-meta.ts"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const schema: StandardSchemaV1<unknown, { name: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => ({ value: value as { name: string } }),
  },
}

const meta: RouteMeta = {
  summary: "Create user",
  description: "Creates a user",
  tags: ["users"],
  operationId: "createUser",
  responses: {
    "201": { description: "Created", schema: { type: "object" } },
    "400": { type: "object", description: "Bad request" },
  },
  requestBody: {
    required: true,
    contentType: "application/json",
    schema: { type: "object" },
  },
  operations: {
    POST: { summary: "Create" },
  },
  extensions: { "x-owner": "team" },
}

const jsonSchema: JsonSchema = { type: "object", properties: { name: { type: "string" } } }

const app = createApp()
  .describe("/users", meta)
  .routeMeta("/users", { tags: ["users", "v1"] })
  .post(
    "/users",
    validate(schema, {
      source: "body",
      jsonSchema,
      responseSchema: { type: "object" },
    }),
    (ctx) => {
      const name: string | undefined = ctx.state.body?.name
      void name
      return Response.json({ ok: true })
    },
  )

const chained: typeof app = app.describe("/x", { summary: "X" }).routeMeta("/x", {})
type _DescribeReturnsApp = Expect<Equal<typeof chained, typeof app>>

const inspected: RouteInspection[] = app.inspect()
const aliased: RouteInspection[] = app.routesMeta()
const inspectionRevision: string = app.inspectRevision()
void inspectionRevision
type _InspectHasPath = Expect<Equal<RouteInspection["path"], string>>
void inspected
void aliased

const validationMeta = getValidationMeta(validate(schema))
void validationMeta

const wrappedSchema = withJsonSchema(schema, jsonSchema)
const wrappedMeta = validate(wrappedSchema)
void wrappedMeta
const requestValidated = validateRequest({
  params: wrappedSchema,
  body: schema,
  response: { 200: wrappedSchema },
})
const requestValidations = getMiddlewareMeta(requestValidated)?.validations
void requestValidations
const middlewareValidations: MiddlewareMetadata["validations"] = undefined
const routeMiddlewareValidations: RouteMiddlewareInfo["validations"] = undefined
void middlewareValidations
void routeMiddlewareValidations
const requestInspection: RouteInspection = createApp()
  .post("/request-validated", requestValidated, () => new Response("ok"))
  .inspect()[0]!
const requestSources: string[] = requestInspection.validations.map(
  (validation) => validation.source,
)
void requestSources

const responseValidationMeta: ResponseValidationMetadata | undefined =
  getResponseValidationMeta(validateResponse(schema, { parse: "text", maxSize: 1024 }))
void responseValidationMeta
type _ResponseValidationParse = Expect<
  Equal<ResponseValidationMetadata["parse"], "auto" | "json" | "text">
>
type _ResponseValidationJsonSchema = Expect<
  Equal<
    ResponseValidationMetadata["jsonSchema"],
    Readonly<Record<string, JsonSchema>> | undefined
  >
>
type _InspectResponseValidations = Expect<
  Equal<RouteInspection["responseValidations"], RouteResponseValidation[]>
>
type _ResponseStatusClassUpper = Expect<Equal<"2XX" extends ResponseStatusClass ? true : false, true>>
const upperResponseMap: ResponseValidationMap = {
  200: schema,
  "2XX": schema,
  "4xx": schema,
  default: schema,
}
void upperResponseMap
const responseJsonSchemaMap: ResponseJsonSchemaMap = {
  200: jsonSchema,
  "2XX": jsonSchema,
  "4xx": true,
  default: jsonSchema,
}
const responseJsonSchema: ValidateResponseJsonSchema = responseJsonSchemaMap
const responseJsonSchemaSingle: ValidateResponseJsonSchema = jsonSchema
void responseJsonSchema
void responseJsonSchemaSingle
const responseWithJsonSchemaMeta: ResponseValidationMetadata = {
  responses: { "200": schema },
  jsonSchema: { "200": jsonSchema },
  parse: "auto",
  maxSize: 1024,
}
void responseWithJsonSchemaMeta
validateResponse(schema, { jsonSchema })
validateResponse(schema, { jsonSchema: true })
validateResponse(
  { "2xx": schema, "4XX": schema, default: schema },
  { jsonSchema: { "2XX": jsonSchema, "4xx": true, default: jsonSchema } },
)
const responseValidatedApp = createApp().get(
  "/validated-response",
  validateResponse(
    { 200: schema, "4xx": schema, default: schema },
    { jsonSchema: { 200: jsonSchema, "4XX": jsonSchema, default: true } },
  ),
  () => Response.json({ name: "ok" }),
)
const responseValidatedInspection: RouteResponseValidation[] =
  responseValidatedApp.inspect()[0]!.responseValidations
void responseValidatedInspection
// @ts-expect-error validateResponse parse mode is restricted
validateResponse(schema, { parse: "xml" })
// @ts-expect-error jsonSchema must be a JSON Schema or status map
validateResponse(schema, { jsonSchema: "nope" })
// @ts-expect-error jsonSchema cannot be null
validateResponse(schema, { jsonSchema: null })

const directInspect = inspectRoutes({
  app,
  routes: [{ path: "/direct", methods: ["GET"], middlewares: [] }],
  middlewares: [],
})
void directInspect

const directSet: void = setRouteMeta(app, "/direct", { summary: "Direct" })
void directSet

const openApiOptions: OpenApiOptions = {
  info: { title: "API", version: "1.0.0" },
  servers: [{ url: "https://api.example.com" }],
  pathPrefix: "/v1",
}
const document: OpenApiDocument = generateOpenApi(app, openApiOptions)
const version: "3.1.0" = document.openapi
const operation = document.paths["/users"]?.post
const operationId: string | undefined = operation?.operationId
void version
void operationId

const mcpOptions: McpToolsOptions = { namePrefix: "api_", includeHidden: false }
const tools: McpTool[] = generateMcpTools(app, mcpOptions)
const toolName: string | undefined = tools[0]?.name
void toolName

const llmsOptions: LlmsTxtOptions = {
  title: "API",
  description: "Service",
  openapiUrl: "/openapi.json",
}
const llms: string = generateLlmsTxt(app, llmsOptions)
void llms


// Invalid metadata shapes are rejected.
// @ts-expect-error summary must be a string
app.describe("/bad", { summary: 1 })
// @ts-expect-error route meta path must be a string
setRouteMeta(app, 1, {})
// @ts-expect-error jsonSchema must be an object or boolean
validate(schema, { jsonSchema: "nope" })

// Explicit metadata helpers brand untagged request/response metadata objects.
const brandedResponseMeta = defineResponseMeta({
  description: "Created",
  contentType: "application/json",
  schema: jsonSchema,
})
const brandedBodyMeta = defineRequestBodyMeta({
  description: "Body",
  required: true,
  contentType: "application/json",
  schema: jsonSchema,
})
type _BrandedResponseReturn = Expect<
  Equal<typeof brandedResponseMeta, BrandedRouteResponseMeta>
>
type _BrandedBodyReturn = Expect<
  Equal<typeof brandedBodyMeta, BrandedRouteRequestBodyMeta>
>
const brandedResponseAsPlain: RouteResponseMeta = brandedResponseMeta
const brandedBodyAsPlain: RouteRequestBodyMeta = brandedBodyMeta
void brandedResponseAsPlain
void brandedBodyAsPlain

const plainResponseMeta: RouteResponseMeta = { description: "Plain" }
const plainBodyMeta: RouteRequestBodyMeta = { description: "Plain" }
// @ts-expect-error plain response metadata is not branded
const badBrandedResponse: BrandedRouteResponseMeta = plainResponseMeta
// @ts-expect-error plain request-body metadata is not branded
const badBrandedBody: BrandedRouteRequestBodyMeta = plainBodyMeta
// @ts-expect-error request-body metadata is not response metadata
const wrongBrandResponse: BrandedRouteResponseMeta = brandedBodyMeta
// @ts-expect-error response metadata is not request-body metadata
const wrongBrandBody: BrandedRouteRequestBodyMeta = brandedResponseMeta
void badBrandedResponse
void badBrandedBody
void wrongBrandResponse
void wrongBrandBody

const brandedMetaApp = createApp()
  .describe("/branded", {
    responses: {
      "200": brandedResponseMeta,
      "404": defineResponseMeta({ description: "Missing" }),
    },
    requestBody: brandedBodyMeta,
    operations: {
      POST: { requestBody: defineRequestBodyMeta({ required: false }) },
    },
  })
  .post("/branded", () => new Response("ok"))
void brandedMetaApp

// @ts-expect-error response metadata contentType must be a string
defineResponseMeta({ contentType: 1 })
// @ts-expect-error request-body metadata required must be a boolean
defineRequestBodyMeta({ required: "yes" })
// @ts-expect-error response metadata schema must be a Standard Schema or JSON Schema
defineResponseMeta({ schema: "nope" })
// @ts-expect-error request-body metadata schema must be a Standard Schema or JSON Schema
defineRequestBodyMeta({ schema: "nope" })
