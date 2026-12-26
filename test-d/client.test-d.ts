/**
 * Type-level tests for PathParams, typed client route maps, response schema
 * inference, and the in-memory test client. Checked with `bun run test:types`
 * and the root typecheck; nothing runs.
 */
import {
  createApp,
  type Client,
  type ClientError,
  type ClientRequestOptions,
  type ClientResponse,
  type ClientRoutes,
  type ExtractParams,
  type InputOf,
  type ParseResult,
  type PathParams,
  type ResponseOfRouteMeta,
  type ResponseOfSchema,
  type ResponseOfValidation,
  type StandardSchemaV1,
} from "../index.ts"
import {
  ClientError as ClientErrorValue,
  createClient,
  defineClientRoutes,
  isClientError,
  parseArrayBuffer,
  parseBlob,
  parseJson,
  parseResponse,
  parseText,
} from "../middleware/client.ts"
import { createTestClient, testClient, type TestableApp } from "../middleware/testing.ts"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

// --- PathParams -------------------------------------------------------------

type _OneParam = Expect<Equal<PathParams<"/users/:id">, { id: string }>>
type _ExtractAlias = Expect<Equal<ExtractParams<"/users/:id">, { id: string }>>
type _TwoParams = Expect<
  Equal<PathParams<"/users/:id/posts/:postId">, { id: string; postId: string }>
>
type _Wildcard = Expect<Equal<PathParams<"/files/*">, {}>>
type _Root = Expect<Equal<PathParams<"/">, {}>>
type _Optional = Expect<Equal<PathParams<"/users/:id?">, { id?: string }>>
type _OptionalAndRequired = Expect<
  Equal<PathParams<"/users/:id?/posts/:postId">, { id?: string; postId: string }>
>
type _DynamicString = Expect<Equal<PathParams<string>, {}>>

// --- Standard Schema input/output inference ---------------------------------

type InputSchema = {
  readonly "~standard": {
    readonly version: 1
    readonly vendor: "test"
    readonly validate: (value: unknown) => { readonly value: { id: number } }
    readonly types: {
      readonly input: { name: string; age?: number }
      readonly output: { id: number; name: string }
    }
  }
}

type OutputOnlySchema = {
  readonly "~standard": {
    readonly version: 1
    readonly vendor: "test"
    readonly validate: (value: unknown) => { readonly value: { ok: boolean } }
  }
}

type _InputOfTypes = Expect<Equal<InputOf<InputSchema>, { name: string; age?: number }>>
type _InputOfFallback = Expect<Equal<InputOf<OutputOnlySchema>, { ok: boolean }>>
type _ResponseOfSchema = Expect<Equal<ResponseOfSchema<OutputOnlySchema>, { ok: boolean }>>
type _ResponseOfJsonSchema = Expect<Equal<ResponseOfSchema<{ type: "object" }>, unknown>>

type MetaWithSchema = {
  responses: {
    "200": { schema: OutputOnlySchema }
    "404": { description: "Missing" }
  }
}
type _ResponseOfMeta = Expect<Equal<ResponseOfRouteMeta<MetaWithSchema>, { ok: boolean }>>
type _ResponseOfEmptyMeta = Expect<Equal<ResponseOfRouteMeta<{}>, unknown>>
type _ResponseOfValidation = Expect<
  Equal<ResponseOfValidation<{ responseSchema: OutputOnlySchema }>, { ok: boolean }>
>

declare const userResponseSchema: StandardSchemaV1<unknown, { id: string; name: string }>
declare const createBodySchema: StandardSchemaV1<
  { name: string; age?: number },
  { id: string; name: string }
>
declare const searchQuerySchema: StandardSchemaV1<
  { page?: number; q: string },
  { page: number; q: string }
>
declare const headerSchema: StandardSchemaV1<
  { authorization: string },
  { authorization: string }
>

const routes = defineClientRoutes({
  "/users/:id": {
    get: { response: userResponseSchema },
    put: { body: createBodySchema, response: userResponseSchema },
    delete: {},
  },
  "/users": {
    post: { body: createBodySchema, response: userResponseSchema },
  },
  "/search": {
    get: { query: searchQuerySchema, headers: headerSchema },
  },
  "/meta": {
    get: { meta: { responses: { "200": { schema: userResponseSchema } } } },
  },
})

const typedClient = createClient<typeof routes>({ baseUrl: "https://api.test" })
const typedViaOptions = createClient({ baseUrl: "https://api.test", routes })
const typedPositional = createClient(routes, { baseUrl: "https://api.test" })
const typedFromOptions = createClient<typeof routes>({ routes })

// Route map inference.
const getUser = await typedClient.get("/users/:id", { params: { id: "1" } })
type _GetResponse = Expect<Equal<typeof getUser, ClientResponse<{ id: string; name: string }>>>
const user: { id: string; name: string } = await getUser.json()
const parsedUser: { id: string; name: string } = await typedClient.get("/users/:id", {
  params: { id: "1" },
  parse: "json",
})
const parsedText: string = await typedClient.get("/users/:id", {
  params: { id: "1" },
  parse: "text",
})
const parsedBlob: Blob = await typedClient.get("/users/:id", {
  params: { id: "1" },
  parse: "blob",
})
const parsedBuffer: ArrayBuffer = await typedClient.get("/users/:id", {
  params: { id: "1" },
  parse: "arrayBuffer",
})
const rawResponse: Response = await typedClient.get("/users/:id", {
  params: { id: "1" },
  parse: "raw",
})
void user
void parsedUser
void parsedText
void parsedBlob
void parsedBuffer
void rawResponse
void typedViaOptions
void typedPositional
void typedFromOptions

const metaUser: { id: string; name: string } = await typedClient.get("/meta", {
  parse: "json",
})
void metaUser

const putUser: { id: string; name: string } = await typedClient.put("/users/:id", {
  params: { id: "1" },
  body: { name: "alice" },
  parse: "json",
})
void putUser

const createdUser: { id: string; name: string } = await typedClient.post("/users", {
  body: { name: "alice", age: 30 },
  parse: "json",
})
void createdUser

const searchResult: unknown = await typedClient.get("/search", {
  query: { q: "hello", page: 2 },
  headers: { authorization: "Bearer token" },
  parse: "json",
})
void searchResult

// call() supports lowercase and uppercase methods and infers the route.
const calledUser: { id: string; name: string } = await typedClient.call("GET", "/users/:id", {
  params: { id: "1" },
  parse: "json",
})
const calledCreate: { id: string; name: string } = await typedClient.call("post", "/users", {
  body: { name: "alice" },
  parse: "json",
})
void calledUser
void calledCreate

// Required path params, extra params, schema inputs, and unknown routes are rejected.
// @ts-expect-error missing required params
typedClient.get("/users/:id")
// @ts-expect-error missing required params
typedClient.delete("/users/:id")
// @ts-expect-error extra path parameter
typedClient.get("/users/:id", { params: { id: "1", extra: "x" } })
// @ts-expect-error body must match the Standard Schema input type
typedClient.post("/users", { body: { name: 1 } })
// @ts-expect-error query must match the Standard Schema input type
typedClient.get("/search", { query: { page: "2" }, headers: { authorization: "x" } })
// @ts-expect-error headers must match the Standard Schema input type
typedClient.get("/search", { query: { q: "x" }, headers: {} })
// @ts-expect-error route is not in the map
typedClient.get("/missing")
// @ts-expect-error method is not registered for the route
typedClient.patch("/users/:id", { params: { id: "1" } })
// @ts-expect-error invalid HTTP method
typedClient.call("BREW", "/users")
// @ts-expect-error response json generic must be compatible when explicitly requested
const badJson: Promise<number> = getUser.json<{ id: string }>()
void badJson

// Response schema metadata helpers work directly.
declare const meta: { responses: { "201": { schema: typeof userResponseSchema } } }
type _MetaResponse = Expect<Equal<ResponseOfRouteMeta<typeof meta>, { id: string; name: string }>>

// --- Untyped client ---------------------------------------------------------

const plainClient = createClient({ baseUrl: "https://api.test" })
const plainRes = await plainClient.get("/anything/:id", { params: { id: "1" } })
type _PlainResponse = Expect<Equal<typeof plainRes, ClientResponse<unknown>>>
const plainParsed: unknown = await plainClient.get("/anything", {
  query: new URLSearchParams({ x: "1" }),
  parse: "json",
})
const plainText: string = await plainClient.get("/anything", { parse: "text" })
// @ts-expect-error missing required literal path params
plainClient.get("/anything/:id")
// @ts-expect-error query must be an object, URLSearchParams, or string
plainClient.get("/anything", { query: 123 })
void plainParsed
void plainText

const requestOptions: ClientRequestOptions = {
  params: { id: "1" },
  query: { page: 2 },
  headers: { "x-test": "1" },
  body: { name: "alice" },
  parse: "json",
  throwOnError: false,
  credentials: "include",
  signal: new AbortController().signal,
}
void requestOptions

// Generic client type is reusable.
const reusable: Client<typeof routes> = typedClient
void reusable

const routesValue: ClientRoutes = routes
void routesValue

// --- Response helpers and ClientError --------------------------------------

const parsedWithHelper: { ok: boolean } = await parseResponse<{ ok: boolean }>(
  new Response(),
  "json",
)
const parsedTextHelper: string = await parseResponse(new Response(), "text")
const parsedBlobHelper: Blob = await parseResponse(new Response(), "blob")
const parsedBufferHelper: ArrayBuffer = await parseResponse(new Response(), "arrayBuffer")
const parsedRawHelper: Response = await parseResponse(new Response(), "raw")
const jsonHelper: { id: number } = await parseJson<{ id: number }>(new Response())
const textHelper: string = await parseText(new Response())
const blobHelper: Blob = await parseBlob(new Response())
const bufferHelper: ArrayBuffer = await parseArrayBuffer(new Response())
type _ParseResultJson = Expect<Equal<ParseResult<"json", { id: number }>, { id: number }>>
type _ParseResultDefault = Expect<
  Equal<ParseResult<undefined, { id: number }>, ClientResponse<{ id: number }>>
>
void parsedWithHelper
void parsedTextHelper
void parsedBlobHelper
void parsedBufferHelper
void parsedRawHelper
void jsonHelper
void textHelper
void blobHelper
void bufferHelper

const errorValue = new ClientErrorValue({
  status: 404,
  code: "not_found",
  message: "Not found",
  response: new Response(null, { status: 404 }),
})
const errorType: ClientError = errorValue
const errorStatus: number = errorValue.status
const errorCode: string = errorValue.code
const errorResponse: Response = errorValue.response
const isError: boolean = isClientError(errorValue)
void errorType
void errorStatus
void errorCode
void errorResponse
void isError

// --- Test client ------------------------------------------------------------

const app = createApp().get("/users/:id", () => Response.json({ id: "1" }))
const testable: TestableApp = app
const testTyped = createTestClient<typeof routes>(app)
const testTypedOptions = createTestClient(app, { routes })
const testPositional = createTestClient(app, routes, { baseUrl: "http://localhost/api" })
const testAlias = testClient(app)
const testAliasTyped = testClient<typeof routes>(app, { routes })
const testRes = await testTyped.get("/users/:id", { params: { id: "1" }, parse: "json" })
type _TestResponse = Expect<Equal<typeof testRes, { id: string; name: string }>>
// @ts-expect-error missing required params in test client too
testTyped.get("/users/:id")
// @ts-expect-error route is not in the test client map
testTyped.get("/missing")
void testable
void testTypedOptions
void testPositional
void testAlias
void testAliasTyped
