/** Any RFC 4122 UUID, case-insensitive. Check client-supplied ids that reach a `::uuid` column. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
