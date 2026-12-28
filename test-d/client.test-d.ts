/**
 * Type-level tests for PathParams, typed client route maps, response schema
 * inference, and the in-memory test client. Checked with `bun run test:types`
 * and the root typecheck; nothing runs.
 */
import { createApp, defineRoutes, type Client, type ClientError, type ClientMethod, type ClientOf, type ClientRequestOptions, type ClientResponse, type ClientRoutes, type ClientSseEvent, type ClientSseRequestOptionsFor, type ExtractParams, type HandlerResponseBody, type InputOf, type ParseResult, type PathParams, type ResponseOfRouteMeta, type ResponseOfSchema, type ResponseOfValidation, type RoutesOf, type StandardSchemaV1, type StateOf, type TypedResponse } from "../index.ts"
import { definePlugin } from "../middleware/plugin.ts"
import { validate } from "../middleware/validate.ts"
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
type _TrailingSlash = Expect<Equal<PathParams<"/users/:id/">, { id: string }>>
type _EncodedStatic = Expect<Equal<PathParams<"/caf%C3%A9/:id">, { id: string }>>
type _WildcardMiddle = Expect<Equal<PathParams<"/files/*/meta">, {}>>
type _Repeated = Expect<Equal<PathParams<"/users/:id/posts/:id">, { id: string }>>
type _OptionalPair = Expect<Equal<PathParams<"/:a?/:b?">, { a?: string; b?: string }>>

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

type MetaLowerClass = {
  responses: {
    "2xx": { schema: OutputOnlySchema }
  }
}
type MetaUpperClass = {
  responses: {
    "2XX": { schema: OutputOnlySchema }
  }
}
type MetaMixedClass = {
  responses: {
    "2Xx": { schema: OutputOnlySchema }
  }
}
type MetaNumericSuccess = {
  responses: {
    200: { schema: OutputOnlySchema }
  }
}
type MetaErrorOnly = {
  responses: {
    "4XX": { schema: OutputOnlySchema }
  }
}
type _ResponseOfMetaLowerClass = Expect<
  Equal<ResponseOfRouteMeta<MetaLowerClass>, { ok: boolean }>
>
type _ResponseOfMetaUpperClass = Expect<
  Equal<ResponseOfRouteMeta<MetaUpperClass>, { ok: boolean }>
>
type _ResponseOfMetaMixedClass = Expect<
  Equal<ResponseOfRouteMeta<MetaMixedClass>, { ok: boolean }>
>
type _ResponseOfMetaNumericSuccess = Expect<
  Equal<ResponseOfRouteMeta<MetaNumericSuccess>, { ok: boolean }>
>
type _ResponseOfMetaErrorOnly = Expect<Equal<ResponseOfRouteMeta<MetaErrorOnly>, unknown>>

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

// Streaming methods preserve route-map path/param inference and option typing.
const typedSse = typedClient.sse("/users/:id", {
  params: { id: "1" },
  lastEventId: "evt-1",
})
type _TypedSse = Expect<Equal<typeof typedSse, AsyncIterable<ClientSseEvent>>>
for await (const event of typedSse) {
  const data: string = event.data
  const name: string | undefined = event.event
  void data
  void name
}
const typedSseOptions: ClientSseRequestOptionsFor<typeof routes, "/users/:id"> = {
  params: { id: "1" },
  query: { page: 1 },
  headers: { "x-test": "1" },
  signal: new AbortController().signal,
  credentials: "include",
  lastEventId: "evt-2",
}
void typedClient.sse("/users/:id", typedSseOptions)
const typedStream = typedClient.stream("/users/:id", { params: { id: 2 } })
type _TypedStream = Expect<Equal<typeof typedStream, AsyncIterable<Uint8Array>>>
for await (const chunk of typedStream) {
  const bytes: Uint8Array = chunk
  void bytes
}
// @ts-expect-error missing required path params for sse
typedClient.sse("/users/:id")
// @ts-expect-error missing required path params for stream
typedClient.stream("/users/:id")
// @ts-expect-error route is not in the map for sse
typedClient.sse("/missing")
// @ts-expect-error route has no GET handler for sse
typedClient.sse("/users")
// @ts-expect-error lastEventId must be a string
typedClient.sse("/users/:id", { params: { id: "1" }, lastEventId: 1 })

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

const plainSse = plainClient.sse("/events/:id", {
  params: { id: "1" },
  lastEventId: "evt-1",
})
type _PlainSse = Expect<Equal<typeof plainSse, AsyncIterable<ClientSseEvent>>>
for await (const event of plainSse) {
  const data: string = event.data
  const name: string | undefined = event.event
  const id: string | undefined = event.id
  const retry: number | undefined = event.retry
  void data
  void name
  void id
  void retry
}
const plainStream = plainClient.stream("/bytes/:id", { params: { id: 1 } })
type _PlainStream = Expect<Equal<typeof plainStream, AsyncIterable<Uint8Array>>>
for await (const chunk of plainStream) {
  const bytes: Uint8Array = chunk
  void bytes
}
// @ts-expect-error missing required literal path params for sse
plainClient.sse("/events/:id")
// @ts-expect-error missing required literal path params for stream
plainClient.stream("/bytes/:id")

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

// defineClientRoutes preserves the exact literal route-map type while branding
// it at runtime.
const brandedInput = {
  "/branded": { get: {} },
} as const satisfies ClientRoutes
const brandedRoutes = defineClientRoutes(brandedInput)
type _BrandedRoutesPreserved = Expect<Equal<typeof brandedRoutes, typeof brandedInput>>
const brandedClient = createClient(brandedRoutes, { baseUrl: "https://api.test" })
void (await brandedClient.get("/branded"))
const brandedTestClient = createTestClient(createApp(), brandedRoutes)
void (await brandedTestClient.get("/branded"))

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


// --- App phantom route map and client inference ----------------------------

const appWithRoutes = createApp<{ user?: { id: string } }>()
  .describe("/users/:id", {
    summary: "Get user",
    responses: { "200": { schema: userResponseSchema } },
  })
  .get("/users/:id", (ctx) => {
    const user: { id: string } | undefined = ctx.state.user
    void user
    return Response.json({ id: ctx.params.id, name: "alice" })
  })
  .post(
    "/users",
    validate(createBodySchema, { responseSchema: userResponseSchema }),
    (ctx) => {
      const name: string | undefined = ctx.state.body?.name
      void name
      return Response.json({ id: "1", name: "alice" }, { status: 201 })
    },
  )
  .get("/files/*", () => new Response("file"))
  .get("/optional/:id?", () => new Response("optional"))
  .all("/any", () => new Response("any"))

type _AppRoutes = Expect<
  Equal<
    keyof RoutesOf<typeof appWithRoutes>,
    "/users/:id" | "/users" | "/files/*" | "/optional/:id?" | "/any"
  >
>
type _AppState = Expect<Equal<StateOf<typeof appWithRoutes>, { user?: { id: string } }>>
type _AppClient = Expect<Equal<ClientOf<typeof appWithRoutes>, Client<RoutesOf<typeof appWithRoutes>>>>

const appClient = createClient<typeof appWithRoutes>({ baseUrl: "https://api.test" })
const appGetUser = await appClient.get("/users/:id", { params: { id: "1" }, parse: "json" })
type _AppGetResponse = Expect<Equal<typeof appGetUser, { id: string; name: string }>>
const appPostUser = await appClient.post("/users", {
  body: { name: "alice" },
  parse: "json",
})
type _AppPostResponse = Expect<Equal<typeof appPostUser, { id: string; name: string }>>
const appGetResponse = await appClient.get("/users/:id", { params: { id: 1 } })
type _AppGetRaw = Expect<
  Equal<typeof appGetResponse, ClientResponse<{ id: string; name: string }>>
>
const appWildcard = await appClient.get("/files/*")
void appWildcard
const appOptional = await appClient.get("/optional/:id?")
void appOptional
const appOptionalParam = await appClient.get("/optional/:id?", { params: { id: "x" } })
void appOptionalParam
const appAllViaGet = await appClient.get("/any")
void appAllViaGet
const appAllViaCall = await appClient.call("PATCH", "/any", { parse: "json" })
void appAllViaCall
// @ts-expect-error missing required path params inferred from the app map
appClient.get("/users/:id")
// @ts-expect-error method is not registered on this app route
appClient.patch("/users/:id", { params: { id: "1" } })
// @ts-expect-error unknown path in the app route map
appClient.get("/missing")
// @ts-expect-error extra path parameter for optional route
appClient.get("/optional/:id?", { params: { id: "1", extra: "2" } })
void appGetUser
void appPostUser
void appGetResponse

// Streaming methods work with app-inferred route maps too.
const appSse = appClient.sse("/users/:id", { params: { id: "1" }, lastEventId: "e" })
type _AppSse = Expect<Equal<typeof appSse, AsyncIterable<ClientSseEvent>>>
const appStream = appClient.stream("/users/:id", { params: { id: 1 } })
type _AppStream = Expect<Equal<typeof appStream, AsyncIterable<Uint8Array>>>
// @ts-expect-error app route has no GET handler for sse
appClient.sse("/users")
void appSse
void appStream

// describe() after route registration merges into the method metadata too.
const describedAfter = createApp()
  .get("/late", () => new Response("late"))
  .describe("/late", { responses: { "200": { schema: userResponseSchema } } })
const describedAfterClient = createClient<typeof describedAfter>({ baseUrl: "https://api.test" })
const lateBody: { id: string; name: string } = await describedAfterClient.get("/late", {
  parse: "json",
})
void lateBody

// routeMeta() is an alias for describe().
const routeMetaAlias = createApp()
  .routeMeta("/alias", { responses: { "200": { schema: userResponseSchema } } })
  .get("/alias", () => new Response("alias"))
const routeMetaClient = createClient<typeof routeMetaAlias>({ baseUrl: "https://api.test" })
const aliasBody: { id: string; name: string } = await routeMetaClient.get("/alias", {
  parse: "json",
})
void aliasBody

// Case-insensitive status-class metadata merges deterministically (patch wins).
declare const stringResponseSchema: StandardSchemaV1<unknown, { id: string }>
declare const numberResponseSchema: StandardSchemaV1<unknown, { id: number }>
const caseMergedApp = createApp()
  .describe("/case", { responses: { "2xx": { schema: stringResponseSchema } } })
  .describe("/case", { responses: { "2XX": { schema: numberResponseSchema } } })
  .get("/case", () => new Response("ok"))
const caseMergedClient = createClient<typeof caseMergedApp>({
  baseUrl: "https://api.test",
})
const caseMergedBody = await caseMergedClient.get("/case", { parse: "json" })
type _CaseMergedResponse = Expect<Equal<typeof caseMergedBody, { id: number }>>

// Typed handler responses flow into the route map when no schema/meta exists.
const typedHandlerApp = createApp().get("/typed", () => {
  return Response.json({ ok: true }) as TypedResponse<{ ok: boolean }>
})
const typedHandlerClient = createClient<typeof typedHandlerApp>({ baseUrl: "https://api.test" })
const typedHandlerBody: { ok: boolean } = await typedHandlerClient.get("/typed", {
  parse: "json",
})
void typedHandlerBody
type _TypedHandlerBody = Expect<Equal<HandlerResponseBody<() => TypedResponse<{ ok: boolean }>>, { ok: boolean }>>

// Groups, mounts, and defineRoutes() accumulate prefixed route paths.
const groupedTyped = createApp().group("/api", (group) =>
  group.get("/items/:id", () => new Response("item")),
)
type _GroupedRoutes = Expect<Equal<keyof RoutesOf<typeof groupedTyped>, "/api/items/:id">>
const groupedClient = createClient<typeof groupedTyped>({ baseUrl: "https://api.test" })
const groupedItem: ClientResponse<unknown> = await groupedClient.get("/api/items/:id", {
  params: { id: "1" },
})
void groupedItem
// @ts-expect-error grouped route requires the prefixed path
groupedClient.get("/items/:id", { params: { id: "1" } })

const subTypedApp = createApp().get("/ping", () => new Response("pong"))
const mountedTyped = createApp().mount("/sub", subTypedApp)
type _MountedRoutes = Expect<Equal<keyof RoutesOf<typeof mountedTyped>, "/sub/ping">>
const mountedClient = createClient<typeof mountedTyped>({ baseUrl: "https://api.test" })
void (await mountedClient.get("/sub/ping"))

const definedTyped = defineRoutes((app) =>
  app.get("/defined/:id", () => new Response("defined")),
)
type _DefinedRoutes = Expect<Equal<keyof RoutesOf<typeof definedTyped>, "/defined/:id">>
const definedClient = createClient<typeof definedTyped>({ baseUrl: "https://api.test" })
void (await definedClient.get("/defined/:id", { params: { id: "1" } }))

// Block-style callbacks can return an array/tuple of chained route apps.
const fragmentClientApp = createApp().group("/api", (group) => {
  const list = group.get("/items", () => new Response("items"))
  const item = group.get("/items/:id", () => new Response("item"))
  return [list, item]
})
type _FragmentClientRoutes = Expect<
  Equal<keyof RoutesOf<typeof fragmentClientApp>, "/api/items" | "/api/items/:id">
>
const fragmentClient = createClient<typeof fragmentClientApp>({
  baseUrl: "https://api.test",
})
void (await fragmentClient.get("/api/items"))
void (await fragmentClient.get("/api/items/:id", { params: { id: "1" } }))
// @ts-expect-error route-fragment arrays do not widen to arbitrary paths
fragmentClient.get("/api/missing")

const fragmentPlugin = definePlugin({
  id: "fragment-client-plugin",
  fn: (pluginApp) => [
    pluginApp.get(
      "/plugin-one",
      () => Response.json({ one: 1 }) as TypedResponse<{ one: number }>,
    ),
    pluginApp.get("/plugin-two", () => new Response("two")),
  ],
})
const fragmentPluginClientApp = createApp().plugin(fragmentPlugin)
const fragmentPluginClient = createClient<typeof fragmentPluginClientApp>({
  baseUrl: "https://api.test",
})
const pluginOne = await fragmentPluginClient.get("/plugin-one", { parse: "json" })
type _FragmentPluginResponse = Expect<Equal<typeof pluginOne, { one: number }>>
void (await fragmentPluginClient.get("/plugin-two"))
// @ts-expect-error fragment plugin routes remain exact
fragmentPluginClient.get("/plugin-missing")

const prefixedDefinedClientApp = defineRoutes("/api", (route) => [
  route.get("/items/:id", () => new Response("item")),
])
const prefixedDefinedClient = createClient<typeof prefixedDefinedClientApp>({
  baseUrl: "https://api.test",
})
void (await prefixedDefinedClient.get("/api/items/:id", { params: { id: "1" } }))
// @ts-expect-error defineRoutes prefix is baked into client route keys
prefixedDefinedClient.get("/items/:id", { params: { id: "1" } })

// basePath is baked into route-map keys at the type level.
const basePathTyped = createApp({ basePath: "/api/" })
  .get("/users/:id", (ctx) => new Response(ctx.params.id ?? "ok"))
  .basePath("/v2")
  .post("/users", () => new Response("created"))
type _BasePathRoutes = Expect<
  Equal<keyof RoutesOf<typeof basePathTyped>, "/api/users/:id" | "/v2/users">
>
const basePathClient = createClient<typeof basePathTyped>({ baseUrl: "https://api.test" })
void (await basePathClient.get("/api/users/:id", { params: { id: "1" } }))
void (await basePathClient.post("/v2/users"))
// @ts-expect-error app basePath is already part of the route-map key
basePathClient.get("/users/:id", { params: { id: "1" } })

// Path-scoped WebSocket routes are represented under `ws`, not as HTTP methods.
const wsTypedApp = createApp<{ user: string }>({ user: "alice" })
  .wsRoute("/rooms/:room", {
    data: (ctx) => ({ room: ctx.params.room ?? "" }),
    open(ws) {
      const room: string = ws.data.data.room
      const user: string = ws.data.state.user
      void room
      void user
    },
  })
  .ws("/feed", { message() {} })
type _WsTypedRoutes = Expect<
  Equal<keyof RoutesOf<typeof wsTypedApp>, "/rooms/:room" | "/feed">
>
type _WsTypedParams = Expect<
  Equal<RoutesOf<typeof wsTypedApp>["/rooms/:room"]["ws"]["pathParams"], { room: string }>
>
type _WsTypedData = Expect<
  Equal<RoutesOf<typeof wsTypedApp>["/rooms/:room"]["ws"]["data"], { room: string }>
>
type _NoWsClientMethod = Expect<Equal<"ws" extends ClientMethod ? true : false, false>>
const wsTypedClient = createClient<typeof wsTypedApp>({ baseUrl: "https://api.test" })
// @ts-expect-error ws routes are not exposed as HTTP client methods
wsTypedClient.get("/rooms/:room")
// @ts-expect-error ws routes are not exposed as HTTP client methods
wsTypedClient.get("/feed")

// createTestClient(app) infers the app's route map without an explicit type arg.
const inferredTestClient = createTestClient(appWithRoutes)
const inferredTestUser: { id: string; name: string } = await inferredTestClient.get(
  "/users/:id",
  { params: { id: "1" }, parse: "json" },
)
void inferredTestUser
// @ts-expect-error missing required params from inferred app route map
inferredTestClient.get("/users/:id")
// @ts-expect-error unknown route in inferred app route map
inferredTestClient.get("/missing")

// --- Test client cookie jar and redirect options ---
import {
  CookieJar,
  createCookieJar,
  createTestClient as createTestClientWithOptions,
  type FollowRedirectsOptions,
  type TestClient,
  type TestClientOptions,
} from "../middleware/testing.ts"

const jar: CookieJar = createCookieJar()
jar.set("sid", "abc", { path: "/", httpOnly: true })
const jarValue: string | undefined = jar.get("sid")
const jarHeader: string = jar.headerFor("http://localhost/")
jar.addFromResponse(new Response("ok", { headers: { "set-cookie": "a=1; Path=/" } }), "http://localhost/")
const deleted: boolean = jar.delete("a")
jar.clear()
const jarSize: number = jar.size
void jarValue
void jarHeader
void deleted
void jarSize

const redirectOptions: FollowRedirectsOptions = { maxHops: 5 }
const testOptions: TestClientOptions = {
  cookies: jar,
  followRedirects: redirectOptions,
}
const jarClient = createTestClientWithOptions(createApp(), testOptions)
void jarClient

// TestClient extends Client and conditionally types cookies/jar.
type _TestClientExtendsClient = Expect<TestClient<typeof routes> extends Client<typeof routes> ? true : false>
const testClientAsClient: Client<typeof routes> = testTyped
const defaultJarClient = createTestClient(app)
const defaultCookies: CookieJar = defaultJarClient.cookies
const defaultJar: CookieJar = defaultJarClient.jar
type _DefaultCookies = Expect<Equal<typeof defaultJarClient.cookies, CookieJar>>
type _DefaultJar = Expect<Equal<typeof defaultJarClient.jar, CookieJar>>
const disabledCookiesClient = createTestClient(app, { cookies: false })
const disabledCookies: undefined = disabledCookiesClient.cookies
const disabledJar: undefined = disabledCookiesClient.jar
type _DisabledCookies = Expect<Equal<typeof disabledCookiesClient.cookies, undefined>>
type _DisabledJar = Expect<Equal<typeof disabledCookiesClient.jar, undefined>>
const customCookiesClient = createTestClient(app, { cookies: jar })
const customCookies: CookieJar = customCookiesClient.cookies
const customJarValue: CookieJar = customCookiesClient.jar
type _CustomCookies = Expect<Equal<typeof customCookiesClient.cookies, CookieJar>>
const explicitDisabledClient = createTestClient<typeof routes>(app, { cookies: false })
type _ExplicitDisabledCookies = Expect<Equal<typeof explicitDisabledClient.cookies, undefined>>
const explicitCustomClient = createTestClient<typeof routes>(app, { cookies: jar })
const explicitCustomCookies: CookieJar = explicitCustomClient.cookies
const positionalDisabledClient = createTestClient(app, routes, { cookies: false })
type _PositionalDisabledCookies = Expect<Equal<typeof positionalDisabledClient.cookies, undefined>>
const positionalCustomClient = testClient(app, routes, { cookies: jar })
const positionalCustomCookies: CookieJar = positionalCustomClient.jar
const aliasDisabledClient = testClient(app, { cookies: false })
type _AliasDisabledCookies = Expect<Equal<typeof aliasDisabledClient.cookies, undefined>>
const aliasCustomClient = testClient(app, { cookies: jar })
const aliasCustomCookies: CookieJar = aliasCustomClient.cookies
const widenedCookiesClient = createTestClient(app, testOptions)
const widenedCookies: CookieJar | undefined = widenedCookiesClient.cookies
const widenedJar: CookieJar | undefined = widenedCookiesClient.jar
void testClientAsClient
void defaultCookies
void defaultJar
void disabledCookies
void disabledJar
void customCookies
void customJarValue
void explicitCustomCookies
void positionalCustomCookies
void aliasCustomCookies
void widenedCookies
void widenedJar
