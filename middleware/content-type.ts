/**
 * Shared Content-Type media-type essence helpers.
 *
 * Internal module: not part of the public package exports.
 */

/**
 * Lowercased media type before any `;` parameters. Missing/empty headers
 * normalize to `""`.
 */
export function contentTypeEssence(value: string | null | undefined): string {
  if (!value) return ""
  const semi = value.indexOf(";")
  return (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase()
}

/** JSON media types are `application/json` and any `*+json` structured suffix. */
export function isJsonEssence(essence: string | null | undefined): boolean {
  return essence === "application/json" || (essence?.endsWith("+json") ?? false)
}
