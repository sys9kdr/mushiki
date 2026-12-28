# Plugin rules and specification

This document is the normative rule set for Mushiki plugins. It describes the
registration state machine, the transactional rollback contract, identity and
dependency rules, built-in plugin behavior, and the differences from Fastify
and Hono that shaped the design. The implementation lives in
[`middleware/plugin.ts`](../middleware/plugin.ts); the executable model lives
in [`spec/plugin/model.ts`](https://github.com/sys9kdr/mushiki/blob/main/spec/plugin/model.ts) and is checked against the
implementation by [`spec/plugin/model.test.ts`](https://github.com/sys9kdr/mushiki/blob/main/spec/plugin/model.test.ts).

## 1. What a plugin is

A plugin is a synchronous definition-time extension function:

```ts
type Plugin<State = {}> = (app: App<State>) => void
```

Plugins run immediately, in registration order, against the same `App`
instance. Mushiki has no plugin encapsulation context: routes, middleware,
finalizers, hooks, metadata, cron jobs, error handlers, and the fallback
handler all belong to the app they are registered on. Scope and prefix come
from the call site (`app.basePath()`, `app.group()`, or the active group
callback), not from a plugin wrapper or registration option.

Plugins are definition-time only. They should mutate the app through the public
definition-time `App` API (`get`, `post`, `use`, `finalize`, `describe`,
`onStart`, `onShutdown`, `onError`, `notFound`, `websocket`, `basePath`,
`group`, nested `plugin`, and similar methods; cron jobs are registered through
the optional plugin API `app.plugin(cron(...))` / `app.plugin(cron.onError(...))`
from `mushiki/cron`).
Calling request-time or lifecycle APIs such as `app.request()`, `app.start()`,
or `app.stop()` from a plugin body is outside the transaction contract: those
side effects are not rolled back.

A plugin body may return a value. The value is ignored at runtime except for
thenable detection, but return values are preserved in the TypeScript type so
`app.plugin(plugin)` can widen the phantom route map from a returned `App`,
route fragment array, or tuple. A returned thenable is rejected with
`TypeError("plugins must be synchronous")`.

Anonymous plugins keep the original function shape and run every time they are
registered. They have no identity, no duplicate suppression, and no dependency
metadata. Identified plugins opt in through `definePlugin()`.

## 2. Definition and metadata validation

`definePlugin(definition)` accepts an object with:

- `id`: non-empty string. It is the plugin's entire identity.
- `version`: optional non-empty string. It is informational only.
- `dependsOn`: optional array of non-empty plugin id strings. The array is
  copied and frozen.
- `fn`: synchronous function.

Invalid definitions throw `TypeError` at definition time: non-object or array
definitions, empty or non-string `id`, invalid `version`, non-array
`dependsOn`, non-string or empty dependency entries, and non-function `fn`.

The returned function is still callable as a normal `Plugin`. Its `id`,
`version`, and `dependsOn` properties are read-only (`writable: false`,
`configurable: false`), and `dependsOn` is frozen. The metadata object uses
`Symbol.for("mushiki.plugin")`, not a module-local symbol, so a plugin created
by a duplicated or bundled copy of the plugin module is still recognized as
identified by another copy of the runtime. Malformed metadata under that
global symbol throws `TypeError("invalid plugin metadata")`.

Identity is attached to the function object itself. Wrapping or binding a
defined plugin (`plugin.bind(null)`, a new wrapper arrow function, or a
proxy that does not forward the symbol) loses identity and makes it anonymous;
register the original function or call `definePlugin()` again.

## 3. Identity, duplicates, and namespacing

An identified plugin's `id` is app-wide and is compared by exact string. It is
independent of module copy, function identity, version, and registration
prefix or group. Two different plugin definitions with the same `id` are the
same plugin for registration purposes.

`createApp({ duplicatePlugins })` controls duplicate handling:

- `"skip"` (default): if `id` is already registered on that app, the duplicate
  registration is a no-op. The second body is not invoked and no state changes.
  The first registration and its version/implementation win.
- `"error"`: duplicate registration throws
  `TypeError('duplicate plugin id "<id>" (<first-label>, <next-label>)')`
  before running the duplicate body, where labels include `@version` when a
  version was declared.

Any other `duplicatePlugins` value throws at app construction time. Identity is
per app: two different apps have independent registries and can register the
same plugin function, even when the plugin function object is shared.

Version is informational and never part of identity. The same `id` with a
different `version` is still a duplicate; Mushiki performs no semver range
check and no automatic version negotiation. If two module copies register the
same `id`, the first successfully registered definition wins under `"skip"`,
and `"error"` reports both labels.

Built-in plugins reserve the `mushiki/` id prefix. Third-party packages should
namespace ids with their package or scope, for example
`"@acme/mushiki-auth"` or `"acme-db/plugin"`, to avoid cross-package
collisions. `mushiki/` is reserved for the framework.

Composable, multi-instance helpers must stay anonymous unless each instance is
given an explicit distinct id by the caller. In particular `cron()` returns an
anonymous plugin so the same app can register multiple schedules; giving every
cron plugin one fixed id would silently skip every schedule after the first
under the default policy.

## 4. Dependencies

`dependsOn` is a declarative ordering check, not a resolver:

- Every listed dependency id must already be successfully registered on the
  same app before the dependent body runs. There is no auto-registration, no
  topological sorting, and no implicit loading.
- A dependency may be skipped as a duplicate of an already registered plugin;
  the id is still registered and satisfies dependents.
- A plugin may not depend on itself. Self-dependency throws
  `TypeError("plugin <id> cannot depend on itself")` at registration, before
  the body runs.
- A plugin may not depend on an id currently being registered in an ancestor
  call. That is a circular dependency error:
  `TypeError("circular plugin dependency detected: <active chain>)`.
  This applies even if the outer plugin would otherwise succeed: a dependency
  must be committed before the dependent body starts.
- A missing dependency throws
  `TypeError('plugin "<id>" depends on plugin "<dep>" which is not registered')`
  before the dependent body runs.
- Duplicate entries in `dependsOn` are harmless. The dependency metadata is
  frozen and copied at definition time.

Because every successful registration adds its id only after its body returns,
a failed registration never satisfies later dependents. When an outer
transaction rolls back, ids registered by nested successful plugins are
removed too, so plugins that depended on them cannot be registered until the
nested plugin succeeds again.

## 5. Re-entrancy and nested registration

A plugin body may call `app.plugin()` synchronously.

- Re-entering the same active id throws
  `TypeError("circular plugin registration detected: <id> -> <id>")`.
  An outer plugin may catch that error and continue; if it catches and later
  succeeds, the outer plugin commits once.
- A nested plugin gets its own savepoint. If the nested body fails, only the
  nested registration is rolled back; if the outer body catches the error and
  continues, mutations made by the outer before the nested call remain and the
  outer can commit.
- If the outer body does not catch a nested failure, the outer transaction
  rolls back as well, restoring state to before the outer call, including
  removing any earlier nested plugins that had already succeeded.
- If the outer body fails after a nested plugin succeeds, both the outer and
  nested registrations and all their mutations are rolled back atomically.
- A nested plugin that depends on an active ancestor fails with the circular
  dependency error above; if the ancestor catches that error and commits, the
  nested plugin is still unregistered and can be registered later once the
  ancestor is registered.

## 6. Transactional rollback

Every plugin invocation, anonymous or identified, is a transaction with a
savepoint. On any failure of the plugin body, the following definition-time
state is restored exactly to its value before that invocation:

- registered route entries, the route method index, route pattern cache, and
  duplicate-route diagnostics;
- middleware and response finalizer registrations;
- start and shutdown lifecycle hooks;
- per-app route metadata (including merged metadata on existing paths);
- optional cron plugin scheduler registrations and cron error handlers,
  captured through the app feature-savepoint registry;
- the waitUntil error handler, error handler, notFound fallback, and global
  WebSocket handler;
- `basePathPrefix` and `groupPrefix`;
- plugin registry entries and dependency state created inside the transaction;
- the active registration stack.

Derived request-plan caches are invalidated on rollback rather than restored;
they are rebuilt from the restored registrations. State restored includes
nested successful registrations because the outer savepoint covers the entire
call subtree. The route metadata revision is bumped on rollback so OpenAPI/MCP
caches cannot observe rolled-back metadata.

Failure propagation preserves the original error object from the body. A
returned thenable throws `TypeError("plugins must be synchronous")` after
rolling back synchronous mutations; a rejected promise is observed with a
no-op rejection handler so it does not become an unhandled rejection. The
plugin is not marked registered and may be retried.

Not rolled back (external side effects): closure counters and other mutations
to objects outside the app, duplicate-route callback invocations or console
warnings already emitted, middleware metadata attached to external middleware
functions, mutations to other `App` instances, and asynchronous work scheduled
by a body after it returns. An async body that continues after an `await` is
unsupported; its later mutations happen outside the transaction and are not
guarded. A plugin that calls runtime lifecycle APIs has the same boundary.

## 7. Built-in plugin policy

| Built-in | Identity | Duplicate behavior |
| --- | --- | --- |
| `health()` | `"mushiki/health"` | Single instance per app; `"skip"` skips a second instance, `"error"` throws a duplicate id error |
| `openApiDocs()` | `"mushiki/openapi-docs"` | Single instance per app; same duplicate policy |
| `mcpEndpoint()` | `"mushiki/mcp-endpoint"` | Single instance per app; same duplicate policy |
| `cron()` / `cron.onError()` | anonymous | Multi-instance; every registration adds a schedule or error handler even under `duplicatePlugins: "error"` |

Built-ins use the same read-only metadata shape as `definePlugin()`. Because
they are identified, registering `health()` twice on one app under the default
policy keeps the first endpoint and skips the second; use
`duplicatePlugins: "error"` to surface accidental duplicate registration.
Built-ins remain callable directly as plain functions (`plugin(app)`) and
remain assignable to the existing `Plugin` / `OpenApiDocsPlugin` types.

## 8. State-machine model and invariants

The executable model in [`spec/plugin/model.ts`](https://github.com/sys9kdr/mushiki/blob/main/spec/plugin/model.ts)
tracks:

- `registered`: map from id to immutable metadata (id, version, dependencies);
- `order`: completion order of successfully registered ids;
- `active`: stack of ids whose bodies are currently running;
- `routes`, `middlewares`, `finalizers`, `hooks`, `metadata`, `cron`,
  `basePath`: definition-time app state;
- `runs`: body invocation counts, which are external side effects and are
  deliberately excluded from rollback.

Its transition relation mirrors the rules above: preconditions check active
recursion, duplicate policy, self-dependency, active-ancestor circularity, and
missing dependencies before the body runs; the body applies actions in order;
a nested registration recurses with its own savepoint; success commits the id
and completion order after the body; any exception or thenable restores the
savepoint except for `runs`, and always pops the active id.

The model checks these safety and liveness-style properties:

- **No active leak**: after any top-level registration, active is empty.
- **Dependency closure**: every registered id's dependencies are registered.
- **Ordering**: every dependency completes before its dependent commits.
- **Unique completion order**: every registered id appears once in `order` and
  every order entry is registered.
- **Atomic failure**: a failed registration leaves every definition-time field
  identical to its pre-call snapshot; body invocation counts are the only
  permitted change.
- **Idempotence**: under `"skip"`, re-registering a committed plugin is a
  no-op; under `"error"`, it throws `duplicate` without changing state.
- **Retry**: a failed plugin is not registered and can be invoked again; if
  its second attempt succeeds, it commits normally.

The model-based test drives generated plugin catalogs (identified and
anonymous, versions, duplicate ids, dependencies including self/cycles, nested
registrations, route/middleware/finalizer/hook/metadata/cron/basePath actions,
throws, and thenables) through both the model and the real `App`, comparing
observable state after every operation.

## 9. Comparison with Fastify and Hono

### Fastify

Fastify's `register()` creates a new encapsulated scope by default and queues
the plugin rather than executing it immediately; avvio runs queued plugins in
registration order with async or callback completion, and `ready()`/`after()`
barriers. Plugins form a directed acyclic graph with parent/child contexts. A
plugin can declare `name`, `version`, `fastify` version range, decorators, and
`dependencies` through `fastify-plugin`; Fastify uses the declared name for
collision detection and dependency graph validation, and dependency checks
verify that named plugins were already loaded before the dependent (they do
not reorder plugins). `fastify-plugin` breaks encapsulation with the hidden
`Symbol.for("skip-override")` property, and `{ prefix }` applies a route prefix
to a plugin registration (except when broken by `fastify-plugin` unless wrapped
in an inner plugin). Plugins can be registered many times under different
prefixes/scopes.

Mushiki adopts Fastify's useful identity concepts: a stable name/id, declared
dependencies, duplicate/collision handling, explicit duplicate policy, and
read-only metadata. It deliberately rejects or changes:

- **No encapsulation contexts**: Mushiki's app is flat; `group()` and
  `basePath()` provide prefixing, and scoped middleware provides path scoping.
  Adding plugin-local decorator/hook visibility would duplicate those
  mechanisms and complicate the zero-cost route plan.
- **No async plugin/readiness DAG**: registration is immediate and synchronous
  so `toBun()`/`start()` cannot race plugin completion. Async bodies are
  rejected and rolled back.
- **No automatic dependency resolution or ordering**: like Fastify,
  `dependsOn` validates order and does not reorder or auto-load plugins; unlike
  Fastify's deferred avvio boot check, Mushiki checks synchronously against
  already-registered ids and does not require `fastify-plugin`-style metadata
  wrappers. This keeps registration order explicit and makes errors immediate.
- **No prefix/options parameter on `register`**: a plugin receives the current
  app and call-site prefix; there is no framework-owned plugin options object.
- **Version is informational**: no Fastify-style version range validation or
  `fastify-plugin` compatibility check.
- **No `skip-override` / fastify-plugin wrapper**: every plugin is app-wide
  immediate by definition; identity is opt-in via `definePlugin()`.
- **Transactional rollback**: Fastify registration failures can leave work in
  a failed boot state; Mushiki restores definition state atomically per
  registration so an app can retry or continue after a caught failure.
- **App-wide ids, not prefix-scoped ids**: the same id in two groups is a
  duplicate. Prefix-scoped identity would make dependency and duplicate rules
  scope-dependent; callers that genuinely need multiple instances should use
  anonymous composition or distinct namespaced ids (as `cron()` does).

### Hono

Hono has no formal plugin identity, dependency metadata, duplicate detection,
or transactional registration. Middleware and handlers are composable
functions registered in order with `use()` and route methods; execution order
is registration order, and middleware wraps `next()`. `.basePath()` clones the
app with a prefix and `.route(path, subApp)` copies the sub-app's routes under
a prefix at call time. Factory helpers such as `createMiddleware()` /
`defineMiddleware()` are type helpers that return the same middleware function;
`createFactory()` / `createApp()` are conveniences for constructing apps, not
runtime plugin registries.

Mushiki adopts Hono's function-composition ergonomics: anonymous plugins are
ordinary functions, local composition needs no wrapper, immediate registration
order is observable, and return values/fragments widen route-map types.
Mushiki differs by adding an optional identity layer (`definePlugin`) with
dedupe, dependency checks, frozen metadata, and transactional rollback, while
keeping anonymous functions first-class and zero-cost when identity is not
needed. Hono's app cloning/route-copy composition is represented in Mushiki by
`group()`, `route()`, and `mount()` rather than plugin encapsulation.

## 10. Findings and changes by iteration

### Round 1: model/spec audit

The first audit found these spec bugs and ambiguities:

1. Plugin failures were non-atomic. A body that added routes, middleware,
   finalizers, hooks, metadata, cron jobs, or handlers and then threw left all
   partial mutations in place; a nested successful plugin also stayed
   registered when the outer body failed.
2. Metadata identity used a module-local `Symbol()`, so a plugin created by a
   duplicated/bundled module copy was treated as anonymous and ran repeatedly
   instead of participating in duplicate/dependency rules.
3. Thenable rejection happened after the body ran, without rolling back, and a
   rejected async body could surface as an unhandled rejection.
4. Route metadata lived in a module-level `WeakMap` outside the app fields, and
   cron/hook/finalizer/handler/prefix/route-index/diagnostic state had no
   rollback path.
5. Built-in plugins were anonymous, so duplicate registration could silently
   double-register or collide at route registration rather than follow the
   plugin duplicate policy; composable `cron()` needed an explicit decision.
6. The rules for version mismatch, active-ancestor dependencies, malformed
   metadata, wrapping/bind, return values, and prefix/scope interactions were
   implicit or untested.

### Round 2: implementation fixes

- Added a per-app savepoint in `index.ts` and route-metadata snapshot/restore
  in `middleware/route-meta.ts`; `PluginRegistry` now wraps every invocation,
  including anonymous plugins, with a savepoint and restores registry and app
  state on body throw or thenable rejection.
- Nested registrations use independent savepoints, so an outer plugin can
  catch an inner failure while an outer failure rolls back the whole subtree.
- Switched plugin metadata to `Symbol.for("mushiki.plugin")`, validated
  malformed metadata, made descriptors explicitly non-writable/non-configurable,
  and observed rejected thenables to avoid unhandled rejections.
- Added stable built-in ids (`mushiki/health`, `mushiki/openapi-docs`,
  `mushiki/mcp-endpoint`) with a lightweight internal constructor shared with
  `definePlugin` metadata, and kept `cron()` anonymous for multi-instance use.
- Added the executable model and model-based tests covering the state machine,
  rollback, re-entrancy, dependencies, duplicates, and invariants.

### Round 3: realistic usage and Fastify/Hono challenge

Deriving scenarios from real integrations and comparing with Fastify/Hono
surfaced and fixed/clarified these additional points:

- **Caught inner failure vs outer rollback**: tests now pin both savepoint
  boundaries, including the outer committing with inner partial state gone and
  the failed inner id still retryable.
- **Nested success under a failing outer**: tests verify the nested id is
  unregistered, its routes/metadata are gone, and a later dependent cannot be
  registered until the nested plugin is re-registered.
- **Active ancestor dependency**: Fastify's graph-style dependency checks might
  suggest resolving against an active parent; Mushiki deliberately rejects it
  as circular and documents that the dependency must be committed first.
- **Group/prefix identity**: Fastify encapsulation and per-register prefixes
  could motivate prefix-scoped ids, but Mushiki keeps ids app-wide and
  call-site prefixing; tests pin first-wins behavior across groups and the
  `"error"` duplicate path.
- **Cross-copy identity and version mismatch**: tests simulate a foreign module
  copy with the global symbol, confirming first-wins under `"skip"` and both
  labels in `"error"`.
- **Built-in single-instance vs cron multi-instance**: tests pin duplicate
  skip/error for health/openApiDocs/mcpEndpoint and confirm cron remains
  anonymous and registers every schedule even under `"error"`.
- **Route-index rollback**: a failed plugin adding a route no longer causes a
  later registration of that path to appear as a duplicate; diagnostics and
  route metadata are restored.
- **Identity loss through wrapping**: `bind()`/wrapper functions lose metadata
  and behave anonymously; this is documented and tested.
- **Return values**: App and route-fragment return values are ignored at
  runtime but preserved for type inference; thenables are rejected.
- **Async boundary**: rollback covers synchronous mutations before a body
  returns a thenable; mutations after an `await` are documented as outside the
  transaction because JavaScript cannot cancel the async continuation.

## 11. Compatibility notes

The 0.2.0 package is unreleased, so the transactional and identity fixes are
treated as correctness fixes rather than legacy behavior. Existing public
entry points (`definePlugin`, `app.plugin`, `duplicatePlugins`, `Plugin`,
`IdentifiedPlugin`, `PluginDefinition`, `DuplicatePluginOption`,
`OpenApiDocsPlugin`, and route-map widening) are preserved.

Behavioral changes to note:

- Failed plugins now roll back all definition-time mutations instead of leaving
  partial state.
- Built-in `health()`, `openApiDocs()`, and `mcpEndpoint()` now carry stable
  ids. Under the default `"skip"` policy, registering a second instance on the
  same app keeps the first and skips the second; use `duplicatePlugins: "error"`
  to catch accidental duplicates. Register them on separate apps or compose
  custom routes if multiple endpoints are required.
- `cron()` is registered through the optional plugin API (`app.plugin(cron(...))`, `cron.onError(...)`) and remains anonymous, so multiple schedules are unaffected.
- Metadata under `Symbol.for("mushiki.plugin")` from another module copy is now
  recognized for identity; malformed metadata throws.
- Internal-only helpers (`PLUGIN_SAVEPOINT`, `createBuiltInPlugin`,
  `createDefinedPlugin`, `GenericPluginDefinition`, `GenericIdentifiedPlugin`)
  remain exported from the plugin module for runtime/type sharing, and the
  `mushiki/openapi-docs` subpath adds the `IdentifiedOpenApiDocsPlugin` type
  (also re-exported type-only from the root). Root runtime exports stay
  core-only; type-only exports are additive.
