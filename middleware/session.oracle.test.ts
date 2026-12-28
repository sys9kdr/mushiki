import { describe, expect, test } from "bun:test"
import { type SessionRecord, type SessionStore } from "../index.ts"
import { memorySessionStore, session } from "./session.ts"

const SECRET = "oracle-secret-with-plenty-of-entropy-0123456789"
const OLD_SECRET = "old-secret-also-with-plenty-of-entropy-987654321"

function makeCtx(cookie?: string): any {
  return {
    req: new Request("https://example.com/", {
      headers: cookie ? { cookie } : undefined,
    }),
    params: {},
    state: {},
  }
}

/** Run the middleware once; handler receives ctx.state.session. */
async function run(
  mw: ReturnType<typeof session>,
  cookie: string | undefined,
  handler: (session: any) => void | Promise<void> = () => {},
): Promise<{ res: Response; session: any; setCookie: string | null }> {
  const ctx = makeCtx(cookie)
  const res = await mw(ctx, async (c: any) => {
    await handler(c.state.session)
    return new Response("ok")
  })
  return { res, session: ctx.state.session, setCookie: res.headers.getSetCookie()[0] ?? null }
}

function pair(setCookie: string): string {
  return setCookie.split(";")[0]!
}

async function withClock<T>(
  start: number,
  fn: (advance: (ms: number) => void) => Promise<T>,
): Promise<T> {
  const realNow = Date.now
  let now = start
  ;(Date as any).now = () => now
  try {
    return await fn((ms) => {
      now += ms
    })
  } finally {
    ;(Date as any).now = realNow
  }
}

describe("session oracle", () => {
  test("secret is required and must be strong", () => {
    expect(() => session({} as any)).toThrow(TypeError)
    expect(() => session({ secret: "" })).toThrow(TypeError)
    expect(() => session({ secret: [] })).toThrow(TypeError)
    expect(() => session({ secret: "short-but-varied-123" })).toThrow(TypeError)
    expect(() => session({ secret: "a".repeat(64) })).toThrow(TypeError)
    expect(() => session({ secret: "abc".repeat(16) })).toThrow(TypeError)
    expect(() => session({ secret: [SECRET, "weak"] })).toThrow(TypeError)
    expect(() => session({ secret: SECRET })).not.toThrow()
    // 32 bytes via multibyte characters counts bytes, not chars.
    expect(() => session({ secret: "éàüñçßøåæœ".repeat(2) })).not.toThrow()
  })

  test("invalid options throw at construction", () => {
    expect(() => session(null as any)).toThrow(TypeError)
    expect(() => session({ secret: SECRET, name: "bad name" })).toThrow(TypeError)
    expect(() => session({ secret: SECRET, maxAge: 0 })).toThrow(TypeError)
    expect(() => session({ secret: SECRET, maxAge: NaN })).toThrow(TypeError)
    expect(() => session({ secret: SECRET, rolling: "yes" as any })).toThrow(TypeError)
    expect(() => session({ secret: SECRET, store: {} as any })).toThrow(TypeError)
    // SameSite=None without Secure, and __Host- prefix violations, fail fast.
    expect(() =>
      session({ secret: SECRET, cookie: { sameSite: "none", secure: false } }),
    ).toThrow(TypeError)
    expect(() => session({ secret: SECRET, name: "__Host-sid", cookie: { secure: false } })).toThrow(
      TypeError,
    )
    expect(() => session({ secret: SECRET, name: "__Host-sid" })).not.toThrow()
  })

  test("tampered signature or id yields a fresh anonymous session, not the data", async () => {
    const mw = session({ secret: SECRET, cookie: { secure: false } })
    const first = await run(mw, undefined, (s) => {
      s.data.userId = "u1"
    })
    const good = pair(first.setCookie!)
    const [name, value] = good.split("=") as [string, string]
    const [id, sig] = value.split(".") as [string, string]

    const flip = (text: string) => (text[0] === "A" ? "B" : "A") + text.slice(1)
    for (const forged of [
      `${name}=${id}.${flip(sig)}`,
      `${name}=${flip(id)}.${sig}`,
      `${name}=${id}`,
      `${name}=${id}.`,
      `${name}=.${sig}`,
      `${name}=garbage`,
      `${name}=${id}.${sig}extra`,
    ]) {
      const attempt = await run(mw, forged)
      expect(attempt.session.isNew).toBe(true)
      expect(attempt.session.data.userId).toBeUndefined()
      expect(attempt.session.id).not.toBe(id)
    }
    // The genuine cookie still works.
    const genuine = await run(mw, good)
    expect(genuine.session.data.userId).toBe("u1")
    expect(genuine.session.isNew).toBe(false)
  })

  test("attacker-planted unsigned id is never adopted (fixation)", async () => {
    const mw = session({ secret: SECRET, cookie: { secure: false } })
    const planted = "A".repeat(43)
    const attempt = await run(mw, `sid=${planted}.${"B".repeat(43)}`, (s) => {
      s.data.userId = "victim"
    })
    expect(attempt.session.id).not.toBe(planted)
    // And the planted value never becomes a valid session afterwards.
    const again = await run(mw, `sid=${planted}.${"B".repeat(43)}`)
    expect(again.session.data.userId).toBeUndefined()
  })

  test("validly signed but unknown id (store miss) starts fresh", async () => {
    const storeA = memorySessionStore()
    const mwA = session({ secret: SECRET, store: storeA, cookie: { secure: false } })
    const first = await run(mwA, undefined, (s) => {
      s.data.userId = "u1"
    })
    // Same secret, different (empty) store: signature verifies, no record.
    const mwB = session({ secret: SECRET, cookie: { secure: false } })
    const attempt = await run(mwB, pair(first.setCookie!))
    expect(attempt.session.isNew).toBe(true)
    expect(attempt.session.data.userId).toBeUndefined()
  })

  test("regenerate keeps data, kills the old id, issues a new cookie", async () => {
    const mw = session({ secret: SECRET, cookie: { secure: false } })
    const first = await run(mw, undefined, (s) => {
      s.data.cart = ["book"]
    })
    const oldCookie = pair(first.setCookie!)

    const second = await run(mw, oldCookie, async (s) => {
      await s.regenerate()
    })
    expect(second.session.id).not.toBe(first.session.id)
    expect(second.session.data.cart).toEqual(["book"])
    expect(second.setCookie).toContain(`sid=${second.session.id}.`)

    const withOld = await run(mw, oldCookie)
    expect(withOld.session.data.cart).toBeUndefined()
    const withNew = await run(mw, pair(second.setCookie!))
    expect(withNew.session.data.cart).toEqual(["book"])
  })

  test("absolute expiry: data writes do not extend lifetime without rolling", async () => {
    await withClock(1_000_000, async (advance) => {
      const mw = session({ secret: SECRET, maxAge: 60, cookie: { secure: false } })
      const first = await run(mw, undefined, (s) => {
        s.data.userId = "u1"
      })
      const cookie = pair(first.setCookie!)

      advance(50_000)
      const write = await run(mw, cookie, (s) => {
        s.data.count = 2
      })
      expect(write.session.data.userId).toBe("u1")
      expect(write.setCookie).toBeNull() // no re-issue, expiry unchanged

      advance(11_000) // past the original 60s
      const expired = await run(mw, cookie)
      expect(expired.session.isNew).toBe(true)
      expect(expired.session.data.userId).toBeUndefined()
    })
  })

  test("rolling extends expiry and re-issues the cookie on each request", async () => {
    await withClock(1_000_000, async (advance) => {
      const mw = session({
        secret: SECRET,
        maxAge: 60,
        rolling: true,
        cookie: { secure: false },
      })
      const first = await run(mw, undefined, (s) => {
        s.data.userId = "u1"
      })
      let cookie = pair(first.setCookie!)

      advance(50_000)
      const second = await run(mw, cookie)
      expect(second.session.data.userId).toBe("u1")
      expect(second.setCookie).toContain("Max-Age=60")
      cookie = pair(second.setCookie!)

      advance(50_000) // 100s from creation, 50s from last touch
      const third = await run(mw, cookie)
      expect(third.session.data.userId).toBe("u1")

      advance(61_000) // idle past maxAge
      const expired = await run(mw, cookie)
      expect(expired.session.data.userId).toBeUndefined()
    })
  })

  test("secret rotation: old cookie verifies and is re-issued under the new secret", async () => {
    const store = memorySessionStore()
    const before = session({ secret: OLD_SECRET, store, cookie: { secure: false } })
    const first = await run(before, undefined, (s) => {
      s.data.userId = "u1"
    })
    const oldCookie = pair(first.setCookie!)

    const rotating = session({ secret: [SECRET, OLD_SECRET], store, cookie: { secure: false } })
    const migrated = await run(rotating, oldCookie)
    expect(migrated.session.data.userId).toBe("u1")
    expect(migrated.setCookie).not.toBeNull()
    expect(pair(migrated.setCookie!)).not.toBe(oldCookie)

    // After rotation completes (old secret dropped) the new cookie works,
    // the old one does not.
    const after = session({ secret: SECRET, store, cookie: { secure: false } })
    expect((await run(after, pair(migrated.setCookie!))).session.data.userId).toBe("u1")
    expect((await run(after, oldCookie)).session.data.userId).toBeUndefined()
  })

  test("destroy clears data, expires cookie, and wins over later writes", async () => {
    const mw = session({ secret: SECRET, cookie: { secure: false } })
    const first = await run(mw, undefined, (s) => {
      s.data.userId = "u1"
    })
    const cookie = pair(first.setCookie!)

    const destroyed = await run(mw, cookie, async (s) => {
      await s.destroy()
      s.data.userId = "zombie"
    })
    expect(destroyed.setCookie).toContain("sid=;")
    expect(destroyed.setCookie).toContain("Max-Age=0")
    expect((await run(mw, cookie)).session.data.userId).toBeUndefined()
  })

  test("data mutation, deletion, and reassignment are persisted; untouched is not rewritten", async () => {
    let sets = 0
    const inner = memorySessionStore()
    const counting: SessionStore = {
      get: (id) => inner.get(id),
      set: (id, record) => {
        sets++
        return inner.set(id, record)
      },
      destroy: (id) => inner.destroy(id),
    }
    const mw = session({ secret: SECRET, store: counting, cookie: { secure: false } })
    const first = await run(mw, undefined, (s) => {
      s.data = { nested: { n: 1 }, gone: true }
    })
    const cookie = pair(first.setCookie!)
    expect(sets).toBe(1)

    await run(mw, cookie) // read-only: no rewrite
    expect(sets).toBe(1)

    await run(mw, cookie, (s) => {
      s.data.nested.n = 2
      delete s.data.gone
    })
    expect(sets).toBe(2)
    const check = await run(mw, cookie)
    expect(check.session.data).toEqual({ nested: { n: 2 } })
  })

  test("in-place mutations of structured-cloneable builtins are detected and persisted", async () => {
    let sets = 0
    const inner = memorySessionStore()
    const store: SessionStore = {
      get: (id) => inner.get(id),
      set: (id, record) => {
        sets++
        return inner.set(id, record)
      },
      destroy: (id) => inner.destroy(id),
    }
    const mw = session({ secret: SECRET, store, cookie: { secure: false } })
    const first = await run(mw, undefined, (s) => {
      s.data.date = new Date(1000)
      s.data.map = new Map<string, number>([["a", 1]])
      s.data.set = new Set<string>(["a"])
      s.data.regex = /a/g
      s.data.buffer = new Uint8Array([1, 2, 3]).buffer
      s.data.typed = new Uint8Array([4, 5, 6])
      s.data.view = new DataView(new Uint8Array([7, 8, 9]).buffer)
    })
    const cookie = pair(first.setCookie!)
    expect(sets).toBe(1)

    await run(mw, cookie) // untouched builtins are not rewritten
    expect(sets).toBe(1)

    await run(mw, cookie, (s) => {
      s.data.date.setTime(2000)
      s.data.map.set("b", 2)
      s.data.set.add("b")
      new Uint8Array(s.data.buffer)[0] = 9
      s.data.typed[1] = 8
      s.data.view.setUint8(2, 0)
    })
    expect(sets).toBe(2)
    const check = await run(mw, cookie)
    expect(check.session.data.date.getTime()).toBe(2000)
    expect([...check.session.data.map.entries()]).toEqual([["a", 1], ["b", 2]])
    expect([...check.session.data.set]).toEqual(["a", "b"])
    expect(new Uint8Array(check.session.data.buffer)[0]).toBe(9)
    expect([...check.session.data.typed]).toEqual([4, 8, 6])
    expect(check.session.data.view.getUint8(2)).toBe(0)

    await run(mw, cookie, (s) => {
      s.data.regex.lastIndex = 1
    })
    expect(sets).toBe(3)
    await run(mw, cookie, (s) => {
      s.data.regex = /b/i
    })
    expect(sets).toBe(4)
    const checkRegex = await run(mw, cookie)
    expect(checkRegex.session.data.regex.source).toBe("b")
    expect(checkRegex.session.data.regex.flags).toBe("i")
  })

  test("stored data is isolated from handler mutation by reference", async () => {
    const mw = session({ secret: SECRET, cookie: { secure: false } })
    const first = await run(mw, undefined, (s) => {
      s.data.list = ["a"]
    })
    const cookie = pair(first.setCookie!)
    // Mutate then restore to the snapshot value: no write should occur,
    // and the stored copy must not have been mutated through the reference.
    await run(mw, cookie, (s) => {
      s.data.list.push("b")
      s.data.list.pop()
    })
    expect((await run(mw, cookie)).session.data.list).toEqual(["a"])
  })

  test("custom async store is honored", async () => {
    const records = new Map<string, SessionRecord>()
    const store: SessionStore = {
      async get(id) {
        return records.get(id)
      },
      async set(id, record) {
        records.set(id, record)
      },
      async destroy(id) {
        records.delete(id)
      },
    }
    const mw = session({ secret: SECRET, store, cookie: { secure: false } })
    const first = await run(mw, undefined, (s) => {
      s.data.userId = "u1"
    })
    expect(records.size).toBe(1)
    expect((await run(mw, pair(first.setCookie!))).session.data.userId).toBe("u1")
  })

  test("custom async store supports regenerate, destroy, expired cleanup, and tombstones", async () => {
    const records = new Map<string, SessionRecord>()
    const store: SessionStore = {
      async get(id) {
        return records.get(id)
      },
      async set(id, record) {
        records.set(id, record)
      },
      async destroy(id) {
        records.delete(id)
      },
    }
    const mw = session({ secret: SECRET, store, cookie: { secure: false } })
    const first = await run(mw, undefined, (s) => {
      s.data.userId = "u1"
    })
    const firstCookie = pair(first.setCookie!)
    const regenerated = await run(mw, firstCookie, async (s) => {
      await s.regenerate()
    })
    expect(regenerated.session.id).not.toBe(first.session.id)
    expect(regenerated.session.data.userId).toBe("u1")
    expect(records.has(first.session.id)).toBe(false)

    const destroyed = await run(mw, pair(regenerated.setCookie!), async (s) => {
      await s.destroy()
    })
    expect(destroyed.setCookie).toContain("Max-Age=0")
    expect(records.has(regenerated.session.id)).toBe(false)

    // A tombstoned cookie triggers the async store cleanup before starting fresh.
    const afterTombstone = await run(mw, pair(regenerated.setCookie!))
    expect(afterTombstone.session.isNew).toBe(true)
    expect(afterTombstone.session.data.userId).toBeUndefined()

    const stale = await run(mw, undefined, (s) => {
      s.data.userId = "stale"
    })
    const staleCookie = pair(stale.setCookie!)
    const staleRecord = records.get(stale.session.id)!
    records.set(stale.session.id, {
      data: staleRecord.data,
      expiresAt: Date.now() - 1000,
    })
    const fresh = await run(mw, staleCookie)
    expect(fresh.session.isNew).toBe(true)
    expect(fresh.session.data.userId).toBeUndefined()
    expect(records.has(stale.session.id)).toBe(false)
  })

  test("malformed store record is discarded, not trusted", async () => {
    const store: SessionStore = {
      get: () => ({ data: "evil" as any, expiresAt: Date.now() + 60_000 }),
      set: () => {},
      destroy: () => {},
    }
    // Need a validly signed cookie first.
    const issuer = session({ secret: SECRET, cookie: { secure: false } })
    const first = await run(issuer, undefined, (s) => {
      s.data.userId = "u1"
    })
    const mw = session({ secret: SECRET, store, cookie: { secure: false } })
    const attempt = await run(mw, pair(first.setCookie!))
    expect(attempt.session.isNew).toBe(true)
    expect(attempt.session.data).toEqual({})
  })

  test("memorySessionStore expires, clones, and bounds entries", async () => {
    const store = memorySessionStore({ maxEntries: 3 })
    await withClock(1_000_000, async (advance) => {
      store.set("a", { data: { n: 1 }, expiresAt: 1_060_000 })
      const read = (await store.get("a"))!
      read.data.n = 99
      expect((await store.get("a"))!.data.n).toBe(1) // clone isolation
      advance(61_000)
      expect(await store.get("a")).toBeUndefined()
    })

    for (let i = 0; i < 10; i++) {
      store.set(`id-${i}`, { data: {}, expiresAt: Date.now() + (i + 1) * 1000 })
    }
    // Cap holds: soonest-expiring evicted, latest survive.
    expect(await store.get("id-9")).toBeDefined()
    expect(await store.get("id-0")).toBeUndefined()
    expect(() => memorySessionStore({ maxEntries: 0 })).toThrow(TypeError)
  })

  test("session ids are unique 43-char base64url", async () => {
    const mw = session({ secret: SECRET, saveUninitialized: true, cookie: { secure: false } })
    const ids = new Set<string>()
    for (let i = 0; i < 50; i++) {
      const { session: s } = await run(mw, undefined)
      expect(s.id).toMatch(/^[A-Za-z0-9_-]{43}$/)
      ids.add(s.id)
    }
    expect(ids.size).toBe(50)
  })

  test("duplicate session cookie occurrences adopt neither (cookie tossing)", async () => {
    const store = memorySessionStore()
    const mw = session({ secret: SECRET, store, cookie: { secure: false } })
    const attacker = await run(mw, undefined, (s) => { s.data.user = "attacker" })
    const victim = await run(mw, undefined, (s) => { s.data.user = "victim" })
    // Sibling-subdomain parent cookie sorts first; first-wins would
    // adopt the attacker's session.
    const dup = await run(mw, `${pair(attacker.setCookie!)}; ${pair(victim.setCookie!)}`)
    expect(dup.session.isNew).toBe(true)
    expect(dup.session.data.user).toBeUndefined()
  })

  test("concurrent in-flight request cannot resurrect a destroyed session", async () => {
    const store = memorySessionStore()
    const mw = session({ secret: SECRET, store, cookie: { secure: false } })
    const first = await run(mw, undefined, (s) => { s.data.user = "victim" })
    const cookie = pair(first.setCookie!)
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const inFlight = run(mw, cookie, async (s) => {
      await gate
      s.data.user = "victim-again"
    })
    await new Promise((r) => setTimeout(r, 10))
    await run(mw, cookie, async (s) => { await s.destroy() })
    release()
    const late = await inFlight
    expect(late.setCookie).toContain("Max-Age=0")
    const after = await run(mw, cookie)
    expect(after.session.isNew).toBe(true)
    expect(after.session.data.user).toBeUndefined()
  })

  test("custom store records are isolated from handler mutation and save clones", async () => {
    const issuer = session({ secret: SECRET, cookie: { secure: false } })
    const first = await run(issuer, undefined, (s) => {
      s.data.list = ["a"]
    })
    const cookie = pair(first.setCookie!)
    const sharedData = { list: ["a"] }
    let saved: SessionRecord | undefined
    const store: SessionStore = {
      get: () => ({ data: sharedData, expiresAt: Date.now() + 60_000 }),
      set: (_id, record) => {
        saved = record
      },
      destroy: () => {},
    }
    const mw = session({ secret: SECRET, store, cookie: { secure: false } })
    const result = await run(mw, cookie, (s) => {
      s.data.list.push("b")
    })
    expect(result.session.data.list).toEqual(["a", "b"])
    expect(sharedData.list).toEqual(["a"])
    expect(saved?.data).toEqual({ list: ["a", "b"] })
    expect(saved?.data).not.toBe(result.session.data)
  })

  test("memory store isolates stored data from retained handler references", async () => {
    const mw = session({ secret: SECRET, cookie: { secure: false } })
    let retained: any
    const first = await run(mw, undefined, (s) => {
      retained = s.data
      s.data.list = ["a"]
    })
    retained.list.push("b")
    const second = await run(mw, pair(first.setCookie!))
    expect(second.session.data.list).toEqual(["a"])
  })

  test("cyclic session data survives reload; non-cloneable data errors clearly", async () => {
    const mw = session({ secret: SECRET, cookie: { secure: false } })
    const first = await run(mw, undefined, (s) => { s.data.self = s.data; s.data.x = 1 })
    const reloaded = await run(mw, pair(first.setCookie!))
    expect(reloaded.res.status).toBe(200)
    expect(reloaded.session.data.x).toBe(1)
    await expect(
      run(mw, undefined, (s) => { s.data.fn = () => 1 }),
    ).rejects.toThrow(/structured-cloneable/)
    await expect(
      run(mw, undefined, (s) => { s.data = null }),
    ).rejects.toThrow(TypeError)
  })
})
