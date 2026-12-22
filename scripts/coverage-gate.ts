/**
 * Coverage ratchet (no dependencies).
 *
 * Runs `bun test --coverage`, parses the "All files" summary row, and
 * compares % Lines / % Funcs against the floors in coverage.json.
 * Exits 1 when either metric falls below its floor, 2 when the test
 * run or the parse fails.
 *
 *   bun scripts/coverage-gate.ts            # check against the floor
 *   bun scripts/coverage-gate.ts --update   # raise the floor to current
 *   bun scripts/coverage-gate.ts --update --force
 *                                           # also allow lowering it
 *
 * --update writes floor = current rounded down to 0.1pt. It never
 * lowers an existing floor unless --force is given, so the ratchet
 * only moves one way in normal use. The initial floor (97.5 / 97.5)
 * sits ~0.6pt under the measured 98.11 / 98.11: enough slack for
 * Bun-version jitter and a small uncovered addition, tight enough
 * that deleting a test file or adding an untested module fails.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const FLOOR_PATH = join(ROOT, "coverage.json")

type Floor = { lines: number; funcs: number; note?: string }
type Metrics = { lines: number; funcs: number }

function readFloor(): Floor {
  const parsed = JSON.parse(readFileSync(FLOOR_PATH, "utf8")) as Partial<Floor>
  if (typeof parsed.lines !== "number" || typeof parsed.funcs !== "number") {
    throw new Error("coverage.json must contain numeric \"lines\" and \"funcs\" floors")
  }
  return { lines: parsed.lines, funcs: parsed.funcs, note: parsed.note }
}

/** Parse the summary row: `All files | 98.11 | 98.11 |` (% Funcs, % Lines). */
export function parseCoverage(output: string): Metrics {
  const match = output.match(/^\s*All files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|/m)
  if (!match) throw new Error("could not find the \"All files\" coverage row in bun test output")
  return { funcs: Number(match[1]), lines: Number(match[2]) }
}

async function measure(): Promise<Metrics> {
  const proc = Bun.spawn(["bun", "test", "--coverage"], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const output = stdout + stderr
  if (exitCode !== 0) {
    console.error(output.slice(-3000))
    console.error("test suite failed; coverage gate cannot pass")
    process.exit(2)
  }
  try {
    return parseCoverage(output)
  } catch (error) {
    console.error(output.slice(-3000))
    throw error
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const update = argv.includes("--update")
  const force = argv.includes("--force")
  for (const arg of argv) {
    if (arg !== "--update" && arg !== "--force") throw new Error(`unknown argument: ${arg}`)
  }

  const floor = readFloor()
  const current = await measure()
  console.log(
    `coverage: lines ${current.lines.toFixed(2)}% (floor ${floor.lines.toFixed(2)}%), ` +
      `funcs ${current.funcs.toFixed(2)}% (floor ${floor.funcs.toFixed(2)}%)`,
  )

  if (update) {
    const roundDown = (value: number) => Math.floor(value * 10) / 10
    const next: Floor = {
      lines: force ? roundDown(current.lines) : Math.max(floor.lines, roundDown(current.lines)),
      funcs: force ? roundDown(current.funcs) : Math.max(floor.funcs, roundDown(current.funcs)),
      note: floor.note,
    }
    writeFileSync(FLOOR_PATH, JSON.stringify(next, null, 2) + "\n")
    console.log(`floor updated: lines ${next.lines.toFixed(2)}%, funcs ${next.funcs.toFixed(2)}%`)
    return
  }

  const failures: string[] = []
  if (current.lines < floor.lines) {
    failures.push(`lines ${current.lines.toFixed(2)}% < floor ${floor.lines.toFixed(2)}%`)
  }
  if (current.funcs < floor.funcs) {
    failures.push(`funcs ${current.funcs.toFixed(2)}% < floor ${floor.funcs.toFixed(2)}%`)
  }
  if (failures.length > 0) {
    console.error(`coverage below floor: ${failures.join("; ")}`)
    console.error("add tests, or lower the floor deliberately with --update --force")
    process.exit(1)
  }
  console.log("coverage gate: pass")
}

if (import.meta.main) await main()
