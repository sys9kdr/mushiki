import type { Context, Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"

export type CachePolicyOptions = {
  /**
   * Cache-Control value for successful responses, or a function returning
   * one. Leave unset to keep successful responses untouched.
   */
  cacheControl?: string | ((ctx: Context<any>, response: Response) => string | undefined)
  /** Apply `Cache-Control: no-store` to error responses. Default true. */
  noStoreErrors?: boolean
  /** Minimum status treated as an error. Default 400. */
  errorStatus?: number
}

function cloneWithHeader(response: Response, name: string, value: string): Response {
  if (response.status < 200 || response.status > 599) {
    try {
      response.headers.set(name, value)
      return response
    } catch {
      return response
    }
  }
  const headers = new Headers(response.headers)
  headers.set(name, value)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/** Return a response carrying `Cache-Control: no-store` (cloning if needed). */
export function noStore(response: Response): Response {
  if (!(response instanceof Response)) return response
  if (response.headers.get("cache-control") === "no-store") return response
  return cloneWithHeader(response, "cache-control", "no-store")
}

export const noStoreError = noStore

/**
 * Cache policy middleware. Error responses default to `Cache-Control:
 * no-store`; successful responses are left untouched unless `cacheControl`
 * is configured. An explicit handler-set Cache-Control wins.
 */
export function cachePolicy(options: CachePolicyOptions = {}): Middleware {
  if (options === null || typeof options !== "object") {
    throw new TypeError("cachePolicy options must be an object")
  }
  const { cacheControl, noStoreErrors = true, errorStatus = 400 } = options
  if (
    cacheControl !== undefined &&
    typeof cacheControl !== "string" &&
    typeof cacheControl !== "function"
  ) {
    throw new TypeError("cachePolicy cacheControl must be a string or function")
  }
  if (typeof cacheControl === "string" && /[\r\n]/.test(cacheControl)) {
    throw new TypeError("cachePolicy cacheControl must not contain CR/LF")
  }
  if (!Number.isInteger(errorStatus) || errorStatus < 100 || errorStatus > 599) {
    throw new TypeError("cachePolicy errorStatus must be an integer between 100 and 599")
  }

  return markSingleNext((ctx, next) => {
    const out = next(ctx)
    const apply = (response: Response): Response => {
      if (!(response instanceof Response)) return response
      if (noStoreErrors && response.status >= errorStatus) {
        if (!response.headers.has("cache-control")) return noStore(response)
        return response
      }
      if (cacheControl === undefined) return response
      if (response.headers.has("cache-control")) return response
      const value =
        typeof cacheControl === "function" ? cacheControl(ctx, response) : cacheControl
      if (typeof value !== "string" || value.length === 0) return response
      return cloneWithHeader(response, "cache-control", value)
    }
    return out instanceof Promise ? out.then(apply) : apply(out)
  })
}
