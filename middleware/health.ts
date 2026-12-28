import type { App } from "../index.ts"
import { markAllowDuringDrain } from "./internal.ts"
import { createBuiltInPlugin, type GenericIdentifiedPlugin } from "./plugin.ts"

export type HealthOptions = {
  path?: string
  readiness?: () => boolean | Promise<boolean>
}

export function health(
  options: HealthOptions = {},
): GenericIdentifiedPlugin<App<any>, "mushiki/health"> {
  if (options === null || typeof options !== "object") {
    throw new TypeError("health options must be an object")
  }
  const { path = "/health", readiness } = options
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new TypeError('health path must be a string starting with "/"')
  }
  if (readiness !== undefined && typeof readiness !== "function") {
    throw new TypeError("health readiness must be a function")
  }

  const fn = (app: App<any>) => {
    // Per-app state: the same health() plugin applied to two apps must not
    // share the shutdown flag.
    let shuttingDown = false
    app.onShutdown(() => {
      shuttingDown = true
    })
    app.onStart(() => {
      shuttingDown = false
    })

    const handler = markAllowDuringDrain(async () => {
      const headers = { "cache-control": "no-store" }
      if (shuttingDown || app.draining === true) {
        return Response.json({ status: "unavailable" }, { status: 503, headers })
      }
      if (readiness) {
        let ready: boolean
        try {
          ready = await readiness()
        } catch {
          // A failing readiness check means "not ready", not a 500 leaking
          // internal error details on an unauthenticated endpoint.
          return Response.json({ status: "unavailable" }, { status: 503, headers })
        }
        if (!ready) {
          return Response.json({ status: "unavailable" }, { status: 503, headers })
        }
      }
      return Response.json({ status: "ok" }, { headers })
    })
    app.get(path, handler)
  }
  return createBuiltInPlugin<App<any>, "mushiki/health">("mushiki/health", fn)
}
