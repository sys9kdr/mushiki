/**
 * Typed response helpers.
 *
 * These helpers build real `Response` instances while carrying a phantom
 * `__mushikiResponse` body type so handler return types feed route-map and RPC
 * client response inference. They never buffer or clone bodies.
 */

/** A `Response` carrying a phantom body type for handler return inference. */
export type TypedResponse<T = unknown> = Response & {
  readonly __mushikiResponse?: T
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])
const JSON_CONTENT_TYPE = "application/json;charset=utf-8"
const TEXT_CONTENT_TYPE = "text/plain; charset=utf-8"
const HTML_CONTENT_TYPE = "text/html; charset=utf-8"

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

/**
 * Build a streaming response around an existing `ReadableStream` without
 * buffering. Null-body statuses (`101`, `204`, `205`, `304`) omit and cancel
 * the stream while preserving user headers.
 */
export function stream(
  body: ReadableStream<Uint8Array>,
  init?: ResponseInit,
): TypedResponse<ReadableStream<Uint8Array>> {
  const status = statusOf(init)
  if (NULL_BODY_STATUSES.has(status)) {
    body.cancel().catch(() => {})
    return new Response(null, { ...init, status }) as TypedResponse<
      ReadableStream<Uint8Array>
    >
  }
  return new Response(body, init) as TypedResponse<ReadableStream<Uint8Array>>
}
