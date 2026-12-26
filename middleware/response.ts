/**
 * Typed response helpers.
 *
 * These helpers build real `Response` instances while carrying a phantom
 * `__mushikiResponse` body type so handler return types feed route-map and RPC
 * client response inference. They never buffer or clone bodies.
 */
import type { Context } from "./core.ts"

/** A `Response` carrying a phantom body type for handler return inference. */
export type TypedResponse<T = unknown> = Response & {
  readonly __mushikiResponse?: T
}

/** Chunk types accepted by streaming helpers. */
export type StreamChunk = string | Uint8Array

/** Sources accepted by `stream()` and `textStream()`. */
export type StreamSource =
  | ReadableStream<Uint8Array>
  | ReadableStream<string>
  | AsyncIterable<StreamChunk>

/** Response init for streaming helpers, with an optional abort signal. */
export type StreamInit = ResponseInit & {
  /** Abort signal that cancels the source when it fires. */
  signal?: AbortSignal
}

type StreamContext = {
  signal?: AbortSignal
  req?: { signal?: AbortSignal }
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])
const JSON_CONTENT_TYPE = "application/json;charset=utf-8"
const TEXT_CONTENT_TYPE = "text/plain; charset=utf-8"
const HTML_CONTENT_TYPE = "text/html; charset=utf-8"
const ENCODER = new TextEncoder()

function statusOf(init: ResponseInit | undefined): number {
  return init?.status ?? 200
}

function withDefaultContentType(
  init: ResponseInit | undefined,
  contentType: string,
): ResponseInit {
  const headers = new Headers(
    init?.headers as ConstructorParameters<typeof Headers>[0],
  )
  if (!headers.has("content-type")) headers.set("content-type", contentType)
  return { ...init, headers }
}

/**
 * Build a JSON response with `Response.json` semantics (serialization,
 * default `application/json` content type, status, and headers).
 *
 * Null-body statuses (`101`, `204`, `205`, `304`) omit the body while
 * preserving user headers.
 */
export function json<T>(value: T, init?: ResponseInit): TypedResponse<T> {
  const status = statusOf(init)
  if (NULL_BODY_STATUSES.has(status)) {
    if (JSON.stringify(value) === undefined) {
      throw new TypeError("Value is not JSON serializable")
    }
    return new Response(null, {
      ...withDefaultContentType(init, JSON_CONTENT_TYPE),
      status,
    }) as TypedResponse<T>
  }
  return Response.json(value, init) as TypedResponse<T>
}

/**
 * Build a plain-text response with `text/plain; charset=utf-8` unless a
 * `content-type` header is already provided. Null-body statuses (`101`, `204`,
 * `205`, `304`) omit the body while preserving user headers.
 */
export function text(value: string, init?: ResponseInit): TypedResponse<string> {
  const status = statusOf(init)
  const responseInit = withDefaultContentType(init, TEXT_CONTENT_TYPE)
  return new Response(NULL_BODY_STATUSES.has(status) ? null : value, {
    ...responseInit,
    status,
  }) as TypedResponse<string>
}

/**
 * Build an HTML response with `text/html; charset=utf-8` unless a
 * `content-type` header is already provided. Null-body statuses (`101`, `204`,
 * `205`, `304`) omit the body while preserving user headers.
 */
export function html(value: string, init?: ResponseInit): TypedResponse<string> {
  const status = statusOf(init)
  const responseInit = withDefaultContentType(init, HTML_CONTENT_TYPE)
  return new Response(NULL_BODY_STATUSES.has(status) ? null : value, {
    ...responseInit,
    status,
  }) as TypedResponse<string>
}

/** Redirect status codes accepted by {@link redirect}. */
export type RedirectStatus = 301 | 302 | 303 | 307 | 308

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * Build a redirect response with a `Location` header (default `302`).
 * Null-body statuses are preserved; optional headers/statusText are applied.
 */
export function redirect(
  location: string,
  status: RedirectStatus = 302,
  init?: ResponseInit,
): TypedResponse<null> {
  if (typeof location !== "string" || location.length === 0) {
    throw new TypeError("redirect location must be a non-empty string")
  }
  if (!REDIRECT_STATUSES.has(status)) {
    throw new TypeError(
      `redirect status must be one of 301, 302, 303, 307, 308 (got ${status})`,
    )
  }
  const headers = new Headers(
    init?.headers as ConstructorParameters<typeof Headers>[0],
  )
  headers.set("location", location)
  return new Response(null, {
    ...init,
    status,
    headers,
  }) as TypedResponse<null>
}

function isStreamSource(value: any): value is StreamSource {
  return (
    value instanceof ReadableStream ||
    typeof value?.[Symbol.asyncIterator] === "function"
  )
}

function streamSignal(
  ctx: StreamContext | undefined,
  init: StreamInit | undefined,
): AbortSignal | undefined {
  const signals: AbortSignal[] = []
  const add = (signal?: AbortSignal) => {
    if (signal && !signals.includes(signal)) signals.push(signal)
  }
  add(init?.signal)
  add(ctx?.signal)
  add(ctx?.req?.signal)
  return signals.length > 1 ? AbortSignal.any(signals) : signals[0]
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError")
}

function errorStream(error: unknown): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start: (controller) => controller.error(error),
  })
}

const ENCODED_STREAMS = new WeakSet<object>()

function encodeStreamChunk(chunk: any): any {
  return typeof chunk === "string" ? ENCODER.encode(chunk) : chunk
}

function wrapReader(reader: any): any {
  const read = reader.read.bind(reader)
  const encodeResult = (result: any) => {
    if (result.done) return result
    const value = result.value
    return typeof value === "string"
      ? { done: false, value: ENCODER.encode(value) }
      : result
  }
  const readEncoded = () => {
    const promise = read()
    let peeked: any
    try {
      peeked = Bun.peek(promise)
    } catch {
      return promise
    }
    if (!(peeked instanceof Promise)) {
      if (peeked.done || typeof peeked.value !== "string") return promise
      return Promise.resolve(encodeResult(peeked))
    }
    return promise.then(encodeResult)
  }
  try {
    Object.defineProperty(reader, "read", {
      configurable: true,
      writable: true,
      value: readEncoded,
    })
    return reader
  } catch {
    return {
      read: readEncoded,
      cancel: (reason?: unknown) => reader.cancel(reason),
      releaseLock: () => reader.releaseLock(),
      get closed() {
        return reader.closed
      },
    }
  }
}

function patchStringStream(source: ReadableStream<any>): boolean {
  if (ENCODED_STREAMS.has(source)) return true
  const getReader: any = source.getReader
  if (typeof getReader !== "function") return false
  const patchedGetReader = function (this: ReadableStream<any>, ...args: any[]) {
    return wrapReader(getReader.apply(this, args))
  }
  try {
    Object.defineProperty(source, "getReader", {
      configurable: true,
      writable: true,
      value: patchedGetReader,
    })
  } catch {
    return false
  }
  const patchedValues = function (options?: { preventCancel?: boolean }) {
    const reader = source.getReader()
    let done = false
    const iterator: AsyncIterableIterator<any> = {
      async next() {
        if (done) return { done: true, value: undefined }
        const result = await reader.read()
        if (result.done) {
          done = true
          try {
            reader.releaseLock()
          } catch {}
          return { done: true, value: undefined }
        }
        return { done: false, value: result.value }
      },
      async return(value?: any) {
        if (!done) {
          done = true
          if (!options?.preventCancel) {
            try {
              await reader.cancel(value)
            } catch {}
          }
          try {
            reader.releaseLock()
          } catch {}
        }
        return { done: true, value }
      },
      [Symbol.asyncIterator]() {
        return this
      },
    }
    return iterator
  }
  try {
    Object.defineProperty(source, "values", {
      configurable: true,
      writable: true,
      value: patchedValues,
    })
    Object.defineProperty(source, Symbol.asyncIterator, {
      configurable: true,
      writable: true,
      value: patchedValues,
    })
  } catch {}
  ENCODED_STREAMS.add(source)
  return true
}

function proxyReadableStream(
  source: ReadableStream<any>,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  let reader: any
  let done = false
  let cleanup = () => {}
  const finish = (): boolean => {
    if (done) return false
    done = true
    cleanup()
    return true
  }
  const release = () => {
    const current = reader
    reader = undefined
    try {
      current?.releaseLock()
    } catch {}
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (!signal) return
      const onAbort = () => {
        if (!finish()) return
        const current = reader
        reader = undefined
        if (current) {
          try {
            void current
              .cancel(signal.reason)
              .catch(() => {})
              .finally(() => {
                try {
                  current.releaseLock()
                } catch {}
              })
          } catch {}
        } else {
          disposeStreamSource(source, signal.reason)
        }
        try {
          controller.error(abortReason(signal))
        } catch {}
      }
      signal.addEventListener("abort", onAbort, { once: true })
      cleanup = () => signal.removeEventListener("abort", onAbort)
    },
    async pull(controller) {
      if (done) return
      let current = reader
      if (!current) {
        try {
          current = source.getReader() as any
          reader = current
        } catch (error) {
          if (finish()) controller.error(error)
          return
        }
      }
      try {
        const result = await current.read()
        if (done) return
        if (result.done) {
          finish()
          release()
          controller.close()
          return
        }
        controller.enqueue(encodeStreamChunk(result.value))
      } catch (error) {
        if (!finish()) return
        release()
        controller.error(error)
      }
    },
    cancel(reason) {
      if (!finish()) return Promise.resolve()
      const current = reader
      reader = undefined
      if (!current) {
        try {
          return Promise.resolve(source.cancel(reason)).then(
            () => {},
            () => {},
          )
        } catch {
          return Promise.resolve()
        }
      }
      try {
        return Promise.resolve(current.cancel(reason))
          .then(
            () => {},
            () => {},
          )
          .finally(() => {
            try {
              current.releaseLock()
            } catch {}
          })
      } catch {
        try {
          current.releaseLock()
        } catch {}
        return Promise.resolve()
      }
    },
  })
}

function disposeStreamSource(source: StreamSource, reason?: unknown): void {
  try {
    if (source instanceof ReadableStream) {
      void source.cancel(reason).catch(() => {})
      return
    }
    const iterator = source[Symbol.asyncIterator]()
    void Promise.resolve(iterator.return?.(reason)).catch(() => {})
  } catch {
    // Cleanup failures must not mask the response.
  }
}

function iterableToStream(
  source: AsyncIterable<StreamChunk>,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  if (signal?.aborted) {
    disposeStreamSource(source, signal.reason)
    return errorStream(abortReason(signal))
  }
  let iterator: AsyncIterator<StreamChunk> | undefined
  try {
    iterator = source[Symbol.asyncIterator]()
  } catch (error) {
    return errorStream(error)
  }
  let done = false
  let cleanup = () => {}
  const closeIterator = (reason?: unknown): Promise<void> => {
    const current = iterator
    iterator = undefined
    try {
      return Promise.resolve(current?.return?.(reason)).then(
        () => {},
        () => {},
      )
    } catch {
      return Promise.resolve()
    }
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (!signal) return
      const onAbort = () => {
        if (done) return
        done = true
        cleanup()
        void closeIterator(signal.reason)
        try {
          controller.error(abortReason(signal))
        } catch {}
      }
      signal.addEventListener("abort", onAbort, { once: true })
      cleanup = () => signal.removeEventListener("abort", onAbort)
    },
    async pull(controller) {
      if (done || !iterator) return
      try {
        const next = await iterator.next()
        if (done) return
        if (next.done) {
          done = true
          cleanup()
          iterator = undefined
          controller.close()
          return
        }
        const chunk = next.value
        controller.enqueue(
          typeof chunk === "string" ? ENCODER.encode(chunk) : chunk,
        )
      } catch (error) {
        if (done) return
        done = true
        cleanup()
        void closeIterator(error)
        try {
          controller.error(error)
        } catch {}
      }
    },
    cancel(reason) {
      if (done) return Promise.resolve()
      done = true
      cleanup()
      return closeIterator(reason)
    },
  })
}

function streamImpl(
  ctx: StreamContext | undefined,
  body: StreamSource,
  init: StreamInit | undefined,
): TypedResponse<ReadableStream<Uint8Array>> {
  const status = statusOf(init)
  if (NULL_BODY_STATUSES.has(status)) {
    disposeStreamSource(body)
    return new Response(null, { ...init, status }) as TypedResponse<
      ReadableStream<Uint8Array>
    >
  }
  const signal = streamSignal(ctx, init)
  let streamBody: ReadableStream<Uint8Array>
  if (body instanceof ReadableStream) {
    if (signal?.aborted) {
      disposeStreamSource(body, signal.reason)
      streamBody = errorStream(abortReason(signal))
    } else if (signal) {
      streamBody = proxyReadableStream(body, signal)
    } else {
      streamBody = patchStringStream(body)
        ? (body as unknown as ReadableStream<Uint8Array>)
        : proxyReadableStream(body)
    }
  } else {
    streamBody = iterableToStream(body, signal)
  }
  return new Response(streamBody, init) as TypedResponse<
    ReadableStream<Uint8Array>
  >
}

function encodedStreamImpl(
  ctx: StreamContext | undefined,
  body: StreamSource,
  init: StreamInit | undefined,
): TypedResponse<ReadableStream<Uint8Array>> {
  const status = statusOf(init)
  if (NULL_BODY_STATUSES.has(status)) {
    disposeStreamSource(body)
    return new Response(null, { ...init, status }) as TypedResponse<
      ReadableStream<Uint8Array>
    >
  }
  const signal = streamSignal(ctx, init)
  const streamBody = iterableToStream(body as AsyncIterable<StreamChunk>, signal)
  return new Response(streamBody, init) as TypedResponse<
    ReadableStream<Uint8Array>
  >
}

/**
 * Build a streaming response without buffering or cloning.
 *
 * `ReadableStream` sources keep their identity and pass byte chunks through
 * untouched; string chunks are UTF-8 encoded so downstream middleware always
 * sees `Uint8Array`. Async iterables of strings and/or `Uint8Array` chunks are
 * converted to a pull-based `ReadableStream<Uint8Array>` (strings are UTF-8
 * encoded). Cancelling the stream or aborting the optional `ctx`/`init.signal`
 * closes the iterator; abort listeners are removed on completion or cancel.
 * Null-body statuses (`101`, `204`, `205`, `304`) omit and dispose the source
 * while preserving user headers.
 */
export function stream(
  body: ReadableStream<Uint8Array>,
  init?: StreamInit,
): TypedResponse<ReadableStream<Uint8Array>>
export function stream(
  body: ReadableStream<string>,
  init?: StreamInit,
): TypedResponse<ReadableStream<Uint8Array>>
export function stream(
  body: AsyncIterable<StreamChunk>,
  init?: StreamInit,
): TypedResponse<ReadableStream<Uint8Array>>
export function stream(
  body: StreamSource,
  init?: StreamInit,
): TypedResponse<ReadableStream<Uint8Array>>
export function stream<State>(
  ctx: Context<State>,
  body: StreamSource,
  init?: StreamInit,
): TypedResponse<ReadableStream<Uint8Array>>
export function stream(
  first: StreamSource | StreamContext,
  second?: StreamInit | StreamSource,
  third?: StreamInit,
): TypedResponse<ReadableStream<Uint8Array>> {
  if (isStreamSource(first)) {
    return streamImpl(undefined, first, second as StreamInit | undefined)
  }
  return streamImpl(first as StreamContext, second as StreamSource, third)
}

/**
 * Build a plain-text streaming response. Defaults to
 * `text/plain; charset=utf-8` and `x-content-type-options: nosniff` unless
 * those headers are provided. Accepts string-chunk streams/async iterables,
 * the `(ctx, source, init?)` abort-binding form, and null-body statuses like
 * `stream()`.
 */
export function textStream(
  body: ReadableStream<string>,
  init?: StreamInit,
): TypedResponse<ReadableStream<Uint8Array>>
export function textStream(
  body: AsyncIterable<string>,
  init?: StreamInit,
): TypedResponse<ReadableStream<Uint8Array>>
export function textStream<State>(
  ctx: Context<State>,
  body: ReadableStream<string> | AsyncIterable<string>,
  init?: StreamInit,
): TypedResponse<ReadableStream<Uint8Array>>
export function textStream(
  first: ReadableStream<string> | AsyncIterable<string> | StreamContext,
  second?: StreamInit | ReadableStream<string> | AsyncIterable<string>,
  third?: StreamInit,
): TypedResponse<ReadableStream<Uint8Array>> {
  const ctx = isStreamSource(first) ? undefined : (first as StreamContext)
  const body = (ctx ? second : first) as StreamSource
  const init = (ctx ? third : second) as StreamInit | undefined
  const headers = new Headers(
    init?.headers as ConstructorParameters<typeof Headers>[0],
  )
  if (!headers.has("content-type")) headers.set("content-type", TEXT_CONTENT_TYPE)
  if (!headers.has("x-content-type-options")) {
    headers.set("x-content-type-options", "nosniff")
  }
  return encodedStreamImpl(ctx, body, { ...init, headers })
}
