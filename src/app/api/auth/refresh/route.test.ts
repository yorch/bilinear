import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { refreshTokens } = vi.hoisted(() => ({ refreshTokens: vi.fn() }));
vi.mock('@/server/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/server/lib/jwt', () => ({
  REFRESH_TOKEN_DAYS: 30,
  verifyAccessToken: vi.fn(async () => ({ orgId: 'org-1', userId: 'me' })),
}));
vi.mock('@/server/services/auth.service', () => ({
  AuthService: class {
    refreshTokens = refreshTokens;
  },
}));
vi.mock('@/server/services/user.service', () => ({ UserService: class {} }));

import { GET, POST } from './route';

function request(refreshToken?: string, origin = 'https://app.example.com'): NextRequest {
  return {
    cookies: { get: () => (refreshToken ? { value: refreshToken } : undefined) },
    headers: { get: (name: string) => (name.toLowerCase() === 'origin' ? origin : null) },
  } as unknown as NextRequest;
}

const named = (name: string) => Object.assign(new Error(name), { name });

describe('POST /api/auth/refresh', () => {
  beforeEach(() => {
    vi.stubEnv('APP_URL', 'https://app.example.com');
    refreshTokens.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('rotates both cookies and says whose session it is', async () => {
    refreshTokens.mockResolvedValue({ accessToken: 'new-a', refreshToken: 'new-r', userId: 'me' });
    const res = await POST(request('old-r'));
    expect(refreshTokens).toHaveBeenCalledWith('old-r');
    expect(await res.json()).toEqual({ orgId: 'org-1', userId: 'me' });
    const cookies = res.headers.getSetCookie().join('\n');
    expect(cookies).toMatch(/access_token=new-a;.*HttpOnly/i);
    expect(cookies).toMatch(/refresh_token=new-r;.*HttpOnly/i);
  });

  it('clears the cookies when the token is no good', async () => {
    refreshTokens.mockRejectedValue(named('InvalidTokenError'));
    const res = await POST(request('old-r'));
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toHaveLength(2);
  });

  it('says when the account is suspended, and ends the session', async () => {
    refreshTokens.mockRejectedValue(named('AccountSuspendedError'));
    const res = await POST(request('old-r'));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ reason: 'ACCOUNT_SUSPENDED' });
    expect(res.headers.getSetCookie()).toHaveLength(2);
  });

  it('refuses but keeps the session when only this workspace demands SSO', async () => {
    refreshTokens.mockRejectedValue(named('SsoRequiredError'));
    const res = await POST(request('old-r'));
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('leaves the cookies alone when the failure is ours', async () => {
    refreshTokens.mockRejectedValue(new Error('connection refused'));
    const res = await POST(request('old-r'));
    expect(res.status).toBe(500);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('refuses without a token, and from another origin', async () => {
    expect((await POST(request())).status).toBe(401);
    expect((await POST(request('old-r', 'https://evil.example'))).status).toBe(403);
    expect(refreshTokens).not.toHaveBeenCalled();
  });
});

describe('GET /api/auth/refresh', () => {
  beforeEach(() => {
    refreshTokens.mockReset();
    refreshTokens.mockResolvedValue({ accessToken: 'new-a', refreshToken: 'new-r', userId: 'me' });
  });

  const load = (
    next: string,
    headers: Record<string, string> = {},
    cookie = 'refresh_token=old-r',
  ) =>
    GET(
      new NextRequest(`https://app.example.com/api/auth/refresh?next=${encodeURIComponent(next)}`, {
        headers: { cookie, ...headers },
      }),
    );
  const location = (res: Response) => res.headers.get('location');

  it('rotates the cookies and continues to the page asked for', async () => {
    const res = await load('/acme/issue/A-1?tab=x');
    expect(res.status).toBe(303);
    expect(location(res)).toBe('/acme/issue/A-1?tab=x');
    expect(refreshTokens).toHaveBeenCalledWith('old-r');
    expect(res.headers.getSetCookie().join('\n')).toMatch(
      /access_token=new-a[\s\S]*refresh_token=new-r/,
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it.each([
    'https://evil.example',
    '//evil.example',
    '/\\evil.example',
    '/.//evil.example',
    '/x/..//evil.example',
    '/api/auth/refresh?next=/',
    '/x/../api/auth/refresh',
  ])('goes to the root rather than %s', async next => {
    expect(location(await load(next))).toBe('/');
  });

  it('sends a dead session to sign in, without the cookies that would bring it back', async () => {
    refreshTokens.mockRejectedValue(named('InvalidTokenError'));
    const res = await load('/acme/inbox');
    expect(location(res)).toBe('/login?next=%2Facme%2Finbox');
    const cleared = res.headers.getSetCookie();
    expect(cleared).toHaveLength(2);
    expect(cleared.every(c => c.includes('Expires=Thu, 01 Jan 1970'))).toBe(true);
  });

  it('explains an SSO refusal and keeps the session', async () => {
    refreshTokens.mockRejectedValue(Object.assign(named('SsoRequiredError'), { urlKey: 'acme' }));
    const res = await load('/acme/inbox');
    expect(location(res)).toBe('/login?sso=required&org=acme&next=%2Facme%2Finbox');
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('takes a suspended account to a sign-in page that says so', async () => {
    refreshTokens.mockRejectedValue(named('AccountSuspendedError'));
    const res = await load('/acme');
    expect(location(res)).toBe('/login?next=%2Facme&account=suspended');
    expect(res.headers.getSetCookie()).toHaveLength(2);
  });

  it('marks a failure of ours so sign-in does not try again, and keeps the session', async () => {
    refreshTokens.mockRejectedValue(new Error('connection refused'));
    const res = await load('/acme');
    expect(location(res)).toBe('/login?next=%2Facme&renewal=failed');
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it.each([
    ['sec-purpose', 'prefetch;prerender'],
    ['purpose', 'prefetch'],
    ['next-router-prefetch', '1'],
  ])('does not spend the token on a prefetch (%s)', async (header, value) => {
    expect((await load('/acme', { [header]: value })).status).toBe(503);
    expect(refreshTokens).not.toHaveBeenCalled();
  });

  it('asks for a sign-in when there is nothing to renew', async () => {
    expect(location(await load('/acme', {}, ''))).toBe('/login?next=%2Facme');
    expect(refreshTokens).not.toHaveBeenCalled();
  });
});
