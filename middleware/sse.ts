import type { Context, Handler } from "../index.ts"

export type SSEEvent = {
  /** Event payload. Newlines (LF, CRLF, or CR) become separate `data:` lines. */
  data?: string
  /** Event name. Line breaks are collapsed so a value cannot inject fields. */
  event?: string
  /** Event id. Line breaks and NUL bytes are stripped to prevent injection. */
  id?: string
  /** Reconnection delay in milliseconds (non-negative finite numbers only). */
  retry?: number
  /** Comment line(s) sent with the event (`: text`). */
  comment?: string
}

export type SSEOptions = {
  /** Send an idle heartbeat comment after this many ms. 0 (default) disables it. */
  heartbeatMs?: number
  /** Comment text for heartbeat frames. Default `"heartbeat"`. */
  heartbeatComment?: string
  /** Emit an initial `retry:` field when the stream opens. */
  retry?: number
  /** Extra response headers. SSE defaults are applied first. */
  headers?: ConstructorParameters<typeof Headers>[0]
  /** Called once when the stream closes, disconnects, or fails. */
  onClose?: () => void
}

/** Async iterable source of SSE events (or raw data strings). */
export type SSEEventSource = AsyncIterable<SSEEvent | string>

export type SSEProducer<State = any> = (
  stream: SSEStream,
  ctx: Context<State>,
) => void | Promise<void> | SSEEventSource | Promise<SSEEventSource>

export type SSEStream = {
  /** True once the stream has closed, disconnected, or failed. */
  readonly closed: boolean
  /**
   * Write one framed event immediately, without waiting for the consumer.
   * Returns false when the stream is no longer writable.
   */
  write: (event: SSEEvent | string) => boolean
  /**
   * Write one framed event and wait for the consumer to make room when the
   * stream is backpressured. Resolves false when the stream closes or is
   * aborted before the frame can be written.
   */
  writeAsync: (event: SSEEvent | string) => Promise<boolean>
  /** Write a comment frame (`: text`). Returns false when the stream is closed. */
  comment: (text: string) => boolean
  /** Async variant of `comment()` that waits for backpressure to clear. */
  commentAsync: (text: string) => Promise<boolean>
  /** End the stream and run cleanup once. Idempotent. */
  close: () => void
  /** Register a cleanup callback; runs exactly once, or immediately if already closed. */
  onClose: (callback: () => void) => () => void
}

/**
 * Build a Server-Sent Events route handler. The producer runs while the
 * response is streamed; returning from it (or calling `stream.close()`)
 * ends the response. A synchronous throw — or an async throw before the
 * response is handed back — propagates to Mushiki's error handler instead of
 * opening an event stream.
 */
export function sse<State = any>(
  producer: SSEProducer<State>,
  options?: SSEOptions,
): Handler<State>
export function sse<State = any>(
  source: SSEEventSource,
  options?: SSEOptions,
): Handler<State>
export function sse<State = any>(
  producer: SSEProducer<State> | SSEEventSource,
  options: SSEOptions = {},
): Handler<State> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("sse options must be an object")
  }
  let run: SSEProducer<State>
  if (typeof producer === "function") {
    run = producer
  } else if (isAsyncIterable(producer)) {
    const source = producer
    run = (stream) => driveSSE(stream, source)
  } else {
    throw new TypeError("sse producer must be a function or async iterable")
  }
  const heartbeatMs = options.heartbeatMs ?? 0
  if (
    typeof heartbeatMs !== "number" ||
    !Number.isFinite(heartbeatMs) ||
    heartbeatMs < 0 ||
    heartbeatMs > 2_147_483_647
  ) {
    throw new TypeError("sse heartbeatMs must be a finite number >= 0")
  }
  const heartbeatComment = options.heartbeatComment ?? "heartbeat"
  if (typeof heartbeatComment !== "string") {
    throw new TypeError("sse heartbeatComment must be a string")
  }
  if (
    options.retry !== undefined &&
    (typeof options.retry !== "number" ||
      !Number.isFinite(options.retry) ||
      options.retry < 0)
  ) {
    throw new TypeError("sse retry must be a finite number >= 0")
  }
  if (options.onClose !== undefined && typeof options.onClose !== "function") {
    throw new TypeError("sse onClose must be a function")
  }
  const extraHeaders = options.headers

  return (ctx: Context<State>) => {
    const req = ctx.req
    if (req.signal?.aborted) {
      return new Response(null, {
        status: 499,
        headers: { "cache-control": "no-store" },
      })
    }

    const encoder = new TextEncoder()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let closed = false
    let finished = false
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined
    const closeCallbacks = new Set<() => void>()
    if (options.onClose) closeCallbacks.add(options.onClose)
    const pendingWrites: Array<{
      bytes: Uint8Array
      resolve: (written: boolean) => void
    }> = []

    let trackingOutput = false
    let producerOutput = false
    let handoffScheduled = false
    let responseSettled = false
    let resolveResponse: ((response: Response) => void) | undefined
    let rejectResponse: ((error: unknown) => void) | undefined

    const hasCapacity = () => {
      const desired = controller.desiredSize
      return desired !== null && desired > 0
    }

    const resolvePending = (written: boolean) => {
      while (pendingWrites.length > 0) {
        pendingWrites.shift()!.resolve(written)
      }
    }

    const runCallbacks = () => {
      if (closeCallbacks.size === 0) return
      const callbacks = [...closeCallbacks]
      closeCallbacks.clear()
      for (const callback of callbacks) {
        try {
          callback()
        } catch {
          // Cleanup must not turn a disconnect into an unhandled error.
        }
      }
    }

    const terminate = (closeController: boolean) => {
      if (finished) return
      finished = true
      closed = true
      if (heartbeatTimer !== undefined) {
        clearTimeout(heartbeatTimer)
        heartbeatTimer = undefined
      }
      req.signal?.removeEventListener("abort", onAbort)
      if (closeController) {
        try {
          controller.close()
        } catch {
          // Already closed/cancelled (e.g. a concurrent write failure).
        }
      }
      resolvePending(false)
      runCallbacks()
    }

    const makeResponse = () => {
      const headers = new Headers(extraHeaders)
      if (!headers.has("content-type")) headers.set("content-type", "text/event-stream")
      if (!headers.has("cache-control")) headers.set("cache-control", "no-cache, no-transform")
      if (!headers.has("x-accel-buffering")) headers.set("x-accel-buffering", "no")
      return new Response(readable, { status: 200, headers })
    }

    const settleResponse = () => {
      if (responseSettled) return
      try {
        const response = makeResponse()
        responseSettled = true
        resolveResponse?.(response)
      } catch (error) {
        responseSettled = true
        terminate(true)
        rejectResponse?.(error)
      }
    }

    const failResponse = (error: unknown) => {
      if (responseSettled) {
        terminate(true)
        return
      }
      responseSettled = true
      terminate(true)
      rejectResponse?.(error)
    }

    const scheduleHandoff = () => {
      if (responseSettled || handoffScheduled || resolveResponse === undefined) return
      handoffScheduled = true
      // Two microtasks let a producer that writes then throws in the same
      // continuation reject before the response is committed.
      queueMicrotask(() => {
        queueMicrotask(() => {
          handoffScheduled = false
          if (!responseSettled) settleResponse()
        })
      })
    }

    const markOutput = () => {
      if (!trackingOutput) return
      producerOutput = true
      scheduleHandoff()
    }

    const onAbort = () => {
      terminate(true)
      if (!responseSettled && resolveResponse !== undefined) {
        responseSettled = true
        resolveResponse(
          new Response(null, {
            status: 499,
            headers: { "cache-control": "no-store" },
          }),
        )
      }
    }

    const encodeFrame = (event: SSEEvent | string): Uint8Array | null => {
      const payload = typeof event === "string" ? { data: event } : event
      try {
        return encoder.encode(formatFrame(payload))
      } catch {
        return null
      }
    }

    const enqueueFrame = (bytes: Uint8Array): boolean => {
      try {
        controller.enqueue(bytes)
      } catch {
        terminate(false)
        return false
      }
      scheduleHeartbeat()
      return true
    }

    const flushPending = () => {
      while (!closed && pendingWrites.length > 0 && hasCapacity()) {
        const pending = pendingWrites.shift()!
        if (!enqueueFrame(pending.bytes)) {
          pending.resolve(false)
          return
        }
        pending.resolve(true)
      }
    }

    const stream: SSEStream = {
      get closed() {
        return closed
      },
      write(event) {
        if (closed) return false
        const bytes = encodeFrame(event)
        if (bytes === null) return false
        markOutput()
        return enqueueFrame(bytes)
      },
      async writeAsync(event) {
        if (closed) return false
        const bytes = encodeFrame(event)
        if (bytes === null) return false
        markOutput()
        if (pendingWrites.length === 0 && hasCapacity()) {
          return enqueueFrame(bytes)
        }
        return new Promise<boolean>((resolve) => {
          pendingWrites.push({ bytes, resolve })
          flushPending()
        })
      },
      comment(text) {
        return stream.write({ comment: text })
      },
      commentAsync(text) {
        return stream.writeAsync({ comment: text })
      },
      close() {
        terminate(true)
      },
      onClose(callback) {
        if (typeof callback !== "function") {
          throw new TypeError("sse onClose callback must be a function")
        }
        if (finished) {
          try {
            callback()
          } catch {
            // Same isolation as cleanup.
          }
          return () => {}
        }
        closeCallbacks.add(callback)
        return () => {
          closeCallbacks.delete(callback)
        }
      },
    }

    const scheduleHeartbeat = () => {
      if (heartbeatMs <= 0 || finished) return
      if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer)
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = undefined
        if (finished) return
        // Skip heartbeats while the consumer is behind so a stalled client
        // cannot grow the queue unboundedly; keep the timer armed instead.
        if (hasCapacity()) {
          const bytes = encodeFrame({ comment: heartbeatComment })
          if (bytes !== null) enqueueFrame(bytes)
        } else {
          scheduleHeartbeat()
        }
      }, heartbeatMs)
      ;(heartbeatTimer as unknown as { unref?: () => void }).unref?.()
    }

    const readable = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController
      },
      pull() {
        flushPending()
      },
      cancel() {
        terminate(false)
      },
    })

    req.signal?.addEventListener("abort", onAbort, { once: true })

    if (options.retry !== undefined) {
      stream.write({ retry: options.retry })
    }

    trackingOutput = true
    let result: void | Promise<void> | SSEEventSource | Promise<SSEEventSource>
    try {
      result = run(stream, ctx)
    } catch (error) {
      terminate(true)
      throw error
    }
    if (isAsyncIterable(result)) {
      result = driveSSE(stream, result)
    }

    if (isThenable(result)) {
      return new Promise<Response>((resolve, reject) => {
        resolveResponse = resolve
        rejectResponse = reject
        Promise.resolve(result).then(
          (value) => {
            if (isAsyncIterable(value)) {
              driveSSE(stream, value).then(
                () => {
                  if (!responseSettled) {
                    terminate(true)
                    settleResponse()
                  } else {
                    terminate(true)
                  }
                },
                (error) => failResponse(error),
              )
              return
            }
            if (!responseSettled) {
              terminate(true)
              settleResponse()
              return
            }
            terminate(true)
          },
          (error) => failResponse(error),
        )
        if (producerOutput) scheduleHandoff()
      })
    }

    // A synchronous producer that returns has finished its work; queued
    // frames are still delivered before the stream ends.
    terminate(true)
    return makeResponse()
  }
}

function isAsyncIterable(value: any): value is SSEEventSource {
  return typeof value?.[Symbol.asyncIterator] === "function"
}

async function driveSSE(
  stream: SSEStream,
  source: SSEEventSource,
): Promise<void> {
  const iterator = source[Symbol.asyncIterator]()
  const off = stream.onClose(() => {
    try {
      void Promise.resolve(iterator.return?.()).catch(() => {})
    } catch {}
  })
  try {
    while (!stream.closed) {
      const next = await iterator.next()
      if (stream.closed || next.done) break
      if (!(await stream.writeAsync(next.value))) break
    }
  } finally {
    off()
  }
}

function isThenable(value: unknown): value is Promise<void> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

function splitLines(value: string): string[] {
  return value.split(/\r\n|\r|\n/)
}

function singleLine(value: unknown): string {
  return String(value).replace(/[\r\n]+/g, " ")
}

function cleanId(value: unknown): string {
  return String(value)
    .replace(/[\r\n]+/g, " ")
    .replace(/\0/g, "")
}

/** Format one SSE event. Exported for tests/diagnostics; not part of the route API. */
export function formatSSEEvent(event: SSEEvent): string {
  let out = ""
  if (event.comment !== undefined) {
    for (const line of splitLines(String(event.comment))) {
      out += `: ${line}\n`
    }
  }
  if (event.event !== undefined) {
    out += `event: ${singleLine(event.event)}\n`
  }
  if (event.id !== undefined) {
    out += `id: ${cleanId(event.id)}\n`
  }
  if (event.retry !== undefined && Number.isFinite(event.retry) && event.retry >= 0) {
    out += `retry: ${Math.floor(event.retry)}\n`
  }
  if (event.data !== undefined) {
    for (const line of splitLines(String(event.data))) {
      out += `data: ${line}\n`
    }
  }
  out += "\n"
  return out
}

const formatFrame = formatSSEEvent
