import { beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ claim: null as object | null, refreshCookie: false }));
const findUsableMembership = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
}));
vi.mock('next/link', () => ({ default: 'a' }));
vi.mock('@/components/auth/login-form', () => ({ LoginForm: () => null }));
vi.mock('@/components/auth/auth-header', () => ({ AuthHeader: () => null }));
vi.mock('@/lib/i18n/server', () => ({
  getServerTranslations: async () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/page-metadata', () => ({ titleMetadata: vi.fn() }));
vi.mock('@/server/lib/auth-providers', () => ({ getAuthProviderAvailability: () => ({}) }));
vi.mock('@/server/lib/branding', () => ({ getAppName: async () => 'App' }));
vi.mock('@/server/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/server/services/user.service', () => ({
  UserService: class {
    findUsableMembership = findUsableMembership;
  },
}));
vi.mock('@/server/lib/session-claim', () => ({
  hasRefreshCookie: async () => session.refreshCookie,
  readSessionClaim: async () => session.claim,
}));

import LoginPage from './page';

const visit = (params: { next?: string; renewal?: string; sso?: string }) =>
  LoginPage({ searchParams: Promise.resolve(params) });

describe('LoginPage for a signed-in visitor', () => {
  beforeEach(() => {
    session.claim = { orgId: 'org-1', userId: 'u1' };
    session.refreshCookie = true;
  });

  it('sends them on', async () => {
    await expect(visit({ next: '/acme/inbox' })).rejects.toThrow('REDIRECT:/acme/inbox');
    await expect(visit({ sso: 'nonsense' })).rejects.toThrow('REDIRECT:/');
  });

  it('stays put when their session is what SSO turned away, instead of looping', async () => {
    await expect(visit({ next: '/acme/inbox', sso: 'required' })).resolves.toBeTruthy();
  });

  it('offers the way back to an SSO session that asked for more than its workspace', async () => {
    session.claim = { orgId: 'org-1', ssoOrgId: 'org-1', userId: 'u1' };
    findUsableMembership.mockResolvedValue({ organization: { urlKey: 'acme' } });
    expect(JSON.stringify(await visit({ sso: 'bound' }))).toContain('"href":"/acme"');

    findUsableMembership.mockResolvedValue(null);
    expect(JSON.stringify(await visit({ sso: 'bound' }))).not.toContain('href');
  });

  it('sends them on when they only resubmitted a sign-in that worked', async () => {
    await expect(visit({ next: '/acme/inbox', sso: 'used' })).rejects.toThrow(
      'REDIRECT:/acme/inbox',
    );
  });
});

describe('LoginPage when only the access token has lapsed', () => {
  beforeEach(() => {
    session.claim = null;
    session.refreshCookie = true;
  });

  it('renews the session and keeps the destination', async () => {
    await expect(visit({ next: '/acme/issue/A-1?tab=x' })).rejects.toThrow(
      `REDIRECT:/api/auth/refresh?next=${encodeURIComponent('/acme/issue/A-1?tab=x')}`,
    );
    await expect(visit({ next: '//evil.example' })).rejects.toThrow(
      'REDIRECT:/api/auth/refresh?next=%2F',
    );
  });

  it('shows the form instead of trying again after a failure or an SSO refusal', async () => {
    await expect(visit({ next: '/acme', renewal: 'failed' })).resolves.toBeTruthy();
    await expect(visit({ next: '/acme', sso: 'required' })).resolves.toBeTruthy();
  });

  it('shows the form to someone with no session at all', async () => {
    session.refreshCookie = false;
    await expect(visit({ next: '/acme' })).resolves.toBeTruthy();
  });
});
