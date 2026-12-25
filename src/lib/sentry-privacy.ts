/**
 * Keeps secrets in page addresses out of Sentry's browser reports. A `/verify`
 * link holds an e-mail address and a sign-in code, an `/invite` link a token, and
 * the `/auth` callbacks an OAuth code.
 * `SENTRY_DATA_COLLECTION` covers errors but not session replay, which records
 * the full address in several places.
 */

const PRIVATE_PAGE = /^\/(?:auth|invite|login|no-access|onboarding|verify)(?:[/?#]|$)/;

/**
 * Whether session replay may run on this page. A recording states the address
 * in an event the SDK offers no hook for, so these pages must not be recorded
 * at all.
 */
export function mayRecordReplay(href: string): boolean {
  try {
    return !PRIVATE_PAGE.test(new URL(href, 'http://local').pathname);
  } catch {
    return false;
  }
}

function scrubText(text: string): string {
  return text
    .replace(/((?:https?:\/)?\/[^\s?#"'<>]*)\?[^\s#"'<>]*/g, '$1')
    .replace(/\/invite\/[^\s/?#"'<>]+/g, '/invite/[token]');
}

/**
 * Remove query strings and invitation tokens from every string in a report, in
 * place: the SDK keeps references to parts of an event, so a copy could miss.
 */
export function scrubAddresses<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') {
    return scrubText(value) as T;
  }
  if (typeof value !== 'object' || value === null || seen.has(value)) {
    return value;
  }
  seen.add(value);
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const before = record[key];
    const after = scrubAddresses(before, seen);
    if (after !== before) {
      record[key] = after;
    }
  }
  return value;
}
