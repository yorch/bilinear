import { randomInt } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { safeRelativePath } from '@/lib/safe-path';
import { type SamlFailure, ssoLoginPath, ssoTestResultPath } from '@/lib/sso-login';
import { env } from '@/server/lib/env';
import { MAX_SAML_CALLBACK_BODY_BYTES } from '@/server/lib/limits';
import { childLogger } from '@/server/lib/logger';
import { prisma } from '@/server/lib/prisma';
import { bindRequestContext, withRequestContext } from '@/server/lib/request-context';
import {
  ACCESS_TOKEN_MAX_AGE,
  getClientIp,
  REFRESH_TOKEN_MAX_AGE,
  rateLimitKeyIp,
  readBodyCapped,
  setSessionCookie,
} from '@/server/lib/request-security';
import { checkFixedWindow } from '@/server/middleware/rate-limit';
import { AuditLogService } from '@/server/services/audit-log.service';
import { AuthService } from '@/server/services/auth.service';
import { SamlAccessDeniedError, SamlParseError, SamlService } from '@/server/services/saml.service';
import { UserService } from '@/server/services/user.service';

const log = childLogger({ module: 'saml' });
const samlService = new SamlService(prisma);
const auditLogService = new AuditLogService(prisma);
const authService = new AuthService(prisma, new UserService(prisma));

/**
 * POST /api/auth/saml/callback
 *
 * Receives the SAML Response from the IdP (HTTP-POST binding).
 * Parses and validates the assertion, resolves it to a user this workspace may
 * sign in, issues a session bound to the workspace, and sets httpOnly cookies
 * before redirecting to it. A browser navigated here, so nothing answers with
 * a bare error: every refusal lands back on /login, with a reference code when
 * the why is only in the log.
 *
 * A test run (relay state `test`) stops after the validation: it reports
 * whether the assertion would work and leaves the session, the accounts and the
 * invitations alone. The relay state is the browser's to forge, which is fine:
 * the flag only ever takes the sign-in away. A configuration that is not
 * enabled is accepted for a test run alone, and only against the one-time
 * permission `initiate` gave an owner (`SamlService.allowTestRun`).
 */

/**
 * Per-IP cap on callback posts (fixed one-minute window). They come from the
 * users' browsers, so one IP can be a whole office signing in on Monday morning.
 * The body cap is what bounds the cost of each.
 */
const CALLBACK_PER_MINUTE = 300;
/** Cap on the bucket every caller shares when client IPs are unknown. */
const CALLBACK_PER_MINUTE_UNKNOWN_IP = 3000;

const REFERENCE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** What a visitor quotes to an admin, who finds it in the log. */
function newReference(): string {
  return Array.from(
    { length: 8 },
    () => REFERENCE_ALPHABET[randomInt(REFERENCE_ALPHABET.length)],
  ).join('');
}

/** 303: the browser follows with a GET, so a reload can't resubmit the answer. */
function redirectTo(path: string): NextResponse {
  const res = NextResponse.redirect(`${env.APP_URL}${path}`, 303);
  res.cookies.delete('saml_relay');
  return res;
}

function refuse(why: string, details: { org?: string; orgId?: string } = {}): NextResponse {
  const ref = newReference();
  log.warn({ orgId: details.orgId, ref, why }, 'SAML sign-in refused');
  return redirectTo(ssoLoginPath({ org: details.org, reason: 'failed', ref }));
}

async function handlePost(req: NextRequest) {
  let samlResponse: string | null = null;
  let relayState: string | null = null;

  // Unauthenticated and reachable by anyone, so throttled like `initiate`
  // before any body is read: each accepted post costs a base64 decode, an XML
  // parse and a signature check. With no trusted client IP everyone shares one
  // bucket with a larger limit, so the limiter never switches off.
  const { ip, known } = rateLimitKeyIp(req);
  const { exceeded } = await checkFixedWindow(
    `rl:saml-callback:${ip}`,
    known ? CALLBACK_PER_MINUTE : CALLBACK_PER_MINUTE_UNKNOWN_IP,
    60,
  );
  if (exceeded) {
    return refuse('rate limited');
  }

  try {
    // `req.formData()` buffers the whole post before anything can be checked,
    // and a chunked body declares no length to reject on — so read it under a
    // hard cap first. No real assertion comes near the cap, so this one answer
    // is a bare 413 rather than a trip back to /login.
    const body = await readBodyCapped(req, MAX_SAML_CALLBACK_BODY_BYTES);
    if (!body) {
      log.warn('SAML callback body over the size cap');
      return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
    }
    const formData = await new Response(new Uint8Array(body), {
      headers: { 'Content-Type': req.headers.get('content-type') ?? '' },
    }).formData();
    samlResponse = formData.get('SAMLResponse') as string | null;
    relayState =
      (formData.get('RelayState') as string | null) ?? req.cookies.get('saml_relay')?.value ?? null;
  } catch {
    return refuse('unreadable form data');
  }

  if (!samlResponse) {
    return refuse('missing SAMLResponse');
  }

  // Decode relay state to get org key and redirect target
  let orgKey: unknown;
  let redirectPath: string | null = null;
  let test: unknown;
  try {
    const decoded = JSON.parse(Buffer.from(relayState ?? '', 'base64url').toString('utf8'));
    orgKey = decoded.orgKey;
    test = decoded.test;
    // The shared guard covers backslashes and control characters as well as
    // protocol-relative URLs; some browsers turn those into an authority.
    redirectPath = safeRelativePath(decoded.redirect);
  } catch {
    return refuse('missing or unreadable relay state');
  }
  if (typeof orgKey !== 'string' || !orgKey) {
    return refuse('no workspace in the relay state');
  }
  const isTest = Boolean(test);

  const org = await prisma.organization.findUnique({
    where: { urlKey: orgKey },
  });

  if (!org || org.archivedAt || org.suspendedAt) {
    return refuse('unknown or locked workspace', { orgId: org?.id });
  }
  bindRequestContext({ orgId: org.id });

  const config = await samlService.getConfig(org.id);
  const accepted =
    config?.enabled ||
    (config && typeof test === 'string' && (await samlService.claimTestRun(org.id, test)));
  if (!config || !accepted) {
    return refuse('SAML is not enabled', { orgId: org.id });
  }

  // Computed the same way as the initiate/metadata routes so the audience
  // check in parseAndValidateResponse can confirm this assertion was minted
  // for this SP, not replayed from a different one.
  const appUrl = env.APP_URL;
  const spEntityId = `${appUrl}/api/auth/saml/metadata?org=${orgKey}`;

  const samlConfig = {
    emailAttribute: config.emailAttribute,
    idpCert: config.idpCert,
    idpEntityId: config.idpEntityId,
    idpSsoUrl: config.idpSsoUrl,
    jitProvisioning: config.jitProvisioning,
    nameAttribute: config.nameAttribute,
    spEntityId,
  };

  let claims: Awaited<ReturnType<SamlService['parseAndValidateResponse']>>;
  try {
    claims = await samlService.parseAndValidateResponse(samlConfig, samlResponse);
  } catch (err) {
    if (!(err instanceof SamlParseError)) {
      throw err;
    }
    const code: SamlFailure = err.code;
    if (code === 'used' && !isTest) {
      // A reload or a double submit. The first one may have signed them in, in
      // which case /login sends them on to where they were going.
      log.warn({ orgId: org.id }, 'SAML response already used');
      return redirectTo(
        ssoLoginPath({ next: redirectPath ?? `/${orgKey}`, org: orgKey, reason: 'used' }),
      );
    }
    if (!isTest) {
      return refuse(err.message, { org: orgKey, orgId: org.id });
    }
    const ref = newReference();
    log.warn({ orgId: org.id, ref, why: err.message }, 'SAML SSO test failed');
    return redirectTo(ssoTestResultPath(org.urlKey, code, ref));
  }

  if (isTest) {
    const member = await prisma.organizationMember.findFirst({
      select: { id: true },
      where: { organizationId: org.id, user: { active: true, email: claims.email } },
    });
    if (member) {
      await samlService.recordWorked(org.id, config);
    }
    log.info({ isMember: member !== null, orgId: org.id }, 'SAML SSO test passed validation');
    return redirectTo(ssoTestResultPath(org.urlKey, member ? 'member' : 'stranger'));
  }

  let userId: string;
  try {
    ({ userId } = await samlService.resolveSsoUser(org.id, claims, {
      jitProvisioning: config.jitProvisioning,
    }));
  } catch (err) {
    if (err instanceof SamlAccessDeniedError) {
      // No email: it is PII, and the IdP's own log has the attempt.
      log.warn({ orgId: org.id, reason: err.reason }, 'SSO login refused');
      return redirectTo(ssoLoginPath({ org: orgKey, reason: 'denied' }));
    }
    throw err;
  }
  await samlService.recordWorked(org.id, config);
  bindRequestContext({ userId });

  // Bound to this org: its own admins control the identity provider, so the
  // assertion is worth nothing anywhere else.
  const { accessToken, refreshToken } = await authService.issueSsoSession(userId, org.id);

  log.info({ orgId: org.id, userId }, 'SAML SSO login successful');

  void auditLogService.log({
    action: 'auth.login',
    ipAddress: getClientIp(req) ?? undefined,
    metadata: { idpEntityId: config.idpEntityId, method: 'saml' },
    orgId: org.id,
    userAgent: req.headers.get('user-agent') ?? undefined,
    userId,
  });

  const res = redirectTo(redirectPath ?? `/${orgKey}`);

  setSessionCookie(res, 'access_token', accessToken, ACCESS_TOKEN_MAX_AGE);
  setSessionCookie(res, 'refresh_token', refreshToken, REFRESH_TOKEN_MAX_AGE);

  return res;
}

export const POST = withRequestContext('auth/saml/callback', handlePost);
