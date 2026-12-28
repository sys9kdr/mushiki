import { describe, expect, test } from "bun:test"
import { combineRoutePrefixes, joinRoutePath } from "./internal.ts"
import { plannedRoutePath } from "./route-prefix.ts"

describe("plannedRoutePath", () => {
  test("combines basePath and group prefixes with route paths", () => {
    expect(plannedRoutePath({}, "/docs")).toBe("/docs")
    expect(plannedRoutePath({ basePathPrefix: "/api" }, "/docs")).toBe("/api/docs")
    expect(plannedRoutePath({ groupPrefix: "/v1" }, "/docs")).toBe("/v1/docs")
    expect(
      plannedRoutePath({ basePathPrefix: "/api", groupPrefix: "/v1" }, "/docs"),
    ).toBe("/api/v1/docs")
    expect(plannedRoutePath({ basePathPrefix: "/api" }, "/")).toBe("/api")
  })

  test("ignores non-string internals and matches route prefix helpers", () => {
    expect(plannedRoutePath({ basePathPrefix: 42, groupPrefix: null }, "/docs")).toBe(
      "/docs",
    )
    const prefixes = [
      { basePathPrefix: undefined, groupPrefix: undefined },
      { basePathPrefix: "", groupPrefix: "" },
      { basePathPrefix: "/api", groupPrefix: "" },
      { basePathPrefix: "", groupPrefix: "/v1" },
      { basePathPrefix: "/api", groupPrefix: "/v1" },
    ]
    for (const app of prefixes) {
      for (const path of ["/", "/docs", "/a/b"]) {
        const base = typeof app.basePathPrefix === "string" ? app.basePathPrefix : ""
        const group = typeof app.groupPrefix === "string" ? app.groupPrefix : ""
        expect(plannedRoutePath(app, path)).toBe(
          joinRoutePath(combineRoutePrefixes(base, group), path),
        )
      }
    }
  })
})
