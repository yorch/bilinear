import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ claim: null as object | null }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
}));
vi.mock('@/components/auth/verify-code-form', () => ({ VerifyCodeForm: () => null }));
vi.mock('@/lib/i18n/server', () => ({
  getServerTranslations: async () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/page-metadata', () => ({ titleMetadata: vi.fn() }));
vi.mock('@/server/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/server/lib/session-claim', () => ({ readSessionClaim: async () => state.claim }));
vi.mock('@/server/services/user.service', () => ({
  UserService: class {
    findById = async () => ({ active: true, email: 'ada@x.com' });
  },
}));

import VerifyPage from './page';

const visit = (params: { code?: string; email?: string; next?: string }) =>
  VerifyPage({ searchParams: Promise.resolve(params) } as never);

describe('VerifyPage', () => {
  beforeEach(() => {
    state.claim = { orgId: 'o1', userId: 'u1' };
  });

  it('sends on someone already signed in as that address, to a same-origin path only', async () => {
    await expect(visit({ email: 'Ada@x.com', next: '/acme/issue/A-1' })).rejects.toThrow(
      /^REDIRECT:\/acme\/issue\/A-1$/,
    );
    await expect(visit({ email: 'ada@x.com', next: '//evil.example' })).rejects.toThrow(
      /^REDIRECT:\/$/,
    );
    await expect(visit({ email: 'ada@x.com' })).rejects.toThrow(/^REDIRECT:\/$/);
  });

  it('asks for the code when it buys something: another account, no session, or an SSO one', async () => {
    state.claim = { orgId: 'o1', ssoOrgId: 'o1', userId: 'u1' };
    await expect(visit({ email: 'ada@x.com' })).resolves.toBeTruthy();
    state.claim = { orgId: 'o1', userId: 'u1' };
    await expect(visit({ email: 'other@x.com' })).resolves.toBeTruthy();
    state.claim = null;
    await expect(visit({ email: 'ada@x.com' })).resolves.toBeTruthy();
  });
});
