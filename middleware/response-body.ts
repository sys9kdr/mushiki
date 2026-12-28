import { contentTypeEssence } from "./content-type.ts"

const EMPTY_BYTES = new Uint8Array(0)

export type BodyRead = { done: boolean; value?: Uint8Array }

export type BodyReader = {
  read(): Promise<BodyRead>
  releaseLock(): void
  cancel(reason?: unknown): Promise<void>
}

export type CollectedBody =
  | { kind: "complete"; bytes: Uint8Array; hadBody: boolean }
  | { kind: "stream"; stream: ReadableStream<Uint8Array> }

export function parseContentLength(headers: Headers): number | undefined {
  const raw = headers.get("content-length")
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : undefined
}

export function isStreamingResponse(headers: Headers): boolean {
  if (headers.has("transfer-encoding")) return true
  return contentTypeEssence(headers.get("content-type")) === "text/event-stream"
}

export function hasUnsafeEncoding(headers: Headers): boolean {
  const encoding = headers.get("content-encoding")
  if (encoding === null) return false
  const normalized = encoding.trim().toLowerCase()
  return normalized !== "" && normalized !== "identity"
}

export function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0) return EMPTY_BYTES
  if (chunks.length === 1) return chunks[0]!
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

export function releaseReader(reader: BodyReader): void {
  try {
    reader.releaseLock()
  } catch {
    // Already released or errored.
  }
}

export function resumeStream(
  prefix: Uint8Array[],
  reader: BodyReader,
  pending?: Promise<BodyRead>,
): ReadableStream<Uint8Array> {
  let index = 0
  let first = pending
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < prefix.length) {
        controller.enqueue(prefix[index++]!)
        return
      }
      try {
        const result =
          first !== undefined ? await first : await reader.read()
        first = undefined
        if (result.done) {
          releaseReader(reader)
          controller.close()
          return
        }
        if (result.value !== undefined) controller.enqueue(result.value)
      } catch (error) {
        releaseReader(reader)
        controller.error(error)
      }
    },
    cancel(reason) {
      try {
        return reader.cancel(reason).finally(() => releaseReader(reader))
      } catch {
        releaseReader(reader)
        return undefined
      }
    },
  })
}

export function collectResponseBody(
  res: Response,
  maxSize: number,
  waitForFirst = false,
  body: ReadableStream<Uint8Array> = res.body!,
): CollectedBody | Promise<CollectedBody> {
  const reader = body.getReader() as unknown as BodyReader
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    let promise: Promise<BodyRead>
    try {
      promise = reader.read()
    } catch (error) {
      releaseReader(reader)
      throw error
    }
    let peeked: BodyRead | Promise<BodyRead>
    try {
      peeked = Bun.peek(promise) as BodyRead | Promise<BodyRead>
    } catch (error) {
      releaseReader(reader)
      throw error
    }
    if (peeked instanceof Promise) {
      if (chunks.length === 0 && !waitForFirst) {
        // No body bytes are immediately available: treat it as streaming and
        // pass through without waiting or buffering it.
        return { kind: "stream", stream: resumeStream(chunks, reader, peeked) }
      }
      return drainResponseBody(reader, chunks, total, peeked, maxSize)
    }
    if (peeked.done) {
      // Complete bodies are rebuilt into a fresh Response by callers, so the
      // consumed source is discarded; releasing the reader lock is costly
      // (~0.5µs) and adds no observable benefit on this path.
      return { kind: "complete", bytes: concatChunks(chunks, total), hadBody: true }
    }
    const chunk = peeked.value
    if (chunk !== undefined) {
      chunks.push(chunk)
      total += chunk.byteLength
      if (total > maxSize) {
        return { kind: "stream", stream: resumeStream(chunks, reader) }
      }
    }
  }
}

async function drainResponseBody(
  reader: BodyReader,
  chunks: Uint8Array[],
  total: number,
  first: Promise<BodyRead>,
  maxSize: number,
): Promise<CollectedBody> {
  try {
    let current = await first
    while (true) {
      if (current.done) {
        return { kind: "complete", bytes: concatChunks(chunks, total), hadBody: true }
      }
      const chunk = current.value
      if (chunk !== undefined) {
        chunks.push(chunk)
        total += chunk.byteLength
        if (total > maxSize) {
          return { kind: "stream", stream: resumeStream(chunks, reader) }
        }
      }
      current = await reader.read()
    }
  } catch (error) {
    releaseReader(reader)
    throw error
  }
}
