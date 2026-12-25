import fc from "fast-check"

export const FC = {
  seed: Number(process.env.MUSHIKI_FC_SEED ?? 0x5eed) >>> 0,
  numRuns: Number(process.env.MUSHIKI_FC_RUNS ?? 80) | 0,
}

export function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

export { fc }
