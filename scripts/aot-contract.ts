/**
 * Bun 1.5 AOT production deployment contract checks.
 *
 *   bun run aot:contract
 *
 * Verifies:
 * 1. `bun check --aot --explain=json` succeeds and reports no error-level
 *    findings (slow-path notes are informational and allowed).
 * 2. The production example compiles with AOT + trim + minify + embedded
 *    assets + strict no-codegen (`--disallow-code-generation-from-strings`).
 * 3. The compiled binary serves health/assets/config, hides production
 *    error details, reads runtime env, reports standalone mode, and shuts
 *    down cleanly on SIGTERM.
 * 4. Default AOT/trim builds ignore `.env`; `--compile-autoload-dotenv`
 *    opts back in (documented Bun 1.5 caveat).
 */
const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")
const OUT_DIR = `${ROOT}/dist/aot-contract`
const RUN_DIR = `${OUT_DIR}/run`

type RunResult = { stdout: string; stderr: string; exitCode: number }

async function run(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<RunResult> {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

function fail(message: string, result?: RunResult): never {
  if (result) {
    console.error(message)
    if (result.stdout.trim()) console.error(`stdout:\n${result.stdout.slice(-2000)}`)
    if (result.stderr.trim()) console.error(`stderr:\n${result.stderr.slice(-2000)}`)
  } else {
    console.error(message)
  }
  process.exit(1)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message)
}

async function checkExplain(): Promise<void> {
  const result = await run([
    "bun",
    "check",
    "--aot",
    "--explain=json",
    "examples/aot-production.ts",
  ])
  if (result.exitCode !== 0) fail("aot explain failed", result)
  const lines = result.stdout.trim().split("\n").filter(Boolean)
  assert(lines.length >= 1, "aot explain produced no JSON output")
  let summary: Record<string, unknown>
  try {
    summary = JSON.parse(lines[0]!) as Record<string, unknown>
  } catch {
    fail("aot explain summary was not valid JSON", result)
  }
  assert(
    summary !== null && typeof summary === "object" && "accesses" in summary && "calls" in summary,
    "aot explain summary is missing accesses/calls fields",
  )
  const entries: Record<string, unknown>[] = []
  for (const line of lines.slice(1)) {
    try {
      entries.push(JSON.parse(line) as Record<string, unknown>)
    } catch {
      fail("aot explain entry was not valid JSON", result)
    }
  }
  const errors = entries.filter((entry) => entry.level === "error")
  if (errors.length > 0) {
    fail(`aot explain reported ${errors.length} error-level finding(s)`, result)
  }
  console.log(
    `aot explain: ${entries.length} slow-path note(s), 0 error(s), ` +
      `${String((summary.calls as { proven?: number } | undefined)?.proven ?? "?")} proven call(s)`,
  )
}

type ServerProcess = {
  proc: ReturnType<typeof Bun.spawn>
  reader: { read: () => Promise<{ done: boolean; value?: Uint8Array }> }
  decoder: TextDecoder
  buffered: string
}

async function waitForLine(
  server: ServerProcess,
  prefix: string,
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const newline = server.buffered.indexOf("\n")
    if (newline !== -1) {
      const line = server.buffered.slice(0, newline).replace(/\r$/, "")
      server.buffered = server.buffered.slice(newline + 1)
      if (line.startsWith(prefix)) return line
      continue
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) fail(`timed out waiting for ${prefix} from compiled binary`)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout waiting for ${prefix}`)), remaining)
      ;(timer as unknown as { unref?: () => void }).unref?.()
    })
    let chunk: Awaited<ReturnType<ServerProcess["reader"]["read"]>>
    try {
      chunk = await Promise.race([server.reader.read(), timeout])
    } catch (error) {
      fail(String(error))
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (chunk.done || chunk.value === undefined) {
      fail(`compiled binary exited before printing ${prefix}: ${server.buffered}`)
    }
    server.buffered += server.decoder.decode(chunk.value, { stream: true })
  }
}

async function drain(server: ServerProcess): Promise<string> {
  let text = server.buffered
  server.buffered = ""
  for (;;) {
    const chunk = await server.reader.read()
    if (chunk.done) break
    text += server.decoder.decode(chunk.value, { stream: true })
  }
  text += server.decoder.decode()
  return text
}

async function stopServer(server: ServerProcess): Promise<{ exitCode: number; stdout: string }> {
  server.proc.kill("SIGTERM")
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("compiled binary did not exit after SIGTERM")), 10_000)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })
  let exitCode: number
  try {
    exitCode = await Promise.race([server.proc.exited, timeout])
  } catch (error) {
    server.proc.kill("SIGKILL")
    fail(String(error))
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  return { exitCode, stdout: await drain(server) }
}

async function fetchOk(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; text: string; headers: Headers }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) })
  const text = await res.text()
  return { status: res.status, text, headers: res.headers }
}

async function exerciseBinary(
  binary: string,
  options: { expectSentinel: string },
): Promise<void> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PORT: "0",
    HOST: "127.0.0.1",
    NODE_ENV: "production",
    MUSHIKI_AOT_ENV: "from-env",
  }
  delete env.MUSHIKI_AOT_SENTINEL

  const proc = Bun.spawn([binary], {
    cwd: RUN_DIR,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderrPromise = new Response(proc.stderr).text()
  const server: ServerProcess = {
    proc,
    reader: proc.stdout.getReader(),
    decoder: new TextDecoder(),
    buffered: "",
  }

  try {
    const ready = await waitForLine(server, "AOT_READY ")
    const port = Number(ready.slice("AOT_READY ".length).trim())
    assert(Number.isInteger(port) && port > 0, `invalid AOT_READY port line: ${ready}`)
    const base = `http://127.0.0.1:${port}`

    const health = await fetchOk(`${base}/health`)
    assert(health.status === 200, `health status ${health.status}`)
    assert(JSON.parse(health.text).status === "ok", `health body ${health.text}`)
    assert(health.headers.get("cache-control") === "no-store", "health missing no-store")

    const asset = await fetchOk(`${base}/asset`)
    assert(asset.status === 200, `asset status ${asset.status}`)
    assert(asset.text.includes("mushiki-aot-asset-ok"), `unexpected asset body: ${asset.text}`)
    assert(
      asset.headers.get("x-content-type-options") === "nosniff",
      "helmet header missing on asset response",
    )

    const config = await fetchOk(`${base}/config`)
    assert(config.status === 200, `config status ${config.status}`)
    const configBody = JSON.parse(config.text) as {
      mode: string
      sentinel: string
      env: string
      standalone: boolean
      embedded: string[]
    }
    assert(configBody.mode === "production", `NODE_ENV mode was ${configBody.mode}`)
    assert(
      configBody.sentinel === options.expectSentinel,
      `dotenv sentinel was ${JSON.stringify(configBody.sentinel)}, expected ${JSON.stringify(options.expectSentinel)}`,
    )
    assert(configBody.env === "from-env", `runtime env var was ${JSON.stringify(configBody.env)}`)
    assert(configBody.standalone === true, "Bun.isStandaloneExecutable was false")
    assert(
      configBody.embedded.includes("assets/aot-banner.txt"),
      `--asset directory missing from embedded files: ${JSON.stringify(configBody.embedded)}`,
    )

    const boom = await fetchOk(`${base}/boom`)
    assert(boom.status === 500, `boom status ${boom.status}`)
    const boomBody = JSON.parse(boom.text) as Record<string, unknown>
    assert(
      JSON.stringify(boomBody) ===
        JSON.stringify({
          error: { code: "internal_error", message: "Internal server error" },
        }),
      `production error envelope leaked details: ${boom.text}`,
    )
    assert(!boom.text.includes("aot-secret-error"), "production error response leaked message")
  } catch (error) {
    proc.kill("SIGKILL")
    await stderrPromise.catch(() => {})
    fail(String(error))
  }

  const stopped = await stopServer(server)
  const stderr = await stderrPromise
  if (stopped.exitCode !== 0) {
    fail(`compiled binary exited with ${stopped.exitCode}\nstdout:\n${stopped.stdout}\nstderr:\n${stderr}`)
  }
  assert(
    stopped.stdout.includes("AOT_SHUTDOWN"),
    `shutdown hook did not run on SIGTERM: ${stopped.stdout}`,
  )
}

async function main(): Promise<void> {
  await checkExplain()

  // Prepare a deployment-style cwd with a .env that should be ignored by
  // default in AOT/trim builds.
  await Bun.write(`${RUN_DIR}/.env`, "MUSHIKI_AOT_SENTINEL=from-dotenv\n")

  const prodOut = `${OUT_DIR}/aot-production`
  const prodCompile = await run([
    "bun",
    "compile",
    "--no-script",
    "--trim",
    "--minify",
    "--disallow-code-generation-from-strings=strict",
    "--asset",
    "./examples/assets",
    `--outfile=${prodOut}`,
    "examples/aot-production.ts",
  ])
  if (prodCompile.exitCode !== 0) fail("production AOT compile failed", prodCompile)
  await exerciseBinary(prodOut, { expectSentinel: "unset" })
  console.log("aot compile/smoke: standalone binary, assets, env, errors, SIGTERM shutdown OK")

  const dotenvOut = `${OUT_DIR}/aot-production-dotenv`
  const dotenvCompile = await run([
    "bun",
    "compile",
    "--no-script",
    "--trim",
    "--minify",
    "--compile-autoload-dotenv",
    "--asset",
    "./examples/assets",
    `--outfile=${dotenvOut}`,
    "examples/aot-production.ts",
  ])
  if (dotenvCompile.exitCode !== 0) fail("dotenv opt-in AOT compile failed", dotenvCompile)
  await exerciseBinary(dotenvOut, { expectSentinel: "from-dotenv" })
  console.log("aot config caveat: default ignores .env; --compile-autoload-dotenv opts in")
  console.log("aot contract: PASS")
}

await main()
