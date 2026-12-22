/**
 * Why the sign-in page is asking about single sign-on. Carried as `?sso=`:
 * - `required`: the workspace enforces SSO and this session is not from it.
 * - `bound`: this is an SSO session, asking for something outside its workspace.
 * - `denied`: the identity provider vouched for someone the workspace doesn't know.
 * - `unavailable`: SSO can't start for that workspace.
 */
export const SSO_LOGIN_REASONS = ['bound', 'denied', 'required', 'unavailable'] as const;
export type SsoLoginReason = (typeof SSO_LOGIN_REASONS)[number];

/** Null for anything that isn't one of the known reasons — it comes from the URL. */
export function parseSsoLoginReason(value: unknown): SsoLoginReason | null {
  return SSO_LOGIN_REASONS.find(reason => reason === value) ?? null;
}

/**
 * The sign-in page with an SSO explanation. Unlike plain `/login`, it renders
 * for a signed-in visitor too: their session is the thing that isn't enough, so
 * bouncing them back into the app would loop.
 */
export function ssoLoginPath(opts: {
  next?: string | null;
  org?: string | null;
  reason: SsoLoginReason;
}): string {
  const params = new URLSearchParams({ sso: opts.reason });
  if (opts.org) {
    params.set('org', opts.org);
  }
  if (opts.next) {
    params.set('next', opts.next);
  }
  return `/login?${params.toString()}`;
}

/**
 * What "Test SSO" found out: the identity provider's answer is valid and names
 * a current `member`, or someone who isn't one (a `stranger`). Carried back to
 * the security settings as `?ssoTest=`.
 */
export type SsoTestResult = 'member' | 'stranger';

export function ssoTestStartPath(orgKey: string): string {
  const params = new URLSearchParams({ org: orgKey, test: '1' });
  return `/api/auth/saml/initiate?${params.toString()}`;
}

export function ssoTestResultPath(orgKey: string, result: SsoTestResult): string {
  return `/${orgKey}/settings/security?ssoTest=${result}`;
}

export function parseSsoTestResult(value: unknown): SsoTestResult | null {
  return value === 'member' || value === 'stranger' ? value : null;
}
