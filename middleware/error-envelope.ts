/**
 * Tiny shared helpers for Mushiki's unified JSON error envelope: JSON escaping
 * and default response headers. The full `HttpError`/`errorResponse`/status
 * table implementation lives in `http-error.ts`; root default 500 handling
 * imports only this module so a minimal app bundle does not pull the table.
 *
 * Internal module: not part of the public package exports.
 */

export const DEFAULT_ERROR_HEADERS = new Headers({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
})

const JSON_ESCAPE = /[<>&\u2028\u2029]/g
const JSON_ESCAPE_TEST = /[<>&\u2028\u2029]/

/** Escape HTML-significant characters in serialized JSON text. */
export function escapeJson(text: string): string {
  if (!JSON_ESCAPE_TEST.test(text)) return text
  return text.replace(JSON_ESCAPE, (char) => {
    switch (char) {
      case "<":
        return "\\u003c"
      case ">":
        return "\\u003e"
      case "&":
        return "\\u0026"
      case "\u2028":
        return "\\u2028"
      default:
        return "\\u2029"
    }
  })
}

/** Serialize an error envelope object and escape HTML-significant characters. */
export function serializeEnvelope(envelope: unknown): string {
  return escapeJson(JSON.stringify(envelope))
}
