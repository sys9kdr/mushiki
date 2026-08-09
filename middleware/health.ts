import type { App } from "../index.ts"

export type HealthOptions = {
  path?: string
  readiness?: () => boolean | Promise<boolean>
}

export function health(options: HealthOptions = {}): (app: App<any>) => void {
  const { path = "/health", readiness } = options

  return (app) => {
    app.get(path, async () => {
      if (readiness && !(await readiness())) {
        return Response.json({ status: "unavailable" }, { status: 503 })
      }
      return Response.json({ status: "ok" })
    })
  }
}
