import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { safeRelativePath } from '@/lib/safe-path';
import { ssoLoginPath, ssoTestResultPath } from '@/lib/sso-login';
import { env } from '@/server/lib/env';
import { childLogger } from '@/server/lib/logger';
import { prisma } from '@/server/lib/prisma';
import { bindRequestContext, withRequestContext } from '@/server/lib/request-context';
import {
  ACCESS_TOKEN_MAX_AGE,
  getClientIp,
  REFRESH_TOKEN_MAX_AGE,
  setSessionCookie,
} from '@/server/lib/request-security';
import { AuditLogService } from '@/server/services/audit-log.service';
import { AuthService } from '@/server/services/auth.service';
import { SamlAccessDeniedError, SamlService } from '@/server/services/saml.service';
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
 * before redirecting to it. Someone it may not sign in lands back on /login
 * with an explanation.
 *
 * A test run (relay state `test`) stops after the validation: it reports
 * whether the assertion would work and leaves the session, the accounts and the
 * invitations alone. The relay state is the browser's to forge, which is fine:
 * the flag only ever takes the sign-in away.
 */
async function handlePost(req: NextRequest) {
  let samlResponse: string | null = null;
  let relayState: string | null = null;

  try {
    const formData = await req.formData();
    samlResponse = formData.get('SAMLResponse') as string | null;
    relayState =
      (formData.get('RelayState') as string | null) ?? req.cookies.get('saml_relay')?.value ?? null;
  } catch {
    return NextResponse.json({ error: 'Invalid form data' }, { status: 400 });
  }

  if (!samlResponse) {
    return NextResponse.json({ error: 'Missing SAMLResponse' }, { status: 400 });
  }

  // Decode relay state to get org key and redirect target
  let orgKey: string;
  let redirectPath: string = '/';
  let isTest = false;

  if (relayState) {
    try {
      const decoded = JSON.parse(Buffer.from(relayState, 'base64url').toString('utf8')) as {
        orgKey?: string;
        redirect?: string;
        test?: boolean;
      };
      orgKey = decoded.orgKey ?? '';
      redirectPath = decoded.redirect ?? '/';
      isTest = decoded.test === true;
    } catch {
      return NextResponse.json({ error: 'Invalid relay state' }, { status: 400 });
    }
  } else {
    return NextResponse.json({ error: 'Missing relay state' }, { status: 400 });
  }

  if (!orgKey) {
    return NextResponse.json({ error: 'Missing org key in relay state' }, { status: 400 });
  }

  const org = await prisma.organization.findUnique({
    where: { urlKey: orgKey },
  });

  if (!org || org.archivedAt || org.suspendedAt) {
    return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
  }
  bindRequestContext({ orgId: org.id });

  const config = await samlService.getConfig(org.id);
  if (!config?.enabled) {
    return NextResponse.json({ error: 'SAML SSO is not enabled' }, { status: 400 });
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
    const message = (err as Error).message;
    log.warn({ message, orgId: org.id }, 'SAML response parse error');
    return NextResponse.json({ error: message }, { status: 400 });
  }

  if (isTest) {
    const member = await prisma.organizationMember.findFirst({
      select: { id: true },
      where: { organizationId: org.id, user: { active: true, email: claims.email } },
    });
    log.info({ isMember: member !== null, orgId: org.id }, 'SAML SSO test passed validation');
    const reported = NextResponse.redirect(
      `${appUrl}${ssoTestResultPath(org.urlKey, member ? 'member' : 'stranger')}`,
      303,
    );
    reported.cookies.delete('saml_relay');
    return reported;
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
      const denied = NextResponse.redirect(
        `${appUrl}${ssoLoginPath({ org: orgKey, reason: 'denied' })}`,
        303,
      );
      denied.cookies.delete('saml_relay');
      return denied;
    }
    throw err;
  }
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

  // Sanitize redirect through the shared guard. The inline check this
  // replaced covered protocol-relative URLs but not backslashes or control
  // characters, both of which some browsers normalize into a scheme or an
  // authority — on an auth callback, of all places.
  const safeRedirect = safeRelativePath(redirectPath) ?? `/${orgKey}`;
  const destination = `${appUrl}${safeRedirect}`;

  const res = NextResponse.redirect(destination, 302);

  setSessionCookie(res, 'access_token', accessToken, ACCESS_TOKEN_MAX_AGE);
  setSessionCookie(res, 'refresh_token', refreshToken, REFRESH_TOKEN_MAX_AGE);

  // Clear the relay state cookie
  res.cookies.delete('saml_relay');

  return res;
}

export const POST = withRequestContext('auth/saml/callback', handlePost);
