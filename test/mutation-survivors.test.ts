/**
 * Regression tests for mutation survivors (see scripts/mutation.ts).
 * Each test targets the exact guard its mutant removes; the mutant id is
 * noted above the test so a future survivor report maps back here.
 */
import { describe, expect, test } from "bun:test"
import { createApp, type BodyState, type SessionRecord, type SessionState, type SessionStore } from "../index.ts"
import { body } from "../middleware/body.ts"
import { makeContext, resolveInitialState } from "../middleware/core.ts"
import { memoryStore, rateLimit } from "../middleware/rate-limit.ts"
import { session } from "../middleware/session.ts"
import { createClock } from "./helpers.ts"

const SECRET = "test-secret-with-plenty-of-entropy-0123456789"

describe("mutation survivors", () => {
  // Mutant: session-destroy-cookie-resurrection. The in-process tombstone
  // masks a missing store.destroy() for replay through this instance, so
  // only a custom store can observe that destroy() never reached it (a
  // shared/external store would keep the session alive elsewhere).
  test("session destroy calls store.destroy (custom store assertion)", async () => {
    const records = new Map<string, SessionRecord>()
    const destroyedIds: string[] = []
    const store: SessionStore = {
      get: (id) => records.get(id),
      set: (id, record) => {
        records.set(id, record)
      },
      destroy: (id) => {
        destroyedIds.push(id)
        records.delete(id)
      },
    }
    type Data = { userId?: string }
    const app = createApp<SessionState<Data>>()
      .use(session<Data>({ secret: SECRET, store, cookie: { secure: false } }))
      .post("/login", ({ state }) => {
        state.session!.data.userId = "u1"
        return Response.json({ id: state.session!.id })
      })
      .post("/logout", async ({ state }) => {
        await state.session!.destroy()
        return new Response("ok")
      })

    const login = await app.request("/login", { method: "POST" })
    const { id } = (await login.json()) as { id: string }
    const cookie = login.headers.getSetCookie()[0]!.split(";")[0]!
    expect(records.has(id)).toBe(true)
    expect(destroyedIds).toEqual([])

    const logout = await app.request("/logout", {
      method: "POST",
      headers: { cookie },
    })
    expect(logout.status).toBe(200)
    // Assert before any further request with the cookie: a later request
    // would hit the tombstone path, which destroys in the store itself
    // and would mask a destroy() that never called store.destroy().
    expect(destroyedIds).toEqual([id])
    expect(records.has(id)).toBe(false)
  })

  // Mutant: body-limit-infinity. Other body tests pass an explicit small
  // limit, so the default (1 MiB) needs its own over-limit payload.
  test("body: default limit rejects oversized payloads", async () => {
    const app = createApp<BodyState>()
      .use(body())
      .post("/echo", ({ state }) =>
        Response.json({ length: (state.body as string).length }),
      )
    const post = (payload: string) =>
      app.request("/echo", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: payload,
      })

    const atLimit = await post("x".repeat(1024 * 1024))
    expect(atLimit.status).toBe(200)
    expect(await atLimit.json()).toEqual({ length: 1024 * 1024 })

    const overLimit = await post("x".repeat(1024 * 1024 + 1))
    expect(overLimit.status).toBe(413)
  })

  // Mutant: rate-limit-no-cleanup. The sweep (every 1024 incr() calls)
  // is otherwise unobservable: an expired bucket resets on its next
  // incr() anyway, and cap eviction sacrifices soonest-expiring buckets
  // first, so stale buckets shield live ones. Rewinding the fake clock
  // after the sweep makes deletion observable — a bucket that survived
  // the sweep is live again at the rewound time and keeps its count,
  // while a swept bucket starts fresh.
  test("rate-limit: expired buckets are swept", async () => {
    const clock = createClock(100_000)
    const restore = clock.install()
    try {
      const store = memoryStore()
      const first = await store.incr("victim", 10_000)
      expect(first).toEqual({ count: 1, resetAt: 110_000 })

      // Victim expires; filler calls bring the total to 1024 so the
      // periodic sweep runs (on the last filler call, before its lookup).
      clock.set(120_000)
      for (let i = 0; i < 1023; i++) {
        await store.incr("filler", 60_000)
      }

      clock.set(105_000)
      const after = await store.incr("victim", 10_000)
      expect(after).toEqual({ count: 1, resetAt: 115_000 })
    } finally {
      restore()
    }
  })

  // Mutant: rate-limit-trust-xff. Single-entry XFF headers cannot tell
  // first-entry keying from last-entry keying; vary each end separately.
  test("rate-limit: trustForwardedFor keys on the first XFF entry", async () => {
    const app = createApp()
      .use(rateLimit({ windowMs: 60_000, limit: 1, trustForwardedFor: true }))
      .get("/", () => new Response("ok"))
    const get = (xff: string) =>
      app.request("/", { headers: { "x-forwarded-for": xff } })

    expect((await get("1.1.1.1, 2.2.2.2")).status).toBe(200)
    // Same first entry, different last entry: same bucket.
    expect((await get("1.1.1.1, 9.9.9.9")).status).toBe(429)
    // Different first entry, same last entry: different bucket.
    expect((await get("3.3.3.3, 2.2.2.2")).status).toBe(200)
  })

  // Mutant: M29. App routes use rootMakeContext, so the shared core
  // makeContext path needs its own route-param cloning assertion.
  test("core makeContext clones route params onto ctx.params", () => {
    const req = new Request("http://localhost/u/42")
    ;(req as any).params = { id: "42" }
    const ctx = makeContext(
      req,
      undefined,
      resolveInitialState(),
      true,
      "/u/:id",
    )
    expect(ctx.params).toEqual({ id: "42" })
    ctx.params.id = "changed"
    expect((req as any).params.id).toBe("42")
  })
})
