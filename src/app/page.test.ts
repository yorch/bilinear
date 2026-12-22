import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  claim: null as Record<string, string | null> | null,
  findSuspendedOrgKey: vi.fn(),
  findUsableMembership: vi.fn(),
  gate: vi.fn(),
  getOrganizationForUser: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
}));
vi.mock('../server/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/server/lib/session-claim', () => ({ readSessionClaim: async () => h.claim }));
vi.mock('@/server/services/user.service', () => ({
  UserService: class {
    findSuspendedOrgKey = h.findSuspendedOrgKey;
    findSsoGate = h.gate;
    findUsableMembership = h.findUsableMembership;
    getOrganizationForUser = h.getOrganizationForUser;
  },
}));

import RootPage from './page';

describe('RootPage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    h.claim = { orgId: 'org-1', userId: 'u1' };
    h.findUsableMembership.mockResolvedValue(null);
    h.getOrganizationForUser.mockResolvedValue(null);
    h.gate.mockResolvedValue(null);
    h.findSuspendedOrgKey.mockResolvedValue(null);
  });

  it('says the only workspace is suspended rather than offering to create one', async () => {
    h.findSuspendedOrgKey.mockResolvedValue('acme');
    await expect(RootPage()).rejects.toThrow('REDIRECT:/no-access?workspace=acme');
  });

  it('falls back to a workspace that still opens', async () => {
    h.getOrganizationForUser.mockResolvedValue({ urlKey: 'beta' });
    await expect(RootPage()).rejects.toThrow('REDIRECT:/beta');
  });

  it('explains SSO instead of offering onboarding when every workspace enforces it', async () => {
    h.gate.mockResolvedValue({ urlKey: 'acme' });
    await expect(RootPage()).rejects.toThrow('REDIRECT:/login?sso=required&org=acme');
  });

  it('sends an SSO session that lost its workspace to sign in again', async () => {
    h.claim = { orgId: null, ssoOrgId: 'org-1', userId: 'u1' };
    await expect(RootPage()).rejects.toThrow('REDIRECT:/login?sso=bound');
  });

  it('sends a person with no workspace to onboarding', async () => {
    await expect(RootPage()).rejects.toThrow('REDIRECT:/onboarding');
  });
});
