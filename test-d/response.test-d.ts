/**
 * Type-level tests for typed response helpers and their route-map inference.
 * Checked with `bun run test:types` and the root typecheck; nothing runs.
 */
import {
  createApp,
  html,
  json,
  stream,
  text,
  type HandlerResponseBody,
  type TypedResponse,
} from "../index.ts"
import { createClient } from "../middleware/client.ts"
import {
  html as htmlDirect,
  json as jsonDirect,
  stream as streamDirect,
  text as textDirect,
  type TypedResponse as TypedResponseDirect,
} from "../middleware/response.ts"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const jsonResponse = json({ id: "1", ok: true })
type _JsonResponse = Expect<
  Equal<typeof jsonResponse, TypedResponse<{ id: string; ok: boolean }>>
>
const explicitJson = json<{ id: number }>({ id: 1 })
type _ExplicitJson = Expect<Equal<typeof explicitJson, TypedResponse<{ id: number }>>>
const textResponse = text("ok")
type _TextResponse = Expect<Equal<typeof textResponse, TypedResponse<string>>>
const htmlResponse = html("<p>ok</p>")
type _HtmlResponse = Expect<Equal<typeof htmlResponse, TypedResponse<string>>>
const source = new ReadableStream<Uint8Array>()
const streamResponse = stream(source)
type _StreamResponse = Expect<
  Equal<typeof streamResponse, TypedResponse<ReadableStream<Uint8Array>>>
>

const assignableJson: Response = jsonResponse
const assignableText: Response = textResponse
const assignableHtml: Response = htmlResponse
const assignableStream: Response = streamResponse
void assignableJson
void assignableText
void assignableHtml
void assignableStream

const directJson: TypedResponseDirect<{ ok: boolean }> = jsonDirect({ ok: true })
const directText: TypedResponseDirect<string> = textDirect("ok")
const directHtml: TypedResponseDirect<string> = htmlDirect("<p>ok</p>")
const directStream: TypedResponseDirect<ReadableStream<Uint8Array>> = streamDirect(source)
void directJson
void directText
void directHtml
void directStream

const handler = () => json({ ok: true })
type _HandlerBody = Expect<Equal<HandlerResponseBody<typeof handler>, { ok: boolean }>>

const app = createApp()
  .get("/json", () => json({ id: "1", ok: true }))
  .get("/text", () => text("ok"))
  .get("/html", () => html("<p>ok</p>"))
  .get("/stream", () => stream(new ReadableStream<Uint8Array>()))

const client = createClient<typeof app>({ baseUrl: "https://api.test" })
const jsonBody: { id: string; ok: boolean } = await client.get("/json", { parse: "json" })
const textBody: string = await client.get("/text", { parse: "json" })
const htmlBody: string = await client.get("/html", { parse: "json" })
const streamBody: ReadableStream<Uint8Array> = await client.get("/stream", { parse: "json" })
void jsonBody
void textBody
void htmlBody
void streamBody
