# Ported compatibility tests

These tests are adapted from the upstream test suites of three popular
JavaScript HTTP frameworks to verify that Mushiki matches their observable HTTP
behavior while using Mushiki's own public API (`createApp`, `app.request()`,
`Bun.serve()`, Web `Request`/`Response`, `Context`, and middleware).

| Framework | Upstream version | Adapted tests | Upstream license |
| --- | --- | --- | --- |
| Hono | v5.0.5 (`10314ab3bf8d90105a520dda1090aebeafc322e8`) | `hono/hono.test.ts` | [`licenses/HONO.LICENSE`](./licenses/HONO.LICENSE) |
| Elysia | 1.4.34 (`80f63b9ec0d32f5ba85b2ec15c840347073e2dcd`) | `elysia/elysia.test.ts` | [`licenses/ELYSIA.LICENSE`](./licenses/ELYSIA.LICENSE) |
| Express | v5.3.0 (`cf6722bf89a86905281d9160b6482e08166b5ef0`) | `express/express.test.ts` | [`licenses/EXPRESS.LICENSE`](./licenses/EXPRESS.LICENSE) |

Each framework directory contains a `PROVENANCE.md` listing the exact upstream
test files and scenarios adapted, the adaptation rules, and any omitted or
divergent upstream behavior. The license files are verbatim copies of the
upstream MIT licenses.

Run the ported suite with:

```bash
bun test test/ported
```
