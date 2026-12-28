import { describe, expect, test } from "bun:test"
import {
  collectResponseBody,
  concatChunks,
  hasUnsafeEncoding,
  isStreamingResponse,
  parseContentLength,
  releaseReader,
  resumeStream,
  type BodyRead,
  type BodyReader,
  type CollectedBody,
} from "./response-body.ts"

const encoder = new TextEncoder()

function bytes(text: string): Uint8Array {
  return encoder.encode(text)
}

type MockReader = BodyReader & {
  reads: number
  releases: number
  cancels: unknown[]
  queue: Array<BodyRead | Error | (() => Promise<BodyRead>)>
}

function makeReader(
  queue: Array<BodyRead | Error | (() => Promise<BodyRead>)> = [],
): MockReader {
  const reader: MockReader = {
    reads: 0,
    releases: 0,
    cancels: [],
    queue,
    read() {
      reader.reads++
      const next = reader.queue.shift()
      if (typeof next === "function") return next()
      if (next instanceof Error) return Promise.reject(next)
      if (next === undefined) return Promise.resolve({ done: true })
      return Promise.resolve(next)
    },
    releaseLock() {
      reader.releases++
    },
    async cancel(reason?: unknown) {
      reader.cancels.push(reason)
    },
  }
  return reader
}

function syncCollected(value: CollectedBody | Promise<CollectedBody>): CollectedBody {
  if (value instanceof Promise) throw new Error("expected synchronous collection")
  return value
}

describe("response-body helpers", () => {
  test("parseContentLength parses only trimmed safe non-negative integers", () => {
    expect(parseContentLength(new Headers())).toBeUndefined()
    expect(parseContentLength(new Headers({ "content-length": "0" }))).toBe(0)
    expect(parseContentLength(new Headers({ "content-length": " 42 " }))).toBe(42)
    for (const raw of ["", "   ", "-1", "+2", "1.5", "1e3", "12abc", "99999999999999999999"]) {
      expect(parseContentLength(new Headers({ "content-length": raw }))).toBeUndefined()
    }
  })

  test("isStreamingResponse detects SSE and transfer-encoding", () => {
    expect(isStreamingResponse(new Headers())).toBe(false)
    expect(isStreamingResponse(new Headers({ "content-type": "application/json" }))).toBe(false)
    expect(isStreamingResponse(new Headers({ "content-type": "text/plain; charset=utf-8" }))).toBe(false)
    expect(isStreamingResponse(new Headers({ "content-type": "text/event-stream" }))).toBe(true)
    expect(
      isStreamingResponse(new Headers({ "content-type": " Text/Event-Stream ; charset=utf-8" })),
    ).toBe(true)
    expect(isStreamingResponse(new Headers({ "transfer-encoding": "chunked" }))).toBe(true)
  })

  test("hasUnsafeEncoding rejects non-identity content encodings", () => {
    expect(hasUnsafeEncoding(new Headers())).toBe(false)
    expect(hasUnsafeEncoding(new Headers({ "content-encoding": "" }))).toBe(false)
    expect(hasUnsafeEncoding(new Headers({ "content-encoding": "identity" }))).toBe(false)
    expect(hasUnsafeEncoding(new Headers({ "content-encoding": " Identity " }))).toBe(false)
    expect(hasUnsafeEncoding(new Headers({ "content-encoding": "gzip" }))).toBe(true)
    expect(hasUnsafeEncoding(new Headers({ "content-encoding": "br, gzip" }))).toBe(true)
  })

  test("concatChunks returns empty, single, and combined bodies", () => {
    const empty = concatChunks([], 0)
    expect(empty).toBeInstanceOf(Uint8Array)
    expect(empty.byteLength).toBe(0)

    const single = bytes("only")
    expect(concatChunks([single], single.byteLength)).toBe(single)

    const combined = concatChunks([bytes("ab"), bytes(""), bytes("cde")], 5)
    expect(new TextDecoder().decode(combined)).toBe("abcde")
  })

  test("releaseReader releases locks and swallows release errors", () => {
    const reader = makeReader()
    releaseReader(reader)
    expect(reader.releases).toBe(1)

    reader.releaseLock = () => {
      throw new Error("already released")
    }
    expect(() => releaseReader(reader)).not.toThrow()
  })

  test("resumeStream replays prefix then pending and reader chunks", async () => {
    const reader = makeReader([{ done: false, value: bytes("c") }, { done: true }])
    const stream = resumeStream([bytes("a"), bytes("b")], reader, Promise.resolve({
      done: false,
      value: bytes("pending"),
    }))
    expect(await new Response(stream).text()).toBe("abpendingc")
    expect(reader.releases).toBe(1)
    expect(reader.reads).toBe(2)
  })

  test("resumeStream handles pending rejection and reader errors", async () => {
    const pendingReader = makeReader()
    const pendingStream = resumeStream(
      [bytes("prefix")],
      pendingReader,
      Promise.reject(new Error("pending boom")),
    )
    const pendingOut = new Response(pendingStream)
    await expect(pendingOut.text()).rejects.toThrow("pending boom")
    expect(pendingReader.releases).toBe(1)

    const failingReader = makeReader([new Error("read boom")])
    const failingStream = resumeStream([], failingReader)
    await expect(new Response(failingStream).text()).rejects.toThrow("read boom")
    expect(failingReader.releases).toBe(1)
  })

  test("resumeStream cancellation cancels the reader and releases its lock", async () => {
    const reader = makeReader()
    const stream = resumeStream([bytes("prefix")], reader)
    const out = stream.getReader()
    await out.cancel("stop")
    expect(reader.cancels).toEqual(["stop"])
    expect(reader.releases).toBe(1)

    const throwingReader = makeReader()
    throwingReader.cancel = () => {
      throw new Error("cancel failed")
    }
    const throwingStream = resumeStream([], throwingReader)
    const throwingOut = throwingStream.getReader()
    await throwingOut.cancel()
    expect(throwingReader.releases).toBe(1)
  })

  test("collectResponseBody completes for available bodies", async () => {
    const multi = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes("ab"))
          controller.enqueue(bytes("cd"))
          controller.close()
        },
      }),
    )
    const combined = syncCollected(collectResponseBody(multi, 10))
    expect(combined.kind).toBe("complete")
    if (combined.kind !== "complete") throw new Error("expected complete")
    expect(new TextDecoder().decode(combined.bytes)).toBe("abcd")
    expect(combined.hadBody).toBe(true)

    const empty = syncCollected(collectResponseBody(new Response(""), 0))
    expect(empty.kind).toBe("complete")
    if (empty.kind !== "complete") throw new Error("expected complete")
    expect(empty.bytes.byteLength).toBe(0)
    expect(empty.hadBody).toBe(true)

    const single = await collectResponseBody(new Response("hello"), 10)
    expect(single.kind).toBe("complete")
    if (single.kind !== "complete") throw new Error("expected complete")
    expect(new TextDecoder().decode(single.bytes)).toBe("hello")
    expect(single.hadBody).toBe(true)
  })

  test("collectResponseBody passes streaming bodies through without buffering", async () => {
    let cancelled = false
    const response = new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          await Bun.sleep(5)
          controller.enqueue(bytes("late"))
          controller.close()
        },
        cancel() {
          cancelled = true
        },
      }),
    )
    const collected = syncCollected(collectResponseBody(response, 100))
    expect(collected.kind).toBe("stream")
    if (collected.kind !== "stream") throw new Error("expected stream")
    expect(await new Response(collected.stream).text()).toBe("late")
    expect(cancelled).toBe(false)
  })

  test("collectResponseBody streams bodies that exceed maxSize while preserving bytes", async () => {
    const syncOversized = syncCollected(collectResponseBody(new Response("hello"), 4))
    expect(syncOversized.kind).toBe("stream")
    if (syncOversized.kind !== "stream") throw new Error("expected stream")
    expect(await new Response(syncOversized.stream).text()).toBe("hello")

    const asyncResponse = new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(bytes("abc"))
          await Bun.sleep(1)
          controller.enqueue(bytes("def"))
          controller.close()
        },
      }),
    )
    const pending = collectResponseBody(asyncResponse, 4, true)
    expect(pending).toBeInstanceOf(Promise)
    const resolved = await pending
    expect(resolved.kind).toBe("stream")
    if (resolved.kind !== "stream") throw new Error("expected stream")
    expect(await new Response(resolved.stream).text()).toBe("abcdef")
  })

  test("collectResponseBody waitForFirst drains slow complete bodies", async () => {
    const response = new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          await Bun.sleep(2)
          controller.enqueue(bytes("slow"))
          controller.close()
        },
      }),
    )
    const pending = collectResponseBody(response, 100, true)
    expect(pending).toBeInstanceOf(Promise)
    const resolved = await pending
    expect(resolved.kind).toBe("complete")
    if (resolved.kind !== "complete") throw new Error("expected complete")
    expect(new TextDecoder().decode(resolved.bytes)).toBe("slow")
    expect(resolved.hadBody).toBe(true)
  })

  test("collectResponseBody propagates read errors and releases locks", async () => {
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes("first"))
        },
        pull() {
          throw new Error("stream boom")
        },
      }),
    )
    await expect(collectResponseBody(response, 100, true)).rejects.toThrow("stream boom")

    const reader = makeReader()
    reader.read = () => {
      throw new Error("sync read boom")
    }
    const fake = {
      body: { getReader: () => reader },
    } as unknown as Response
    expect(() => collectResponseBody(fake, 100)).toThrow("sync read boom")
    expect(reader.releases).toBe(1)
  })
})
