import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { loginRedirectPath, safePathUnder } from '@/lib/deep-link';
import { ACCOUNT_SUSPENDED, LOGIN_RENEWAL_PARAM, suspendedLoginPath } from '@/lib/session-renewal';
import { ssoLoginPath } from '@/lib/sso-login';
import { verifyAccessToken } from '@/server/lib/jwt';
import { logger } from '@/server/lib/logger';
import { prisma } from '@/server/lib/prisma';
import { bindRequestContext, withRequestContext } from '@/server/lib/request-context';
import {
  ACCESS_TOKEN_MAX_AGE,
  isOriginAllowed,
  REFRESH_TOKEN_MAX_AGE,
  setSessionCookie,
} from '@/server/lib/request-security';
import { AuthService, type SsoRequiredError } from '@/server/services/auth.service';
import { UserService } from '@/server/services/user.service';

/**
 * POST /api/auth/refresh
 *
 * Rotate the session cookies. The `tokenRefresh` mutation takes the refresh
 * token as an argument, which the browser cannot supply because the cookie is
 * httpOnly; this is the same rotation for cookie sessions.
 *
 * Answers `{ userId, orgId }` for the new session so the client can tell
 * whether it is still the one it was acting as. 401 means the session cannot be
 * renewed and the cookies are cleared, unless the workspace turned "Enforce SSO"
 * on: that session still opens the person's other workspaces, and the page
 * guards need it to explain what happened. Any other failure leaves the cookies
 * alone too, so a database blip never signs anyone out.
 */
async function handlePost(req: NextRequest) {
  if (!isOriginAllowed(req)) {
    return NextResponse.json({ error: 'Origin not allowed' }, { status: 403 });
  }

  const refreshToken = req.cookies.get('refresh_token')?.value;
  if (!refreshToken) {
    return refused();
  }

  try {
    const pair = await rotate(refreshToken);
    const { orgId } = await verifyAccessToken(pair.accessToken);
    const res = NextResponse.json(
      { orgId: orgId || null, userId: pair.userId },
      { headers: { 'Cache-Control': 'no-store' } },
    );
    setPair(res, pair);
    return res;
  } catch (err) {
    const { name } = err as Error;
    if (name === 'SsoRequiredError') {
      return NextResponse.json({ error: 'Single sign-on required' }, { status: 401 });
    }
    if (name === 'InvalidTokenError') {
      return refused();
    }
    if (name === 'AccountSuspendedError') {
      return refused(ACCOUNT_SUSPENDED);
    }
    logger.error({ err }, 'Session refresh failed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * GET /api/auth/refresh?next=<path>
 *
 * The same rotation for a page load, which has no script running yet to POST:
 * `/login` sends a visitor here when only their access token has lapsed, and
 * this sends them on to `next`. Always answers with a redirect, and never to a
 * place that would send them straight back here: either the cookies are fresh,
 * or they are gone, or the sign-in URL says not to try again.
 *
 * Safe as a GET: the cookies are SameSite=Lax, so another site can at most
 * navigate here, which renews the visitor's own session. Tabs restored together
 * each rotate the same token, which the grace period allows.
 */
async function handleGet(req: NextRequest) {
  // A speculative load may be dropped before its cookies are stored, which
  // would leave the browser holding a spent token. Failing makes it load for real.
  const purpose = req.headers.get('sec-purpose') ?? req.headers.get('purpose') ?? '';
  if (purpose.includes('prefetch') || req.headers.has('next-router-prefetch')) {
    return new NextResponse(null, { headers: { 'Cache-Control': 'no-store' }, status: 503 });
  }

  const next = pagePath(req.nextUrl.searchParams.get('next'));
  const refreshToken = req.cookies.get('refresh_token')?.value;
  if (!refreshToken) {
    return seeOther(loginRedirectPath(next, '/'));
  }

  try {
    const pair = await rotate(refreshToken);
    const res = seeOther(next);
    setPair(res, pair);
    return res;
  } catch (err) {
    const { name } = err as Error;
    if (name === 'SsoRequiredError') {
      const org = (err as SsoRequiredError).urlKey;
      return seeOther(ssoLoginPath({ next, org, reason: 'required' }));
    }
    if (name === 'InvalidTokenError') {
      return clearPair(seeOther(loginRedirectPath(next, '/')));
    }
    if (name === 'AccountSuspendedError') {
      return clearPair(seeOther(suspendedLoginPath(next)));
    }
    logger.error({ err }, 'Session refresh failed');
    return seeOther(`${loginRedirectPath(next, '/')}&${LOGIN_RENEWAL_PARAM}=failed`);
  }
}

/** `raw` if it is a page of this app, else the root. */
function pagePath(raw: string | null): string {
  // Judged as the browser will resolve it: `/x/../api/…` and `/.//host` are not
  // what they look like.
  const url = new URL(safePathUnder(raw) ?? '/', 'http://app');
  if (url.pathname.startsWith('//') || safePathUnder(url.pathname, '/api')) {
    return '/';
  }
  return url.pathname + url.search + url.hash;
}

/** Relative, so it stays on whatever host the visitor used, proxy or not. */
function seeOther(path: string): NextResponse {
  return new NextResponse(null, {
    headers: { 'Cache-Control': 'no-store', Location: path },
    status: 303,
  });
}

async function rotate(refreshToken: string) {
  const pair = await new AuthService(prisma, new UserService(prisma)).refreshTokens(refreshToken);
  bindRequestContext({ userId: pair.userId });
  return pair;
}

function setPair(res: NextResponse, pair: { accessToken: string; refreshToken: string }): void {
  setSessionCookie(res, 'access_token', pair.accessToken, ACCESS_TOKEN_MAX_AGE);
  setSessionCookie(res, 'refresh_token', pair.refreshToken, REFRESH_TOKEN_MAX_AGE);
}

function clearPair(res: NextResponse): NextResponse {
  res.cookies.delete('access_token');
  res.cookies.delete('refresh_token');
  return res;
}

function refused(reason?: string) {
  return clearPair(NextResponse.json({ error: 'Not authenticated', reason }, { status: 401 }));
}

export const GET = withRequestContext('auth/refresh', handleGet);
export const POST = withRequestContext('auth/refresh', handlePost);
