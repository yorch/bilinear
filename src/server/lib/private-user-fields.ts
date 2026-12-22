/**
 * `User` columns no other person may receive. `calendarFeedToken` is a working
 * bearer secret (it is the whole credential of the iCal feed URL).
 */
export const PRIVATE_USER_FIELDS = {
  calendarFeedToken: true,
  githubId: true,
  googleId: true,
  isPlatformAdmin: true,
  passwordHash: true,
} as const;

/**
 * Remove those columns at any depth of a payload about to leave the server.
 *
 * Rows travel with their relations (a comment carries its author, its reactions
 * and their users), so omitting the columns only where a `User` is the top-level
 * row leaks them from every nested one. Returns the same object when there is
 * nothing to remove. Only arrays and plain objects are walked: a Date, Decimal
 * or Buffer is a value.
 */
export function stripPrivateUserFields<T>(value: T): T {
  if (Array.isArray(value)) {
    const next = value.map(stripPrivateUserFields);
    return next.some((item, i) => item !== value[i]) ? (next as T) : value;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (Object.hasOwn(PRIVATE_USER_FIELDS, key)) {
      changed = true;
      continue;
    }
    const stripped = stripPrivateUserFields(item);
    changed ||= stripped !== item;
    next[key] = stripped;
  }
  return changed ? (next as T) : value;
}
