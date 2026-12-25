# Express ported test provenance

This directory contains compatibility tests adapted from the upstream Express
test suite.

## Upstream source

- Repository: <https://github.com/expressjs/express> (git clone URL:
  <https://github.com/expressjs/express.git>)
- Version: `v5.3.0`
- Commit: `cf6722bf89a86905281d9160b6482e08166b5ef0`
- License: MIT (see [`../licenses/EXPRESS.LICENSE`](../licenses/EXPRESS.LICENSE),
  copied unchanged from the upstream `LICENSE` at the commit above)

## Upstream test files adapted

The test scenarios in `express.test.ts` were adapted from the following
upstream files (paths relative to the Express repository root):

- `test/app.js` — 404 without routes
- `test/app.all.js` — `app.all()` across methods, wildcard route behavior
- `test/app.head.js` — HEAD defaults to GET with matching headers; explicit
  `app.head()` override
- `test/app.options.js` — explicit `app.options()` override; unknown OPTIONS
  path returns 404
- `test/app.route.js` — chained method registration, route callbacks,
  rejected promise handling
- `test/app.router.js` — HTTP method dispatch, dynamic parameter decoding,
  route callback ordering
- `test/app.routes.error.js` — thrown/propagated errors and error handling
- `test/app.use.js` — multiple middleware arguments, path-scoped middleware,
  middleware handling all requests
- `test/middleware.basic.js` — middleware `.next()` order and terminal handler
- `test/req.query.js` — simple query parameter parsing
- `test/express.json.js` — JSON parsing, empty bodies, invalid JSON, limit,
  duplicated middleware
- `test/express.urlencoded.js` — urlencoded parsing, repeated keys, extended
  syntax left literal
- `test/express.text.js` — text/plain parsing and charset handling
- `test/express.static.js` — static file serving and repeated requests
- `test/res.status.js` — valid response status codes
- `test/res.set.js` — setting response headers and coercing values
- `test/res.append.js` — appending multiple `Set-Cookie` headers
- `test/res.redirect.js` — redirect status/location and HEAD body stripping
- `test/res.cookie.js` — cookie attributes, invalid expires, reading cookies

## Adaptation notes

- Tests use Mushiki's public API only: `createApp`, `app.request()`,
  `Bun.serve()`, Web `Request`/`Response`/`Headers`, `Context`, and Mushiki
  middleware (`body`, `cookie`, `setCookie`).
- Express `req`/`res` helpers (`res.status`, `res.send`, `res.set`,
  `res.cookie`, `res.redirect`, `res.append`, `res.sendStatus`, etc.) do not
  exist in Mushiki. Their observable behavior is ported using Web
  `Request`/`Response` and Mushiki's middleware/helpers.
- `body()` accepts a byte limit number rather than Express's string size
  syntax (`"1kb"`), and an empty JSON body leaves `state.body` undefined rather
  than `{}`; the adapted handler normalizes `state.body ?? {}`.
- `setCookie` takes `maxAge` in seconds (not milliseconds), does not default
  `Path=/`, and validates options eagerly; the tests pass `path` explicitly and
  assert the resulting `Set-Cookie` header and error handling.
- Express's `req.url` is stripped inside mounted middleware; Mushiki keeps the
  full request URL, so path-scoped middleware tests assert on the full
  pathname while preserving the prefix/subtree matching behavior.
- Express-only features without a Mushiki equivalent are omitted rather than
  faked: views/`res.render`, `app.set` settings (including query parser
  configuration), sub-app mounting, array/regexp route patterns, 4-arity error
  middleware, automatic `OPTIONS` `Allow` negotiation, malformed-param 400
  rejection (Mushiki mirrors Bun's lossy percent-decoding), and Node-specific
  body-parser options (inflate/content-encoding, extended urlencoded objects).
- `test/ported/express/fixtures/todo.txt` is a small fixture matching the
  content used by the upstream static-file test (`- groceries`) for the
  BunFile static route test.
