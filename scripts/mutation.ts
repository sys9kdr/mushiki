/**
 * Mutation testing harness (no dependencies).
 *
 * Each mutant is a single find/replace edit to a real source file. The
 * mutant list was seeded from generated proposals (60 intents); almost
 * none of the proposed `find` strings existed verbatim in this codebase
 * (they targeted an imagined `src/` layout), so every mutant below was
 * adapted to the real line that implements the same guard. The `adapted`
 * field records where the real code differs from the proposal in a way
 * that changes what the mutant probes.
 *
 * For each mutant the tree is copied to a temp directory, the edit is
 * applied, and the full test suite runs (`bun test`, ~1s). A mutant is
 * "killed" when the suite fails, "survived" when it still passes, and
 * "timeout" when the suite hangs past the per-mutant timeout (counted
 * as killed: the suite detected the breakage, just not cleanly).
 *
 * Usage:
 *   bun scripts/mutation.ts [--list] [--only <id>[,<id>...]] [--max <n>]
 *                           [--jobs <n>] [--timeout <ms>]
 *                           [--threshold <0..1>] [--json <path>]
 *                           [--skip-baseline]
 *
 * The score threshold defaults to $MUTATION_THRESHOLD or 0.9; the
 * process exits 1 when the killed ratio falls below it. A stale mutant
 * (find string missing or not unique) exits 2 before running anything,
 * so source refactors cannot silently shrink the mutant set. Anchors that
 * only moved due to indentation are auto-resolved by normalized matching
 * and reported.
 */

import { applyAnchor, resolveAnchor } from "./mutation-anchors.ts"

type Mutant = {
  id: string
  file: string
  find: string
  replace: string
  why: string
  killedBy: string
  /** How the generated proposal was adapted to the real source. */
  adapted: string
}

const MUTANTS: Mutant[] = [
  // --- batch 1 (M01-M30) ---
  {
    id: "M01",
    file: "middleware/auth.ts",
    find: "if (!token) return unauthorized()",
    replace: "if (token) return unauthorized()",
    why: "Inverts the missing-token guard so credential-less requests pass and credentialed ones fail.",
    killedBy: "auth rejects missing credentials with 401",
    adapted: "Real guard is token extraction + verify() returning null, not authenticate(ctx).",
  },
  {
    id: "M02",
    file: "middleware/auth.ts",
    find: [
      "      if (allowed instanceof Promise) {",
      "        return allowed.then((ok) => (ok ? next(ctx) : forbidden()))",
      "      }",
      "      if (!allowed) return forbidden()",
    ].join("\n"),
    replace: [
      "      if (allowed instanceof Promise) {",
      "        return allowed.then((ok) => (ok ? forbidden() : next(ctx)))",
      "      }",
      "      if (allowed) return forbidden()",
    ].join("\n"),
    why: "Inverts the authorization decision, allowing forbidden users and blocking allowed ones.",
    killedBy: "authz denies forbidden role with 403",
    adapted: "authorize() takes a check(user) callback, not auth.authorize(ctx, user).",
  },
  {
    id: "M03",
    file: "middleware/core.ts",
    find: "inScopePath(scope, resolvePathname(ctx), prefix)",
    replace: "true",
    why: "Scoped middleware runs whenever the route pattern may match the scope, regardless of the actual request pathname (scope bypass on dynamic/wildcard routes).",
    killedBy: "scoped middleware does not run for out-of-scope actual paths",
    adapted: "Scope is checked in scoped() against the resolved pathname; pattern pruning happens separately in patternMayMatchScope().",
  },
  {
    id: "M04",
    file: "index.ts",
    find: "if (!entry.HEAD && pathInfo.getValue) {",
    replace: "if (false) {",
    why: "Auto-HEAD stops mirroring GET, so route middleware (including auth) is skipped on HEAD and the fallback answers instead.",
    killedBy: "HEAD mirrors the GET chain and status",
    adapted: "HEAD mirroring is route-table construction in toBun(), not a method rewrite.",
  },
  {
    id: "M05",
    file: "middleware/core.ts",
    find: [
      "    next = (ctx) => {",
      "      let called = false",
      "      return middleware(ctx!, (c?) => {",
      "        if (called) {",
      '          throw new Error("next() called multiple times in the same middleware")',
      "        }",
      "        called = true",
      "        if (c !== undefined && c !== ctx && c.req === ctx!.req) {",
    ].join("\n"),
    replace: [
      "    next = (ctx) => {",
      "      let called = false",
      "      return middleware(ctx!, (c?) => {",
      "        if (called) {",
      "          void 0",
      "        }",
      "        called = true",
      "        if (c !== undefined && c !== ctx && c.req === ctx!.req) {",
    ].join("\n"),
    why: "Removes the double-next guard, letting middleware run the downstream chain twice.",
    killedBy: "middleware calling next() twice is rejected",
    adapted: "Guard lives in compose(), not a separate runner module.",
  },
  {
    id: "M06",
    file: "middleware/core.ts",
    find: "throw new TypeError(`${who} must return a Response (got ${typeof response})`)",
    replace: 'return new Response("Welcome")',
    why: "A handler/middleware returning a non-Response (e.g. undefined) becomes a 200 Welcome response instead of a 500.",
    killedBy: "handler returning undefined yields 500, not 200",
    adapted: "Check is assertResponse() shared by handler, middleware, and error handler.",
  },
  {
    id: "M07",
    file: "middleware/compress.ts",
    find: "const out = new Response(bytes, res)",
    replace: "const out = new Response(null, res)",
    why: "Below-threshold responses are rebuilt with an empty body, so clients receive no payload.",
    killedBy: "compress response body remains readable",
    adapted: "Real code peeks at the stream and rebuilds; there is no clone().arrayBuffer() to un-clone. Mutant drops the rebuilt body instead.",
  },
  {
    id: "M08",
    file: "middleware/compress.ts",
    find: 'if (essence === "text/event-stream") return res',
    replace: "if (false) return res",
    why: "Removes the SSE passthrough so event streams are buffered/compressed.",
    killedBy: "SSE response is not buffered by compress",
    adapted: "Matches on the parsed content-type essence, not includes().",
  },
  {
    id: "M09",
    file: "middleware/body.ts",
    find: [
      "    total += value.byteLength",
      "    if (total > limit) {",
    ].join("\n"),
    replace: [
      "    total += value.byteLength",
      "    if (false) {",
    ].join("\n"),
    why: "Drops the while-reading limit enforcement, so chunked bodies over the limit are buffered and parsed.",
    killedBy: "chunked body over limit returns 413",
    adapted: "Enforcement is in readLimited() returning null, not a payloadTooLarge() call.",
  },
  {
    id: "M10",
    file: "middleware/cookie.ts",
    find: '(!options.secure || options.path !== "/" || options.domain !== undefined)',
    replace: '(!options.secure || options.path !== "/")',
    why: "Drops the __Host- Domain prohibition, allowing cookie tossing with a Domain attribute.",
    killedBy: "rejects __Host- cookie with Domain attribute",
    adapted: "Real __Host- check also requires path exactly \"/\".",
  },
  {
    id: "M11",
    file: "middleware/cookie.ts",
    find: "if (options.path !== undefined && /[;\\u0000-\\u0020\\u007f]/.test(options.path)) {",
    replace: "if (false) {",
    why: "Removes cookie path sanitization, enabling attribute injection via a crafted path.",
    killedBy: "cookie path with ; or CRLF is rejected",
    adapted: "Path and domain are validated separately (domain via a hostname regex).",
  },
  {
    id: "M12",
    file: "middleware/cors.ts",
    find: "if (credentials && hasWildcard) {",
    replace: "if (false) {",
    why: "Allows credentials with wildcard origin, emitting Access-Control-Allow-Origin: * alongside credentials.",
    killedBy: "credentials true never emits wildcard Access-Control-Allow-Origin",
    adapted: "Real code rejects the combination at construction instead of reflecting the origin.",
  },
  {
    id: "M13",
    file: "middleware/health.ts",
    find: [
      "        } catch {",
      '          // A failing readiness check means "not ready", not a 500 leaking',
      "          // internal error details on an unauthenticated endpoint.",
      '          return Response.json({ status: "unavailable" }, { status: 503, headers })',
    ].join("\n"),
    replace: [
      "        } catch {",
      '          return Response.json({ status: "unavailable", error: "leaked" }, { status: 503, headers })',
    ].join("\n"),
    why: "Health failure response gains an error field, leaking internal detail shape on an unauthenticated endpoint.",
    killedBy: "health failure response body is exactly { status: unavailable }",
    adapted: "Real body is { status } not { ok }; the caught error is unbound, so the mutant adds a static error field.",
  },
  {
    id: "M14",
    file: "middleware/helmet.ts",
    find: [
      "      if (helmetNames.has(name)) {",
      "        presentCount++",
      "        merged?.set(name, value)",
      "      } else {",
      "        merged?.append(name, value)",
      "      }",
    ].join("\n"),
    replace: [
      "      if (helmetNames.has(name)) {",
      "        presentCount++",
      "        merged?.append(name, value)",
      "      } else {",
      "        merged?.append(name, value)",
      "      }",
    ].join("\n"),
    why: "Helmet duplicates security headers the handler set deliberately instead of letting the handler value win.",
    killedBy: "helmet does not overwrite handler-set headers",
    adapted: "There is no shared Headers object to alias (values are precomputed); the equivalent header-integrity guard is the helmetNames.has() branch that overrides the default template.",
  },
  {
    id: "M15",
    file: "middleware/logger.ts",
    find: [
      "      try {",
      "        const result = sink(entry) as Promise<void> | undefined",
      '        if (result && typeof result.then === "function") {',
      '          result.catch((sinkError) => console.error("logger sink failed", sinkError))',
      "        }",
      "      } catch (sinkError) {",
      '        console.error("logger sink failed", sinkError)',
      "      }",
    ].join("\n"),
    replace: [
      "      try {",
      "        const result = sink(entry) as Promise<void> | undefined",
      '        if (result && typeof result.then === "function") {',
      '          result.catch((sinkError) => console.error("logger sink failed", sinkError))',
      "        }",
      "      } catch (sinkError) {",
      "        throw sinkError",
      "      }",
    ].join("\n"),
    why: "A throwing logger sink propagates and turns a successful response into a 500.",
    killedBy: "logger sink throw does not change response status",
    adapted: "Sink errors are caught and logged; mutant rethrows from the catch.",
  },
  {
    id: "M16",
    file: "middleware/rate-limit.ts",
    find: "if (!bucket && buckets.size >= maxEntries) {",
    replace: "if (false) {",
    why: "Disables eviction at the entry cap, allowing unbounded rate-limit key growth.",
    killedBy: "rate-limit store stays bounded under many distinct keys",
    adapted: "Bounding is cap eviction of soonest-expiring buckets plus a periodic expired sweep.",
  },
  {
    id: "M17",
    file: "middleware/rate-limit.ts",
    find: "if (!bucket || bucket.resetAt <= now) {",
    replace: "if (!bucket) {",
    why: "Buckets never reset after the window, so rate-limited clients receive permanent 429s.",
    killedBy: "rate-limit 429 expires after the window",
    adapted: "Reset is bucket replacement in memoryStore.incr(), not a count check.",
  },
  {
    id: "M18",
    file: "middleware/rate-limit.ts",
    find: 'trustForwardedFor ? ipKey(ctx.req) : (ctx.clientIp ?? "unknown")',
    replace: "ipKey(ctx.req)",
    why: "Keys the limiter on raw spoofable X-Forwarded-For by default, so rotating the header bypasses the limit.",
    killedBy: "rate-limit ignores spoofed XFF by default",
    adapted: "Default key is ctx.clientIp; XFF is opt-in via trustForwardedFor.",
  },
  {
    id: "M19",
    file: "middleware/timeout.ts",
    find: 'if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > 2_147_483_647) {',
    replace: "if (false) {",
    why: "Removes timeout argument validation, so Infinity/NaN arm a ~1ms timer and 408 nearly every request instead of failing fast.",
    killedBy: "timeout(Infinity) throws at construction",
    adapted: "Real code rejects non-finite ms at construction rather than disabling the timeout.",
  },
  {
    id: "M20",
    file: "middleware/cookie.ts",
    find: "if (found) return undefined",
    replace: "if (false) return undefined",
    why: "Duplicate session cookies are adopted (first wins) instead of rejected, enabling cookie tossing/fixation.",
    killedBy: "session rejects duplicate sid cookie tossing",
    adapted: "Duplicates adopt neither cookie and start fresh.",
  },
  {
    id: "M21",
    file: "middleware/session.ts",
    find: "if (isTombstoned(st.id)) {",
    replace: "if (false) {",
    why: "A session invalidated by a concurrent regenerate()/destroy() is saved again at the end of an in-flight request, resurrecting the id.",
    killedBy: "destroyed session cannot be resurrected by an in-flight request",
    adapted: "Resurrection guard is the tombstone check before store.set(), not a record.destroyed flag.",
  },
  {
    id: "M22",
    file: "middleware/csrf.ts",
    find: 'if (origin === "null" || /[\\s,]/.test(origin)) return false',
    replace:
      'if (origin === "null") return true; if (/[\\s,]/.test(origin)) return false',
    why: 'Accepts the opaque Origin: null as same-origin, bypassing the CSRF origin check.',
    killedBy: "CSRF rejects literal Origin: null header",
    adapted: "Origin matching is exact serialized-origin equality; \"null\" simply never matches.",
  },
  {
    id: "M23",
    file: "middleware/client-ip.ts",
    find: "const index = entries.length - trustProxy",
    replace: "const index = 0",
    why: "Picks the leftmost X-Forwarded-For entry under numeric trustProxy, which is client-spoofable.",
    killedBy: "client-ip clamps XFF to the configured trusted hop count",
    adapted: "Index is entries.length - trustProxy over the XFF list (socket IP is the anchor, not part of the list).",
  },
  {
    id: "M24",
    file: "middleware/validate.ts",
    find: "if (issues !== undefined) {",
    replace: "if (issues !== undefined && Array.isArray(issues) && issues.length > 1) {",
    why: "Requests with a single Standard Schema validation issue pass validation.",
    killedBy: "validate rejects a single schema issue",
    adapted: "Issues presence (not length) decides failure; success may carry issues: undefined.",
  },
  {
    id: "M25",
    file: "middleware/body.ts",
    find: [
      "    let parsed: unknown",
      "    try {",
      "      parsed = parse(buffer, essence, charset, boundary)",
      "    } catch {",
      "      return invalid()",
      "    }",
    ].join("\n"),
    replace: [
      "    let parsed: unknown",
      "    try {",
      "      parsed = parse(buffer, essence, charset, boundary)",
      "    } catch {",
      "      parsed = {}",
      "    }",
    ].join("\n"),
    why: "Malformed JSON is treated as an empty object instead of returning 400.",
    killedBy: "malformed JSON body returns 400",
    adapted: "Parse failures funnel through invalid(); mutant swallows them into {}.",
  },
  {
    id: "M26",
    file: "middleware/core.ts",
    find: "return () => ({ ...initialState })",
    replace: "return () => initialState as State",
    why: "Shares the initial state object across requests, leaking per-request state between them.",
    killedBy: "per-request state is isolated between requests",
    adapted: "Value initial state is shallow-cloned per request in the constructor.",
  },
  {
    id: "M27",
    file: "index.ts",
    find: "const fetchChain = fetchMiddlewareChain(this.middlewares, rootPathnameOf)",
    replace: "const fetchChain = []",
    why: "The notFound fallback skips global and scoped middleware, enabling auth bypass on unmatched paths.",
    killedBy: "notFound fallback runs global and scoped middleware",
    adapted: "Fallback is the fetch handler composed over all middleware entries.",
  },
  {
    id: "M28",
    file: "index.ts",
    find: '() => new Response("Not Found", { status: 404 }),',
    replace: '() => new Response("Not Found", { status: 200 }),',
    why: "Auto-OPTIONS terminal returns 200 instead of 404 after running the chain.",
    killedBy: "auto OPTIONS terminal response is 404",
    adapted: "Terminal is a 404 with a body, composed under the path's middleware chain.",
  },
  {
    id: "M29",
    file: "middleware/core.ts",
    find: "for (const _ in params) return { ...params }",
    replace: "for (const _ in params) return null",
    why: "Route params never reach the handler context.",
    killedBy: "route params are exposed on ctx.params",
    adapted: "Bun's router owns matching and percent-decoding; the core only clones non-empty req.params into ctx, so the mutant drops that propagation.",
  },
  {
    id: "M30",
    file: "middleware/session.ts",
    find: "secure: options.cookie?.secure ?? true,",
    replace: "secure: options.cookie?.secure ?? false,",
    why: "Drops the Secure attribute from session cookies by default, allowing cleartext transport.",
    killedBy: "session cookie sets Secure by default",
    adapted: "Secure defaults true and is overridable via cookie.secure.",
  },

  // --- batch 2 (named ids) ---
  {
    id: "cors-credentials-wildcard",
    file: "middleware/cors.ts",
    find: 'if (credentials && value === "*") return null',
    replace: "if (false) return null",
    why: "A custom origin function returning \"*\" is emitted with credentials, enabling credentialed cross-origin reads.",
    killedBy: "CORS: credentials with function origin returning * emits no ACAO",
    adapted: "Wildcard+credentials is rejected at construction for static origins; the function-origin path needs this runtime guard.",
  },
  {
    id: "cors-origin-allowlist-bypass",
    file: "middleware/cors.ts",
    find: "if (exactOrigins!.has(reqOrigin)) return reqOrigin",
    replace: "if (exactOrigins !== null) return reqOrigin",
    why: "Reflects any request Origin when a string allowlist is configured.",
    killedBy: "CORS: disallowed Origin is not reflected",
    adapted: "Allowlist rules are string/RegExp entries matched in resolveOrigin().",
  },
  {
    id: "cors-credentials-always",
    file: "middleware/cors.ts",
    find: "if (credentials && value) {",
    replace: "if (value) {",
    why: "Always advertises credentialed CORS even when credentials are disabled.",
    killedBy: "CORS: default config omits Access-Control-Allow-Credentials",
    adapted: "Header is set in applyCommon() only when credentials and an allowed origin coincide.",
  },
  {
    id: "csrf-origin-null",
    file: "middleware/csrf.ts",
    find: 'if (ownOrigin === "null") return false',
    replace: "if (false) return false",
    why: 'A non-http(s) request target (opaque own origin "null") can be matched by an attacker-supplied Origin: null.',
    killedBy: "CSRF: Origin: null never matches an opaque own origin",
    adapted: "Companion to M22: this guard covers the own-origin side of the comparison.",
  },
  {
    id: "csrf-referer-host-suffix",
    file: "middleware/csrf.ts",
    find: "if (origin !== null) return origin === ownOrigin || allowed.has(origin)",
    replace:
      'if (origin !== null) return origin.replace(/^https?:\\/\\//, "").endsWith(ownOrigin.replace(/^https?:\\/\\//, "")) || allowed.has(origin)',
    why: "Host-suffix matching lets https://evil-example.com pass for example.com (Origin and Referer both use this matcher).",
    killedBy: "CSRF: suffix-host Origin/Referer is rejected",
    adapted: "Real matcher is exact serialized-origin equality shared by Origin and Referer.",
  },
  {
    id: "csrf-missing-origin",
    file: "middleware/csrf.ts",
    find: "return allowMissingOrigin",
    replace: "return true",
    why: "Unsafe requests with no Origin, Sec-Fetch-Site, or Referer bypass CSRF by default.",
    killedBy: "CSRF: POST without any origin signal is rejected",
    adapted: "Missing-signal handling is the allowMissingOrigin option, default false.",
  },
  {
    id: "session-cookie-tossing-first",
    file: "middleware/cookie.ts",
    find: "if (name && !Object.hasOwn(out, name)) {",
    replace: "if (name) {",
    why: "Duplicate cookies resolve last-wins instead of first-wins, so a tossed Domain=parent cookie can override the host-only one in ctx.state.cookies.",
    killedBy: "cookie parsing keeps the first occurrence",
    adapted: "Session duplicates are rejected outright (M20); first-wins is the cookie() parser rule (RFC 6265 section 5.4).",
  },
  {
    id: "session-destroy-cookie-resurrection",
    file: "middleware/session.ts",
    find: [
      "      destroy() {",
      "        tombstone(st.id)",
      "        try {",
      "          const result = store.destroy(st.id)",
    ].join("\n"),
    replace: [
      "      destroy() {",
      "        tombstone(st.id)",
      "        try {",
      "          const result = undefined",
    ].join("\n"),
    why: "destroy() leaves the record in the store; only the in-process tombstone masks replay, so a shared/external store keeps the session alive for other instances.",
    killedBy: "session destroy calls store.destroy (custom store assertion)",
    adapted: "Store interface is get/set/destroy; tombstones are single-process only, which may mask this mutant in-process.",
  },
  {
    id: "session-unknown-sid-accepted",
    file: "middleware/session.ts",
    find: "if (record && record.expiresAt > st.now && isPlainRecord(record.data)) {",
    replace: "if (true) {",
    why: "A verified-but-unknown/expired sid is adopted without a live store record (session fixation / crash on missing record).",
    killedBy: "session: unknown sid starts a fresh session",
    adapted: "Adoption requires a live, well-formed record; unknown ids silently start fresh.",
  },
  {
    id: "session-cookie-insecure",
    file: "middleware/session.ts",
    find: "httpOnly: options.cookie?.httpOnly ?? true,",
    replace: "httpOnly: options.cookie?.httpOnly ?? false,",
    why: "Drops HttpOnly from session cookies by default, exposing the sid to script.",
    killedBy: "session cookie sets HttpOnly by default",
    adapted: "Secure default is already covered by M30; this probes the HttpOnly default on the adjacent line.",
  },
  {
    id: "cookie-host-prefix-check-removed",
    file: "middleware/cookie.ts",
    find: 'name.startsWith("__Host-") &&',
    replace: "false &&",
    why: "Disables all __Host- cookie prefix constraints (Secure, Path=/, no Domain).",
    killedBy: "cookie: __Host- without Secure or with Domain throws",
    adapted: "Prefix checks are inline in setCookie(), not a separate validator.",
  },
  {
    id: "cookie-host-domain-allowed",
    file: "middleware/cookie.ts",
    find: 'if (name.startsWith("__Secure-") && !options.secure) {',
    replace: "if (false) {",
    why: "Allows __Secure- cookies without the Secure attribute.",
    killedBy: "cookie: __Secure- without Secure throws",
    adapted: "__Host- Domain is covered by M10; this probes the sibling __Secure- prefix guard.",
  },
  {
    id: "cookie-semicolon-sanitize-removed",
    file: "middleware/cookie.ts",
    find: "if (options.domain !== undefined && !DOMAIN.test(options.domain)) {",
    replace: "if (false) {",
    why: "Stops validating the cookie Domain attribute, allowing ';' header injection via domain.",
    killedBy: "cookie: domain containing semicolon or CRLF is rejected",
    adapted: "Domain is validated by a hostname regex; path by a character blacklist (M11).",
  },
  {
    id: "cookie-samesite-none-insecure",
    file: "middleware/cookie.ts",
    find: 'if (options.sameSite === "none" && !options.secure) {',
    replace: "if (false) {",
    why: "Allows SameSite=None cookies without Secure, which browsers reject and which weakens CSRF posture if honored.",
    killedBy: "cookie: SameSite=None without Secure throws",
    adapted: "Guard throws TypeError at setCookie() time.",
  },
  {
    id: "body-chunked-limit-removed",
    file: "middleware/body.ts",
    find: [
      "    if (overLimit) {",
      "      if (!req.body) {",
      "        setEmpty(ctx)",
      "        return next(ctx)",
      "      }",
      "      return tooLarge()",
      "    }",
    ].join("\n"),
    replace: [
      "    if (overLimit) {",
      "      if (!req.body) {",
      "        setEmpty(ctx)",
      "        return next(ctx)",
      "      }",
      "      return next(ctx)",
      "    }",
    ].join("\n"),
    why: "Removes the Content-Length pre-check, so an over-limit declared length reaches the handler instead of returning 413.",
    killedBy: "body: declared Content-Length over limit returns 413",
    adapted: "Chunked enforcement is M09; this probes the declared-length pre-check.",
  },
  {
    id: "body-limit-infinity",
    file: "middleware/body.ts",
    find: "const DEFAULT_LIMIT = 1024 * 1024",
    replace: "const DEFAULT_LIMIT = Infinity",
    why: "Default body limit becomes unlimited when no limit option is given.",
    killedBy: "body: default limit rejects oversized payloads",
    adapted: "Default is a module constant; Infinity is an explicit opt-out only via options.",
  },
  {
    id: "body-json-content-type-bypass",
    file: "middleware/body.ts",
    find: "if (essenceIsJson(essence)) return JSON.parse(text)",
    replace: "if (true) return JSON.parse(text)",
    why: "Every body is parsed as JSON regardless of Content-Type, breaking text/form bodies and bypassing content-type validation.",
    killedBy: "body: text/plain body is not treated as JSON",
    adapted: "Parsing dispatches on the content-type essence.",
  },
  {
    id: "rate-limit-no-cleanup",
    file: "middleware/rate-limit.ts",
    find: "if (bucket.resetAt <= now) buckets.delete(key)",
    replace: "if (false) buckets.delete(key)",
    why: "Expired buckets are never swept, so keys that never return accumulate until cap eviction.",
    killedBy: "rate-limit: expired buckets are swept",
    adapted: "Sweep runs every 1024 incr() calls; cap eviction (M16) still bounds growth, which may mask this mutant.",
  },
  {
    id: "rate-limit-permanent-429",
    file: "middleware/rate-limit.ts",
    find: "if (count > limit) {",
    replace: "if (count >= limit) {",
    why: "Off-by-one: the limit-th request is rejected, so clients get one fewer request than configured.",
    killedBy: "rate-limit: exactly `limit` requests pass, limit+1 is 429",
    adapted: "Window reset is covered by M17; this probes the comparison boundary on the enforcement line.",
  },
  {
    id: "rate-limit-trust-xff",
    file: "middleware/rate-limit.ts",
    find: 'const first = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()',
    replace: 'const first = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()',
    why: "Legacy trustForwardedFor keying uses the last XFF entry instead of the first, changing bucket identity behind proxies.",
    killedBy: "rate-limit: trustForwardedFor keys on the first XFF entry",
    adapted: "Default XFF distrust is M18; this probes the opt-in legacy path.",
  },
  {
    id: "rate-limit-count-noop",
    file: "middleware/rate-limit.ts",
    find: "bucket.count++",
    replace: "bucket.count += 0",
    why: "Never increments the request count, disabling enforcement entirely.",
    killedBy: "rate-limit: limit+1 request returns 429",
    adapted: "Counting is inside memoryStore.incr().",
  },
  {
    id: "helmet-shared-response",
    file: "middleware/helmet.ts",
    find: [
      '      if (xPoweredBy && name === "x-powered-by") {',
      "        hasPoweredBy = true",
      "        return",
      "      }",
    ].join("\n"),
    replace: [
      '      if (false && name === "x-powered-by") {',
      "        hasPoweredBy = true",
      "        return",
      "      }",
    ].join("\n"),
    why: "X-Powered-By is left on responses, advertising the stack.",
    killedBy: "helmet: X-Powered-By is removed by default",
    adapted: "No shared Headers object exists (see M14); the merged-header scan drops x-powered-by unless explicitly disabled.",
  },
  {
    id: "helmet-csp-removed",
    file: "middleware/helmet.ts",
    find: 'toSet.push(["content-security-policy", serializeDirectives(directives)])',
    replace: "void directives",
    why: "Emits no Content-Security-Policy header by default.",
    killedBy: "helmet: default response carries a CSP",
    adapted: "CSP is precomputed into a toSet list at construction.",
  },
  {
    id: "helmet-hsts-zero",
    file: "middleware/helmet.ts",
    find: "const maxAge = hsts.maxAge ?? 15552000",
    replace: "const maxAge = hsts.maxAge ?? 0",
    why: "Default HSTS max-age becomes 0, disabling transport security pinning.",
    killedBy: "helmet: default HSTS max-age is 15552000",
    adapted: "Default max-age is 15552000 (180 days), not one year.",
  },
  {
    id: "timeout-infinity-408",
    file: "middleware/timeout.ts",
    find: 'onTimeout: () => Response = () => errorResponse(408, "Request Timeout"),',
    replace: 'onTimeout: () => Response = () => new Response("Request Timeout", { status: 200 }),',
    why: "Timed-out requests return 200 instead of 408, hiding overload from clients and monitors.",
    killedBy: "timeout: slow handler yields 408",
    adapted: "Infinity validation is M19; this probes the default timeout response status (now an errorResponse envelope).",
  },
  {
    id: "timeout-no-abort",
    file: "middleware/timeout.ts",
    find: ["      resolve(response)", "      controller.abort(timeoutReason())"].join("\n"),
    replace: "      resolve(response)",
    why: "The 408 is returned without aborting the handler's signal, so timed-out work keeps running.",
    killedBy: "timeout: handler signal is aborted on timeout",
    adapted: "Abort happens after resolving the race so a synchronous abort-listener rejection cannot turn the 408 into a 500.",
  },
  {
    id: "compress-sse-buffered",
    file: "middleware/compress.ts",
    find: 'if (hasNoTransform(res.headers.get("cache-control"))) return res',
    replace: "if (false) return res",
    why: "Responses marked Cache-Control: no-transform are compressed anyway, violating the origin's directive.",
    killedBy: "compress: no-transform responses pass through",
    adapted: "SSE passthrough is M08; this probes the adjacent no-transform guard.",
  },
  {
    id: "compress-consumes-body",
    file: "middleware/compress.ts",
    find:
      "  if (done) {\n" +
      "    const bytes = concat(buffered, total)\n" +
      "    if (bytes.byteLength <= GZIP_SYNC_MAX) {",
    replace:
      "  if (done) {\n" +
      "    const bytes = new Uint8Array(0)\n" +
      "    if (bytes.byteLength <= GZIP_SYNC_MAX) {",
    why: "The peeked prefix of a large response is dropped before gzip streaming, truncating the decompressed body.",
    killedBy: "compress: decompressed body equals the original",
    adapted: "Real code streams buffered prefix + remainder through CompressionStream; mutant discards the prefix.",
  },
  {
    id: "client-ip-trust-xff-default",
    file: "middleware/client-ip.ts",
    find: "if (trustProxy === false || trustProxy === 0) return socket",
    replace:
      'if (trustProxy === false || trustProxy === 0) return headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? socket',
    why: "Trusts X-Forwarded-For when proxy trust is disabled, enabling IP spoofing.",
    killedBy: "client-ip: untrusted XFF is ignored, socket IP wins",
    adapted: "Default trustProxy is false; resolution fails closed to the socket IP.",
  },
  {
    id: "client-ip-first-xff",
    file: "middleware/client-ip.ts",
    find: [
      "  for (let i = index; i < entries.length; i++) {",
      "    const entry = entries[i]!.trim().toLowerCase()",
      "    if (!isValidIp(entry)) return socket",
      "    if (i === index) client = entry",
      "  }",
    ].join("\n"),
    replace: [
      "  for (let i = index; i < entries.length; i++) {",
      "    const entry = entries[i]!.trim().toLowerCase()",
      "    if (false) return socket",
      "    if (i === index) client = entry",
      "  }",
    ].join("\n"),
    why: "Malformed entries in the trusted XFF suffix are accepted instead of failing closed to the socket IP.",
    killedBy: "client-ip: malformed trusted suffix poisons the header",
    adapted: "Leftmost-entry selection is M23; this probes trusted-suffix validation on the next line.",
  },
  {
    id: "index-fastpath-encoded-dot",
    file: "index.ts",
    find: "if (c1 === 50 && c2 === 101) return undefined",
    replace: "if (false) return undefined",
    why: "fastPathname stops falling back to new URL() for %2e/%2E dot segments, so scope matching sees the raw path.",
    killedBy: "fast-check: scope middleware decision matches new URL pathname",
    adapted: "Single-pass fastPathname checks %2e case-insensitively with char codes.",
  },
  {
    id: "index-fastpath-backslash",
    file: "index.ts",
    find: "if (code === 92) return undefined",
    replace: "if (false) return undefined",
    why: "fastPathname ignores backslashes, which the WHATWG URL parser treats as path separators for http(s) URLs.",
    killedBy: "fast-check: scope middleware decision matches new URL pathname",
    adapted: "Backslash check is in the fast path scanner.",
  },
  {
    id: "index-fastpath-dot-segment",
    file: "index.ts",
    find: "if (code === 47 && i + 1 < length && url.charCodeAt(i + 1) === 46) {",
    replace: "if (false) {",
    why: "fastPathname skips dot-segment fallback, leaving /a/../api/ok unnormalized for scope checks.",
    killedBy: "fast-check: scope middleware decision matches new URL pathname",
    adapted: "Dot-segment detection happens in the single-pass scanner.",
  },
  {
    id: "index-scope-literal-guard",
    file: "middleware/core.ts",
    find: "if (!LITERAL_SEGMENT.test(scopeSegment)) return false",
    replace: "if (false) return false",
    why: "Non-literal scope segments (e.g. /:id) are treated as statically guaranteed, eliding the runtime pathname check.",
    killedBy: "fast-check: scoped middleware runs iff new URL pathname is in scope",
    adapted: "Compile-time scope elision requires URL-invariant literal scope segments.",
  },
  {
    id: "index-scope-pattern-wildcard",
    file: "middleware/scope-match.ts",
    find: 'if (segment === "*") return true',
    replace: 'if (segment === "*") return false',
    why: "Scope pruning drops middleware for wildcard routes that can match paths under the scope.",
    killedBy: "fast-check: scoped middleware runs iff new URL pathname is in scope",
    adapted: "patternMayMatchScope treats a wildcard segment as a possible match.",
  },
  {
    id: "index-match-tie-break",
    file: "index.ts",
    find: "return kinds !== 0 ? kinds : b.order - a.order",
    replace: "return kinds !== 0 ? kinds : a.order - b.order",
    why: "Identical-shape routes resolve to the earlier registration instead of the later one, diverging from Bun.",
    killedBy: "fast-check: app.request matches real Bun.serve",
    adapted: "matchRoute uses <= so later registration wins on equal shapes.",
  },
  {
    id: "index-match-empty-param",
    file: "index.ts",
    find: [
      "    if (kind === 1) {",
      "      // A param matches exactly one non-empty segment.",
      "      if (end === start) return false",
    ].join("\n"),
    replace: [
      "    if (kind === 1) {",
      "      // A param matches exactly one non-empty segment.",
      "      if (false) return false",
    ].join("\n"),
    why: "A :param matches an empty path segment instead of falling through to the wildcard/fallback.",
    killedBy: "fast-check: app.request matches real Bun.serve",
    adapted: "matchPattern rejects empty segments for :param.",
  },
  {
    id: "body-urlencoded-proto",
    file: "middleware/body.ts",
    find: 'if (key === "__proto__") {',
    replace: "if (false) {",
    why: "A __proto__ form key is assigned normally and becomes a prototype mutation instead of an own property.",
    killedBy: "fast-check: urlencoded body matches aggregation reference and never pollutes",
    adapted: "Only __proto__ uses defineProperty; other keys use direct assignment.",
  },
  {
    id: "body-urlencoded-hasown",
    file: "middleware/body.ts",
    find: "if (!Object.hasOwn(out, key)) {",
    replace: "if (out[key] === undefined) {",
    why: "Prototype keys like toString are treated as existing values and wrapped into arrays instead of parsed as strings.",
    killedBy: "fast-check: urlencoded body matches aggregation reference and never pollutes",
    adapted: "Object.hasOwn distinguishes own keys from inherited Object.prototype members.",
  },
  {
    id: "cookie-towellformed",
    file: "middleware/cookie.ts",
    find: "encodeURIComponent(value.toWellFormed())",
    replace: "encodeURIComponent(value)",
    why: "Lone surrogates in cookie values throw URIError instead of being replaced with U+FFFD.",
    killedBy: "fast-check: setCookie/parse roundtrip, single line, first-wins",
    adapted: "setCookie normalizes with toWellFormed() before encodeURIComponent.",
  },
  {
    id: "session-deep-equal-cycle",
    file: "middleware/session.ts",
    find: "if (sa[i] === a && sb[i] === b) return true",
    replace: "if (false) return true",
    why: "Cyclic session data overflows the stack during dirty detection instead of comparing equal.",
    killedBy: "session oracle cycle test",
    adapted: "deepEqual tracks ancestor pairs in stack arrays.",
  },
  {
    id: "session-dirty-false",
    file: "middleware/session.ts",
    find: "!deepEqual(st.data, st.snapshot)",
    replace: "false",
    why: "Session data mutations are never persisted because dirty detection is disabled.",
    killedBy: "fast-check: session dirty detection",
    adapted: "dirty is computed by deepEqual against the request snapshot.",
  },
  {
    id: "rate-limit-evict-none",
    file: "middleware/rate-limit.ts",
    find: ".slice(0, evictCount)",
    replace: ".slice(0, 0)",
    why: "At maxEntries the store evicts zero buckets, so new keys are rejected/never added or old buckets never expire out.",
    killedBy: "fast-check: rate-limit memoryStore model",
    adapted: "Batch eviction sorts by resetAt and slices evictCount entries.",
  },
  {
    id: "compress-maxsize-known",
    file: "middleware/compress.ts",
    find: "if (knownLength !== undefined && knownLength > maxSize) return res",
    replace: "if (false) return res",
    why: "Known-length responses over maxSize are compressed instead of passed through for the CDN.",
    killedBy: "fast-check: compress arbitrary bodies/chunks around threshold and maxSize",
    adapted: "Known content-length > maxSize returns the response untouched.",
  },
  {
    id: "cors-invalid-origin",
    file: "middleware/cors.ts",
    find: "if (reqOrigin !== undefined && /[\\s,]/.test(reqOrigin)) return null",
    replace: "if (false) return null",
    why: "Joined/whitespace Origin headers are not denied, allowing malformed origin matching.",
    killedBy: "CORS: wildcard origin denies request Origin containing comma",
    adapted: "resolveOrigin rejects origins containing whitespace or commas.",
  },
  {
    id: "csrf-referer-whitespace",
    file: "middleware/csrf.ts",
    find: "if (/\\s/.test(referer)) return false",
    replace: "if (false) return false",
    why: "Joined duplicate Referer headers are parsed by URL() and the first origin is accepted.",
    killedBy: "CSRF: joined duplicate Referer headers fail closed",
    adapted: "Whitespace in a Referer header means duplicate values were joined.",
  },
  {
    id: "client-ip-ipv4-mapped",
    file: "middleware/client-ip.ts",
    find: "if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {",
    replace: "if (false) {",
    why: "IPv4-mapped IPv6 addresses no longer collapse to their IPv4 form, splitting rate-limit buckets.",
    killedBy: "client-ip: ::ffff:1.2.3.4 canonicalizes to 1.2.3.4",
    adapted: "canonicalIpUncached detects ::ffff:0:0/96 mapped addresses.",
  },

  // --- batch 3 (extended regression anchors) ---
  {
    id: "request-leading-slashes",
    file: "index.ts",
    find: [
      '      while (pathname.startsWith("//")) {',
      "        pathname = pathname.slice(1)",
      "      }",
      "      const method = req.method",
    ].join("\n"),
    replace: [
      "      while (false) {",
      "        pathname = pathname.slice(1)",
      "      }",
      "      const method = req.method",
    ].join("\n"),
    why: "app.request() stops collapsing repeated leading slashes, so //users/me no longer matches /users/me like Bun.serve().",
    killedBy: "app.request input and matcher parity with Bun.serve",
    adapted: "Normalization loop lives in App.request() before the compiled matcher; scoped middleware has its own loop.",
  },
  {
    id: "request-protocol-relative-path",
    file: "index.ts",
    find: [
      '        } else if (input.startsWith("//")) {',
      "          url = `http://localhost${input}`",
      "        } else {",
    ].join("\n"),
    replace: [
      '        } else if (input.startsWith("//")) {',
      '          url = new URL(input, "http://localhost").href',
      "        } else {",
    ].join("\n"),
    why: "A leading // string input is parsed as a protocol-relative URL (host = first segment) instead of a request path.",
    killedBy: "app.request input and matcher parity with Bun.serve",
    adapted: "Bun.serve() treats //users as pathname /users; the fast string branch builds http://localhost//users.",
  },
  {
    id: "request-proto-param-own",
    file: "index.ts",
    find: [
      '        if (name === "__proto__") {',
      "          // Define an own data property instead of invoking the prototype",
      "          // setter, so dangerous names cannot pollute Object.prototype.",
      "          Object.defineProperty(params, name, {",
    ].join("\n"),
    replace: [
      "        if (false) {",
      "          // Define an own data property instead of invoking the prototype",
      "          // setter, so dangerous names cannot pollute Object.prototype.",
      "          Object.defineProperty(params, name, {",
    ].join("\n"),
    why: "A :__proto__ route param is assigned through the prototype setter and disappears from ctx.params.",
    killedBy: "__proto__ params remain own properties on both inputs and the wire",
    adapted: "Compiled matcher buildParams() uses defineProperty for the dangerous param name.",
  },
  {
    id: "request-param-percent-decode",
    file: "index.ts",
    find: "        const value = decodeParam(pathname.slice(start, end))",
    replace: "        const value = pathname.slice(start, end)",
    why: "app.request() params are no longer percent-decoded, diverging from Bun.serve() on encoded segments.",
    killedBy: "app.request input and matcher parity with Bun.serve",
    adapted: "decodeParam() performs lossy Bun-style decoding of %XX escapes in a matched param.",
  },
  {
    id: "request-wildcard-requires-segment",
    file: "index.ts",
    find: [
      "    if (kind === 2) {",
      "      // Trailing wildcard: consumes the remaining segments, but at least",
      '      // one must be present — "/files/*" matches "/files/" (one empty',
      '      // segment) and "/files/a/b", never "/files".',
      "      return exists",
      "    }",
    ].join("\n"),
    replace: [
      "    if (kind === 2) {",
      "      // Trailing wildcard: consumes the remaining segments, but at least",
      '      // one must be present — "/files/*" matches "/files/" (one empty',
      '      // segment) and "/files/a/b", never "/files".',
      "      return true",
      "    }",
    ].join("\n"),
    why: "A trailing wildcard matches its prefix without the required trailing segment, so /files hits /files/*.",
    killedBy: "app.request input and matcher parity with Bun.serve",
    adapted: "matchSegments() returns the exists flag for the trailing wildcard.",
  },
  {
    id: "body-cache-decompressed-limit",
    file: "middleware/body.ts",
    find: "    if (cache.d > limit) return tooLarge()",
    replace: "    if (false) return tooLarge()",
    why: "Reused compressed bodies skip the decompressed-size limit check, letting a cached zip-bomb pass a smaller later limit.",
    killedBy: "body sync fast path vs streaming parity",
    adapted: "BodyCache.d tracks decoded/decompressed size for reuseCachedBody().",
  },
  {
    id: "body-cache-exact-wire-bytes",
    file: "middleware/body.ts",
    find: "  ;(req as CachedRequest)[BODY_CACHE] = { r: rawBytes, p: parsed, d: decodedSize }",
    replace: "  ;(req as CachedRequest)[BODY_CACHE] = { r: new Uint8Array(0), p: parsed, d: decodedSize }",
    why: "The request body cache loses exact wire bytes (BOM/raw/verify reuse), so later body({ raw: true }) sees empty bytes.",
    killedBy: "body cache retains exact raw bytes",
    adapted: "BodyCache always stores the exact received Uint8Array for raw/verify reuse.",
  },
  {
    id: "body-fatal-utf8-json",
    file: "middleware/body.ts",
    find: "  if (essenceIsJson(essence)) return JSON.parse(utf8Fatal.decode(buffer))",
    replace: "  if (essenceIsJson(essence)) return JSON.parse(new TextDecoder().decode(buffer))",
    why: "Lossy UTF-8 decoding accepts malformed JSON bytes instead of returning 400.",
    killedBy: "body rejects invalid UTF-8 on known-length and chunked paths",
    adapted: "JSON bodies use fatal UTF-8 decoding before JSON.parse.",
  },
  {
    id: "body-rejected-peek",
    file: "middleware/body.ts",
    find: [
      '  if (status === "rejected") {',
      "    promise.catch(() => {})",
      "    return REJECTED",
      "  }",
    ].join("\n"),
    replace: [
      "  if (false) {",
      "    promise.catch(() => {})",
      "    return REJECTED",
      "  }",
    ].join("\n"),
    why: "A rejected native body-read promise is peeked directly and throws instead of mapping to a controlled 400.",
    killedBy: "body sync fast path vs streaming parity",
    adapted: "peekResult() checks Bun.peek.status() and returns REJECTED for rejected promises.",
  },
  {
    id: "accepts-q-zero-accepted",
    file: "middleware/accepts.ts",
    find: "    if (matchSpecificity === 0 || matchQ <= 0) continue",
    replace: "    if (matchSpecificity === 0 || matchQ < 0) continue",
    why: "A media range with q=0 is treated as acceptable, so explicitly excluded types are returned.",
    killedBy: "accepts edge cases",
    adapted: "The candidate loop skips matches whose best quality is zero.",
  },
  {
    id: "accepts-specificity-precedence",
    file: "middleware/accepts.ts",
    find: [
      "      if (",
      "        entrySpecificity > matchSpecificity ||",
      "        (entrySpecificity === matchSpecificity && entry.q > matchQ)",
      "      ) {",
    ].join("\n"),
    replace: ["      if (entry.q > matchQ) {"].join("\n"),
    why: "A less specific wildcard with higher q overrides an exact q=0 range for the same candidate.",
    killedBy: "accepts edge cases",
    adapted: "Matching chooses the most specific range first, then higher q within that specificity.",
  },
  {
    id: "accepts-invalid-quality-accepted",
    file: "middleware/accepts.ts",
    find: "        if (parsed === null) valid = false",
    replace: "        if (parsed === null) valid = true",
    why: "A range with an invalid q value (e.g. q=2) is kept at default q=1 instead of being ignored.",
    killedBy: "parseAccept edge cases",
    adapted: "parseAccept() marks the whole range invalid when a q parameter fails validation.",
  },
  {
    id: "accepts-tie-order",
    file: "middleware/accepts.ts",
    find: [
      "    if (",
      "      bestIndex === -1 ||",
      "      matchQ > bestQ ||",
      "      (matchQ === bestQ && matchSpecificity > bestSpecificity)",
      "    ) {",
    ].join("\n"),
    replace: [
      "    if (",
      "      bestIndex === -1 ||",
      "      matchQ >= bestQ ||",
      "      (matchQ === bestQ && matchSpecificity > bestSpecificity)",
      "    ) {",
    ].join("\n"),
    why: "Equal-quality supported types resolve to the later server type instead of preserving server order.",
    killedBy: "accepts edge cases",
    adapted: "The best-candidate loop only replaces on strictly higher quality or specificity.",
  },
  {
    id: "accepts-wildcard-type-rejected",
    file: "middleware/accepts.ts",
    find: '  if (type === "*" && subtype !== "*") return null',
    replace: "  if (false) return null",
    why: "Malformed wildcard media ranges like */json are parsed as valid entries instead of being ignored.",
    killedBy: "parseAccept edge cases",
    adapted: "parseMediaType() rejects * with a non-* subtype.",
  },
  {
    id: "combine-double-next-guard",
    file: "middleware/combine.ts",
    find: [
      "      if (called) {",
      '        throw new Error("next() called multiple times in the same middleware")',
      "      }",
    ].join("\n"),
    replace: ["      if (called) {", "        void 0", "      }"].join("\n"),
    why: "combine() drops its per-middleware single-next guard and runs the downstream chain twice.",
    killedBy: "combine extended semantics",
    adapted: "Guard lives in combine()'s own dispatch loop, separate from compose().",
  },
  {
    id: "combine-replacement-restore",
    file: "middleware/combine.ts",
    find: [
      "      if (replacement !== undefined && replacement !== ctx && replacement.req === ctx.req) {",
      "        restoreReplacedContext(ctx, replacement)",
      "      }",
    ].join("\n"),
    replace: [
      "      if (false) {",
      "        restoreReplacedContext(ctx, replacement)",
      "      }",
    ].join("\n"),
    why: "Replacement contexts from next(replacement) lose lazy fields (signal, clientIp, params, state) when omitted.",
    killedBy: "combine extended semantics",
    adapted: "combine() mirrors the root context restorer for replacements sharing the same Request.",
  },
  {
    id: "combine-finalizer-replacement",
    file: "middleware/combine.ts",
    find: [
      "      for (const hook of hooks) {",
      "        const result = hook(ctx, current)",
      "        if (result instanceof Response) current = result",
      "      }",
    ].join("\n"),
    replace: [
      "      for (const hook of hooks) {",
      "        const result = hook(ctx, current)",
      "        void result",
      "      }",
    ].join("\n"),
    why: "A combined middleware finalizer's replacement Response is discarded, so fallback/error responses miss security headers.",
    killedBy: "combine extended semantics",
    adapted: "combine() merges finalize hooks and threads each returned Response into the next hook.",
  },
  {
    id: "jsx-suspense-swap-remove",
    file: "jsx/index.ts",
    find: "    `if(t&&p){p.replaceWith(t.content);t.remove()}})()</script>`",
    replace: "    `if(t&&p){p.replaceWith(t.content)}})()</script>`",
    why: "The Suspense swap script leaves the hidden resolved template in the document instead of removing it.",
    killedBy: "Suspense extended streaming",
    adapted: "boundarySwapScript() emits an inline script that swaps the placeholder and removes the template.",
  },
  {
    id: "jsx-suspense-boundary-id",
    file: "jsx/index.ts",
    find: "          return ++boundaryCounter",
    replace: "          return boundaryCounter++",
    why: "Boundary ids start at 0 and repeat the previous id, so placeholders and templates collide.",
    killedBy: "Suspense extended streaming",
    adapted: "nextBoundaryId() pre-increments so the first boundary id is 1.",
  },
  {
    id: "validate-response-status-key-case",
    file: "middleware/validate-response.ts",
    find: "  const key = rawKey.toLowerCase()",
    replace: "  const key = rawKey",
    why: "Uppercase status class keys like 2XX/DEFAULT are rejected instead of normalized case-insensitively.",
    killedBy: "validateResponse metadata and status canonicalization",
    adapted: "normalizeResponseStatusKey() lowercases exact/class/default keys before validation.",
  },
  {
    id: "validate-response-json-schema-case",
    file: "middleware/validate-response.ts",
    find: "      entries.every(([key]) => JSON_SCHEMA_STATUS_KEY_RE.test(key)) &&",
    replace: "      entries.every(([key]) => /^(?:[0-9]{3}|[0-9]xx|default)$/.test(key)) &&",
    why: "A jsonSchema map with uppercase status keys is misclassified as a single JSON Schema applied to every status.",
    killedBy: "validateResponse metadata and status canonicalization",
    adapted: "normalizeJsonSchemas() detects status maps case-insensitively before normalizing keys.",
  },
  {
    id: "validate-response-json-schema-boolean",
    file: "middleware/validate-response.ts",
    find: '  if (typeof option === "boolean") return mapAllResponseStatuses(responses, option)',
    replace: '  if (typeof option === "boolean") return mapAllResponseStatuses(responses, true)',
    why: "jsonSchema: false metadata is recorded as true for every response status.",
    killedBy: "validateResponse metadata and status canonicalization",
    adapted: "Boolean jsonSchema options map the boolean value across every runtime response key.",
  },
  {
    id: "plugin-missing-dependency",
    file: "middleware/plugin.ts",
    find: [
      "        if (!registered.has(dependency)) {",
      "          throw new TypeError(",
      '            `plugin "${id}" depends on plugin "${dependency}" which is not registered`,',
      "          )",
      "        }",
    ].join("\n"),
    replace: [
      "        if (false) {",
      "          throw new TypeError(",
      '            `plugin "${id}" depends on plugin "${dependency}" which is not registered`,',
      "          )",
      "        }",
    ].join("\n"),
    why: "Plugins with unregistered dependsOn entries run anyway, violating dependency ordering on the root entry.",
    killedBy: "plugin dependencies (root)",
    adapted: "PluginRegistry validates each dependency against registered ids before invoking the plugin body.",
  },
  {
    id: "plugin-self-dependency",
    file: "middleware/plugin.ts",
    find: [
      "        if (dependency === id) {",
      "          throw new TypeError(`plugin ${id} cannot depend on itself`)",
      "        }",
    ].join("\n"),
    replace: [
      "        if (false) {",
      "          throw new TypeError(`plugin ${id} cannot depend on itself`)",
      "        }",
    ].join("\n"),
    why: "A plugin may list itself in dependsOn and fails later with the wrong missing-dependency path instead of a self-dependency error.",
    killedBy: "plugin dependencies (root)",
    adapted: "PluginRegistry checks self-dependency before circular and registered checks.",
  },

  // --- batch 4 (wave 5 cache/fast-path regression anchors) ---
  {
    id: "cache-meta-revision",
    file: "middleware/route-meta.ts",
    find: "  metaRevision++",
    replace: "  void metaRevision",
    why: "Route metadata updates stop bumping the inspection revision, leaving docs and MCP caches stale after describe()/routeMeta().",
    killedBy: "route metadata revision regression",
    adapted: "metaRevision is a module counter incremented by setRouteMeta() and embedded in the inspection revision token.",
  },
  {
    id: "cache-middleware-meta-version",
    file: "middleware/route-meta.ts",
    find: "  middlewareMetaVersion++",
    replace: "  void middlewareMetaVersion",
    why: "Attaching or replacing middleware metadata stops invalidating the inspection revision, so cached docs/MCP keep old validation schemas.",
    killedBy: "route metadata revision and docs/MCP middleware metadata regression",
    adapted: "middlewareMetaVersion is bumped by setMiddlewareMeta()/markValidationMeta() and embedded in the inspection revision.",
  },
  {
    id: "cache-meta-freeze",
    file: "middleware/route-meta.ts",
    find: "  map.set(path, walkMeta(previous ? mergeMeta(previous, patch) : patch, true) as RouteMeta)",
    replace: "  map.set(path, walkMeta(previous ? mergeMeta(previous, patch) : patch, false) as RouteMeta)",
    why: "Stored metadata is not frozen when setRouteMeta() writes it, allowing callers to mutate shared registry state.",
    killedBy: "route metadata clone/freeze regression",
    adapted: "setRouteMeta() stores deeply frozen metadata immediately while getRouteMetaMap() also freezes existing entries.",
  },
  {
    id: "cache-meta-clone",
    file: "middleware/route-meta.ts",
    find: "  return meta ? copyMeta(meta, false) : undefined",
    replace: "  return meta",
    why: "getRouteMeta() returns the internal stored object, breaking fresh mutable clone semantics and leaking mutations.",
    killedBy: "route metadata clone/freeze regression",
    adapted: "getRouteMeta() clones stored metadata; getRouteMetaMap() exposes the frozen internal values.",
  },
  {
    id: "cache-inspect-revision",
    file: "middleware/route-meta.ts",
    find: "  const revision = `${routes.length}:${middlewares.length}:${metaRevision}:${middlewareMetaVersion}`",
    replace: "  const revision = `${routes.length}:${middlewares.length}:${middlewareMetaVersion}`",
    why: "The inspection revision omits route metadata changes, so describe()/routeMeta() edits do not invalidate inspection-keyed caches.",
    killedBy: "route metadata revision regression",
    adapted: "The revision token combines route/middleware lengths with both module revision counters.",
  },
  {
    id: "cache-schema-properties-reuse",
    file: "middleware/openapi-shared.ts",
    find: "  if (result) return result",
    replace: "  if (false) return result",
    why: "schemaProperties() stops returning the WeakMap-cached extraction, recomputing and losing per-schema identity reuse.",
    killedBy: "openapi-shared schemaProperties cache regression",
    adapted: "schemaProperties() memoizes extracted properties/required per schema object identity.",
  },
  {
    id: "cache-index-validations-order",
    file: "middleware/openapi-shared.ts",
    find: "  for (const validation of validations) buckets[validation.source].push(validation)",
    replace: "  for (const validation of validations) buckets[validation.source] = [validation]",
    why: "Multiple validations for one source overwrite each other instead of preserving order, dropping earlier schemas from OpenAPI/MCP output.",
    killedBy: "openapi-shared validation bucket regression",
    adapted: "indexValidations() appends each validation into its source bucket.",
  },
  {
    id: "cache-openapi-docs-reuse",
    file: "middleware/openapi-docs.ts",
    find: "      if (cache?.[0] === key) return cache",
    replace: "      if (false) return cache",
    why: "The docs plugin stops reusing the cached document/JSON/HTML for an unchanged revision, regenerating and re-rendering every request.",
    killedBy: "openApiDocs cached document identity regression",
    adapted: "load() keys the cached document tuple by the inspection revision token.",
  },
  {
    id: "cache-mcp-index-reuse",
    file: "middleware/mcp-endpoint.ts",
    find: "      revision === cachedRevision &&",
    replace: "      false &&",
    why: "The MCP endpoint rebuilds its compiled ToolIndex on every request, losing the per-revision cache and re-running filters/compilation.",
    killedBy: "MCP endpoint compiled tool index cache regression",
    adapted: "makeHandler() keeps cachedRevision/cachedIndex and reuses them when inspectionRevision matches.",
  },
  {
    id: "cache-mcp-forward-never",
    file: "middleware/mcp-endpoint.ts",
    find: "    if (!NEVER_FORWARD_HEADERS.has(lower)) names.push(lower)",
    replace: "    names.push(lower)",
    why: "forwardHeaders allowlists may include never-forward headers (content-type/connection/MCP session), leaking framing or session headers to target requests.",
    killedBy: "MCP forwardHeaders policy regression",
    adapted: "resolveForwardHeaders() lowercases allowlist names and filters NEVER_FORWARD_HEADERS at construction.",
  },
  {
    id: "cache-client-default-headers",
    file: "middleware/client.ts",
    find: "  const defaultHeaders = new Headers(options.headers)",
    replace: "  const defaultHeaders = options.headers as Headers",
    why: "The client keeps the caller's headers object live instead of snapshotting it, so later mutations leak into subsequent requests.",
    killedBy: "client pre-parsed baseUrl/default headers regression",
    adapted: "buildClient() copies options.headers into a Headers instance once at construction.",
  },
  {
    id: "cache-client-brand",
    file: "middleware/client.ts",
    find: "    options = (optionsOrRoutes as any)[CLIENT_ROUTES_BRAND]",
    replace: "    options = false",
    why: "createClient() ignores the defineClientRoutes brand and treats option-shaped route maps (baseUrl/cookies route paths) as client options.",
    killedBy: "client route-map brand regression",
    adapted: "createClient() checks the non-enumerable mushiki.routes symbol before option-key heuristics.",
  },
  {
    id: "cache-testing-brand",
    file: "middleware/testing.ts",
    find: "  } else if (hasClientRoutesBrand(optionsOrRoutes) || looksLikeRoutes(optionsOrRoutes)) {",
    replace: "  } else if (looksLikeRoutes(optionsOrRoutes)) {",
    why: "createTestClient() ignores the brand and treats option-shaped route maps as test-client options, throwing on cookie/route keys.",
    killedBy: "testing route-map brand regression",
    adapted: "createTestClient() checks hasClientRoutesBrand() before looksLikeRoutes() and the options fallback.",
  },
  {
    id: "cache-testing-getsetcookie-method",
    file: "middleware/testing.ts",
    find: '  if (typeof headers.getSetCookie === "function") {',
    replace: "  if (false) {",
    why: "Custom/fake response headers exposing getSetCookie fall back to comma-splitting set-cookie, ignoring per-header values.",
    killedBy: "testing getSetCookie capability fallback regression",
    adapted: "readSetCookieHeaders() prefers native Headers, then any custom getSetCookie(), then set-cookie splitting.",
  },
  {
    id: "cache-core-single-next-marker",
    file: "middleware/core.ts",
    find: "    entry.singleNext || (entry.singleNext = isSingleNext(fn))",
    replace: "    entry.singleNext ?? (entry.singleNext = isSingleNext(fn))",
    why: "Scoped middleware caches a negative single-next result, so marking the middleware after an earlier chain build is ignored and the double-next guard stays active.",
    killedBy: "scoped post-registration single-next marking regression",
    adapted: "MiddlewareEntry.singleNext only caches positive results so later markSingleNext() calls are observed.",
  },
  {
    id: "cache-core-initial-state-marker",
    file: "middleware/core.ts",
    find: [
      "    initialState === (EMPTY_INITIAL_STATE as unknown as () => State)",
      "      ? null",
      "      : initialState(),",
    ].join("\n"),
    replace: "    initialState(),",
    why: "The implicit empty state loses its lazy identity check, so every request eagerly allocates a fresh state object instead of deferring until ctx.state is read.",
    killedBy: "core initial state marker regression",
    adapted: "EMPTY_INITIAL_STATE is recognized by identity while explicit state factories still materialize per request.",
  },
  {
    id: "cache-index-initial-state-lazy",
    file: "index.ts",
    find: [
      "    initialState === (EMPTY_INITIAL_STATE as unknown as () => State)",
      "      ? null",
      "      : initialState(),",
    ].join("\n"),
    replace: "    initialState(),",
    why: "Root context creation ignores the lazy empty-state identity check and eagerly materializes state for every request.",
    killedBy: "core initial state lazy regression",
    adapted: "rootMakeContext() passes null for the implicit empty state and only materializes on ctx.state access.",
  },
  {
    id: "cache-index-mount-prefix",
    file: "index.ts",
    find: "          ? pathname.slice(mountPrefix.length)",
    replace: "          ? pathname",
    why: "Prefixed mount handlers receive the unstripped pathname instead of the suffix under the mount prefix.",
    killedBy: "mount prefix specialization regression",
    adapted: "makeMountedHandler() strips mountPrefix from the request pathname for prefixed mounts.",
  },
  {
    id: "cache-index-redirect-expansion",
    file: "index.ts",
    find: "        redirectTo: redirectExpansion?.redirects.get(concretePath),",
    replace: "        redirectTo: undefined,",
    why: "Cached route expansion drops trailing-slash alias redirect targets, serving alias routes instead of 308 redirects.",
    killedBy: "trailing-slash redirect regression",
    adapted: "expandRoute() caches each concrete path's redirectTo from expandRouteRedirectPaths().",
  },
  {
    id: "cache-body-verify-fastpath",
    file: "middleware/body.ts",
    find: "  if (raw || verify !== undefined) {",
    replace: "  if (raw) {",
    why: "verify-only known-length plain bodies take the text fast path and skip verify(), accepting bodies the verifier should reject.",
    killedBy: "body specialization verify fast-path regression",
    adapted: "createReader() routes verify-only bodies through the bytes reader so verify() always runs.",
  },
  {
    id: "cache-body-raw-write",
    file: "middleware/body.ts",
    find: "  const complete = createComplete(raw ? writeRaw : writePlain, parsers !== undefined)",
    replace: "  const complete = createComplete(writePlain, parsers !== undefined)",
    why: "The raw body pipeline writes parsed state without rawBody, losing the exact received wire bytes.",
    killedBy: "body raw/parser specialization regression",
    adapted: "body() selects writeRaw at construction when raw: true.",
  },

  // --- batch 5 (wave 8 security/correctness boundary anchors) ---
  {
    id: "sec-file-inside-root-prefix",
    file: "middleware/file-shared.ts",
    find: '  return path === root || path.startsWith(root + "/")',
    replace: "  return path.startsWith(root)",
    why: "isInsideRoot accepts sibling directories whose names share the root prefix (e.g. /root-evil for /root).",
    killedBy: "security regression: containment helpers reject sibling prefixes",
    adapted: "Containment is exact path equality or a root/ child prefix, not a raw string prefix.",
  },
  {
    id: "sec-file-canonical-root-symlink",
    file: "middleware/file-shared.ts",
    find: "  return stripTrailingSlash(real ?? lexical)",
    replace: "  return stripTrailingSlash(lexical)",
    why: "canonicalRoot stops resolving a symlinked root, so valid files under a symlink root fail containment.",
    killedBy: "security regression: a root passed as a symlink is canonicalized",
    adapted: "Root is canonicalized with realpath first and only falls back to the lexical path when missing.",
  },
  {
    id: "sec-file-same-stat-identity",
    file: "middleware/file-shared.ts",
    find: [
      "export function sameStatIdentity(a: StatIdentity, b: StatIdentity): boolean {",
      "  return (",
      "    a.dev === b.dev &&",
      "    a.ino === b.ino &&",
      "    a.ctimeMs === b.ctimeMs &&",
      "    a.size === b.size &&",
      "    a.mtimeMs === b.mtimeMs",
      "  )",
      "}",
    ].join("\n"),
    replace: [
      "export function sameStatIdentity(a: StatIdentity, b: StatIdentity): boolean {",
      "  return true",
      "}",
    ].join("\n"),
    why: "Warm static/file caches no longer notice a same-size/mtime file swap or symlink retarget.",
    killedBy: "security regression: warm cache detects symlink retarget and stat identity checks",
    adapted: "Identity compares dev/ino/ctime/size/mtime for warm-cache validation.",
  },
  {
    id: "sec-file-verify-dir-identity",
    file: "middleware/file-shared.ts",
    find: [
      "      if (",
      "        !stat.isDirectory() ||",
      "        stat.dev !== entry.dev ||",
      "        stat.ino !== entry.ino ||",
      "        stat.ctimeMs !== entry.ctimeMs",
      "      ) {",
      "        return false",
      "      }",
    ].join("\n"),
    replace: [
      "      if (!stat.isDirectory()) {",
      "        return false",
      "      }",
    ].join("\n"),
    why: "Ancestor directory identity checks stop detecting directory swaps, letting warm static/file caches escape root.",
    killedBy: "security regression: warm cache detects ancestor directory swaps",
    adapted: "verifyDirIdentities checks directory dev/ino/ctime for every canonical ancestor.",
  },
  {
    id: "sec-static-warm-stat-identity",
    file: "middleware/static.ts",
    find: "    if (identity === null || !sameStatIdentity(meta.identity, identity)) {",
    replace: "    if (identity === null) {",
    why: "Warm serveStatic trusts cached metadata after a same-size/mtime symlink retarget to another file.",
    killedBy: "security regression: warm cache detects symlink retarget",
    adapted: "serveWarm rejects cached metadata when the fresh stat identity differs.",
  },
  {
    id: "sec-static-warm-dir-identity",
    file: "middleware/static.ts",
    find: "    if (!(await verifyDirIdentities(meta.dirs))) {",
    replace: "    if (false) {",
    why: "Warm serveStatic skips ancestor directory validation, so an ancestor swap serves outside data.",
    killedBy: "security regression: warm cache detects ancestor directory swaps",
    adapted: "serveWarm verifies canonical ancestor directory identities on every hit.",
  },
  {
    id: "sec-static-cold-containment",
    file: "middleware/static.ts",
    find: "    if (!isInsideRoot(canonical, root)) {",
    replace: "    if (false) {",
    why: "Cold serveStatic stops rejecting realpath results outside the configured root.",
    killedBy: "security regression: serveStatic and file reject root-sibling and outside symlink escapes",
    adapted: "serveCold checks the resolved canonical path against the canonical root.",
  },
  {
    id: "sec-file-warm-stat-identity",
    file: "middleware/file.ts",
    find: "        sameStatIdentity(cached.identity, info.identity) &&",
    replace: "        true &&",
    why: "Warm file() trusts a cached canonical path after the candidate symlink is retargeted to another file.",
    killedBy: "security regression: warm cache detects symlink retarget",
    adapted: "file() reuses cached canonical metadata only while stat identity and ancestor identities match.",
  },
  {
    id: "sec-file-warm-dir-identity",
    file: "middleware/file.ts",
    find: "        (await verifyDirIdentities(cached.dirs))",
    replace: "        true",
    why: "Warm file() skips ancestor directory identity validation after a directory swap.",
    killedBy: "security regression: warm cache detects ancestor directory swaps",
    adapted: "file() verifies captured canonical ancestor directory identities on cached hits.",
  },
  {
    id: "sec-file-realpath-candidate",
    file: "middleware/file.ts",
    find: "        canonical = realpathFile(candidate)",
    replace: "        canonical = candidate",
    why: "file() skips realpath resolution for path inputs, so an escaping symlink under root is served as if contained.",
    killedBy: "security regression: serveStatic and file reject root-sibling and outside symlink escapes",
    adapted: "Cold file() resolves the candidate with OS realpath before containment checks.",
  },
  {
    id: "sec-mcp-path-value-dot",
    file: "middleware/mcp-endpoint.ts",
    find: '  if (text.length === 0 || text === "." || text === "..") {',
    replace: "  if (false) {",
    why: "MCP path parameters accept empty, dot, and dot-dot values that can retarget route dispatch.",
    killedBy: "security regression: path and wildcard params reject empty, dot, traversal",
    adapted: "validPathValue rejects empty, '.', and '..' before URL-encoding the segment.",
  },
  {
    id: "sec-mcp-wildcard-segment-dot",
    file: "middleware/mcp-endpoint.ts",
    find: '        if (part.length === 0 || part === "." || part === "..") {',
    replace: "        if (false) {",
    why: "MCP wildcard arguments accept empty/dot/dot-dot segments and can traverse to other routes.",
    killedBy: "security regression: path and wildcard params reject empty, dot, traversal",
    adapted: "Wildcard values split on '/' and reject every empty or dot segment.",
  },
  {
    id: "sec-mcp-never-forward-x-forwarded",
    file: "middleware/mcp-endpoint.ts",
    find: '  return NEVER_FORWARD_HEADERS.has(name) || name.startsWith("x-forwarded-")',
    replace: "  return NEVER_FORWARD_HEADERS.has(name)",
    why: "MCP forwarding policy leaks x-forwarded-* headers from the outer request or argument headers.",
    killedBy: "security regression: argument header denylist blocks forwarded/framing headers",
    adapted: "isNeverForwardHeader also blocks every x-forwarded-* name case-insensitively.",
  },
  {
    id: "sec-mcp-argument-forbidden-header",
    file: "middleware/mcp-endpoint.ts",
    find: [
      "    if (isNeverForwardHeader(lower)) {",
      "      throw new McpInvalidParams(`Forbidden header: ${name}`)",
      "    }",
    ].join("\n"),
    replace: [
      "    if (false) {",
      "      throw new McpInvalidParams(`Forbidden header: ${name}`)",
      "    }",
    ].join("\n"),
    why: "MCP argument headers can set host/framing/forwarded/MCP-session headers on the target request.",
    killedBy: "security regression: argument header denylist blocks forwarded/framing headers",
    adapted: "setHeader rejects any never-forward header supplied through flat or nested arguments.",
  },
  {
    id: "sec-mcp-cookie-name-validation",
    file: "middleware/mcp-endpoint.ts",
    find: "  if (!COOKIE_NAME_RE.test(name)) {",
    replace: "  if (false) {",
    why: "MCP cookie arguments accept invalid cookie names that can inject cookie attributes/headers.",
    killedBy: "security regression: cookie arguments validate names and percent-encode values",
    adapted: "cookiePair validates the RFC 6265 token name before serializing.",
  },
  {
    id: "sec-mcp-cookie-value-encoding",
    file: "middleware/mcp-endpoint.ts",
    find: "  return `${name}=${encodeURIComponent(text)}`",
    replace: "  return `${name}=${text}`",
    why: "MCP cookie values are emitted raw, allowing ';', '=' or CR/LF to inject cookie pairs.",
    killedBy: "security regression: cookie arguments validate names and percent-encode values",
    adapted: "cookiePair percent-encodes the cookie value.",
  },
  {
    id: "sec-mcp-collision-reserved",
    file: "middleware/mcp-endpoint.ts",
    find: [
      "      for (const candidate of candidates) {",
      "        if (reserved.has(candidate)) throw collisionError(target.configured)",
      "      }",
    ].join("\n"),
    replace: [
      "      for (const candidate of candidates) {",
      "        if (false) throw collisionError(target.configured)",
      "      }",
    ].join("\n"),
    why: "A path/jsonPath pair that collide with each other under trailing-slash aliasing registers both routes.",
    killedBy: "security regression: endpoint path collisions are rejected atomically",
    adapted: "reserved tracks candidates from earlier planned endpoint paths before registration.",
  },
  {
    id: "sec-mcp-collision-pattern-overlap",
    file: "middleware/mcp-endpoint.ts",
    find: [
      "            candidates.some((candidate) =>",
      "              matchRoutePattern(existingPath, candidate),",
      "            ) ||",
    ].join("\n"),
    replace: "            false ||",
    why: "MCP endpoint registration misses a collision with an existing dynamic route such as /:slug.",
    killedBy: "security regression: endpoint path collisions are rejected atomically",
    adapted: "Collision checks match candidate paths against existing route patterns in both directions.",
  },
  {
    id: "sec-mcp-nonpost-405",
    file: "middleware/mcp-endpoint.ts",
    find: [
      "  if (req.method !== \"POST\") {",
      "    return jsonResponse(",
    ].join("\n"),
    replace: [
      "  if (false) {",
      "    return jsonResponse(",
    ].join("\n"),
    why: "Non-POST MCP endpoint requests fall through to body parsing/errors instead of 405 with Allow: POST.",
    killedBy: "security regression: non-POST methods return 405 with Allow: POST",
    adapted: "handleMcpRequest rejects every non-POST method with 405 and Allow: POST.",
  },
  {
    id: "sec-mcp-optional-param-omit",
    file: "middleware/mcp-endpoint.ts",
    find: "        if (optional) continue",
    replace: "        if (false) continue",
    why: "Omitted optional MCP path parameters throw a missing-parameter error instead of omitting the segment.",
    killedBy: "security regression: optional path params omit missing segments",
    adapted: "buildTargetPath skips missing optional segments and matchRoutePattern permits them.",
  },
  {
    id: "sec-mcp-default-forward-credentials",
    file: "middleware/mcp-endpoint.ts",
    find: [
      "const DEFAULT_FORWARD_HEADERS = [",
      '  "authorization",',
      '  "cookie",',
      '  "origin",',
    ].join("\n"),
    replace: [
      "const DEFAULT_FORWARD_HEADERS = [",
      '  "origin",',
    ].join("\n"),
    why: "The default MCP forwarding policy drops outer Authorization/Cookie headers needed for authenticated tools.",
    killedBy: "security regression: outer credentials follow policy",
    adapted: "Default safe forwarding subset explicitly includes authorization and cookie.",
  },
  {
    id: "sec-cache-cookie-bypass",
    file: "middleware/cache.ts",
    find: '    if (!cacheCookies && req.headers.has("cookie")) return next()',
    replace: "    if (false) return next()",
    why: "Cookie-bearing requests use the shared cache by default, leaking one user's response to another.",
    killedBy: "security regression: cookie requests bypass cache by default",
    adapted: "Cache bypasses Cookie requests unless cacheCookies is opted in.",
  },
  {
    id: "sec-cache-conditional-bypass",
    file: "middleware/cache.ts",
    find: [
      "    if (",
      '      req.headers.has("range") ||',
      '      req.headers.has("if-range") ||',
      '      req.headers.has("if-none-match") ||',
      '      req.headers.has("if-modified-since") ||',
      '      req.headers.has("if-match") ||',
      '      req.headers.has("if-unmodified-since")',
      "    ) {",
      "      return next()",
      "    }",
    ].join("\n"),
    replace: [
      "    if (false) {",
      "      return next()",
      "    }",
    ].join("\n"),
    why: "Range and conditional requests are served cached full responses instead of bypassing to validators/range handling.",
    killedBy: "security regression: range and conditional requests bypass lookup and storage",
    adapted: "All range and conditional request headers bypass cache lookup and storage.",
  },
  {
    id: "sec-cache-response-vary-key",
    file: "middleware/cache.ts",
    find: "      if (extraVary.length > 0) {",
    replace: "      if (false) {",
    why: "Response Vary headers not in configured vary stop partitioning stored variants, so users get another variant.",
    killedBy: "security regression: tag and vary derived-key cleanup",
    adapted: "Response Vary names beyond configured vary add a per-variant suffix to the storage key.",
  },
  {
    id: "sec-cache-invalidate-derived-raw",
    file: "middleware/cache.ts",
    find: "      for (const derivedKey of derived) keys.add(derivedKey)",
    replace: "      for (const derivedKey of derived) void derivedKey",
    why: "invalidate(key) leaves configured-vary derived keys in the store, serving stale responses after invalidation.",
    killedBy: "security regression: tag and vary derived-key cleanup",
    adapted: "invalidate expands raw keys through derivedByRaw and responseVaryIndex before deleting.",
  },
  {
    id: "sec-cache-memory-total-bytes-add",
    file: "middleware/cache.ts",
    find: "      totalBytes += bytes",
    replace: "      totalBytes += 0",
    why: "Memory cache byte accounting never adds stored bytes, disabling maxBytes eviction.",
    killedBy: "security regression: memory store eviction bookkeeping",
    adapted: "memoryCacheStore tracks total stored body bytes for maxBytes eviction.",
  },
  {
    id: "sec-cache-memory-total-bytes-sub",
    file: "middleware/cache.ts",
    find: "    totalBytes -= entry.body.byteLength",
    replace: "    totalBytes -= 0",
    why: "Removing entries never releases byte accounting, causing later writes to evict live entries.",
    killedBy: "security regression: memory store eviction bookkeeping",
    adapted: "remove() subtracts the deleted entry's body byteLength from totalBytes.",
  },
  {
    id: "sec-cache-memory-overwrite-remove",
    file: "middleware/cache.ts",
    find: "      if (entries.has(key)) remove(key)",
    replace: "      if (false) remove(key)",
    why: "Overwriting an existing cache key leaves old byte accounting and LRU bookkeeping behind.",
    killedBy: "security regression: memory store eviction bookkeeping",
    adapted: "memoryCacheStore removes an existing key before inserting its replacement.",
  },
  {
    id: "sec-proxy-cross-origin-strip",
    file: "middleware/proxy.ts",
    find: "          for (const name of config.crossOriginStrip) nextHeaders.delete(name)",
    replace: "          for (const name of config.crossOriginStrip) void name",
    why: "Cross-origin redirect hops replay Authorization/Cookie and custom sensitive headers to the new origin.",
    killedBy: "security regression: cross-origin redirect hops strip credentials",
    adapted: "Manual redirect following deletes every configured cross-origin sensitive header.",
  },
  {
    id: "sec-proxy-allowlist-initial",
    file: "middleware/proxy.ts",
    find: [
      '  if (config.allowlist !== undefined && !matchesAllowlist(config.allowlist, url)) {',
      '    return errorResponse(403, "Forbidden")',
      "  }",
    ].join("\n"),
    replace: [
      "  if (false) {",
      '    return errorResponse(403, "Forbidden")',
      "  }",
    ].join("\n"),
    why: "Proxy allowlist is not enforced for the initial target URL, allowing arbitrary upstream requests.",
    killedBy: "security regression: allowlist exact origins reject tricks and disallowed targets",
    adapted: "executeProxy rejects any initial URL not matching the normalized allowlist with 403.",
  },
  {
    id: "sec-proxy-allowlist-redirect",
    file: "middleware/proxy.ts",
    find: [
      "        if (config.allowlist !== undefined && !matchesAllowlist(config.allowlist, nextUrl)) {",
      "          upstream.body?.cancel().catch(() => {})",
      '          return errorResponse(403, "Forbidden")',
      "        }",
    ].join("\n"),
    replace: [
      "        if (false) {",
      "          upstream.body?.cancel().catch(() => {})",
      '          return errorResponse(403, "Forbidden")',
      "        }",
    ].join("\n"),
    why: "Allowlist is not re-checked on redirect hops, enabling SSRF through an allowlisted upstream redirect.",
    killedBy: "security regression: disallowed redirect hops return 403",
    adapted: "Each resolved redirect Location is validated against the allowlist before fetching.",
  },
  {
    id: "sec-proxy-allowlist-exact-origin",
    file: "middleware/proxy.ts",
    find: "      return (url: URL) => url.origin === origin",
    replace: "      return (url: URL) => url.href.startsWith(origin)",
    why: "String allowlist origins match prefix-spoofed hosts such as https://a.example.evil.",
    killedBy: "security regression: allowlist exact origins reject suffix/port/scheme tricks",
    adapted: "String allowlist entries compare exact serialized URL origins.",
  },
  {
    id: "sec-proxy-regex-last-index",
    file: "middleware/proxy.ts",
    find: "        rule.lastIndex = 0",
    replace: "        void rule.lastIndex",
    why: "Global/sticky allowlist RegExps retain lastIndex and reject subsequent valid requests.",
    killedBy: "security regression: allowlist resets global regexes",
    adapted: "RegExp allowlist entries reset lastIndex before every test.",
  },
  {
    id: "sec-csrf-token-body-limit-boundary",
    file: "middleware/csrf.ts",
    find: [
      "      if (total > limit) {",
      "        cancelReader(reader)",
      "        return null",
      "      }",
    ].join("\n"),
    replace: [
      "      if (total >= limit) {",
      "        cancelReader(reader)",
      "        return null",
      "      }",
    ].join("\n"),
    why: "A form token body exactly at tokenBodyLimit is rejected as oversize.",
    killedBy: "security regression: form token body limit accepts the exact limit",
    adapted: "readBoundedBody rejects only when total bytes exceed the limit.",
  },
  {
    id: "sec-csrf-token-body-cancel",
    file: "middleware/csrf.ts",
    find: [
      "        cancelReader(reader)",
      "        return null",
      "      }",
      "      chunks.push(value)",
    ].join("\n"),
    replace: [
      "        void reader",
      "        return null",
      "      }",
      "      chunks.push(value)",
    ].join("\n"),
    why: "Oversize CSRF form bodies are abandoned without cancelling the request stream.",
    killedBy: "security regression: oversize form reads cancel",
    adapted: "readBoundedBody cancels the reader before returning null on overflow.",
  },
  {
    id: "sec-csrf-missing-session-fail-closed",
    file: "middleware/csrf.ts",
    find: "    if (sessionId === undefined && !allowMissingSessionId) return false",
    replace: "    if (false) return false",
    why: "A missing sessionId falls back to unbound token verification instead of failing closed.",
    killedBy: "security regression: missing sessionId fails closed",
    adapted: "compileTokenVerifier rejects missing dynamic session ids unless explicitly allowed.",
  },
  {
    id: "sec-csrf-safe-method-exact",
    file: "middleware/csrf.ts",
    find: [
      "function isSafeMethod(method: string): boolean {",
      '  return method === "GET" || method === "HEAD" || method === "OPTIONS"',
      "}",
    ].join("\n"),
    replace: [
      "function isSafeMethod(method: string): boolean {",
      '  return method.toLowerCase() === "get" || method.toLowerCase() === "head" || method.toLowerCase() === "options"',
      "}",
    ].join("\n"),
    why: "Lowercase/mixed-case method tokens bypass CSRF as safe methods.",
    killedBy: "security regression: safe methods match only exact uppercase tokens",
    adapted: "isSafeMethod compares exact uppercase HTTP method tokens.",
  },
  {
    id: "sec-csrf-content-length-bound",
    file: "middleware/csrf.ts",
    find: "    if (Number.isFinite(declaredLength) && declaredLength > limit) return undefined",
    replace: "    if (false) return undefined",
    why: "Declared oversize form bodies are read instead of being rejected before touching the stream.",
    killedBy: "csrf security: rejects oversize content-length form bodies without reading",
    adapted: "readRawBodyToken rejects declared Content-Length over tokenBodyLimit before reading.",
  },
  {
    id: "sec-body-fatal-utf8-decoder",
    file: "middleware/body.ts",
    find: 'const utf8Fatal = new TextDecoder("utf-8", { fatal: true })',
    replace: 'const utf8Fatal = new TextDecoder("utf-8", { fatal: false })',
    why: "Lossy UTF-8 decoding accepts malformed text/form bytes instead of returning 400.",
    killedBy: "security regression: fatal UTF-8 rejects invalid sequences on every body parser path",
    adapted: "Shared UTF-8 decoder for JSON, form, text, and multipart fields is fatal.",
  },
  {
    id: "sec-multipart-fatal-utf8-decoder",
    file: "middleware/multipart.ts",
    find: 'const utf8Fatal = new TextDecoder("utf-8", { fatal: true })',
    replace: 'const utf8Fatal = new TextDecoder("utf-8", { fatal: false })',
    why: "Multipart field headers/text decode invalid UTF-8 lossily instead of returning 400.",
    killedBy: "security regression: fatal UTF-8 rejects invalid sequences on every body parser path",
    adapted: "Multipart field decoding uses a fatal UTF-8 decoder.",
  },
  {
    id: "sec-body-raw-state-write",
    file: "middleware/body.ts",
    find: [
      "  ;(ctx.state as RawBodyState).rawBody = rawBytes",
      "  return writePlain(ctx, next, req, rawBytes, parsed, decodedSize)",
    ].join("\n"),
    replace: "  return writePlain(ctx, next, req, rawBytes, parsed, decodedSize)",
    why: "body({ raw: true }) stops populating ctx.state.rawBody with the exact wire bytes.",
    killedBy: "security regression: BOM and raw wire bytes are preserved exactly",
    adapted: "writeRaw assigns rawBody before delegating parsed state to writePlain.",
  },
  {
    id: "sec-body-read-limited-cancel",
    file: "middleware/body.ts",
    find: [
      "      try {",
      "        const cancel = reader.cancel()",
      "        if (cancel && typeof cancel.catch === \"function\") cancel.catch(() => {})",
      "      } catch {",
      "        // Cancellation can fail if the stream already closed; the limit wins.",
      "      }",
    ].join("\n"),
    replace: "      void reader",
    why: "Bounded body reads stop cancelling the request stream on overflow, leaving the producer running.",
    killedBy: "security regression: lying Content-Length is bounded and cancels",
    adapted: "readLimited cancels the reader when accumulated bytes exceed the limit.",
  },
  {
    id: "sec-multipart-boundary-validation",
    file: "middleware/multipart.ts",
    find: [
      "  if (",
      "    boundary.length === 0 ||",
      "    boundary.length > 70 ||",
      '    boundary.includes("\\r") ||',
      '    boundary.includes("\\n")',
      "  ) {",
      '    throw new Error("invalid multipart boundary")',
      "  }",
    ].join("\n"),
    replace: [
      "  if (false) {",
      '    throw new Error("invalid multipart boundary")',
      "  }",
    ].join("\n"),
    why: "Multipart accepts empty, oversized, or CR/LF-containing boundary values.",
    killedBy: "security regression: multipart rejects invalid boundaries",
    adapted: "parseMultipart validates boundary length and rejects CR/LF before scanning.",
  },
  {
    id: "sec-base64-strict-trailing-2",
    file: "middleware/base64.ts",
    find: "        if ((last & 0x0f) !== 0) return null",
    replace: "        if (false) return null",
    why: "Strict base64url accepts non-zero trailing bits in 2-character remainders.",
    killedBy: "security property: base64 strict decoder reference",
    adapted: "decodeBase64UrlStrict rejects non-zero low nibble for remainder 2.",
  },
  {
    id: "sec-base64-strict-trailing-3",
    file: "middleware/base64.ts",
    find: "        if ((last & 0x03) !== 0) return null",
    replace: "        if (false) return null",
    why: "Strict base64url accepts non-zero trailing bits in 3-character remainders.",
    killedBy: "security property: base64 strict decoder reference",
    adapted: "decodeBase64UrlStrict rejects non-zero low two bits for remainder 3.",
  },
  {
    id: "sec-base64-whitespace-standard",
    file: "middleware/base64.ts",
    find: [
      "    if (padding > 2 || (padding > 0 && (length & 3) !== 0) || end === 0) return null",
      "    if (WHITESPACE.test(value)) return null",
    ].join("\n"),
    replace: [
      "    if (padding > 2 || (padding > 0 && (length & 3) !== 0) || end === 0) return null",
      "    if (false) return null",
    ].join("\n"),
    why: "Standard base64 accepts embedded ASCII whitespace because the native decoder is forgiving.",
    killedBy: "security property: base64 strict decoder reference",
    adapted: "decodeBase64 explicitly rejects ASCII whitespace before native decoding.",
  },
  {
    id: "sec-base64-url-padding-reject",
    file: "middleware/base64.ts",
    find: '    if (value.includes("=") || WHITESPACE.test(value)) return null',
    replace: "    if (WHITESPACE.test(value)) return null",
    why: "base64url decoders accept '=' padding even though the contract is unpadded base64url.",
    killedBy: "security property: base64 strict decoder reference",
    adapted: "decodeBase64UrlInternal rejects any '=' character and whitespace.",
  },
  {
    id: "sec-base64-url-empty-reject",
    file: "middleware/base64.ts",
    find: [
      "    const length = value.length",
      "    if (length === 0 || (length & 3) === 1) return null",
      '    if (value.includes("=") || WHITESPACE.test(value)) return null',
    ].join("\n"),
    replace: [
      "    const length = value.length",
      "    if ((length & 3) === 1) return null",
      '    if (value.includes("=") || WHITESPACE.test(value)) return null',
    ].join("\n"),
    why: "base64url decoders return an empty byte array for an empty string instead of null.",
    killedBy: "security property: base64 strict decoder reference",
    adapted: "Empty input is rejected explicitly before native base64url decoding.",
  },
  {
    id: "sec-response-stream-string-reader",
    file: "middleware/response.ts",
    find: "      ? { done: false, value: ENCODER.encode(value) }",
    replace: "      ? { done: false, value }",
    why: "ReadableStream<string> chunks pass through as strings instead of UTF-8 bytes.",
    killedBy: "security regression: string chunks are UTF-8 encoded",
    adapted: "wrapReader encodes string chunks to Uint8Array on read.",
  },
  {
    id: "sec-response-stream-string-iterable",
    file: "middleware/response.ts",
    find: "          typeof chunk === \"string\" ? ENCODER.encode(chunk) : chunk,",
    replace: "          chunk,",
    why: "Async iterable string chunks are enqueued as strings instead of UTF-8 bytes.",
    killedBy: "security regression: string chunks are UTF-8 encoded",
    adapted: "iterableToStream encodes string chunks before controller.enqueue.",
  },
  {
    id: "sec-response-stream-abort-cleanup-reader",
    file: "middleware/response.ts",
    find: [
      '      signal.addEventListener("abort", onAbort, { once: true })',
      '      cleanup = () => signal.removeEventListener("abort", onAbort)',
      "    },",
      "    async pull(controller) {",
      "      if (done) return",
    ].join("\n"),
    replace: [
      '      signal.addEventListener("abort", onAbort, { once: true })',
      "      cleanup = () => {}",
      "    },",
      "    async pull(controller) {",
      "      if (done) return",
    ].join("\n"),
    why: "ReadableStream abort listeners are never removed after completion/cancel, leaking listeners.",
    killedBy: "security regression: abort listeners are removed",
    adapted: "proxyReadableStream registers cleanup to remove the abort listener once.",
  },
  {
    id: "sec-response-stream-abort-cleanup-iterable",
    file: "middleware/response.ts",
    find: [
      '      signal.addEventListener("abort", onAbort, { once: true })',
      '      cleanup = () => signal.removeEventListener("abort", onAbort)',
      "    },",
      "    async pull(controller) {",
      "      if (done || !iterator) return",
    ].join("\n"),
    replace: [
      '      signal.addEventListener("abort", onAbort, { once: true })',
      "      cleanup = () => {}",
      "    },",
      "    async pull(controller) {",
      "      if (done || !iterator) return",
    ].join("\n"),
    why: "Async iterable abort listeners are never removed after completion/cancel/error.",
    killedBy: "security regression: abort listeners are removed",
    adapted: "iterableToStream registers cleanup to remove the abort listener once.",
  },
  {
    id: "sec-logger-single-sample-draw",
    file: "middleware/logger.ts",
    find: "    const sampled = alwaysSample || Math.random() < sample",
    replace: "    const sampled = alwaysSample || Math.random() < sample || Math.random() < sample",
    why: "Logger sampling can draw Math.random more than once per request, making sampling decisions inconsistent.",
    killedBy: "security regression: logger draws Math.random once per request",
    adapted: "Sampling computes one random draw per request.",
  },
  {
    id: "sec-logger-request-id-adopt",
    file: "middleware/observe.ts",
    find: "  const id = sanitizeRequestId(ctx.req.headers.get(header))",
    replace: "  const id = sanitizeRequestId(null)",
    why: "Incoming request ids are discarded instead of being sanitized/adopted into state and logs.",
    killedBy: "requestId: adopts incoming ids",
    adapted: "ensureRequestId sanitizes the incoming header before generating a UUID fallback.",
  },
  {
    id: "sec-logger-request-id-reuse",
    file: "middleware/observe.ts",
    find: '  if (typeof existing === "string" && existing.length > 0) {',
    replace: "  if (false) {",
    why: "Logger/observe generate different request ids for the same request instead of reusing state.requestId.",
    killedBy: "security regression: logger reuses one requestId with observe",
    adapted: "ensureRequestId returns the already-set non-empty state.requestId.",
  },
  {
    id: "sec-session-upgrade-passthrough",
    file: "middleware/session.ts",
    find: "      if (isUpgrade) return response as Response",
    replace: "      if (false) return response as Response",
    why: "WebSocket upgrade responses (undefined) throw from session middleware instead of passing through.",
    killedBy: "security regression: WebSocket upgrade passthrough",
    adapted: "finish() passes undefined through only when the request is a WebSocket upgrade.",
  },
  {
    id: "sec-session-deep-equal-date",
    file: "middleware/session.ts",
    find: "    equal = Object.is((a as Date).getTime(), (b as Date).getTime())",
    replace: "    equal = true",
    why: "Session dirty detection treats different Date values as equal and skips persistence.",
    killedBy: "security regression: session builtin dirty detection",
    adapted: "deepEqual compares Date timestamps.",
  },
  {
    id: "sec-session-deep-equal-regexp",
    file: "middleware/session.ts",
    find: [
      "    equal =",
      "      ra.source === rb.source &&",
      "      ra.flags === rb.flags &&",
      "      ra.lastIndex === rb.lastIndex",
    ].join("\n"),
    replace: [
      "    equal =",
      "      ra.source === rb.source &&",
      "      ra.flags === rb.flags",
    ].join("\n"),
    why: "Session dirty detection ignores RegExp lastIndex mutations and skips persistence.",
    killedBy: "security regression: session builtin dirty detection",
    adapted: "deepEqual compares RegExp source, flags, and lastIndex.",
  },
  {
    id: "sec-session-deep-equal-map",
    file: "middleware/session.ts",
    find: [
      "        if (",
      "          !deepEqual(ea.value[0], eb.value[0], sa, sb) ||",
      "          !deepEqual(ea.value[1], eb.value[1], sa, sb)",
      "        ) {",
      "          equal = false",
      "        }",
    ].join("\n"),
    replace: [
      "        if (false) {",
      "          equal = false",
      "        }",
    ].join("\n"),
    why: "Session dirty detection treats all equal-size Maps as equal and skips value mutations.",
    killedBy: "security regression: session builtin dirty detection",
    adapted: "deepEqual compares Map entries in order.",
  },
  {
    id: "sec-session-deep-equal-set",
    file: "middleware/session.ts",
    find: "        if (!deepEqual(ea.value, eb.value, sa, sb)) equal = false",
    replace: "        if (false) equal = false",
    why: "Session dirty detection treats all equal-size Sets as equal and skips value mutations.",
    killedBy: "security regression: session builtin dirty detection",
    adapted: "deepEqual compares Set values in order.",
  },
  {
    id: "sec-session-deep-equal-buffer",
    file: "middleware/session.ts",
    find: [
      "      const ub = new Uint8Array(bb)",
      "      for (let i = 0; i < ua.length; i++) {",
      "        if (ua[i] !== ub[i]) {",
    ].join("\n"),
    replace: [
      "      const ub = new Uint8Array(bb)",
      "      for (let i = 0; i < ua.length; i++) {",
      "        if (false) {",
    ].join("\n"),
    why: "Session dirty detection ignores ArrayBuffer byte mutations and skips persistence.",
    killedBy: "security regression: session builtin dirty detection",
    adapted: "deepEqual compares ArrayBuffer/SharedArrayBuffer bytes.",
  },
  {
    id: "sec-session-deep-equal-view",
    file: "middleware/session.ts",
    find: [
      "      const ub = new Uint8Array(vb.buffer, vb.byteOffset, vb.byteLength)",
      "      for (let i = 0; i < ua.length; i++) {",
      "        if (ua[i] !== ub[i]) {",
    ].join("\n"),
    replace: [
      "      const ub = new Uint8Array(vb.buffer, vb.byteOffset, vb.byteLength)",
      "      for (let i = 0; i < ua.length; i++) {",
      "        if (false) {",
    ].join("\n"),
    why: "Session dirty detection ignores typed-array/DataView byte mutations and skips persistence.",
    killedBy: "security regression: session builtin dirty detection",
    adapted: "deepEqual compares ArrayBufferView byte ranges.",
  },
  {
    id: "sec-core-is-websocket-exact",
    file: "middleware/core.ts",
    find: [
      "export function isWebSocketUpgrade(req: Request): boolean {",
      '  return req.headers.get("upgrade")?.toLowerCase() === "websocket"',
      "}",
    ].join("\n"),
    replace: [
      "export function isWebSocketUpgrade(req: Request): boolean {",
      '  return req.headers.has("upgrade")',
      "}",
    ].join("\n"),
    why: "Any Upgrade header (for example h2c) is treated as a WebSocket upgrade.",
    killedBy: "security regression: WebSocket upgrade passthrough is exact",
    adapted: "isWebSocketUpgrade requires the case-insensitive websocket token.",
  },
  {
    id: "sec-core-assert-upgrade-exact",
    file: "middleware/core.ts",
    find: [
      "  if (",
      "    response === undefined &&",
      '    req?.headers.get("upgrade")?.toLowerCase() === "websocket"',
      "  ) {",
    ].join("\n"),
    replace: [
      "  if (",
      "    response === undefined &&",
      '    req?.headers.get("upgrade") != null',
      "  ) {",
    ].join("\n"),
    why: "assertResponse allows a missing handler return for non-WebSocket Upgrade headers.",
    killedBy: "security regression: WebSocket upgrade passthrough is exact",
    adapted: "assertResponse only permits undefined for an exact websocket upgrade token.",
  },

  // --- batch 6 (plugin transactions, cron lifecycle, built-in ids, subpaths) ---
  {
    id: "plugin-anonymous-rollback-registry",
    file: "middleware/plugin.ts",
    find: [
      "          restoreRegistered(registeredBefore)",
      "          savepoint?.rollback()",
      "          throw error",
      "        }",
      "        return",
    ].join("\n"),
    replace: [
      "          void registeredBefore",
      "          savepoint?.rollback()",
      "          throw error",
      "        }",
      "        return",
    ].join("\n"),
    why: "A failing anonymous plugin leaves nested named plugins marked as registered, blocking retries and satisfying dependencies after rollback.",
    killedBy: "plugin transactional rollback: anonymous plugin rollback restores nested registrations and cron state",
    adapted: "Anonymous plugins also snapshot the registry map before invoking the body.",
  },
  {
    id: "plugin-anonymous-rollback-savepoint",
    file: "middleware/plugin.ts",
    find: [
      "        try {",
      "          invoke(app, plugin)",
      "          savepoint?.commit()",
      "        } catch (error) {",
      "          restoreRegistered(registeredBefore)",
      "          savepoint?.rollback()",
      "          throw error",
      "        }",
      "        return",
    ].join("\n"),
    replace: [
      "        try {",
      "          invoke(app, plugin)",
      "          savepoint?.commit()",
      "        } catch (error) {",
      "          restoreRegistered(registeredBefore)",
      "          void savepoint",
      "          throw error",
      "        }",
      "        return",
    ].join("\n"),
    why: "A failing anonymous plugin skips the app state savepoint rollback, leaving its routes, middleware, metadata, and feature registrations in place.",
    killedBy: "plugin transactional rollback: rolls back anonymous plugin failures and restores route indexes",
    adapted: "Anonymous plugin bodies use the same app savepoint rollback as identified plugins.",
  },
  {
    id: "plugin-named-rollback-registry",
    file: "middleware/plugin.ts",
    find: [
      "      try {",
      "        invoke(app, plugin)",
      "        registered.set(id, meta)",
      "        savepoint?.commit()",
      "      } catch (error) {",
      "        restoreRegistered(registeredBefore)",
      "        savepoint?.rollback()",
      "        throw error",
      "      } finally {",
    ].join("\n"),
    replace: [
      "      try {",
      "        invoke(app, plugin)",
      "        registered.set(id, meta)",
      "        savepoint?.commit()",
      "      } catch (error) {",
      "        void registeredBefore",
      "        savepoint?.rollback()",
      "        throw error",
      "      } finally {",
    ].join("\n"),
    why: "A failing identified plugin does not restore the registry map, so plugins registered inside it remain visible after rollback.",
    killedBy: "plugin transactional rollback: nested plugin registration is rolled back with the outer transaction",
    adapted: "Identified plugins snapshot registered ids before invoking the body and restore them on failure.",
  },
  {
    id: "plugin-named-rollback-savepoint",
    file: "middleware/plugin.ts",
    find: [
      "        registered.set(id, meta)",
      "        savepoint?.commit()",
      "      } catch (error) {",
      "        restoreRegistered(registeredBefore)",
      "        savepoint?.rollback()",
      "        throw error",
      "      } finally {",
    ].join("\n"),
    replace: [
      "        registered.set(id, meta)",
      "        savepoint?.commit()",
      "      } catch (error) {",
      "        restoreRegistered(registeredBefore)",
      "        void savepoint",
      "        throw error",
      "      } finally {",
    ].join("\n"),
    why: "A failing identified plugin skips app savepoint rollback, leaving its routes, middleware, hooks, metadata, and handlers behind.",
    killedBy: "plugin transactional rollback: restores routes, middleware, finalizers, hooks, metadata, cron, and handlers",
    adapted: "Identified plugin failures restore both the registry map and the app savepoint.",
  },
  {
    id: "plugin-named-commit-savepoint",
    file: "middleware/plugin.ts",
    find: [
      "      try {",
      "        invoke(app, plugin)",
      "        registered.set(id, meta)",
      "        savepoint?.commit()",
      "      } catch (error) {",
    ].join("\n"),
    replace: [
      "      try {",
      "        invoke(app, plugin)",
      "        registered.set(id, meta)",
      "        savepoint?.rollback()",
      "      } catch (error) {",
    ].join("\n"),
    why: "A successful identified plugin rolls back its own app state instead of committing it, discarding the routes and hooks it registered.",
    killedBy: "plugin identity metadata: attaches explicit metadata and keeps plugin behavior",
    adapted: "The app savepoint exposes commit() for successful plugin transactions.",
  },
  {
    id: "plugin-duplicate-skip",
    file: "middleware/plugin.ts",
    find: [
      "      const existing = registered.get(id)",
      "      if (existing) {",
    ].join("\n"),
    replace: [
      "      const existing = registered.get(id)",
      "      if (false) {",
    ].join("\n"),
    why: "Duplicate plugin ids run again instead of being skipped, so idempotent registration repeats routes and side effects.",
    killedBy: "plugin duplicate policy: defaults to skipping the same explicit id",
    adapted: "Default duplicate mode returns early when registered already contains the id.",
  },
  {
    id: "plugin-duplicate-error-mode",
    file: "middleware/plugin.ts",
    find: '        if (mode === "error") {',
    replace: "        if (false) {",
    why: "The duplicatePlugins error policy silently skips duplicates instead of throwing.",
    killedBy: "plugin duplicate policy: error policy throws on duplicate id",
    adapted: "Duplicate handling branches on the constructor-selected skip/error mode.",
  },
  {
    id: "plugin-circular-dependency",
    file: "middleware/plugin.ts",
    find: [
      "        if (active.includes(dependency)) {",
      "          const chain = [...active, id, dependency].join(\" -> \")",
    ].join("\n"),
    replace: [
      "        if (false) {",
      "          const chain = [...active, id, dependency].join(\" -> \")",
    ].join("\n"),
    why: "A dependency on an active ancestor plugin reports a missing dependency instead of a circular dependency chain.",
    killedBy: "plugin dependencies: detects circular dependencies through nested registration",
    adapted: "The dependency loop checks active ancestors before the registered set.",
  },
  {
    id: "plugin-thenable-reject",
    file: "middleware/plugin.ts",
    find: [
      "      const result = plugin(app)",
      "      if (isThenable(result)) {",
    ].join("\n"),
    replace: [
      "      const result = plugin(app)",
      "      if (false) {",
    ].join("\n"),
    why: "Async/thenable plugin bodies are accepted as synchronous and marked registered instead of throwing.",
    killedBy: "plugin failure atomicity: an async plugin is not marked registered and can be retried",
    adapted: "invoke() rejects thenable results with the documented synchronous plugin error.",
  },
  {
    id: "plugin-register-success",
    file: "middleware/plugin.ts",
    find: [
      "        invoke(app, plugin)",
      "        registered.set(id, meta)",
      "        savepoint?.commit()",
    ].join("\n"),
    replace: [
      "        invoke(app, plugin)",
      "        void meta",
      "        savepoint?.commit()",
    ].join("\n"),
    why: "A successful identified plugin is never recorded as registered, so duplicate and dependency checks fail.",
    killedBy: "plugin dependencies: requires dependencies to be registered first",
    adapted: "The id is recorded only after the synchronous body succeeds and before commit.",
  },
  {
    id: "plugin-savepoint-restore-routes",
    file: "index.ts",
    find: [
      "      rollback: () => {",
      "        this.routes = routes",
      "        this.middlewares = middlewares",
    ].join("\n"),
    replace: [
      "      rollback: () => {",
      "        void routes",
      "        this.middlewares = middlewares",
    ].join("\n"),
    why: "Rolling back a failed plugin leaves its route registrations in the app.",
    killedBy: "plugin transactional rollback: restores routes, middleware, finalizers, hooks, metadata, cron, and handlers",
    adapted: "The app savepoint snapshots the routes array and restores it on rollback.",
  },
  {
    id: "plugin-savepoint-restore-middlewares",
    file: "index.ts",
    find: [
      "        this.routes = routes",
      "        this.middlewares = middlewares",
      "        this.responseFinalizers = responseFinalizers",
    ].join("\n"),
    replace: [
      "        this.routes = routes",
      "        void middlewares",
      "        this.responseFinalizers = responseFinalizers",
    ].join("\n"),
    why: "Rolling back a failed plugin leaves its middleware in the app chain.",
    killedBy: "plugin transactional rollback: restores routes, middleware, finalizers, hooks, metadata, cron, and handlers",
    adapted: "The app savepoint snapshots global middleware registrations and restores them on rollback.",
  },
  {
    id: "plugin-savepoint-restore-finalizers",
    file: "index.ts",
    find: [
      "        this.middlewares = middlewares",
      "        this.responseFinalizers = responseFinalizers",
      "        this.errorHandler = errorHandler",
    ].join("\n"),
    replace: [
      "        this.middlewares = middlewares",
      "        void responseFinalizers",
      "        this.errorHandler = errorHandler",
    ].join("\n"),
    why: "Rolling back a failed plugin leaves its response finalizers attached to later responses.",
    killedBy: "plugin transactional rollback: restores routes, middleware, finalizers, hooks, metadata, cron, and handlers",
    adapted: "The app savepoint snapshots response finalizers and restores them on rollback.",
  },
  {
    id: "plugin-savepoint-restore-fallback",
    file: "index.ts",
    find: [
      "        this.errorHandler = errorHandler",
      "        this.fallback = fallback",
      "        this.wsHandler = wsHandler",
    ].join("\n"),
    replace: [
      "        this.errorHandler = errorHandler",
      "        void fallback",
      "        this.wsHandler = wsHandler",
    ].join("\n"),
    why: "Rolling back a failed plugin keeps its notFound fallback installed.",
    killedBy: "plugin transactional rollback: restores routes, middleware, finalizers, hooks, metadata, cron, and handlers",
    adapted: "The app savepoint snapshots errorHandler/fallback/wsHandler and restores them on rollback.",
  },
  {
    id: "plugin-savepoint-restore-hooks",
    file: "index.ts",
    find: [
      "        this.startHooks = startHooks",
      "        this.shutdownHooks = shutdownHooks",
      "        this.waitUntilErrorHandler = waitUntilErrorHandler",
    ].join("\n"),
    replace: [
      "        void startHooks",
      "        this.shutdownHooks = shutdownHooks",
      "        this.waitUntilErrorHandler = waitUntilErrorHandler",
    ].join("\n"),
    why: "Rolling back a failed plugin leaves its onStart hooks registered, so lifecycle work runs for a plugin that never committed.",
    killedBy: "plugin transactional rollback: restores routes, middleware, finalizers, hooks, metadata, cron, and handlers",
    adapted: "The app savepoint snapshots lifecycle hook arrays and restores them on rollback.",
  },
  {
    id: "plugin-savepoint-restore-prefix",
    file: "index.ts",
    find: "        this.basePathPrefix = basePathPrefix",
    replace: "        void basePathPrefix",
    why: "Rolling back a failed plugin keeps its basePath mutation, shifting later route registrations.",
    killedBy: "plugin transactional rollback: plugin failure inside a group restores group prefix and prior state",
    adapted: "The app savepoint snapshots basePathPrefix and groupPrefix and restores them on rollback.",
  },
  {
    id: "plugin-savepoint-restore-meta",
    file: "index.ts",
    find: [
      "        restoreRouteMeta()",
      "        featureTransaction.rollback()",
    ].join("\n"),
    replace: [
      "        void restoreRouteMeta",
      "        featureTransaction.rollback()",
    ].join("\n"),
    why: "Rolling back a failed plugin leaves route metadata mutations in place.",
    killedBy: "plugin transactional rollback: restores routes, middleware, finalizers, hooks, metadata, cron, and handlers",
    adapted: "The app savepoint captures route metadata separately and invokes its rollback callback.",
  },
  {
    id: "plugin-savepoint-restore-features",
    file: "index.ts",
    find: [
      "        restoreRouteMeta()",
      "        featureTransaction.rollback()",
      "        this.requestPlan = undefined",
    ].join("\n"),
    replace: [
      "        restoreRouteMeta()",
      "        void featureTransaction",
      "        this.requestPlan = undefined",
    ].join("\n"),
    why: "Rolling back a failed plugin does not restore optional feature state such as cron schedules and hooks.",
    killedBy: "plugin transactional rollback: rolls back cron registrations and error handlers on plugin failure",
    adapted: "The app savepoint captures registered feature savepoints into a transaction rolled back with the app state.",
  },
  {
    id: "plugin-savepoint-commit-features",
    file: "index.ts",
    find: "        featureTransaction.commit()",
    replace: "        featureTransaction.rollback()",
    why: "A successful plugin rolls back optional feature state instead of committing it, discarding cron registrations and similar feature data.",
    killedBy: "built-in plugin identity policy: cron stays anonymous so every schedule can be registered",
    adapted: "The app savepoint commits the feature transaction when the plugin body succeeds.",
  },
  {
    id: "plugin-meta-savepoint-clone",
    file: "middleware/route-meta.ts",
    find: "  const snapshot = map ? new Map(map) : undefined",
    replace: "  const snapshot = map",
    why: "The route metadata savepoint aliases the live map instead of cloning it, so rollback cannot undo plugin metadata edits.",
    killedBy: "plugin transactional rollback: restores routes, middleware, finalizers, hooks, metadata, cron, and handlers",
    adapted: "pluginRouteMetaSavepoint copies the app's metadata map before the plugin runs.",
  },
  {
    id: "plugin-meta-savepoint-delete",
    file: "middleware/route-meta.ts",
    find: "    if (snapshot === undefined) APP_ROUTE_META.delete(app)",
    replace: "    if (snapshot === undefined) void app",
    why: "Rolling back route metadata for an app that had none leaves the newly created metadata map attached.",
    killedBy: "plugin transactional rollback: rolls back anonymous plugin failures and restores route indexes",
    adapted: "When the savepoint captured no map, rollback deletes the map created during the plugin body.",
  },
  {
    id: "plugin-meta-savepoint-set",
    file: "middleware/route-meta.ts",
    find: "    else APP_ROUTE_META.set(app, snapshot)",
    replace: "    else void snapshot",
    why: "Rolling back route metadata for an app with existing metadata leaves the mutated map instead of restoring the snapshot.",
    killedBy: "plugin transactional rollback: restores routes, middleware, finalizers, hooks, metadata, cron, and handlers",
    adapted: "When the savepoint captured a map, rollback replaces the live map with the snapshot.",
  },
  {
    id: "plugin-meta-savepoint-revision",
    file: "middleware/route-meta.ts",
    find: "    metaRevision += 1",
    replace: "    void metaRevision",
    why: "Restoring route metadata does not bump the inspection revision, so docs/MCP caches do not see the rollback.",
    killedBy: "plugin transactional rollback: route metadata savepoint rollback bumps the inspection revision",
    adapted: "pluginRouteMetaSavepoint increments metaRevision after restoring the map.",
  },
  {
    id: "feature-savepoint-dedupe",
    file: "middleware/symbols.ts",
    find: [
      "  } else if (set.has(savepoint)) {",
      "    return",
      "  }",
    ].join("\n"),
    replace: [
      "  } else if (false) {",
      "    return",
      "  }",
    ].join("\n"),
    why: "Registering the same feature savepoint twice during an active transaction snapshots it twice.",
    killedBy: "app feature savepoints: registering during an active transaction snapshots the provider once",
    adapted: "The savepoint set deduplicates provider functions before active-transaction capture.",
  },
  {
    id: "feature-savepoint-active-snapshot",
    file: "middleware/symbols.ts",
    find: "      if (!transaction.done) transaction.restores.push(savepoint())",
    replace: "      if (false) transaction.restores.push(savepoint())",
    why: "A feature savepoint registered during an active plugin transaction is not snapshotted, so mutations made later in that plugin body survive rollback.",
    killedBy: "app feature savepoints: registering during an active transaction snapshots the provider once",
    adapted: "registerAppFeatureSavepoint snapshots newly registered providers into every active transaction.",
  },
  {
    id: "feature-savepoint-capture-set",
    file: "middleware/symbols.ts",
    find: "    for (const savepoint of set) transaction.restores.push(savepoint())",
    replace: "    for (const savepoint of set) void savepoint",
    why: "A new transaction does not snapshot already-registered feature savepoints, so rollback cannot undo feature changes made during the plugin.",
    killedBy: "app feature savepoints: captures registered savepoints and rolls back in reverse order",
    adapted: "captureAppFeatureSavepoints snapshots every registered provider into the transaction.",
  },
  {
    id: "feature-savepoint-finish-done",
    file: "middleware/symbols.ts",
    find: "    transaction.done = true",
    replace: "    void transaction.done",
    why: "Finishing a feature transaction never marks it done, so a later rollback call still restores committed state.",
    killedBy: "app feature savepoints: commit finalizes a transaction and later rollback is a no-op",
    adapted: "finish() marks the transaction done before removing it from the active stack.",
  },
  {
    id: "feature-savepoint-rollback-guard",
    file: "middleware/symbols.ts",
    find: "      if (transaction.done) return",
    replace: "      if (false) return",
    why: "Rollback after commit (or repeated rollback) restores snapshots again instead of being idempotent.",
    killedBy: "app feature savepoints: commit finalizes a transaction and later rollback is a no-op",
    adapted: "rollback() returns early once the transaction is done.",
  },
  {
    id: "feature-savepoint-rollback-reverse",
    file: "middleware/symbols.ts",
    find: "      for (let index = transaction.restores.length - 1; index >= 0; index--) {",
    replace: "      for (let index = 0; index < transaction.restores.length; index++) {",
    why: "Feature savepoints restore in registration order instead of reverse order, breaking dependent state rollback.",
    killedBy: "app feature savepoints: captures registered savepoints and rolls back in reverse order",
    adapted: "rollback() walks the captured restores from last to first.",
  },
  {
    id: "feature-savepoint-rollback-call",
    file: "middleware/symbols.ts",
    find: "        transaction.restores[index]!()",
    replace: "        void transaction.restores[index]",
    why: "Rolling back a feature transaction never invokes the captured restore callbacks.",
    killedBy: "app feature savepoints: captures registered savepoints and rolls back in reverse order",
    adapted: "rollback() invokes each captured restore callback in reverse order.",
  },
  {
    id: "cron-no-timer-before-start",
    file: "middleware/cron.ts",
    find: [
      "  const state = cronStateFor(app)",
      "  state.scheduler.add(schedule, handler, options)",
      "  ensureCronHooks(app, state)",
    ].join("\n"),
    replace: [
      "  const state = cronStateFor(app)",
      "  state.scheduler.add(schedule, handler, options)",
      "  state.scheduler.start()",
      "  ensureCronHooks(app, state)",
    ].join("\n"),
    why: "Registering a cron plugin starts its timer at definition time instead of waiting for app.start().",
    killedBy: "cron validation and parsing: invalid schedules, timezones, handlers, and options fail fast at plugin application",
    adapted: "cron() only adds an entry and installs lifecycle hooks; the scheduler starts in the onStart hook.",
  },
  {
    id: "cron-hooks-installed-once",
    file: "middleware/cron.ts",
    find: "  if (state.hooksInstalled) return",
    replace: "  if (false) return",
    why: "Every cron plugin installs another pair of lifecycle hooks, duplicating start/stop work.",
    killedBy: "cron plugin lifecycle and error handling: multiple cron plugins share one scheduler and lifecycle hooks",
    adapted: "ensureCronHooks sets hooksInstalled so only the first cron plugin on an app adds hooks.",
  },
  {
    id: "cron-onerror-precedence",
    file: "middleware/cron.ts",
    find: "    const handler = entry.options.onError ?? this.errorHandler",
    replace: "    const handler = this.errorHandler ?? entry.options.onError",
    why: "The global cron.onError handler overrides a per-job onError callback instead of the per-job handler taking precedence.",
    killedBy: "cron plugin lifecycle and error handling: per-job onError overrides cron.onError; error handler failures are isolated",
    adapted: "reportError prefers entry.options.onError over the scheduler-level errorHandler.",
  },
  {
    id: "cron-error-handler-sync-isolation",
    file: "middleware/cron.ts",
    find: [
      "    } catch (handlerError) {",
      '      console.error("cron error handler failed", handlerError)',
      "    }",
    ].join("\n"),
    replace: [
      "    } catch (handlerError) {",
      "      throw handlerError",
      "    }",
    ].join("\n"),
    why: "A throwing synchronous cron error handler propagates out of the cron invocation instead of being logged and isolated.",
    killedBy: "cron plugin lifecycle and error handling: per-job onError overrides cron.onError; error handler failures are isolated",
    adapted: "reportError catches synchronous failures from the selected error handler.",
  },
  {
    id: "cron-error-handler-async-isolation",
    file: "middleware/cron.ts",
    find: [
      "        Promise.resolve(result).catch((handlerError) => {",
      '          console.error("cron error handler failed", handlerError)',
      "        })",
    ].join("\n"),
    replace: [
      "        Promise.resolve(result).catch(() => {})",
    ].join("\n"),
    why: "A rejecting async cron error handler is silently swallowed without logging the handler failure.",
    killedBy: "cron plugin lifecycle and error handling: per-job onError overrides cron.onError; error handler failures are isolated",
    adapted: "reportError observes async handler rejections and logs them.",
  },
  {
    id: "cron-async-rejection-report",
    file: "middleware/cron.ts",
    find: [
      "      return Promise.resolve(result).then(undefined, (error) => {",
      "        this.reportError(entry, error, ctx)",
      "      })",
    ].join("\n"),
    replace: "      return Promise.resolve(result)",
    why: "An async cron handler rejection is not reported to cron.onError and becomes an unhandled rejection.",
    killedBy: "cron plugin lifecycle and error handling: cron.onError receives sync and async errors without unhandled rejections",
    adapted: "invoke() maps async rejections through reportError while still returning the promise for no-overlap scheduling.",
  },
  {
    id: "cron-sync-error-report",
    file: "middleware/cron.ts",
    find: [
      "    } catch (error) {",
      "      this.reportError(entry, error, ctx)",
      "      return undefined",
      "    }",
    ].join("\n"),
    replace: [
      "    } catch (error) {",
      "      return undefined",
      "    }",
    ].join("\n"),
    why: "A throwing synchronous cron handler is swallowed without invoking the error handler or default logging.",
    killedBy: "cron plugin lifecycle and error handling: default error handling logs instead of throwing",
    adapted: "invoke() catches synchronous handler errors and routes them to reportError.",
  },
  {
    id: "cron-start-rollback",
    file: "middleware/cron.ts",
    find: "      for (const entry of started) this.stopEntry(entry)",
    replace: "      for (const entry of started) void entry",
    why: "A failed scheduler start leaves already-registered Bun jobs running.",
    killedBy: "CronScheduler: a failed start rolls back jobs registered so far",
    adapted: "start() tracks entries registered before the failure and stops them in the catch block.",
  },
  {
    id: "cron-start-idempotent",
    file: "middleware/cron.ts",
    find: "    if (this.active) return",
    replace: "    if (false) return",
    why: "Calling start() twice registers duplicate Bun jobs for the same entries.",
    killedBy: "CronScheduler: starts, stops, restarts, and applies unref/ref and tz options",
    adapted: "start() returns early when the scheduler is already active.",
  },
  {
    id: "cron-savepoint-restore-entries",
    file: "middleware/cron.ts",
    find: [
      "      this.entries.length = 0",
      "      this.entries.push(...entries)",
    ].join("\n"),
    replace: "      void entries",
    why: "Rolling back cron state does not restore the scheduler entries, so jobs added by a failed plugin remain.",
    killedBy: "plugin transactional rollback: failed plugin rolls back only its cron additions and keeps earlier schedules",
    adapted: "The cron savepoint snapshots the entries array and restores it on rollback.",
  },
  {
    id: "cron-savepoint-restore-error-handler",
    file: "middleware/cron.ts",
    find: "      this.errorHandler = errorHandler",
    replace: "      void errorHandler",
    why: "Rolling back cron state leaves a global cron.onError handler set by a failed plugin installed.",
    killedBy: "plugin transactional rollback: rolls back cron registrations and error handlers on plugin failure",
    adapted: "The cron savepoint snapshots errorHandler and restores it on rollback.",
  },
  {
    id: "cron-feature-savepoint-hooks",
    file: "middleware/cron.ts",
    find: "        created.hooksInstalled = hooksInstalled",
    replace: "        void hooksInstalled",
    why: "Rolling back cron feature state leaves hooksInstalled true after app hooks were rolled back, so later cron plugins never reinstall lifecycle hooks.",
    killedBy: "plugin transactional rollback: rolls back cron registrations and error handlers on plugin failure",
    adapted: "The cron feature savepoint restores the hooksInstalled flag alongside scheduler entries.",
  },
  {
    id: "cron-feature-savepoint-scheduler",
    file: "middleware/cron.ts",
    find: "        restoreScheduler()",
    replace: "        void restoreScheduler",
    why: "The cron feature savepoint never invokes the scheduler rollback callback.",
    killedBy: "plugin transactional rollback: rolls back cron registrations and error handlers on plugin failure",
    adapted: "The cron feature savepoint captures CRON_SAVEPOINT and restores the scheduler in its rollback callback.",
  },
  {
    id: "cron-start-unref",
    file: "middleware/cron.ts",
    find: "        if (entry.unref) bunJob.unref()",
    replace: "        if (false) bunJob.unref()",
    why: "Cron jobs configured with unref: true keep the process alive because the Bun job is never unreferenced.",
    killedBy: "CronScheduler: starts, stops, restarts, and applies unref/ref and tz options",
    adapted: "start() applies unref() to each newly registered Bun job whose desired state is unref.",
  },
  {
    id: "plugin-builtin-health-id",
    file: "middleware/health.ts",
    find: '  return createBuiltInPlugin<App<any>, "mushiki/health">("mushiki/health", fn)',
    replace:
      '  return createBuiltInPlugin<App<any>, "mushiki/health">("mushiki/health-alt", fn)',
    why: "The health plugin loses its stable mushiki/health identity, breaking duplicate detection and built-in id policy.",
    killedBy: "built-in plugin identity policy: health, openApiDocs, and mcpEndpoint expose stable built-in ids",
    adapted: "health() constructs its identified plugin with the reserved mushiki/health id.",
  },
  {
    id: "plugin-builtin-openapi-id",
    file: "middleware/openapi-docs.ts",
    find: [
      '  return createBuiltInPlugin<OpenApiDocsApp, "mushiki/openapi-docs">(',
      '    "mushiki/openapi-docs",',
      "    fn,",
      "  )",
    ].join("\n"),
    replace: [
      '  return createBuiltInPlugin<OpenApiDocsApp, "mushiki/openapi-docs">(',
      '    "mushiki/openapi-docs-alt",',
      "    fn,",
      "  )",
    ].join("\n"),
    why: "The openApiDocs plugin loses its stable mushiki/openapi-docs identity, breaking duplicate detection and built-in id policy.",
    killedBy: "built-in plugin identity policy: health, openApiDocs, and mcpEndpoint expose stable built-in ids",
    adapted: "openApiDocs() constructs its identified plugin with the reserved mushiki/openapi-docs id.",
  },
  {
    id: "plugin-builtin-mcp-id",
    file: "middleware/mcp-endpoint.ts",
    find: [
      '  return createBuiltInPlugin<App<any>, "mushiki/mcp-endpoint">(',
      '    "mushiki/mcp-endpoint",',
      "    fn,",
      "  )",
    ].join("\n"),
    replace: [
      '  return createBuiltInPlugin<App<any>, "mushiki/mcp-endpoint">(',
      '    "mushiki/mcp-endpoint-alt",',
      "    fn,",
      "  )",
    ].join("\n"),
    why: "The mcpEndpoint plugin loses its stable mushiki/mcp-endpoint identity, breaking duplicate detection and built-in id policy.",
    killedBy: "built-in plugin identity policy: health, openApiDocs, and mcpEndpoint expose stable built-in ids",
    adapted: "mcpEndpoint() constructs its identified plugin with the reserved mushiki/mcp-endpoint id.",
  },
  {
    id: "root-export-leak",
    file: "index.ts",
    find: 'export { forkContext } from "./middleware/internal.ts"',
    replace:
      'export { forkContext, getFinalizeHook } from "./middleware/internal.ts"',
    why: "The core-only root entry leaks an internal middleware helper runtime export.",
    killedBy: "root export surface: root exposes core runtime exports only",
    adapted: "The root runtime export list is enforced as an exact set by root-exports.test.ts.",
  },
  {
    id: "root-export-drop",
    file: "index.ts",
    find: [
      "export {",
      "  abortableStream,",
      "  bindSignal,",
      "  onCancel,",
      "  onClose,",
      "  onFinish,",
      "  waitUntil,",
      '} from "./middleware/lifecycle.ts"',
    ].join("\n"),
    replace: [
      "export {",
      "  abortableStream,",
      "  onCancel,",
      "  onClose,",
      "  onFinish,",
      "  waitUntil,",
      '} from "./middleware/lifecycle.ts"',
    ].join("\n"),
    why: "The core-only root entry drops a required core runtime export.",
    killedBy: "root export surface: root exposes core runtime exports only",
    adapted: "bindSignal is part of the documented core lifecycle export surface.",
  },
  {
    id: "manifest-symbol-mapping",
    file: "scripts/manifest.ts",
    find: '  cron: "cron",',
    replace: '  cron: "cronPlugin",',
    why: "A middleware subpath manifest entry points at a symbol that the middleware module does not export.",
    killedBy: "root export surface: every middleware subpath still exports its public symbol",
    adapted: "root-exports.test.ts imports each manifest subpath and asserts its declared public symbol exists.",
  },
  {
    id: "manifest-entry-removed",
    file: "scripts/manifest.ts",
    find: '  cron: "cron",\n',
    replace: "",
    why: "Removing a middleware entry from the manifest silently drops its public subpath wiring.",
    killedBy: "root export surface: middleware manifest covers every runtime middleware module once",
    adapted: "root-exports.test.ts compares the manifest public+helper names against the actual middleware runtime files.",
  },
  {
    id: "package-export-wildcard",
    file: "package.json",
    find: '    "./package.json": "./package.json",',
    replace:
      '    "./package.json": "./package.json",\n    "./internal/*": "./middleware/*.ts",',
    why: "A wildcard package export leaks unlisted internal middleware subpaths.",
    killedBy: "root export surface: package exports match the manifest without wildcard leakage",
    adapted: "root-exports.test.ts asserts package.json#exports has exactly root, package.json, manifest middleware, and JSX subpaths.",
  },
  {
    id: "mcp-never-forward-base-set",
    file: "middleware/mcp-endpoint.ts",
    find: [
      "function isNeverForwardHeader(name: string): boolean {",
      '  return NEVER_FORWARD_HEADERS.has(name) || name.startsWith("x-forwarded-")',
      "}",
    ].join("\n"),
    replace: [
      "function isNeverForwardHeader(name: string): boolean {",
      '  return name.startsWith("x-forwarded-")',
      "}",
    ].join("\n"),
    why: "The MCP never-forward denylist only blocks x-forwarded-* names, allowing host, framing, content-type, and MCP session headers to be forwarded or set through arguments.",
    killedBy: "security regression: argument header denylist blocks forwarded/framing headers",
    adapted: "isNeverForwardHeader combines the fixed NEVER_FORWARD_HEADERS set with the x-forwarded-* prefix check.",
  },
  {
    id: "body-json-content-type-dispatch",
    file: "middleware/body.ts",
    find: [
      "  if (essenceIsJson(essence)) return JSON.parse(utf8Fatal.decode(buffer))",
      '  if (essence === "application/x-www-form-urlencoded") {',
    ].join("\n"),
    replace: [
      "  if (true) return JSON.parse(utf8Fatal.decode(buffer))",
      '  if (essence === "application/x-www-form-urlencoded") {',
    ].join("\n"),
    why: "The live body parser treats every content type as JSON, breaking text/form bodies and content-type dispatch.",
    killedBy: "body: treats text bodies as strings",
    adapted: "parse() dispatches on essenceIsJson before form/text decoding.",
  },
  {
    id: "body-verify-required",
    file: "middleware/body.ts",
    find: "  if (verify === undefined) {",
    replace: "  if (true) {",
    why: "createFinish always takes the no-verify branch, silently accepting bodies that body({ verify }) should reject.",
    killedBy: "body raw and verify: verify returning false rejects before parse and handler with no partial state",
    adapted: "createFinish selects the verify pipeline whenever a verify callback was configured.",
  },
]

const ROOT = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "")

type Args = {
  list: boolean
  only: string[] | null
  max: number | null
  jobs: number
  timeoutMs: number
  threshold: number
  json: string | null
  skipBaseline: boolean
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    list: false,
    only: null,
    max: null,
    jobs: 2,
    timeoutMs: Number(process.env.MUTATION_TIMEOUT_MS ?? 30_000),
    threshold: Number(process.env.MUTATION_THRESHOLD ?? 0.9),
    json: null,
    skipBaseline: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const next = () => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      return value
    }
    if (arg === "--list") args.list = true
    else if (arg === "--skip-baseline") args.skipBaseline = true
    else if (arg === "--only") (args.only ??= []).push(...next().split(","))
    else if (arg === "--max") args.max = Number(next())
    else if (arg === "--jobs") args.jobs = Math.max(1, Number(next()))
    else if (arg === "--timeout") args.timeoutMs = Number(next())
    else if (arg === "--threshold") args.threshold = Number(next())
    else if (arg === "--json") args.json = next()
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: bun scripts/mutation.ts [--list] [--only id,...] [--max n] " +
          "[--jobs n] [--timeout ms] [--threshold 0..1] [--json path] [--skip-baseline]",
      )
      process.exit(0)
    } else throw new Error(`unknown argument: ${arg}`)
  }
  if (!(args.threshold >= 0 && args.threshold <= 1)) {
    throw new Error(`--threshold must be within 0..1, got ${args.threshold}`)
  }
  return args
}

/** Every mutant's find string must occur exactly once in the real source. */
async function validate(mutants: Mutant[]): Promise<{ problems: string[]; autoResolved: Mutant[] }> {
  const problems: string[] = []
  const autoResolved: Mutant[] = []
  const cache = new Map<string, string>()
  const ids = new Set<string>()
  const edits = new Set<string>()
  for (const mutant of mutants) {
    if (ids.has(mutant.id)) problems.push(`${mutant.id}: duplicate mutant id`)
    ids.add(mutant.id)
    if (mutant.find === mutant.replace) problems.push(`${mutant.id}: find and replace are identical`)
    const editKey = `${mutant.file}\0${mutant.find}`
    if (edits.has(editKey)) problems.push(`${mutant.id}: duplicate find string for ${mutant.file}`)
    edits.add(editKey)
    let source = cache.get(mutant.file)
    if (source === undefined) {
      try {
        source = await Bun.file(`${ROOT}/${mutant.file}`).text()
      } catch {
        problems.push(`${mutant.id}: cannot read ${mutant.file}`)
        continue
      }
      cache.set(mutant.file, source)
    }
    const resolution = resolveAnchor(source, mutant.find, mutant.replace)
    if (resolution.ok) {
      if (resolution.mode === "normalized") autoResolved.push(mutant)
      continue
    }
    const preview = JSON.stringify(mutant.find.slice(0, 80))
    if (resolution.reason === "identical") {
      if (mutant.find !== mutant.replace) {
        problems.push(
          `${mutant.id}: replacement is identical to matched source in ${mutant.file}: ${JSON.stringify(mutant.replace.slice(0, 80))}`,
        )
      }
    } else if (resolution.reason === "unsafe-replacement") {
      problems.push(
        `${mutant.id}: find string matched after normalized indentation matching in ${mutant.file}, but replacement cannot preserve indentation safely (${resolution.detail}): ${preview}`,
      )
    } else if (resolution.reason === "ambiguous-normalized") {
      problems.push(
        `${mutant.id}: find string occurs ${resolution.occurrences} times after normalized indentation matching in ${mutant.file} (expected 1): ${preview}`,
      )
    } else {
      problems.push(
        `${mutant.id}: find string occurs ${resolution.occurrences} times in ${mutant.file} (expected 1): ${preview}`,
      )
    }
  }
  return { problems, autoResolved }
}

function copyTree(): string {
  const tmp = process.env.TMPDIR ?? process.env.TMP ?? process.env.TEMP ?? "/tmp"
  const dir = `${tmp.replace(/[\\/]+$/, "")}/mushiki-mutation-${crypto.randomUUID()}`
  Bun.spawnSync(["mkdir", "-p", dir])
  const archive = Bun.spawnSync(
    [
      "tar",
      "-C",
      ROOT,
      "--exclude=node_modules",
      "--exclude=.git",
      "-cf",
      "-",
      ".",
    ],
    { stdout: "pipe" },
  )
  if (archive.exitCode !== 0) {
    Bun.spawnSync(["rm", "-rf", dir])
    throw new Error("failed to archive the source tree for mutation testing")
  }
  const extract = Bun.spawnSync(["tar", "-C", dir, "-xf", "-"], { stdin: archive.stdout })
  if (extract.exitCode !== 0) {
    Bun.spawnSync(["rm", "-rf", dir])
    throw new Error("failed to extract the source tree for mutation testing")
  }
  // Reuse the installed dev dependencies (fast-check, typescript, @types/bun)
  // without copying node_modules into every mutant tree.
  const link = Bun.spawnSync(["ln", "-s", `${ROOT}/node_modules`, `${dir}/node_modules`])
  if (link.exitCode !== 0) {
    removeTree(dir)
    throw new Error("failed to link node_modules into the mutation test tree")
  }
  return dir
}

function removeTree(dir: string): void {
  Bun.spawnSync(["rm", "-rf", dir])
}

type RunResult = { exitCode: number; output: string; timedOut: boolean; ms: number }

async function runTests(dir: string, timeoutMs: number): Promise<RunResult> {
  const started = performance.now()
  const proc = Bun.spawn(["bun", "test", "--bail=1"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill()
  }, timeoutMs)
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  return {
    exitCode,
    output: stdout + stderr,
    timedOut,
    ms: performance.now() - started,
  }
}

/** First failing test name in bun test output, for the report. */
function firstFailure(output: string): string | undefined {
  const match = output.match(/\(fail\) (.+)/)
  return match?.[1]?.trim()
}

type Outcome = {
  mutant: Mutant
  status: "killed" | "survived" | "timeout"
  ms: number
  killedByActual?: string
}

async function runMutant(mutant: Mutant, timeoutMs: number): Promise<Outcome> {
  const dir = copyTree()
  try {
    const path = `${dir}/${mutant.file}`
    const source = await Bun.file(path).text()
    const applied = applyAnchor(source, mutant.find, mutant.replace)
    if (!applied.ok) {
      throw new Error(`failed to apply mutant ${mutant.id}: ${applied.reason}`)
    }
    await Bun.write(path, applied.source)
    const result = await runTests(dir, timeoutMs)
    if (result.timedOut) return { mutant, status: "timeout", ms: result.ms }
    if (result.exitCode !== 0) {
      return {
        mutant,
        status: "killed",
        ms: result.ms,
        killedByActual: firstFailure(result.output),
      }
    }
    return { mutant, status: "survived", ms: result.ms }
  } finally {
    removeTree(dir)
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))

  let selected = MUTANTS
  if (args.only) {
    const wanted = args.only
    selected = MUTANTS.filter((m) => wanted.some((w) => m.id === w || m.id.includes(w)))
    if (selected.length === 0) throw new Error(`--only matched no mutants: ${wanted.join(",")}`)
  }
  if (args.max !== null) selected = selected.slice(0, args.max)

  const { problems, autoResolved } = await validate(selected)
  if (problems.length > 0) {
    console.error("stale mutants (source changed; update scripts/mutation.ts):")
    for (const problem of problems) console.error(`  ${problem}`)
    process.exit(2)
  }
  if (autoResolved.length > 0) {
    console.error(
      `auto-resolved ${autoResolved.length} stale anchor(s) via normalized indentation matching:`,
    )
    for (const m of autoResolved) console.error(`  ${m.id} (${m.file})`)
  }

  if (args.list) {
    for (const m of selected) console.log(`${m.id}\t${m.file}\t${m.why}`)
    const suffix =
      autoResolved.length > 0
        ? ` (${autoResolved.length} auto-resolved via normalized matching)`
        : ""
    console.log(`\n${selected.length} mutants, all find strings unique in source${suffix}`)
    return
  }

  if (!args.skipBaseline) {
    const dir = copyTree()
    try {
      const baseline = await runTests(dir, args.timeoutMs)
      if (baseline.exitCode !== 0 || baseline.timedOut) {
        console.error("baseline test suite does not pass; mutation score would be meaningless")
        console.error(baseline.output.slice(-2000))
        process.exit(2)
      }
      console.log(`baseline: suite passes (${(baseline.ms / 1000).toFixed(1)}s)`)
    } finally {
      removeTree(dir)
    }
  }

  const outcomes: Outcome[] = new Array(selected.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(args.jobs, selected.length) }, async () => {
    while (cursor < selected.length) {
      const index = cursor++
      const outcome = await runMutant(selected[index]!, args.timeoutMs)
      outcomes[index] = outcome
      const mark =
        outcome.status === "killed" ? "killed  " : outcome.status === "timeout" ? "timeout " : "SURVIVED"
      console.log(
        `[${index + 1}/${selected.length}] ${mark} ${outcome.mutant.id} (${(outcome.ms / 1000).toFixed(1)}s)` +
          (outcome.killedByActual ? ` — ${outcome.killedByActual}` : ""),
      )
    }
  })
  await Promise.all(workers)

  const killed = outcomes.filter((o) => o.status === "killed").length
  const timeouts = outcomes.filter((o) => o.status === "timeout").length
  const survivors = outcomes.filter((o) => o.status === "survived")
  const score = (killed + timeouts) / outcomes.length

  console.log(
    `\nmutation score: ${killed + timeouts}/${outcomes.length} killed ` +
      `(${(score * 100).toFixed(1)}%, ${timeouts} by timeout), threshold ${(args.threshold * 100).toFixed(1)}%`,
  )
  if (survivors.length > 0) {
    console.log("\nsurvivors (test gaps):")
    for (const { mutant } of survivors) {
      console.log(`  ${mutant.id} (${mutant.file}): ${mutant.why}`)
      console.log(`    expected killer: ${mutant.killedBy}`)
    }
  }

  if (args.json) {
    await Bun.write(
      args.json,
      JSON.stringify(
        {
          score,
          threshold: args.threshold,
          total: outcomes.length,
          killed,
          timeouts,
          survived: survivors.length,
          results: outcomes.map((o) => ({
            id: o.mutant.id,
            file: o.mutant.file,
            status: o.status,
            ms: Math.round(o.ms),
            killedByActual: o.killedByActual ?? null,
            why: o.mutant.why,
          })),
        },
        null,
        2,
      ) + "\n",
    )
    console.log(`\nwrote ${args.json}`)
  }

  if (score < args.threshold) {
    console.error(`mutation score ${(score * 100).toFixed(1)}% is below threshold`)
    process.exit(1)
  }
}

await main()
