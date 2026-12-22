import { loginRedirectPath } from '@/lib/deep-link';

/** On `/login`: renewing the session was just tried and failed, so don't again. */
export const LOGIN_RENEWAL_PARAM = 'renewal';

/** Renews the session cookies during a page load, then continues to `next`. */
export function sessionRenewalPath(next: string): string {
  return `/api/auth/refresh?next=${encodeURIComponent(next)}`;
}

/** `reason` for a sign-in or renewal refused because the account is suspended. */
export const ACCOUNT_SUSPENDED = 'ACCOUNT_SUSPENDED';

/** On `/login`: why the session ended. Its only value is `suspended`. */
export const LOGIN_ACCOUNT_PARAM = 'account';

export function suspendedLoginPath(next: string): string {
  return `${loginRedirectPath(next, '/')}&${LOGIN_ACCOUNT_PARAM}=suspended`;
}
