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
    find: "return new Response(bytes, {",
    replace: "return new Response(null, {",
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
      "    const out = new Response(response.body, response)",
      "    const headers = out.headers",
      "    for (let i = 0; i < toSet.length; i++) {",
      "      const entry = toSet[i]!",
      "      if (!headers.has(entry[0])) headers.set(entry[0], entry[1])",
      "    }",
    ].join("\n"),
    replace: [
      "    const out = new Response(response.body, response)",
      "    const headers = out.headers",
      "    for (let i = 0; i < toSet.length; i++) {",
      "      const entry = toSet[i]!",
      "      headers.set(entry[0], entry[1])",
      "    }",
    ].join("\n"),
    why: "Helmet overwrites security headers the handler set deliberately instead of only filling gaps.",
    killedBy: "helmet does not overwrite handler-set headers",
    adapted: "There is no shared Headers object to alias (values are precomputed); the equivalent header-integrity guard is the has() check.",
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
    find: "params ? { ...params } : null,",
    replace: "null,",
    why: "Route params never reach the handler context.",
    killedBy: "route params are exposed on ctx.params",
    adapted: "Bun's router owns matching and percent-decoding; the core only clones req.params into ctx, so the mutant drops that propagation.",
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
      '    if (xPoweredBy && headers.has("x-powered-by")) headers.delete("x-powered-by")',
      "    processed.add(out)",
      "    return out",
    ].join("\n"),
    replace: [
      '    if (false && headers.has("x-powered-by")) headers.delete("x-powered-by")',
      "    processed.add(out)",
      "    return out",
    ].join("\n"),
    why: "X-Powered-By is left on responses, advertising the stack.",
    killedBy: "helmet: X-Powered-By is removed by default",
    adapted: "No shared Headers object exists (see M14); this probes another header-integrity line in the same block.",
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
      "--exclude=.github",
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
