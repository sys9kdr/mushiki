import { createApp } from "../index.ts"
import { body } from "../middleware/body.ts"
import { cors } from "../middleware/cors.ts"
import { helmet } from "../middleware/helmet.ts"
import { logger } from "../middleware/logger.ts"

const port = parseInt(process.argv[2] ?? "0")
const mode = process.argv[3] ?? "bare"

const json = () => Response.json({ id: "42" })

if (mode === "raw") {
  Bun.serve({
    port,
    routes: {
      "/users/:id": (req) => Response.json({ id: req.params.id }),
    },
  })
} else {
  const app = createApp()
  if (mode === "middleware") {
    app.use(helmet()).use(cors()).use(logger()).use(body())
  }
  app.get("/users/:id", () => json())
  Bun.serve({ port, ...app.toBun() })
}
