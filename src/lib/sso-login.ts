/**
 * Why the sign-in page is asking about single sign-on. Carried as `?sso=`:
 * - `required`: the workspace enforces SSO and this session is not from it.
 * - `bound`: this is an SSO session, asking for something outside its workspace.
 * - `denied`: the identity provider vouched for someone the workspace doesn't know.
 * - `failed`: the identity provider's answer was refused. The why is in the
 *   server log, under the reference code the page shows (`ref`).
 * - `used`: that answer was already used once, so the sign-in page was reloaded
 *   or resubmitted; the first use may well have signed them in.
 * - `unavailable`: SSO can't start for that workspace.
 */
export const SSO_LOGIN_REASONS = [
  'bound',
  'denied',
  'failed',
  'required',
  'unavailable',
  'used',
] as const;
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
  ref?: string;
}): string {
  const params = new URLSearchParams({ sso: opts.reason });
  if (opts.org) {
    params.set('org', opts.org);
  }
  if (opts.next) {
    params.set('next', opts.next);
  }
  if (opts.ref) {
    params.set('ref', opts.ref);
  }
  return `/login?${params.toString()}`;
}

/** A reference code from the URL, shown back to the visitor; null unless well-formed. */
export function parseSsoReference(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Z0-9]{8}$/.test(value) ? value : null;
}

/** Why an identity provider's answer was refused. */
export const SAML_FAILURES = [
  'algorithm',
  'audience',
  'email',
  'expired',
  'issuer',
  'malformed',
  'not_yet_valid',
  'refused',
  'signature',
  'unsigned',
  'used',
] as const;
export type SamlFailure = (typeof SAML_FAILURES)[number];

/** Why a SAML configuration was not saved. Travels as `extensions.reason`. */
export type SamlConfigProblem =
  | 'certificate_invalid'
  | 'certificate_key'
  | 'certificate_missing'
  | 'certificate_multiple'
  | 'enforce_disabled'
  | 'enforce_untested'
  | 'enforced_change_untested'
  | 'sso_url';

/**
 * What "Test SSO" found out: the identity provider's answer is valid and names
 * a current `member`, or someone who isn't one (a `stranger`); or it was
 * refused, and why. Carried back to the security settings as `?ssoTest=`.
 */
export type SsoTestResult = 'member' | 'stranger' | SamlFailure;

export function ssoTestStartPath(orgKey: string): string {
  const params = new URLSearchParams({ org: orgKey, test: '1' });
  return `/api/auth/saml/initiate?${params.toString()}`;
}

export function ssoTestResultPath(orgKey: string, result: SsoTestResult, ref?: string): string {
  return `/${orgKey}/settings/security?ssoTest=${result}${ref ? `&ref=${ref}` : ''}`;
}

export function parseSsoTestResult(value: unknown): SsoTestResult | null {
  return (['member', 'stranger', ...SAML_FAILURES] as const).find(r => r === value) ?? null;
}
