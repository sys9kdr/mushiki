import { describe, expect, test } from "bun:test"
import { captureAppFeatureSavepoints, registerAppFeatureSavepoint } from "./symbols.ts"

describe("app feature savepoints", () => {
  test("captures registered savepoints and rolls back in reverse order", () => {
    const app = {}
    let first = "a"
    let second = "b"
    const order: string[] = []
    registerAppFeatureSavepoint(app, () => {
      const snapshot = first
      return () => {
        order.push("first")
        first = snapshot
      }
    })
    registerAppFeatureSavepoint(app, () => {
      const snapshot = second
      return () => {
        order.push("second")
        second = snapshot
      }
    })
    const transaction = captureAppFeatureSavepoints(app)
    first = "changed-first"
    second = "changed-second"
    transaction.rollback()
    expect(first).toBe("a")
    expect(second).toBe("b")
    expect(order).toEqual(["second", "first"])
  })

  test("registering during an active transaction snapshots the provider once", () => {
    const app = {}
    let value = "initial"
    let snapshots = 0
    const transaction = captureAppFeatureSavepoints(app)
    const provider = () => {
      snapshots++
      const snapshot = value
      return () => {
        value = snapshot
      }
    }
    registerAppFeatureSavepoint(app, provider)
    registerAppFeatureSavepoint(app, provider)
    value = "changed"
    expect(snapshots).toBe(1)
    transaction.rollback()
    expect(value).toBe("initial")
  })

  test("commit finalizes a transaction and later rollback is a no-op", () => {
    const app = {}
    let value = "initial"
    let restores = 0
    registerAppFeatureSavepoint(app, () => {
      const snapshot = value
      return () => {
        restores++
        value = snapshot
      }
    })

    const committed = captureAppFeatureSavepoints(app)
    value = "kept"
    committed.commit()
    value = "after"
    committed.rollback()
    expect(value).toBe("after")
    expect(restores).toBe(0)

    const rolled = captureAppFeatureSavepoints(app)
    value = "changed"
    rolled.rollback()
    rolled.rollback()
    expect(value).toBe("after")
    expect(restores).toBe(1)
  })

  test("nested transactions snapshot independently", () => {
    const app = {}
    let value = "initial"
    let providerCalls = 0
    registerAppFeatureSavepoint(app, () => {
      providerCalls++
      const snapshot = value
      return () => {
        value = snapshot
      }
    })
    const outer = captureAppFeatureSavepoints(app)
    value = "outer"
    const inner = captureAppFeatureSavepoints(app)
    value = "inner"
    inner.rollback()
    expect(value).toBe("outer")
    outer.rollback()
    expect(value).toBe("initial")
    expect(providerCalls).toBe(2)
  })
})
