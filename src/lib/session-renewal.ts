/** On `/login`: renewing the session was just tried and failed, so don't again. */
export const LOGIN_RENEWAL_PARAM = 'renewal';

/** Renews the session cookies during a page load, then continues to `next`. */
export function sessionRenewalPath(next: string): string {
  return `/api/auth/refresh?next=${encodeURIComponent(next)}`;
}
