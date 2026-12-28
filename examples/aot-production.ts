/**
 * Bun 1.5 AOT production example used by `bun run aot:contract`.
 *
 * Deployment assumptions:
 * - configuration comes from runtime environment variables (`PORT`, `HOST`,
 *   `NODE_ENV`, `MUSHIKI_AOT_ENV`); the AOT build does not rely on `.env`
 *   autoloading or `bunfig.toml`
 * - the banner is embedded through a static `with { type: "file" }` import
 *   (and `--asset ./examples/assets` embeds the asset directory as well);
 *   in a compiled executable `Bun.file(importedPath)` reads the embedded
 *   in-memory asset rather than a source-tree path
 * - all imports are static and there is no runtime `eval`/`new Function`
 *   (the contract compiles with `--disallow-code-generation-from-strings=strict`)
 */
import { createApp } from "../index.ts"
import { cors } from "../middleware/cors.ts"
import { health } from "../middleware/health.ts"
import { helmet } from "../middleware/helmet.ts"
import bannerPath from "./assets/aot-banner.txt" with { type: "file" }

const app = createApp()
  .use(helmet())
  .use(cors({ origin: "https://app.example", credentials: true }))
  .plugin(health())
  .get("/", () => Response.json({ ok: true }))
  .get("/asset", async () => {
    const file = Bun.file(bannerPath)
    if (!(await file.exists())) {
      return new Response("embedded asset missing", { status: 500 })
    }
    return new Response(await file.text(), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      },
    })
  })
  .get("/config", () => {
    const embedded: string[] = []
    for (const blob of Bun.embeddedFiles) {
      embedded.push((blob as Blob & { name?: string }).name ?? "")
    }
    embedded.sort()
    return Response.json({
      mode: process.env.NODE_ENV ?? "unset",
      sentinel: process.env.MUSHIKI_AOT_SENTINEL ?? "unset",
      env: process.env.MUSHIKI_AOT_ENV ?? "unset",
      standalone: Bun.isStandaloneExecutable,
      embedded,
    })
  })
  .get("/boom", () => {
    throw new Error("aot-secret-error")
  })
  .onShutdown(() => {
    console.log("AOT_SHUTDOWN")
  })

const port = Number(process.env.PORT ?? 3000)
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error(`PORT must be an integer in [0, 65535], got ${JSON.stringify(process.env.PORT)}`)
}
const hostname = process.env.HOST ?? "127.0.0.1"
const server = await app.start({ port, hostname })
console.log(`AOT_READY ${server.port}`)
