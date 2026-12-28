/**
 * Type-level tests for the single-file response helper and its route-map
 * inference. Checked with `bun run test:types`; nothing runs.
 */
import { createApp, type FileHandler, type FileInput, type FileOptions, type Handler, type HandlerResponseBody, type TypedResponse } from "../index.ts"
import { file } from "../middleware/file.ts"
import {
  file as fileDirect,
  type FileHandler as FileHandlerDirect,
  type FileOptions as FileOptionsDirect,
} from "../middleware/file.ts"
import { createClient } from "../middleware/client.ts"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const input: FileInput = Bun.file("report.pdf")
const options: FileOptions = {
  root: ".",
  download: "report.pdf",
  cacheControl: "no-cache",
  headers: { "x-file": "yes" },
}
const handler = file(input, options)
type _Handler = Expect<Equal<typeof handler, FileHandler>>
type _Return = Expect<Equal<Awaited<ReturnType<typeof handler>>, TypedResponse<Blob>>>
type _Body = Expect<Equal<HandlerResponseBody<typeof handler>, Blob>>

const directHandler: FileHandlerDirect = fileDirect("report.pdf", {
  root: ".",
  inline: true,
})
type _DirectOptions = Expect<Equal<FileOptionsDirect, FileOptions>>
const assignableHandler: Handler = handler

const app = createApp().get("/download", file(input, { download: true }))
const client = createClient<typeof app>({ baseUrl: "https://api.test" })
const clientBlob: Blob = await client.get("/download", { parse: "json" })

void directHandler
void assignableHandler
void clientBlob
