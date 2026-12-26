/**
 * Bare route-handler overhead: raw Response.json vs Mushiki's compiled
 * Bun.serve route handler (no Request construction / network).
 *
 *   bun run bench:handler
 */
import { createApp } from "../index.ts"
import { formatNs, formatPercentDelta, measureSync } from "./harness.ts"

type ParamsRequest = Request & { params: { id: string } }

const rawHandler = (req: Request) =>
  Response.json({ id: (req as ParamsRequest).params.id })
const mushikiHandler = createApp()
  .get("/users/:id", ({ params }) => Response.json({ id: params.id }))
  .toBun().routes["/users/:id"]!.GET! as (
  req: Request,
  server: Bun.Server<any>,
) => Response | Promise<Response>

const rawReq = { params: { id: "42" } } as unknown as ParamsRequest
const mushikiReq = { params: { id: "42" } } as unknown as Request
const dummyServer = { requestIP: () => undefined } as unknown as Bun.Server<any>

const raw = measureSync(() => rawHandler(rawReq), {
  warmup: 100_000,
  samples: 5,
  targetMs: 80,
})
const mushiki = measureSync(() => mushikiHandler(mushikiReq, dummyServer), {
  warmup: 100_000,
  samples: 5,
  targetMs: 80,
})

console.log(`${"raw handler".padEnd(18)} ${formatNs(raw.nsPerOp).padStart(10)}  ${Math.round(raw.opsPerSec).toLocaleString()} op/s`)
console.log(
  `${"mushiki handler".padEnd(18)} ${formatNs(mushiki.nsPerOp).padStart(10)}  ` +
    `${Math.round(mushiki.opsPerSec).toLocaleString()} op/s  ${formatPercentDelta(mushiki.nsPerOp, raw.nsPerOp)} vs raw`,
)
