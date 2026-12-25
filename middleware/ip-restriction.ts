import type { Context, Middleware } from "../index.ts"
import { markSingleNext } from "./internal.ts"
import { errorResponse } from "./http-error.ts"

export type IpRestrictionOptions = {
  /**
   * Rules allowed to reach downstream middleware: IPv4/IPv6 addresses,
   * CIDR ranges, or `"*"`. When omitted or empty, every valid client IP is
   * allowed (unless matched by `denyList`).
   */
  allowList?: readonly string[]
  /**
   * Rules rejected before `allowList` is consulted: IPv4/IPv6 addresses,
   * CIDR ranges, or `"*"`. Deny always wins over allow.
   */
  denyList?: readonly string[]
  /**
   * Allow requests whose `ctx.clientIp` is missing, empty, or unparseable.
   * Default false: fail closed with the denied response. `ctx.clientIp` is
   * the socket IP unless `clientIp({ trustProxy })` ran earlier; this
   * middleware never reads `X-Forwarded-For` itself.
   */
  allowMissingIp?: boolean
  /**
   * Custom rejection response. Default: `403 Forbidden`. Receives the
   * request context and the raw `ctx.clientIp` (`undefined` when missing).
   */
  onDenied?: (ctx: Context<any>, ip: string | undefined) => Response | Promise<Response>
}

type V4Rule = { network: number; mask: number }
type V6Rule = {
  network: [number, number, number, number]
  mask: [number, number, number, number]
}
type RuleSet = {
  any: boolean
  v4: V4Rule[]
  v6: V6Rule[]
}
type ParsedIp = {
  v4: number | undefined
  v6: [number, number, number, number] | undefined
}

const EMPTY_RULES: RuleSet = { any: false, v4: [], v6: [] }

function hasRules(rules: RuleSet): boolean {
  return rules.any || rules.v4.length > 0 || rules.v6.length > 0
}

/**
 * IP allow/deny access control over `ctx.clientIp`.
 *
 * Rules are validated at construction and may be IPv4/IPv6 single addresses,
 * CIDR ranges, or `"*"`. Deny wins over allow. IPv4-mapped IPv6 addresses
 * (`::ffff:a.b.c.d`) match their IPv4 form just like `clientIp()`
 * canonicalization. No DNS lookups are performed.
 */
export function ipRestriction(options: IpRestrictionOptions = {}): Middleware {
  if (options === null || typeof options !== "object") {
    throw new TypeError("ipRestriction options must be an object")
  }
  const {
    allowList,
    denyList,
    allowMissingIp = false,
    onDenied = () => errorResponse(403, "Forbidden"),
  } = options
  if (typeof allowMissingIp !== "boolean") {
    throw new TypeError("ipRestriction allowMissingIp must be a boolean")
  }
  if (typeof onDenied !== "function") {
    throw new TypeError("ipRestriction onDenied must be a function")
  }

  const allowRules = compileRules(allowList, "allowList")
  const denyRules = compileRules(denyList, "denyList")
  const restrictByAllow = hasRules(allowRules)
  const restricted = restrictByAllow || hasRules(denyRules)

  const reject = (ctx: Context<any>, ip: string | undefined): Response | Promise<Response> => {
    const response = onDenied(ctx, ip)
    if (response instanceof Promise) {
      return response.then((resolved) => {
        if (!(resolved instanceof Response)) {
          throw new TypeError("ipRestriction onDenied must return a Response")
        }
        return resolved
      })
    }
    if (!(response instanceof Response)) {
      throw new TypeError("ipRestriction onDenied must return a Response")
    }
    return response
  }

  return markSingleNext((ctx, next) => {
    try {
      const ip = ctx.clientIp
      if (ip === undefined || ip === "") {
        return allowMissingIp ? next(ctx) : reject(ctx, ip)
      }
      // No configured rules: presence of a client IP is the whole check.
      if (!restricted) return next(ctx)

      const parsed = parseIp(ip)
      if (parsed === null) {
        return allowMissingIp ? next(ctx) : reject(ctx, ip)
      }
      if (matches(denyRules, parsed)) return reject(ctx, ip)
      if (restrictByAllow && !matches(allowRules, parsed)) return reject(ctx, ip)
      return next(ctx)
    } catch (error) {
      return Promise.reject(error)
    }
  })
}

function compileRules(list: readonly string[] | undefined, name: string): RuleSet {
  if (list === undefined) return EMPTY_RULES
  if (!Array.isArray(list)) {
    throw new TypeError(`ipRestriction ${name} must be an array of IP/CIDR rules`)
  }
  const rules: RuleSet = { any: false, v4: [], v6: [] }
  for (let i = 0; i < list.length; i++) {
    const rule: unknown = list[i]
    if (typeof rule !== "string") {
      throw new TypeError(
        `ipRestriction ${name} entries must be strings (got ${typeof rule})`,
      )
    }
    if (rule === "*") {
      rules.any = true
      continue
    }
    const slash = rule.indexOf("/")
    let address = rule
    let prefix: number | undefined
    if (slash !== -1) {
      if (rule.indexOf("/", slash + 1) !== -1) {
        throw invalidRule(name, rule)
      }
      address = rule.slice(0, slash)
      const prefixText = rule.slice(slash + 1)
      if (!/^[0-9]{1,3}$/.test(prefixText)) throw invalidRule(name, rule)
      prefix = Number(prefixText)
    }

    if (address.includes(":")) {
      const words = parseIpv6(address)
      if (words === null) throw invalidRule(name, rule)
      const maxPrefix = 128
      if (prefix === undefined) prefix = maxPrefix
      if (prefix > maxPrefix) throw invalidRule(name, rule)
      const mapped = mappedIpv4(words)
      if (mapped !== undefined && prefix >= 96) {
        rules.v4.push(makeV4Rule(mapped, prefix - 96))
      } else {
        rules.v6.push(makeV6Rule(words, prefix))
      }
    } else {
      const value = parseIpv4(address)
      if (value === null) throw invalidRule(name, rule)
      const maxPrefix = 32
      if (prefix === undefined) prefix = maxPrefix
      if (prefix > maxPrefix) throw invalidRule(name, rule)
      rules.v4.push(makeV4Rule(value, prefix))
    }
  }
  return rules
}

function invalidRule(name: string, rule: string): TypeError {
  return new TypeError(
    `ipRestriction ${name} has an invalid IP/CIDR rule: ${JSON.stringify(rule)}`,
  )
}

function makeV4Rule(address: number, prefix: number): V4Rule {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return { network: (address & mask) >>> 0, mask }
}

function makeV6Rule(
  words: [number, number, number, number],
  prefix: number,
): V6Rule {
  const mask = ipv6Mask(prefix)
  return {
    network: [
      (words[0] & mask[0]) >>> 0,
      (words[1] & mask[1]) >>> 0,
      (words[2] & mask[2]) >>> 0,
      (words[3] & mask[3]) >>> 0,
    ],
    mask,
  }
}

function ipv6Mask(prefix: number): [number, number, number, number] {
  const mask: [number, number, number, number] = [0, 0, 0, 0]
  for (let i = 0; i < 4; i++) {
    const bits = prefix - i * 32
    if (bits <= 0) break
    mask[i] = bits >= 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0
  }
  return mask
}

function mappedIpv4(words: [number, number, number, number]): number | undefined {
  if (words[0] === 0 && words[1] === 0 && words[2] === 0xffff) {
    return words[3] >>> 0
  }
  return undefined
}

function parseIp(value: string): ParsedIp | null {
  if (!value.includes(":")) {
    const v4 = parseIpv4(value)
    return v4 === null ? null : { v4, v6: undefined }
  }
  const words = parseIpv6(value)
  if (words === null) return null
  return { v4: mappedIpv4(words), v6: words }
}

function matches(rules: RuleSet, ip: ParsedIp): boolean {
  if (rules.any) return true
  if (ip.v4 !== undefined) {
    const addr = ip.v4
    for (let i = 0; i < rules.v4.length; i++) {
      const rule = rules.v4[i]!
      if (((addr & rule.mask) >>> 0) === rule.network) return true
    }
  }
  if (ip.v6 !== undefined) {
    const words = ip.v6
    for (let i = 0; i < rules.v6.length; i++) {
      const rule = rules.v6[i]!
      const mask = rule.mask
      const network = rule.network
      if (
        ((words[0] & mask[0]) >>> 0) === network[0] &&
        ((words[1] & mask[1]) >>> 0) === network[1] &&
        ((words[2] & mask[2]) >>> 0) === network[2] &&
        ((words[3] & mask[3]) >>> 0) === network[3]
      ) {
        return true
      }
    }
  }
  return false
}

function parseIpv4(value: string): number | null {
  let result = 0
  let part = 0
  let digits = 0
  let first = 0
  let n = 0
  const length = value.length
  for (let i = 0; i < length; i++) {
    const code = value.charCodeAt(i)
    if (code === 46) {
      if (digits === 0) return null
      result = result * 256 + n
      part++
      if (part === 4) return null
      n = 0
      digits = 0
      continue
    }
    if (code < 48 || code > 57) return null
    if (digits === 0) {
      first = code
      // No leading zeros: "010.0.0.1" is octal to some parsers, decimal to
      // others; keep the same strict rule as clientIp().
      if (first === 48 && i + 1 < length && value.charCodeAt(i + 1) !== 46) {
        return null
      }
    }
    n = n * 10 + (code - 48)
    if (n > 255) return null
    digits++
  }
  if (digits === 0 || part !== 3) return null
  return (result * 256 + n) >>> 0
}

function parseIpv6(value: string): [number, number, number, number] | null {
  // Zone ids and bracketed forms are not valid client addresses.
  if (value.length === 0 || value.includes("%") || value.includes("[") || value.includes("]")) {
    return null
  }
  const halves = value.split("::")
  if (halves.length > 2) return null

  const parseSide = (part: string, allowEmbeddedV4: boolean): number[] | null => {
    if (part === "") return []
    const pieces = part.split(":")
    const groups: number[] = []
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!
      if (piece.length === 0) return null
      if (piece.includes(".")) {
        if (!allowEmbeddedV4 || i !== pieces.length - 1) return null
        const v4 = parseIpv4(piece)
        if (v4 === null) return null
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (piece.length > 4) return null
        let group = 0
        for (let j = 0; j < piece.length; j++) {
          const code = piece.charCodeAt(j)
          let digit: number
          if (code >= 48 && code <= 57) digit = code - 48
          else if (code >= 97 && code <= 102) digit = code - 87
          else if (code >= 65 && code <= 70) digit = code - 55
          else return null
          group = (group << 4) | digit
        }
        groups.push(group)
      }
    }
    return groups
  }

  const left = parseSide(halves[0]!, halves.length === 1)
  const right = halves.length === 2 ? parseSide(halves[1]!, true) : []
  if (left === null || right === null) return null

  let groups: number[]
  if (halves.length === 1) {
    if (left.length !== 8) return null
    groups = left
  } else {
    // "::" must stand for at least one group of zeros.
    if (left.length + right.length > 7) return null
    groups = [
      ...left,
      ...new Array<number>(8 - left.length - right.length).fill(0),
      ...right,
    ]
  }
  return [
    ((groups[0]! << 16) | groups[1]!) >>> 0,
    ((groups[2]! << 16) | groups[3]!) >>> 0,
    ((groups[4]! << 16) | groups[5]!) >>> 0,
    ((groups[6]! << 16) | groups[7]!) >>> 0,
  ]
}
