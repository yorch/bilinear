import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { verifyAccessToken } from '@/server/lib/jwt';
import { childLogger } from '@/server/lib/logger';
import { prisma } from '@/server/lib/prisma';
import { bindRequestContext, withRequestContext } from '@/server/lib/request-context';
import {
  ACCESS_TOKEN_MAX_AGE,
  getClientIp,
  isOriginAllowed,
  REFRESH_TOKEN_MAX_AGE,
  setSessionCookie,
} from '@/server/lib/request-security';
import { AuditLogService } from '@/server/services/audit-log.service';
import { AccountSuspendedError, AuthService } from '@/server/services/auth.service';
import { PlatformAdminService } from '@/server/services/platform-admin.service';
import { UserService } from '@/server/services/user.service';

const log = childLogger({ module: 'impersonation' });

/**
 * End impersonation and restore the platform admin's own session. The
 * impersonator's identity comes from the `impersonatorId` claim inside the
 * current impersonation token — read directly via `verifyAccessToken` rather
 * than `extractAuthContext`, so the admin can always exit even if the
 * impersonated target was suspended mid-session (which would otherwise null
 * out the context and strip the claim). We re-verify the impersonator is still
 * an active platform admin before minting fresh admin tokens; if not, the
 * impersonation ends anyway and the browser is signed out.
 */
async function handlePost(req: NextRequest) {
  if (!isOriginAllowed(req)) {
    return NextResponse.json({ error: 'Origin not allowed' }, { status: 403 });
  }

  const cookieToken = req.cookies.get('access_token')?.value ?? null;
  let impersonatorId: string | undefined;
  let targetUserId: string | undefined;
  let targetOrgId: string | null | undefined;
  if (cookieToken) {
    try {
      const payload = await verifyAccessToken(cookieToken);
      impersonatorId = payload.impersonatorId;
      targetUserId = payload.userId;
      targetOrgId = payload.orgId;
    } catch {
      // fall through — treated as "not impersonating"
    }
  }

  if (!impersonatorId) {
    return NextResponse.json({ error: 'Not impersonating' }, { status: 400 });
  }

  const admin = await prisma.user.findUnique({
    select: { active: true, displayName: true, isPlatformAdmin: true },
    where: { id: impersonatorId },
  });
  bindRequestContext({ userId: impersonatorId });

  // The admin's own session comes back only while they are still an active
  // platform admin. Otherwise the impersonation still ends — it must never
  // outlive the authority it was started with — and the browser is simply
  // signed out: both cookies are cleared instead of answering with an error
  // that leaves the impersonation token in place.
  let pair: { accessToken: string; refreshToken: string } | null = null;
  if (admin?.active && admin.isPlatformAdmin) {
    const userService = new UserService(prisma);
    const authService = new AuthService(prisma, userService);
    try {
      const org = await userService.getOrganizationForUser(impersonatorId);
      pair = await authService.reissueTokens(impersonatorId, org?.id ?? null, null);
    } catch (err) {
      // Suspended between the read above and the reissue.
      if (!(err instanceof AccountSuspendedError)) {
        throw err;
      }
    }
  }
  if (!pair) {
    log.warn(
      { impersonatorId, targetUserId },
      'Impersonation ended without restoring the admin session: account suspended or no longer a platform admin',
    );
  }

  void new PlatformAdminService(prisma).recordAudit({
    action: 'user.impersonation_ended',
    actorId: impersonatorId,
    ipAddress: getClientIp(req),
    targetId: targetUserId ?? null,
    targetType: 'User',
  });

  if (targetOrgId) {
    void new AuditLogService(prisma).log({
      action: 'impersonation.ended',
      ipAddress: getClientIp(req),
      metadata: { impersonatorId, impersonatorName: admin?.displayName ?? null },
      orgId: targetOrgId,
      resourceId: targetUserId ?? null,
      resourceType: 'User',
      userId: targetUserId ?? null,
    });
  }

  if (!pair) {
    const res = NextResponse.json({ signedOut: true, success: true });
    res.cookies.delete('access_token');
    res.cookies.delete('refresh_token');
    return res;
  }

  const res = NextResponse.json({ success: true });
  setSessionCookie(res, 'access_token', pair.accessToken, ACCESS_TOKEN_MAX_AGE);
  setSessionCookie(res, 'refresh_token', pair.refreshToken, REFRESH_TOKEN_MAX_AGE);
  return res;
}

export const POST = withRequestContext('admin/impersonate/stop', handlePost);
