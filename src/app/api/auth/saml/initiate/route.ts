import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { ssoLoginPath } from '@/lib/sso-login';
import { env } from '@/server/lib/env';
import { childLogger } from '@/server/lib/logger';
import { prisma } from '@/server/lib/prisma';
import { bindRequestContext, withRequestContext } from '@/server/lib/request-context';
import { rateLimitKeyIp } from '@/server/lib/request-security';
import { extractAuthContext } from '@/server/middleware/auth';
import { checkFixedWindow } from '@/server/middleware/rate-limit';
import { SamlService } from '@/server/services/saml.service';

// A well-formed UUID no organization has, so a miss costs the same query.
const NO_ORG_ID = '00000000-0000-0000-0000-000000000000';

const log = childLogger({ module: 'saml' });
const samlService = new SamlService(prisma);

// 5-minute relay state cookie TTL (seconds)
const RELAY_STATE_MAX_AGE = 5 * 60;

/**
 * GET /api/auth/saml/initiate?org=<urlKey>&redirect=<path>[&test=1]
 *
 * Builds a SAML AuthnRequest and redirects the browser to the IdP.
 * The org URL key and intended post-login redirect are stored in a
 * short-lived `saml_relay` cookie so the callback route can retrieve them.
 * With `test=1` the callback reports the outcome instead of signing anyone in,
 * and an owner of the workspace may run it before SSO is enabled for everyone.
 */
/**
 * Every "SSO can't start for this workspace" outcome — unknown key, SAML never
 * configured, SAML switched off — collapses into this one response, after the
 * same lookups and a fixed minimum latency, so the route is not an oracle for
 * which workspaces exist or how they are set up. A client probe (`probe=1`,
 * used by the sign-in page's fetch) gets a bare 404 it can tell apart from the
 * IdP redirect; a plain navigation lands back on /login with the message.
 */
const MIN_RESPONSE_MS = 300;
export const INITIATE_PER_MINUTE = 20;
export const INITIATE_PER_MINUTE_UNKNOWN_IP = 120;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** An owner in their own session: not an API key, not an impersonating admin. */
async function isOwnerSession(req: NextRequest, orgId: string): Promise<boolean> {
  const auth = await extractAuthContext(
    null,
    req.cookies.get('access_token')?.value ?? null,
    prisma,
  );
  return (
    auth.orgId === orgId &&
    auth.orgRole === 'owner' &&
    !auth.impersonatorId &&
    !Array.isArray(auth.apiKeyScopes)
  );
}

function unavailable(probe: boolean): NextResponse {
  if (probe) {
    return NextResponse.json({ error: 'SSO unavailable' }, { status: 404 });
  }
  return NextResponse.redirect(`${env.APP_URL}${ssoLoginPath({ reason: 'unavailable' })}`, 302);
}

async function handleGet(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const orgKey = searchParams.get('org');
  const redirect = searchParams.get('redirect') ?? '/';
  const probe = searchParams.get('probe') === '1';
  const test = searchParams.get('test') === '1';
  const startedAt = Date.now();

  // With no trusted client IP (TRUST_PROXY_HEADERS unset) everyone shares one
  // bucket with a larger limit: still finite, so the limiter never switches off.
  const { ip, known } = rateLimitKeyIp(req);
  const { exceeded } = await checkFixedWindow(
    `rl:saml-initiate:${ip}`,
    known ? INITIATE_PER_MINUTE : INITIATE_PER_MINUTE_UNKNOWN_IP,
    60,
  );
  if (exceeded) {
    return NextResponse.json(
      { error: 'Too many attempts — try again in a minute' },
      { headers: { 'Retry-After': '60' }, status: 429 },
    );
  }

  const org = orgKey ? await prisma.organization.findUnique({ where: { urlKey: orgKey } }) : null;
  if (org) {
    bindRequestContext({ orgId: org.id });
  }
  const config = await samlService.getConfig(org?.id ?? NO_ORG_ID);

  const usable = org && !org.archivedAt && !org.suspendedAt && config;
  // Trying the settings out before they apply to everyone. The callback takes
  // a disabled configuration only with the permission minted below, and never
  // signs anyone in from it.
  const draftTest =
    usable && !config.enabled && test && !probe && (await isOwnerSession(req, org.id));

  if (!orgKey || !usable || !(config.enabled || draftTest)) {
    if (org) {
      log.warn({ orgId: org.id, orgKey }, config ? 'SAML not enabled' : 'SAML not configured');
    }
    const wait = MIN_RESPONSE_MS - (Date.now() - startedAt);
    if (wait > 0) {
      await sleep(wait);
    }
    return unavailable(probe);
  }

  const appUrl = env.APP_URL;
  const spEntityId = `${appUrl}/api/auth/saml/metadata?org=${orgKey}`;
  const acsUrl = `${appUrl}/api/auth/saml/callback`;

  const samlConfig = {
    emailAttribute: config.emailAttribute,
    idpCert: config.idpCert,
    idpEntityId: config.idpEntityId,
    idpSsoUrl: config.idpSsoUrl,
    jitProvisioning: config.jitProvisioning,
    nameAttribute: config.nameAttribute,
  };

  let relayState: string;
  let idpRedirectUrl: string;
  try {
    // RelayState encodes the org key and redirect target so the callback can
    // route the user correctly after a successful assertion.
    relayState = Buffer.from(
      JSON.stringify({
        orgKey,
        redirect,
        ...(test ? { test: draftTest ? await samlService.allowTestRun(org.id) : true } : {}),
      }),
    ).toString('base64url');
    idpRedirectUrl = samlService.buildAuthnRequest(samlConfig, spEntityId, acsUrl, relayState);
  } catch (err) {
    // An IdP URL that saving would refuse today, or no Redis for a draft test.
    log.warn({ err, orgId: org.id, orgKey }, 'SAML sign-in could not start');
    return unavailable(probe);
  }

  log.info({ orgId: org.id, orgKey }, 'Redirecting to IdP for SAML SSO');

  const res = NextResponse.redirect(idpRedirectUrl, 302);

  // Store relayState in a cookie as a backup (some IdPs don't round-trip it)
  res.cookies.set('saml_relay', relayState, {
    httpOnly: true,
    maxAge: RELAY_STATE_MAX_AGE,
    path: '/',
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
  });

  return res;
}

export const GET = withRequestContext('auth/saml/initiate', handleGet);
