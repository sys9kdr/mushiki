/**
 * Deterministic load/soak verification (no dependencies, Bun-native APIs).
 *
 *   bun run soak
 *   MUSHIKI_SOAK_REQUESTS=20000 MUSHIKI_SOAK_CONCURRENCY=64 bun run soak
 *
 * The workload is fixed-size and bounded in time. Timing is only used for
 * a very generous sanity floor (default 25 req/s) and a hard deadline; no
 * benchmark-style throughput threshold is asserted. Memory growth is
 * measured after forced GC with a generous bound, and queues/stores are
 * checked for bounded size/eviction behavior.
 */
import { createApp, type SessionState } from "../index.ts"
import { compress } from "../middleware/compress.ts"
import { cors } from "../middleware/cors.ts"
import { health } from "../middleware/health.ts"
import { helmet } from "../middleware/helmet.ts"
import { logger } from "../middleware/logger.ts"
import { memoryStore, rateLimit } from "../middleware/rate-limit.ts"
import { memorySessionStore, session } from "../middleware/session.ts"

const SECRET = "soak-secret-with-enough-entropy-for-session-0123456789"

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer in [${min}, ${max}], got ${JSON.stringify(raw)}`)
  }
  return value
}

const REQUESTS = intEnv("MUSHIKI_SOAK_REQUESTS", 1500, 1, 500_000)
const CONCURRENCY = intEnv("MUSHIKI_SOAK_CONCURRENCY", 32, 1, 1024)
const MAX_MS = intEnv("MUSHIKI_SOAK_MAX_MS", 30_000, 1, 600_000)
const MAX_HEAP_MB = intEnv("MUSHIKI_SOAK_MAX_HEAP_MB", 64, 1, 4096)
const MIN_RPS = intEnv("MUSHIKI_SOAK_MIN_RPS", 25, 1, 1_000_000)
const BATCH_SIZE = 64

const failures: string[] = []

function check(condition: boolean, name: string, detail: string): void {
  if (!condition) failures.push(`${name}: ${detail}`)
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function fmtBytes(bytes: number): string {
  const sign = bytes < 0 ? "-" : ""
  const abs = Math.abs(bytes)
  if (abs < 1024) return `${sign}${abs}B`
  if (abs < 1024 * 1024) return `${sign}${(abs / 1024).toFixed(1)}KiB`
  return `${sign}${(abs / (1024 * 1024)).toFixed(1)}MiB`
}

async function loadScenario(): Promise<void> {
  const writes: string[] = []
  let maxLinesPerWrite = 0
  const app = createApp()
    .use(helmet())
    .use(cors())
    .use(
      logger({
        batch: { size: BATCH_SIZE },
        write: (text) => {
          const lines = text.split("\n")
          maxLinesPerWrite = Math.max(maxLinesPerWrite, lines.length)
          writes.push(text)
        },
      }),
    )
    .use(rateLimit({ limit: REQUESTS + 1000, windowMs: 60_000, store: memoryStore() }))
    .get("/users/:id", ({ params }) => Response.json({ id: params.id }))

  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, ...app.toBun() })
  const base = `http://127.0.0.1:${server.port}`
  const warmup = Math.min(100, Math.max(10, Math.floor(REQUESTS / 10)))
  let completed = 0
  let errors = 0

  async function drive(count: number, offset: number): Promise<void> {
    let next = offset
    const worker = async () => {
      for (;;) {
        const i = next++
        if (i >= offset + count) return
        const expected = String(i % 97)
        const res = await fetch(`${base}/users/${expected}`)
        if (res.status !== 200) {
          errors++
          await res.arrayBuffer()
          continue
        }
        const body = (await res.json()) as { id?: string }
        if (body.id !== expected) errors++
        completed++
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, count) }, () => worker()))
  }

  try {
    await drive(warmup, 0)
    Bun.gc(true)
    Bun.gc(true)
    const heapBefore = process.memoryUsage().heapUsed
    const started = performance.now()
    await drive(REQUESTS, warmup)
    const elapsedMs = performance.now() - started
    Bun.gc(true)
    Bun.gc(true)
    const heapAfter = process.memoryUsage().heapUsed

    const rps = REQUESTS / (elapsedMs / 1000)
    const heapGrowth = heapAfter - heapBefore
    const totalRequests = warmup + REQUESTS
    const totalLines = writes.reduce((sum, write) => sum + write.split("\n").length, 0)

    check(errors === 0, "load", `${errors} response errors`)
    check(completed === totalRequests, "load", `completed ${completed}/${totalRequests}`)
    check(elapsedMs <= MAX_MS, "load", `elapsed ${elapsedMs.toFixed(1)}ms > ${MAX_MS}ms deadline`)
    check(rps >= MIN_RPS, "load", `throughput ${rps.toFixed(1)} req/s < sanity floor ${MIN_RPS}`)
    check(
      heapGrowth <= MAX_HEAP_MB * 1024 * 1024,
      "load",
      `heap grew ${fmtBytes(heapGrowth)} > ${MAX_HEAP_MB}MiB bound`,
    )
    check(
      maxLinesPerWrite <= BATCH_SIZE,
      "load",
      `logger wrote ${maxLinesPerWrite} lines > batch size ${BATCH_SIZE}`,
    )
    check(
      totalLines <= totalRequests,
      "load",
      `logger emitted ${totalLines} lines for ${totalRequests} requests`,
    )
    check(
      writes.length <= Math.ceil(totalRequests / BATCH_SIZE) + 1,
      "load",
      `logger performed ${writes.length} writes for ${totalRequests} requests`,
    )

    console.log(
      `load: reqs=${REQUESTS} conc=${CONCURRENCY} elapsed=${elapsedMs.toFixed(1)}ms ` +
        `rps=${rps.toFixed(1)} heapDelta=${fmtBytes(heapGrowth)} logWrites=${writes.length}`,
    )
  } finally {
    server.stop(true)
  }
}

async function backpressureScenario(): Promise<void> {
  const chunk = new Uint8Array(1024)
  let pulls = 0
  let canceled = 0
  const app = createApp()
    .use(compress({ threshold: 1, maxSize: 4096 }))
    .get(
      "/big",
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls++
              if (pulls <= 10_000) controller.enqueue(chunk)
              else controller.close()
            },
            cancel() {
              canceled++
            },
          }),
          { headers: { "content-type": "text/plain" } },
        ),
    )
  const res = await app.request("/big", { headers: { "accept-encoding": "gzip" } })
  const pullsBeforeCancel = pulls
  await res.body?.cancel()
  check(res.status === 200, "backpressure", `status ${res.status}`)
  check(res.headers.get("content-encoding") === null, "backpressure", "oversized stream was compressed")
  check(pullsBeforeCancel <= 8, "backpressure", `pulled ${pullsBeforeCancel} chunks before passing through`)
  check(canceled === 1, "backpressure", `source canceled ${canceled} times`)
  console.log(`backpressure: bufferedPulls=${pullsBeforeCancel} maxSize=4096 canceled=${canceled}`)
}

async function gracefulScenario(): Promise<void> {
  const gate = deferred()
  const entered = deferred()
  const events: string[] = []
  const app = createApp()
    .plugin(health())
    .onStart(() => {
      events.push("start")
    })
    .onShutdown(async () => {
      events.push("shutdown-start")
      entered.resolve()
      await gate.promise
      events.push("shutdown-end")
    })
    .get("/live", () => new Response("live"))

  const server = await app.start({ port: 0, hostname: "127.0.0.1", handleSignals: false })
  const base = `http://127.0.0.1:${server.port}`
  let ok = true
  let detail = ""
  try {
    if ((await fetch(`${base}/health`)).status !== 200) {
      ok = false
      detail = "health was not ready before shutdown"
    }
    const stop1 = app.stop()
    const stop2 = app.stop()
    await entered.promise
    const healthDuring = await fetch(`${base}/health`)
    if (healthDuring.status !== 503) {
      ok = false
      detail = `health during shutdown was ${healthDuring.status}`
    }
    if ((await fetch(`${base}/live`)).status !== 503) {
      ok = false
      detail = "new requests were not rejected with 503 during shutdown hooks"
    }
    gate.resolve()
    await Promise.all([stop1, stop2])
    if (events.join(",") !== "start,shutdown-start,shutdown-end") {
      ok = false
      detail = `hook order ${events.join(",")}`
    }
  } finally {
    gate.resolve()
    await app.stop().catch(() => {})
  }
  let closed = false
  try {
    await fetch(`${base}/live`)
  } catch {
    closed = true
  }
  check(ok, "graceful", detail)
  check(closed, "graceful", "server still accepted requests after stop()")
  console.log(`graceful: events=${events.join(">")} closed=${closed}`)
}

async function storeScenario(): Promise<void> {
  const writes: string[] = []
  const app = createApp()
    .use(logger({ batch: { size: 7 }, write: (text) => writes.push(text) }))
    .get("/", () => new Response("ok"))
  const loggerRequests = 100
  for (let i = 0; i < loggerRequests; i++) {
    const res = await app.request("/")
    await res.text()
  }
  let maxLines = 0
  let totalLines = 0
  for (const write of writes) {
    const lines = write.split("\n").length
    maxLines = Math.max(maxLines, lines)
    totalLines += lines
  }
  check(maxLines <= 7, "stores", `logger chunk had ${maxLines} lines`)
  check(totalLines <= loggerRequests, "stores", `logger emitted ${totalLines}/${loggerRequests} lines`)
  check(
    writes.length <= Math.ceil(loggerRequests / 7) + 1,
    "stores",
    `logger performed ${writes.length} writes`,
  )

  const store = memoryStore({ maxEntries: 2 })
  const limited = createApp()
    .use(rateLimit({ store, limit: 1, windowMs: 60_000, key: (ctx) => ctx.req.headers.get("x-key")! }))
    .get("/", () => new Response("ok"))
  const hit = (key: string) => limited.request("/", { headers: { "x-key": key } })
  const evicted =
    (await hit("a")).status === 200 &&
    (await hit("b")).status === 200 &&
    (await hit("c")).status === 200 &&
    (await hit("b")).status === 429 &&
    (await hit("c")).status === 429 &&
    (await hit("a")).status === 200
  check(evicted, "stores", "rate-limit store did not evict oldest buckets at maxEntries")

  const originalNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const sessions = memorySessionStore({ maxEntries: 2 })
    const sessionApp = createApp<SessionState<{ user?: string }>>()
      .use(session({ secret: SECRET, store: sessions, cookie: { secure: false } }))
      .post("/login/:user", ({ params, state }) => {
        state.session!.data.user = params.user
        return new Response("ok")
      })
      .get("/me", ({ state }) =>
        Response.json({ user: state.session!.data.user ?? null, isNew: state.session!.isNew }),
      )
    const login = async (user: string) => {
      const res = await sessionApp.request(`/login/${user}`, { method: "POST" })
      const header = res.headers.getSetCookie()[0]
      if (!header) throw new Error("login did not set a session cookie")
      return header.split(";")[0]!
    }
    const me = async (cookie: string) =>
      (await sessionApp.request("/me", { headers: { cookie } })).json()
    const a = await login("a")
    now += 1000
    const b = await login("b")
    now += 1000
    const c = await login("c")
    const bounded =
      JSON.stringify(await me(a)) === JSON.stringify({ user: null, isNew: true }) &&
      JSON.stringify(await me(b)) === JSON.stringify({ user: "b", isNew: false }) &&
      JSON.stringify(await me(c)) === JSON.stringify({ user: "c", isNew: false })
    check(bounded, "stores", "session store did not evict oldest entries at maxEntries")
    console.log(`stores: loggerWrites=${writes.length} storeEviction=${evicted} sessionEviction=${bounded}`)
  } finally {
    Date.now = originalNow
  }
}

async function main(): Promise<void> {
  console.log(
    `soak: requests=${REQUESTS} concurrency=${CONCURRENCY} maxMs=${MAX_MS} ` +
      `minRps=${MIN_RPS} maxHeap=${MAX_HEAP_MB}MiB`,
  )
  await loadScenario()
  await backpressureScenario()
  await gracefulScenario()
  await storeScenario()
  if (failures.length > 0) {
    for (const failure of failures) console.error(`FAIL ${failure}`)
    console.error(`soak: FAILED (${failures.length} invariant(s))`)
    process.exit(1)
  }
  console.log("soak: PASS")
}

await main()
