// Oracle/regression tests for the mushiki core, generated with ds4
// (deepseek-v4p1-flash-1214-ultrafast) from the documented semantics,
// verified by execution against both the original and fixed code, then
// reduced for duplicates. Manual additions are marked as such.
import { describe, expect, test, afterEach } from "bun:test"
import { createApp, type App, type Middleware } from "./index.ts"
import { logger } from "./middleware/logger.ts"

const servers: ReturnType<typeof Bun.serve>[] = []

afterEach(() => {
  for (const server of servers) server.stop(true)
  servers.length = 0
})

async function start<State>(app: App<State>) {
  const server = Bun.serve({ port: 0, ...app.toBun() })
  servers.push(server)
  return `http://localhost:${server.port}`
}

test("invalid use and route registrations throw TypeError", async () => {
  const app = createApp();
  expect(() => (app as any).use()).toThrow(TypeError);
  expect(() => (app as any).use("/api")).toThrow(TypeError);
  expect(() => (app as any).use("api", async (ctx: any, next: any) => next())).toThrow(TypeError);
  expect(() => (app as any).use("/x", "not-a-function")).toThrow(TypeError);
  expect(() => (app as any).get("no-leading-slash", () => new Response("x"))).toThrow(TypeError);
  expect(() => (app as any).get("/x")).toThrow(TypeError);
});

test("use('/api') matches exact /api and subtree but not /apix or /api2", async () => {
  const app = createApp();
  let hits = 0;
  app.use("/api", async (ctx, next) => {
    hits++;
    return next();
  });
  app.get("/api", () => new Response("api"));
  app.get("/api/x", () => new Response("x"));
  app.get("/apix", () => new Response("apix"));
  app.get("/api2", () => new Response("api2"));
  const base = await start(app);

  let res = await fetch(`${base}/api`);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("api");
  expect(hits).toBe(1);

  res = await fetch(`${base}/api/x`);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("x");
  expect(hits).toBe(2);

  res = await fetch(`${base}/apix`);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("apix");
  expect(hits).toBe(2);

  res = await fetch(`${base}/api2`);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("api2");
  expect(hits).toBe(2);
});

test("scoped middleware applies to custom notFound fallback in scope", async () => {
  const app = createApp();
  let hits = 0;
  app.use("/api", async (ctx, next) => {
    hits++;
    return next();
  });
  app.notFound(() => new Response("custom", { status: 404 }));
  const base = await start(app);

  let res = await fetch(`${base}/api/nope`);
  expect(res.status).toBe(404);
  expect(await res.text()).toBe("custom");
  expect(hits).toBe(1);

  res = await fetch(`${base}/nope`);
  expect(res.status).toBe(404);
  expect(await res.text()).toBe("custom");
  expect(hits).toBe(1);
});

test("explicit HEAD does not run GET route-level middleware", async () => {
  const app = createApp();
  let mw = 0;
  app.get(
    "/h",
    async (ctx, next) => {
      mw++;
      return next();
    },
    () => new Response("get"),
  );
  app.head("/h", () => new Response(null, { status: 204 }));
  const base = await start(app);

  const res = await fetch(`${base}/h`, { method: "HEAD" });
  expect(res.status).toBe(204);
  expect(mw).toBe(0);
});

test("query string does not affect scope matching", async () => {
  const app = createApp();
  let hits = 0;
  app.use("/api", async (ctx, next) => {
    hits++;
    return next();
  });
  app.get("/api", () => new Response("ok"));
  const base = await start(app);

  const res = await fetch(`${base}/api?x=1&y=2`);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("ok");
  expect(hits).toBe(1);
});

test("duplicate route replaces route-level middleware", async () => {
  const app = createApp();
  let first = 0;
  let second = 0;
  app.get(
    "/d",
    async (ctx, next) => {
      first++;
      return next();
    },
    () => new Response("first"),
  );
  app.get(
    "/d",
    async (ctx, next) => {
      second++;
      return next();
    },
    () => new Response("second"),
  );
  const base = await start(app);

  const res = await fetch(`${base}/d`);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("second");
  expect(first).toBe(0);
  expect(second).toBe(1);
});

test("middleware after next can transform the downstream response", async () => {
  const app = createApp();
  app.use(async (ctx, next) => {
    const res = await next();
    const text = await res.text();
    return new Response("wrapped:" + text, {
      status: res.status,
      headers: { "x-wrapped": "1" },
    });
  });
  app.get("/wrap", () => new Response("ok"));
  const url = await start(app);
  const res = await fetch(url + "/wrap");
  expect(res.status).toBe(200);
  expect(res.headers.get("x-wrapped")).toBe("1");
  expect(await res.text()).toBe("wrapped:ok");
});

test("global middleware runs for notFound fallback and method mismatch 405", async () => {
  let hits = 0;
  const app = createApp();
  app.use(async (ctx, next) => {
    hits++;
    return next();
  });
  app.get("/only", () => new Response("ok"));
  app.notFound(() => new Response("nf", { status: 404 }));
  const url = await start(app);

  let res = await fetch(url + "/missing");
  expect(res.status).toBe(404);
  expect(await res.text()).toBe("nf");
  expect(hits).toBe(1);

  res = await fetch(url + "/only", { method: "POST" });
  expect(res.status).toBe(405);
  expect(res.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
  expect(await res.text()).toBe("Method Not Allowed");
  expect(hits).toBe(2);

  res = await fetch(url + "/only");
  expect(res.status).toBe(200);
  expect(hits).toBe(3);
});

test("default 404 runs global middleware and empty app is servable", async () => {
  let hits = 0;
  const app = createApp();
  app.use(async (ctx, next) => {
    hits++;
    return next();
  });
  const url = await start(app);
  const res = await fetch(url + "/nope");
  expect(res.status).toBe(404);
  expect(hits).toBe(1);

  const empty = createApp();
  const emptyUrl = await start(empty);
  const emptyRes = await fetch(emptyUrl + "/");
  expect(emptyRes.status).toBe(404);
});

test("scoped middleware applies to fallback and method mismatch only inside scope", async () => {
  let apiHits = 0;
  let otherHits = 0;
  const app = createApp();
  app.use("/api", async (ctx, next) => {
    apiHits++;
    return next();
  });
  app.use("/other", async (ctx, next) => {
    otherHits++;
    return next();
  });
  app.get("/api/ok", () => new Response("ok"));
  app.notFound(() => new Response("nf", { status: 404 }));
  const url = await start(app);

  let res = await fetch(url + "/api/missing");
  expect(res.status).toBe(404);
  expect(await res.text()).toBe("nf");
  expect(apiHits).toBe(1);
  expect(otherHits).toBe(0);

  res = await fetch(url + "/other/missing");
  expect(res.status).toBe(404);
  expect(await res.text()).toBe("nf");
  expect(apiHits).toBe(1);
  expect(otherHits).toBe(1);

  res = await fetch(url + "/api/ok", { method: "POST" });
  expect(res.status).toBe(405);
  expect(res.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
  expect(apiHits).toBe(2);
});

test("scope exact/subtree matching and root scope including fallback", async () => {
  let apiHits = 0;
  let rootHits = 0;
  const app = createApp();
  app.use("/", async (ctx, next) => {
    rootHits++;
    return next();
  });
  app.use("/api", async (ctx, next) => {
    apiHits++;
    return next();
  });
  app.get("/api", () => new Response("api"));
  app.get("/api/x", () => new Response("x"));
  app.get("/apix", () => new Response("apix"));
  app.notFound(() => new Response("nf", { status: 404 }));
  const url = await start(app);

  let res = await fetch(url + "/api");
  expect(res.status).toBe(200);
  expect(apiHits).toBe(1);
  expect(rootHits).toBe(1);

  res = await fetch(url + "/api/x");
  expect(res.status).toBe(200);
  expect(apiHits).toBe(2);
  expect(rootHits).toBe(2);

  res = await fetch(url + "/apix");
  expect(res.status).toBe(200);
  expect(apiHits).toBe(2);
  expect(rootHits).toBe(3);

  res = await fetch(url + "/missing");
  expect(res.status).toBe(404);
  expect(apiHits).toBe(2);
  expect(rootHits).toBe(4);
});

test("scope matching uses request pathname, not route pattern, for dynamic and wildcard routes", async () => {
  let apiHits = 0;
  const app = createApp();
  app.use("/api", async (ctx, next) => {
    apiHits++;
    return next();
  });
  app.get("/:tenant/admin", (ctx) => new Response("dyn:" + ctx.params.tenant));
  app.get("/*", () => new Response("wild"));
  const url = await start(app);

  let res = await fetch(url + "/api/admin");
  expect(await res.text()).toBe("dyn:api");
  expect(apiHits).toBe(1);

  res = await fetch(url + "/other/admin");
  expect(await res.text()).toBe("dyn:other");
  expect(apiHits).toBe(1);

  res = await fetch(url + "/api/whatever");
  expect(await res.text()).toBe("wild");
  expect(apiHits).toBe(2);

  res = await fetch(url + "/whatever");
  expect(await res.text()).toBe("wild");
  expect(apiHits).toBe(2);
});

test("next(newCtx) replaces context for downstream middleware and handler", async () => {
  const app = createApp<{ tag?: string }>();
  app.get(
    "/items/:id",
    async (ctx, next) => {
      return next({
        ...ctx,
        params: { ...ctx.params, id: "override" },
        state: { ...ctx.state, tag: "replaced" },
      });
    },
    async (ctx, next) => next(),
    (ctx) => Response.json({ id: ctx.params.id, tag: ctx.state.tag })
  );
  const url = await start(app);
  const res = await fetch(url + "/items/orig");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ id: "override", tag: "replaced" });
});

test("handler throw goes to onError with ctx params and state", async () => {
  const app = createApp<{ user: string }>({ user: "alice" });
  app.get("/boom/:id", () => {
    throw new Error("handler boom");
  });
  app.onError((err, ctx) =>
    Response.json(
      {
        msg: (err as Error).message,
        id: ctx?.params.id,
        user: ctx?.state.user,
      },
      { status: 418 }
    )
  );
  const url = await start(app);
  const res = await fetch(url + "/boom/42");
  expect(res.status).toBe(418);
  expect(await res.json()).toEqual({ msg: "handler boom", id: "42", user: "alice" });
});

test("middleware throwing after next goes to onError", async () => {
  const app = createApp();
  app.use(async (ctx, next) => {
    await next();
    throw new Error("after-next");
  });
  app.get("/after", () => new Response("ok"));
  app.onError((err, ctx) =>
    new Response("caught:" + (err as Error).message + ":" + new URL(ctx!.req.url).pathname, {
      status: 502,
    })
  );
  const url = await start(app);
  const res = await fetch(url + "/after");
  expect(res.status).toBe(502);
  expect(await res.text()).toBe("caught:after-next:/after");
});

test("middleware rejecting before next and notFound throwing both reach onError", async () => {
  const app1 = createApp();
  app1.use(async () => {
    throw new Error("before-next");
  });
  app1.get("/x", () => new Response("ok"));
  app1.onError((err) => new Response("before:" + (err as Error).message, { status: 501 }));
  const url1 = await start(app1);
  let res = await fetch(url1 + "/x");
  expect(res.status).toBe(501);
  expect(await res.text()).toBe("before:before-next");

  const app2 = createApp();
  app2.notFound(() => {
    throw new Error("fallback-boom");
  });
  app2.onError((err, ctx) =>
    new Response(
      "fallback:" + (err as Error).message + ":" + new URL(ctx!.req.url).pathname,
      { status: 502 }
    )
  );
  const url2 = await start(app2);
  res = await fetch(url2 + "/missing");
  expect(res.status).toBe(502);
  expect(await res.text()).toBe("fallback:fallback-boom:/missing");
});

test("onError throwing or returning non-Response falls back to default 500 JSON", async () => {
  const app1 = createApp();
  app1.get("/", () => {
    throw new Error("x");
  });
  app1.onError(() => {
    throw new Error("onerror-fail");
  });
  const url1 = await start(app1);
  let res = await fetch(url1 + "/");
  expect(res.status).toBe(500);
  expect(res.headers.get("content-type") ?? "").toContain("application/json");

  const app2 = createApp();
  app2.get("/", () => {
    throw new Error("x");
  });
  app2.onError(() => undefined as any);
  const url2 = await start(app2);
  res = await fetch(url2 + "/");
  expect(res.status).toBe(500);
  expect(res.headers.get("content-type") ?? "").toContain("application/json");
});

test("default error hides message/stack in production and includes them otherwise", async () => {
  const prev = process.env.NODE_ENV;
  try {
    (process.env as any).NODE_ENV = "production";
    const prod = createApp();
    prod.get("/", () => {
      throw new Error("secret-prod");
    });
    const prodUrl = await start(prod);
    const prodRes = await fetch(prodUrl + "/");
    expect(prodRes.status).toBe(500);
    const prodText = await prodRes.text();
    expect(prodText).not.toContain("secret-prod");

    (process.env as any).NODE_ENV = "development";
    const dev = createApp();
    dev.get("/", () => {
      throw new Error("secret-dev");
    });
    const devUrl = await start(dev);
    const devRes = await fetch(devUrl + "/");
    expect(devRes.status).toBe(500);
    const devText = await devRes.text();
    expect(devText).toContain("secret-dev");
    expect(devText).toMatch(/at\s/);
  } finally {
    if (prev === undefined) delete (process.env as any).NODE_ENV;
    else (process.env as any).NODE_ENV = prev;
  }
});

test("handler and middleware returning non-Response produce 500 via onError", async () => {
  const app1 = createApp();
  app1.get("/", () => undefined as any);
  app1.onError(() => new Response("nonresp-handler", { status: 500 }));
  const url1 = await start(app1);
  let res = await fetch(url1 + "/");
  expect(res.status).toBe(500);
  expect(await res.text()).toBe("nonresp-handler");

  const app2 = createApp();
  app2.use(() => undefined as any);
  app2.get("/", () => new Response("ok"));
  app2.onError(() => new Response("nonresp-mw", { status: 500 }));
  const url2 = await start(app2);
  res = await fetch(url2 + "/");
  expect(res.status).toBe(500);
  expect(await res.text()).toBe("nonresp-mw");
});

test("plugin and hook validation rejects non-functions and async plugins", async () => {
  const app = createApp();
  expect(() => (app.plugin as any)(null)).toThrow(TypeError);
  expect(() => (app.plugin as any)(async () => {})).toThrow(TypeError);
  expect(() => (app.onStart as any)("not-a-function")).toThrow(TypeError);
  expect(() => (app.onShutdown as any)(123)).toThrow(TypeError);
});

test("params are visible in middleware, decoded, and ctx.params mutation does not mutate req.params", async () => {
  const seen: string[] = [];
  const app = createApp();
  app.get(
    "/p/:name",
    async (ctx, next) => {
      seen.push(ctx.params.name!);
      return next();
    },
    (ctx) => {
      const reqBefore = (ctx.req as any).params?.name;
      const paramBefore = ctx.params.name;
      ctx.params.name = "changed";
      const reqAfter = (ctx.req as any).params?.name;
      return Response.json({
        paramBefore,
        reqBefore,
        reqAfter,
        mwSeen: seen[seen.length - 1],
        ctxAfter: ctx.params.name,
      });
    }
  );
  const url = await start(app);

  let res = await fetch(url + "/p/a%20b");
  expect(await res.json()).toEqual({
    paramBefore: "a b",
    reqBefore: "a b",
    reqAfter: "a b",
    mwSeen: "a b",
    ctxAfter: "changed",
  });

  res = await fetch(url + "/p/a%2Fb");
  expect(await res.json()).toEqual({
    paramBefore: "a/b",
    reqBefore: "a/b",
    reqAfter: "a/b",
    mwSeen: "a/b",
    ctxAfter: "changed",
  });

  res = await fetch(url + "/p/a%20b/");
  expect(res.status).toBe(404);
  res = await fetch(url + "/P/a");
  expect(res.status).toBe(404);
});

test("auto HEAD mirrors GET including route middleware and explicit HEAD wins", async () => {
  let autoMw = 0;
  const app = createApp();
  app.get(
    "/auto",
    async (ctx, next) => {
      autoMw++;
      return next();
    },
    () => new Response("body", { headers: { "x-auto": "1" } })
  );
  app.get("/explicit", () => new Response("get"));
  app.head("/explicit", () => new Response(null, { status: 204, headers: { "x-explicit": "1" } }));
  const url = await start(app);

  let res = await fetch(url + "/auto", { method: "HEAD" });
  expect(res.status).toBe(200);
  expect(res.headers.get("x-auto")).toBe("1");
  expect(await res.text()).toBe("");
  expect(autoMw).toBe(1);

  res = await fetch(url + "/explicit", { method: "HEAD" });
  expect(res.status).toBe(204);
  expect(res.headers.get("x-explicit")).toBe("1");

  res = await fetch(url + "/explicit");
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("get");
});

test("auto OPTIONS runs middleware chain, explicit OPTIONS wins, and middleware can short-circuit preflight", async () => {
  let globalOpt = 0;
  let scopeOpt = 0;
  let routeOpt = 0;
  const app = createApp();
  app.use(async (ctx, next) => {
    if (new URL(ctx.req.url).pathname === "/preflight") {
      return new Response(null, { status: 204, headers: { "x-preflight": "1" } });
    }
    globalOpt++;
    return next();
  });
  app.use("/api", async (ctx, next) => {
    scopeOpt++;
    return next();
  });
  app.get(
    "/api/auto",
    async (ctx, next) => {
      routeOpt++;
      return next();
    },
    () => new Response("ok")
  );
  app.get("/api/explicit", () => new Response("get"));
  app.options(
    "/api/explicit",
    () => new Response("opt", { status: 200, headers: { "x-opt": "explicit" } })
  );
  const url = await start(app);

  let res = await fetch(url + "/api/auto", { method: "OPTIONS" });
  expect(res.status).toBe(404);
  expect(globalOpt).toBe(1);
  expect(scopeOpt).toBe(1);
  expect(routeOpt).toBe(1);

  res = await fetch(url + "/api/explicit", { method: "OPTIONS" });
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("opt");
  expect(res.headers.get("x-opt")).toBe("explicit");
  expect(globalOpt).toBe(2);
  expect(scopeOpt).toBe(2);
  expect(routeOpt).toBe(1);

  res = await fetch(url + "/preflight", { method: "OPTIONS" });
  expect(res.status).toBe(204);
  expect(res.headers.get("x-preflight")).toBe("1");
  expect(globalOpt).toBe(2);
  expect(scopeOpt).toBe(2);
});

test("scoped use(scope, ...middleware) preserves middleware order before route middleware", async () => {
  const order: string[] = [];
  const app = createApp();
  app.use(
    "/api",
    async (ctx, next) => {
      order.push("s1");
      return next();
    },
    async (ctx, next) => {
      order.push("s2");
      return next();
    }
  );
  app.get(
    "/api/x",
    async (ctx, next) => {
      order.push("r1");
      return next();
    },
    () => {
      order.push("h");
      return new Response(order.join(","));
    }
  );
  const url = await start(app);
  const res = await fetch(url + "/api/x");
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("s1,s2,r1,h");
});

test("start() twice throws while original server stays serving", async () => {
  const app = createApp();
  app.get("/", () => new Response("ok"));
  const server = await app.start({ port: 0 });
  try {
    let secondErr: unknown;
    try {
      await app.start({ port: 0 });
    } catch (e) {
      secondErr = e;
    }
    expect(secondErr).toBeInstanceOf(Error);
    const res = await fetch("http://localhost:" + server.port);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  } finally {
    await app.stop();
  }
});

test("onStart hook rejection rejects start() and allows a later successful start", async () => {
  const app = createApp();
  let fail = true;
  app.onStart(() => {
    if (fail) throw new Error("boom");
  });
  app.get("/", () => new Response("ok"));
  let firstErr: unknown;
  try {
    await app.start({ port: 0 });
  } catch (e) {
    firstErr = e;
  }
  expect(firstErr).toBeInstanceOf(Error);
  expect((firstErr as Error).message).toContain("boom");
  fail = false;
  const server = await app.start({ port: 0 });
  try {
    const res = await fetch("http://localhost:" + server.port);
    expect(await res.text()).toBe("ok");
  } finally {
    await app.stop();
  }
});

test("onStart hooks run in order and are awaited before start resolves", async () => {
  const order: string[] = [];
  const app = createApp();
  app.onStart(() => {
    order.push("a");
  });
  app.onStart(async () => {
    order.push("b");
    await Promise.resolve();
    order.push("c");
  });
  app.get("/", () => new Response("ok"));
  const server = await app.start({ port: 0 });
  try {
    expect(order).toEqual(["a", "b", "c"]);
    const res = await fetch("http://localhost:" + server.port);
    expect(await res.text()).toBe("ok");
  } finally {
    await app.stop();
  }
});

test("stop() runs shutdown hooks in order, awaits them, and closes the server", async () => {
  const order: string[] = [];
  const app = createApp();
  app.onShutdown(() => {
    order.push("a");
  });
  app.onShutdown(async () => {
    order.push("b");
    await Promise.resolve();
    order.push("c");
  });
  const server = await app.start({ port: 0 });
  const url = "http://localhost:" + server.port;
  await app.stop();
  expect(order).toEqual(["a", "b", "c"]);
  await expect(fetch(url)).rejects.toThrow();
});

test("stop() isolates shutdown hook failures and throws AggregateError after all hooks", async () => {
  const order: number[] = [];
  const app = createApp();
  app.onShutdown(() => {
    order.push(1);
    throw new Error("fail1");
  });
  app.onShutdown(() => {
    order.push(2);
  });
  app.onShutdown(async () => {
    order.push(3);
    throw new Error("fail2");
  });
  app.onShutdown(() => {
    order.push(4);
  });
  await app.start({ port: 0 });
  let err: unknown;
  try {
    await app.stop();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(AggregateError);
  expect((err as AggregateError).errors.length).toBe(2);
  expect(order).toEqual([1, 2, 3, 4]);
});

test("stop() allows restart and lifecycle hooks run for each start/stop", async () => {
  const app = createApp();
  let starts = 0;
  let stops = 0;
  app.onStart(() => {
    starts++;
  });
  app.onShutdown(() => {
    stops++;
  });
  app.get("/", () => new Response("ok"));
  await app.start({ port: 0 });
  await app.stop();
  const second = await app.start({ port: 0 });
  try {
    expect(starts).toBe(2);
    expect(stops).toBe(1);
    const res = await fetch("http://localhost:" + second.port);
    expect(await res.text()).toBe("ok");
  } finally {
    await app.stop();
  }
  expect(stops).toBe(2);
});

test("SIGINT runs shutdown hooks once and exits 0", async () => {
  const script =
    "import { createApp } from " + JSON.stringify(new URL("./index.ts", import.meta.url).pathname) + ";\n" +
    "(async () => {\n" +
    "  const app = createApp();\n" +
    "  app.onShutdown(() => { console.log('HOOK'); });\n" +
    "  await app.start({ port: 0 });\n" +
    "  console.log('READY');\n" +
    "})();\n";
  const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout!.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (!out.includes("READY")) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  proc.kill("SIGINT");
  const code = await proc.exited;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  reader.releaseLock();
  const err = await new Response(proc.stderr!).text();
  expect(code).toBe(0);
  expect(out.match(/HOOK/g)?.length ?? 0).toBe(1);
  expect(err).toBe("");
});

test("SIGINT and SIGTERM together run shutdown hooks once and exit 0", async () => {
  const script =
    "import { createApp } from " + JSON.stringify(new URL("./index.ts", import.meta.url).pathname) + ";\n" +
    "(async () => {\n" +
    "  const app = createApp();\n" +
    "  app.onShutdown(() => { console.log('HOOK'); });\n" +
    "  await app.start({ port: 0 });\n" +
    "  console.log('READY');\n" +
    "})();\n";
  const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout!.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (!out.includes("READY")) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  proc.kill("SIGINT");
  try {
    proc.kill("SIGTERM");
  } catch {}
  const code = await proc.exited;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  reader.releaseLock();
  const err = await new Response(proc.stderr!).text();
  expect(code).toBe(0);
  expect(out.match(/HOOK/g)?.length ?? 0).toBe(1);
  expect(err).toBe("");
});

test("shutdown hook failure exits 1 while still running later hooks", async () => {
  const script =
    "import { createApp } from " + JSON.stringify(new URL("./index.ts", import.meta.url).pathname) + ";\n" +
    "(async () => {\n" +
    "  const app = createApp();\n" +
    "  app.onShutdown(() => { console.log('H1'); throw new Error('boom'); });\n" +
    "  app.onShutdown(() => { console.log('H2'); });\n" +
    "  await app.start({ port: 0 });\n" +
    "  console.log('READY');\n" +
    "})();\n";
  const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout!.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (!out.includes("READY")) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  proc.kill("SIGINT");
  const code = await proc.exited;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  reader.releaseLock();
  expect(code).toBe(1);
  expect(out).toContain("H1");
  expect(out).toContain("H2");
});

test("onStart hook failure in subprocess prevents listening and exits cleanly", async () => {
  const script =
    "import { createApp } from " + JSON.stringify(new URL("./index.ts", import.meta.url).pathname) + ";\n" +
    "(async () => {\n" +
    "  const app = createApp();\n" +
    "  app.onStart(() => { throw new Error('boom'); });\n" +
    "  try { await app.start({ port: 0 }); console.log('STARTED'); }\n" +
    "  catch (e) { console.log('FAILED:' + (e && e.message)); }\n" +
    "  console.log('DONE');\n" +
    "})();\n";
  const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const code = await proc.exited;
  const out = await new Response(proc.stdout!).text();
  expect(code).toBe(0);
  expect(out).toContain("FAILED:boom");
  expect(out).toContain("DONE");
  expect(out).not.toContain("STARTED");
});

test("ctx.server is the Bun server with port and upgrade in middleware and handler", async () => {
  let mwServer: any;
  let handlerServer: any;
  const app = createApp();
  app.use((ctx, next) => {
    mwServer = ctx.server;
    return next();
  });
  app.get("/", (ctx) => {
    handlerServer = ctx.server;
    return new Response("ok");
  });
  const url = await start(app);
  const res = await fetch(url);
  expect(await res.text()).toBe("ok");
  const server = servers[servers.length - 1]!;
  expect(mwServer).toBe(server);
  expect(handlerServer).toBe(server);
  expect(typeof server.upgrade).toBe("function");
  expect(server.port).toBe(Number(new URL(url).port));
});

test("initialState factory is called per request, not at createApp", async () => {
  let calls = 0;
  const app = createApp<{ id: number }>(() => {
    calls++;
    return { id: calls };
  });
  app.get("/", (ctx) => Response.json(ctx.state));
  expect(calls).toBe(0);
  const url = await start(app);
  const first = await (await fetch(url)).json();
  const second = await (await fetch(url)).json();
  expect(calls).toBe(2);
  expect(first).toEqual({ id: 1 });
  expect(second).toEqual({ id: 2 });
});

test("initialState value deep-clones nested mutable values per request", async () => {
  const app = createApp<{ nested: { n: number }; items: string[] }>({
    nested: { n: 0 },
    items: [],
  })
  app.get("/", (ctx) => {
    ctx.state.nested.n++
    ctx.state.items.push("x")
    return Response.json(ctx.state)
  })
  const url = await start(app)
  expect(await (await fetch(url)).json()).toEqual({ nested: { n: 1 }, items: ["x"] })
  expect(await (await fetch(url)).json()).toEqual({ nested: { n: 1 }, items: ["x"] })
})

test("initialState with non-cloneable nested values rejects at createApp", () => {
  expect(() =>
    createApp<{ nested: { fn: () => void } }>({ nested: { fn: () => {} } }),
  ).toThrow(TypeError)
})

test("state is fresh per request when no initialState is supplied", async () => {
  const app = createApp<{ hits?: number }>();
  app.use((ctx, next) => {
    ctx.state.hits = (ctx.state.hits ?? 0) + 1;
    return next();
  });
  app.get("/", (ctx) => Response.json(ctx.state));
  const url = await start(app);
  const first = await (await fetch(url)).json();
  const second = await (await fetch(url)).json();
  expect(first).toEqual({ hits: 1 });
  expect(second).toEqual({ hits: 1 });
});

test("explicit empty initialState is still copied fresh per request", async () => {
  const seen: object[] = [];
  const app = createApp<{ hits?: number }>({});
  app.get("/", (ctx) => {
    seen.push(ctx.state);
    const had = ctx.state.hits ?? null;
    ctx.state.hits = 1;
    return Response.json({ had });
  });
  expect(await (await app.request("/")).json()).toEqual({ had: null });
  expect(await (await app.request("/")).json()).toEqual({ had: null });
  expect(seen).toHaveLength(2);
  expect(seen[0]).not.toBe(seen[1]);
});

test("createApp options form accepts initialState value and factory", async () => {
  const valueApp = createApp<{ count: number }>({
    initialState: { count: 7 },
  });
  valueApp.get("/", (ctx) => {
    const count = ctx.state.count;
    ctx.state.count++;
    return Response.json({ count });
  });
  expect(await (await valueApp.request("/")).json()).toEqual({ count: 7 });
  expect(await (await valueApp.request("/")).json()).toEqual({ count: 7 });

  let calls = 0;
  const factoryApp = createApp<{ id: number }>({
    initialState: () => ({ id: ++calls }),
  });
  factoryApp.get("/", (ctx) => Response.json(ctx.state));
  expect(calls).toBe(0);
  expect(await (await factoryApp.request("/")).json()).toEqual({ id: 1 });
  expect(await (await factoryApp.request("/")).json()).toEqual({ id: 2 });
  expect(calls).toBe(2);

  const ignoreApp = createApp<{ count: number }>({
    initialState: { count: 3 },
    trailingSlash: "ignore",
  });
  ignoreApp.get("/x", (ctx) => new Response(String(ctx.state.count)));
  expect(await (await ignoreApp.request("/x/")).text()).toBe("3");
});

test("createApp keeps state objects containing non-option keys", async () => {
  const app = createApp<{ initialState: { n: number }; other: string }>({
    initialState: { n: 1 },
    other: "state",
  });
  app.get("/", (ctx) => Response.json(ctx.state));
  expect(await (await app.request("/")).json()).toEqual({
    initialState: { n: 1 },
    other: "state",
  });

  const twoArg = createApp<{ initialState: string }>(
    { initialState: "state" },
    { trailingSlash: "ignore" },
  );
  twoArg.get("/x", (ctx) => new Response(ctx.state.initialState));
  expect(await (await twoArg.request("/x/")).text()).toBe("state");
});

test("stop() removes signal handlers so a later SIGINT is not handled by the app", async () => {
  const script =
    "import { createApp } from " + JSON.stringify(new URL("./index.ts", import.meta.url).pathname) + ";\n" +
    "(async () => {\n" +
    "  const app = createApp();\n" +
    "  app.onShutdown(() => { console.log('HOOK'); });\n" +
    "  await app.start({ port: 0 });\n" +
    "  await app.stop();\n" +
    "  Bun.serve({ port: 0, fetch() { return new Response('keep'); } });\n" +
    "  console.log('READY');\n" +
    "})();\n";
  const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout!.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (!out.includes("READY")) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  proc.kill("SIGINT");
  await proc.exited;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  reader.releaseLock();
  expect(out.includes("READY")).toBe(true);
  expect(out.match(/HOOK/g)?.length ?? 0).toBe(1);
});

test("auto OPTIONS runs global, scoped, and route-level middleware then 404s", async () => {
  const app = createApp();
  let globalHits = 0;
  let scopedHits = 0;
  let routeMwHits = 0;
  let handlerHits = 0;

  app.use((ctx, next) => {
    globalHits++;
    return next();
  });
  app.use("/api", (ctx, next) => {
    scopedHits++;
    return next();
  });
  app.get(
    "/api/items",
    (ctx, next) => {
      routeMwHits++;
      return next();
    },
    () => {
      handlerHits++;
      return new Response("items");
    }
  );

  const base = await start(app);
  const res = await fetch(`${base}/api/items`, { method: "OPTIONS" });
  expect(res.status).toBe(404);
  expect(globalHits).toBe(1);
  expect(scopedHits).toBe(1);
  expect(routeMwHits).toBe(1);
  expect(handlerHits).toBe(0);
});

test("auto OPTIONS can be short-circuited by route-level auth middleware", async () => {
  const app = createApp();
  let handlerHits = 0;
  app.get(
    "/api/items",
    (ctx, next) => {
      if (!ctx.req.headers.get("authorization")) {
        return new Response("unauthorized", { status: 401 });
      }
      return next();
    },
    () => {
      handlerHits++;
      return new Response("items");
    }
  );
  const base = await start(app);

  const unauth = await fetch(`${base}/api/items`, { method: "OPTIONS" });
  expect(unauth.status).toBe(401);
  expect(handlerHits).toBe(0);

  const auth = await fetch(`${base}/api/items`, {
    method: "OPTIONS",
    headers: { authorization: "Bearer ok" },
  });
  expect(auth.status).toBe(404);
  expect(handlerHits).toBe(0);
});

test("global middleware can short-circuit OPTIONS CORS preflight", async () => {
  const app = createApp();
  let routeMwHits = 0;
  let handlerHits = 0;

  app.use((ctx, next) => {
    if (ctx.req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { "access-control-allow-origin": "*" },
      });
    }
    return next();
  });

  app.get(
    "/items",
    (ctx, next) => {
      routeMwHits++;
      return next();
    },
    () => {
      handlerHits++;
      return new Response("items");
    }
  );

  const base = await start(app);
  const res = await fetch(`${base}/items`, { method: "OPTIONS" });
  expect(res.status).toBe(204);
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
  expect(routeMwHits).toBe(0);
  expect(handlerHits).toBe(0);
});

test("use('/api/') and use('/api/*') both match the /api subtree but not /apix", async () => {
  const app = createApp();
  let slashHits = 0;
  let starHits = 0;

  app.use("/api/", (ctx, next) => {
    slashHits++;
    return next();
  });
  app.use("/api/*", (ctx, next) => {
    starHits++;
    return next();
  });
  app.get("/*", () => new Response("ok"));

  const base = await start(app);

  for (const path of ["/api", "/api/", "/api/x"]) {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(200);
  }
  expect(slashHits).toBe(3);
  expect(starHits).toBe(3);

  const apix = await fetch(`${base}/apix`);
  expect(apix.status).toBe(200);
  expect(slashHits).toBe(3);
  expect(starHits).toBe(3);
});

test("scope and route paths without leading slash throw TypeError at registration", async () => {
  const app = createApp();
  expect(() => app.use("api", (ctx, next) => next())).toThrow(TypeError);
  expect(() => app.get("api", () => new Response("x"))).toThrow(TypeError);
});

test("trailing slash and path case are distinct and return 404", async () => {
  const app = createApp();
  app.get("/Admin/Secret", () => new Response("ok"));
  const base = await start(app);

  expect((await fetch(`${base}/Admin/Secret`)).status).toBe(200);
  expect((await fetch(`${base}/admin/secret`)).status).toBe(404);
  expect((await fetch(`${base}/Admin/Secret/`)).status).toBe(404);
});

test("encoded %2F and %20 are decoded in params and visible to middleware", async () => {
  const app = createApp();
  const seen: string[] = [];

  app.get(
    "/files/:id",
    (ctx, next) => {
      seen.push(ctx.params.id!);
      return next();
    },
    (ctx) => new Response(JSON.stringify({ id: ctx.params.id }))
  );

  const base = await start(app);

  const slashRes = await fetch(`${base}/files/a%2Fb`);
  expect(slashRes.status).toBe(200);
  expect(await slashRes.json()).toEqual({ id: "a/b" });

  const spaceRes = await fetch(`${base}/files/hello%20world`);
  expect(spaceRes.status).toBe(200);
  expect(await spaceRes.json()).toEqual({ id: "hello world" });

  expect(seen).toEqual(["a/b", "hello world"]);
});

test("state top-level mutations do not leak across requests", async () => {
  const app = createApp<{ count: number; user: string | null }>({
    count: 0,
    user: null,
  });

  app.get("/state", (ctx) => {
    ctx.state.count += 1;
    const before = ctx.state.user;
    ctx.state.user = "alice";
    return new Response(JSON.stringify({ count: ctx.state.count, before }));
  });

  const base = await start(app);

  const first = await fetch(`${base}/state`);
  expect(await first.json()).toEqual({ count: 1, before: null });

  const second = await fetch(`${base}/state`);
  expect(await second.json()).toEqual({ count: 1, before: null });
});

test("throwing custom onError falls back to default 500 and hides leak in production", async () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const app = createApp();
    app.onError(() => {
      throw new Error("leak-from-onerror");
    });
    app.get("/boom", () => {
      throw new Error("handler-failure");
    });
    const base = await start(app);

    const res = await fetch(`${base}/boom`);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("leak-from-onerror");
    expect(text).not.toContain("handler-failure");
  } finally {
    process.env.NODE_ENV = prev;
  }
});

test("double next() errors and handler still runs only once", async () => {
  const app = createApp();
  let handlerHits = 0;

  app.use(async (ctx, next) => {
    await next();
    await next();
    return new Response("unreachable");
  });
  app.get("/x", () => {
    handlerHits++;
    return new Response("ok");
  });

  const base = await start(app);
  const res = await fetch(`${base}/x`);
  expect(res.status).toBe(500);
  expect(handlerHits).toBe(1);
});

test("middleware registered after a route still applies at toBun time", async () => {
  const app = createApp();
  let handlerHits = 0;

  app.get("/secret", () => {
    handlerHits++;
    return new Response("secret");
  });
  app.use((ctx, next) => {
    if (!ctx.req.headers.get("x-auth")) {
      return new Response("denied", { status: 401 });
    }
    return next();
  });

  const base = await start(app);

  const denied = await fetch(`${base}/secret`);
  expect(denied.status).toBe(401);
  expect(handlerHits).toBe(0);

  const allowed = await fetch(`${base}/secret`, {
    headers: { "x-auth": "yes" },
  });
  expect(allowed.status).toBe(200);
  expect(handlerHits).toBe(1);
});

test("toBun snapshot ignores later route, middleware, and notFound changes", async () => {
  const app = createApp();
  app.get("/a", () => new Response("first"));
  const config = app.toBun();

  app.get("/a", () => new Response("second"));
  let laterMwHits = 0;
  app.use((ctx, next) => {
    laterMwHits++;
    return new Response("blocked", { status: 403 });
  });
  app.notFound(() => new Response("nf", { status: 404 }));

  const s = Bun.serve({ port: 0, ...config });
  servers.push(s);
  const base = `http://localhost:${s.port}`;

  const a = await fetch(`${base}/a`);
  expect(a.status).toBe(200);
  expect(await a.text()).toBe("first");
  expect(laterMwHits).toBe(0);

  const missing = await fetch(`${base}/missing`);
  expect(missing.status).toBe(404);
  expect(await missing.text()).not.toBe("nf");
});

test("duplicate registration: get overrides only GET while all keeps HEAD and other methods", async () => {
  const app = createApp();
  app.all("/x", () =>
    new Response("all", { headers: { "x-handler": "all" } })
  );
  app.get("/x", () =>
    new Response("get", { headers: { "x-handler": "get" } })
  );

  const base = await start(app);

  const getRes = await fetch(`${base}/x`);
  expect(getRes.status).toBe(200);
  expect(getRes.headers.get("x-handler")).toBe("get");

  const headRes = await fetch(`${base}/x`, { method: "HEAD" });
  expect(headRes.status).toBe(200);
  expect(headRes.headers.get("x-handler")).toBe("all");

  const postRes = await fetch(`${base}/x`, { method: "POST" });
  expect(postRes.status).toBe(200);
  expect(postRes.headers.get("x-handler")).toBe("all");
});

// --- manual additions (not ds4-generated) ---

test("manual: websocket upgrade via ctx.server and start() websocket/idleTimeout options", async () => {
  let errorCalls = 0
  const app = createApp()
    .onError(() => {
      errorCalls++
      return new Response("error", { status: 500 })
    })
    .get("/ws", ({ req, server }) => {
      if (server?.upgrade(req)) return undefined as unknown as Response
      return new Response("upgrade failed", { status: 400 })
    })
    .get("/", () => new Response("ok"))
  const server = await app.start({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 10,
    websocket: {
      message(ws, msg) {
        ws.send(`echo:${msg}`)
      },
    },
  })
  try {
    const echoed = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`)
      const timer = setTimeout(() => reject(new Error("ws timeout")), 2000)
      ws.onopen = () => ws.send("hi")
      ws.onmessage = (e) => {
        clearTimeout(timer)
        ws.close()
        resolve(String(e.data))
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error("ws error"))
      }
    })
    expect(echoed).toBe("echo:hi")
    expect(errorCalls).toBe(0)
  } finally {
    await app.stop()
  }
})

test("manual: auto OPTIONS runs each route-level middleware once across methods", async () => {
  const hits: string[] = []
  const shared: Middleware = (ctx, next) => {
    hits.push("shared")
    return next(ctx)
  }
  const postOnly: Middleware = (ctx, next) => {
    hits.push("postOnly")
    return next(ctx)
  }
  const app = createApp()
    .get("/x", shared, () => new Response("get"))
    .post("/x", shared, postOnly, () => new Response("post"))
  const base = await start(app)
  const res = await fetch(base + "/x", { method: "OPTIONS" })
  expect(res.status).toBe(404)
  expect(hits).toEqual(["shared", "postOnly"])
})

test("manual: scoped middleware on a version-param route only runs in scope", async () => {
  let hits = 0
  const app = createApp()
    .use("/api/v1", (ctx, next) => {
      hits++
      return next(ctx)
    })
    .get("/api/:version/users", ({ params }) => new Response(params.version!))
  const base = await start(app)
  expect(await (await fetch(base + "/api/v1/users")).text()).toBe("v1")
  expect(await (await fetch(base + "/api/v2/users")).text()).toBe("v2")
  expect(hits).toBe(1)
})

test("manual: stateful middleware factory composes via use() widening (logger)", async () => {
  const app = createApp()
    .use(logger())
    .get("/", ({ state }) => Response.json({ requestId: state.requestId }))
  const base = await start(app)
  const res = await fetch(base + "/")
  const body = (await res.json()) as { requestId?: string }
  expect(typeof body.requestId).toBe("string")
  expect(res.headers.get("x-request-id")).toBe(body.requestId!)
})

test("manual: onError receives ctx for middleware and fallback errors", async () => {
  const seen: string[] = []
  const app = createApp()
    .onError((_error, ctx) => {
      seen.push(new URL(ctx!.req.url).pathname)
      return new Response("handled", { status: 503 })
    })
    .use("/boom", () => {
      throw new Error("mw")
    })
    .get("/boom", () => new Response("never"))
    .notFound(() => {
      throw new Error("fallback")
    })
  const base = await start(app)
  expect((await fetch(base + "/boom")).status).toBe(503)
  expect((await fetch(base + "/missing")).status).toBe(503)
  expect(seen).toEqual(["/boom", "/missing"])
})

test("manual: explicit HEAD runs its own route-level middleware", async () => {
  let hits = 0
  const app = createApp()
    .get("/x", () => new Response("get"))
    .head(
      "/x",
      (ctx, next) => {
        hits++
        return next(ctx)
      },
      () => new Response(null, { headers: { "x-from": "head" } }),
    )
  const base = await start(app)
  const res = await fetch(base + "/x", { method: "HEAD" })
  expect(res.headers.get("x-from")).toBe("head")
  expect(hits).toBe(1)
})

test("manual: plugin can register scoped middleware and routes; plugin throw propagates", async () => {
  const app = createApp().plugin((a) => {
    a.use("/admin", (ctx, next) =>
      ctx.req.headers.has("authorization")
        ? next(ctx)
        : new Response("no", { status: 401 }),
    )
    a.get("/admin/panel", () => new Response("panel"))
  })
  const base = await start(app)
  expect((await fetch(base + "/admin/panel")).status).toBe(401)
  expect(() =>
    createApp().plugin(() => {
      throw new Error("plugin fail")
    }),
  ).toThrow("plugin fail")
})

test("manual: next() without args forwards a replaced context downstream", async () => {
  const app = createApp<{ tag?: string }>()
    .use((ctx, next) => next({ ...ctx, state: { tag: "replaced" } }))
    .use((ctx, next) => next())
    .get("/", ({ state }) => new Response(state.tag ?? "none"))
  const base = await start(app)
  expect(await (await fetch(base + "/")).text()).toBe("replaced")
})

test("manual: concurrent stop() calls share one shutdown and both wait for it", async () => {
  let hookCalls = 0
  const app = createApp()
    .get("/", () => new Response("ok"))
    .onShutdown(async () => {
      hookCalls++
      await Bun.sleep(30)
    })
  await app.start({ port: 0 })
  let secondDone = false
  const first = app.stop()
  const second = app.stop().then(() => {
    secondDone = true
  })
  await Bun.sleep(10)
  expect(secondDone).toBe(false)
  await Promise.all([first, second])
  expect(hookCalls).toBe(1)
})
