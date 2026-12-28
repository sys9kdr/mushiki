import { describe, expect, test } from "bun:test"
import { combineRoutePrefixes, expandRoutePaths, joinRoutePath } from "./internal.ts"
import {
  addRouteSlashVariants,
  expandOptionalPathVariants,
  isOptionalRouteSegment,
  plannedRoutePath,
} from "./route-prefix.ts"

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

describe("optional route path expansion", () => {
  test("detects optional whole-segment route params", () => {
    expect(isOptionalRouteSegment(":id?")).toBe(true)
    expect(isOptionalRouteSegment(":id")).toBe(false)
    expect(isOptionalRouteSegment("*")).toBe(false)
    expect(isOptionalRouteSegment("id?")).toBe(false)
    expect(isOptionalRouteSegment(":")).toBe(false)
  })

  test("expands optional params most-inclusive first and dedupes", () => {
    expect(expandOptionalPathVariants("/docs", ["", "docs"], 0)).toEqual(["/docs"])
    expect(expandOptionalPathVariants("/a/:x?", ["", "a", ":x?"], 1)).toEqual([
      "/a/:x",
      "/a",
    ])
    expect(expandOptionalPathVariants("/a/:x?/:y?", ["", "a", ":x?", ":y?"], 2)).toEqual([
      "/a/:x/:y",
      "/a/:y",
      "/a/:x",
      "/a",
    ])
    expect(expandOptionalPathVariants("/:x?", ["", ":x?"], 1)).toEqual(["/:x", "/"])
  })

  test("leaves paths with more than four optional segments unexpanded", () => {
    const path = "/:a?/:b?/:c?/:d?/:e?"
    const segments = path.split("/")
    expect(expandOptionalPathVariants(path, segments, 5)).toEqual([path])
  })

  test("adds slash aliases only for non-root, non-wildcard paths", () => {
    expect(addRouteSlashVariants(["/docs"])).toEqual(["/docs", "/docs/"])
    expect(addRouteSlashVariants(["/docs/"])).toEqual(["/docs", "/docs/"])
    expect(addRouteSlashVariants(["/"])).toEqual(["/"])
    expect(addRouteSlashVariants(["/files/*"])).toEqual(["/files/*"])
    expect(addRouteSlashVariants(["/a", "/a/"])).toEqual(["/a", "/a/"])
  })

  test("matches expandRoutePaths for validated route paths", () => {
    const paths = [
      "/",
      "/docs",
      "/docs/",
      "/a/:x?",
      "/a/:x?/:y?",
      "/a/:x?/b/:y?",
      "/files/*",
      "/a/:x?/",
    ]
    for (const path of paths) {
      const segments = path.split("/")
      const optionalCount = segments.filter(isOptionalRouteSegment).length
      const expanded = expandOptionalPathVariants(path, segments, optionalCount)
      expect(expandRoutePaths(path, "strict")).toEqual(expanded)
      expect(expandRoutePaths(path, "ignore")).toEqual(addRouteSlashVariants(expanded))
      expect(expandRoutePaths(path, "redirect")).toEqual(addRouteSlashVariants(expanded))
    }
  })
})
