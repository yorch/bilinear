import { beforeEach, describe, expect, it, vi } from 'vitest';

const redirect = vi.hoisted(() =>
  vi.fn((to: string) => {
    throw new Error(`REDIRECT:${to}`);
  }),
);
const state = vi.hoisted(() => ({
  claim: { orgId: 'org-1', userId: 'u1' } as Record<string, string>,
  path: '/old/team/ENG?x=1',
  refreshCookie: true,
}));
const findOrg = vi.fn();
const findRetired = vi.fn();
const findMembership = vi.fn();
const findSsoGate = vi.fn();

vi.mock('next/navigation', () => ({ redirect }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-bilinear-path': state.path }),
}));
vi.mock('@/components/layouts/workspace-mismatch', () => ({ WorkspaceMismatch: () => null }));
vi.mock('@/server/lib/prisma', () => ({
  prisma: { organization: { findUnique: (...a: unknown[]) => findOrg(...a) } },
}));
vi.mock('@/server/lib/session-claim', () => ({
  hasRefreshCookie: async () => state.refreshCookie,
  readSessionClaim: async () => state.claim,
}));
vi.mock('@/server/services/organization.service', () => ({
  OrganizationService: class {
    findByRetiredUrlKey = (...a: unknown[]) => findRetired(...a);
  },
}));
vi.mock('@/server/services/user.service', () => ({
  UserService: class {
    findSsoGate = (...a: unknown[]) => findSsoGate(...a);
    findUsableMembership = (...a: unknown[]) => findMembership(...a);
  },
}));

import WorkspaceGuardLayout from './layout';

const run = () =>
  WorkspaceGuardLayout({ children: null, params: Promise.resolve({ workspace: 'old' }) });

describe('WorkspaceGuardLayout renamed workspaces', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findSsoGate.mockResolvedValue(null);
    state.claim = { orgId: 'org-1', userId: 'u1' };
    findOrg.mockResolvedValue(null);
    findRetired.mockResolvedValue({ id: 'org-1', urlKey: 'new' });
    findMembership.mockResolvedValue({ organization: { id: 'org-1', name: 'X' } });
  });

  it('redirects an old link to the same page under the new key', async () => {
    await expect(run()).rejects.toThrow('REDIRECT:/new/team/ENG?x=1');
  });

  it('does not reveal a rename to a non-member', async () => {
    findMembership.mockResolvedValue(null);
    await expect(run()).rejects.toThrow('REDIRECT:/no-access?workspace=old');
  });

  it('explains an unknown key instead of opening another workspace', async () => {
    findRetired.mockResolvedValue(null);
    await expect(run()).rejects.toThrow('REDIRECT:/no-access?workspace=old');
  });
});

describe('WorkspaceGuardLayout workspace mismatch', () => {
  const RENEW = 'REDIRECT:/api/auth/refresh?next=%2Fold%2Fteam%2FENG%3Fx%3D1';
  const usable = new Set<string>();

  beforeEach(() => {
    vi.clearAllMocks();
    state.refreshCookie = true;
    findOrg.mockResolvedValue({ id: 'org-1', name: 'X' });
    findSsoGate.mockResolvedValue(null);
    usable.clear();
    usable.add('org-1');
    findMembership.mockImplementation(async (_user: string, id: string) =>
      usable.has(id) ? { organization: { id, name: 'X' } } : null,
    );
  });

  it.each(['', 'org-gone'])(
    'renews a session whose own workspace is %j instead of offering a switch',
    async orgId => {
      state.claim = { orgId, userId: 'u1' };
      await expect(run()).rejects.toThrow(RENEW);
    },
  );

  it('offers the switch to someone working in another workspace', async () => {
    usable.add('org-2');
    state.claim = { orgId: 'org-2', userId: 'u1' };
    await expect(run()).resolves.toBeTruthy();
  });

  it('does not loop when the session cannot be renewed', async () => {
    state.refreshCookie = false;
    state.claim = { orgId: '', userId: 'u1' };
    await expect(run()).resolves.toBeTruthy();
  });
});

describe('WorkspaceGuardLayout single sign-on', () => {
  const NEXT = 'next=%2Fold%2Fteam%2FENG%3Fx%3D1';

  beforeEach(() => {
    vi.clearAllMocks();
    findOrg.mockResolvedValue({ id: 'org-1', name: 'X' });
    findRetired.mockResolvedValue(null);
    findSsoGate.mockResolvedValue(null);
    state.claim = { orgId: 'org-1', userId: 'u1' };
  });

  it('sends a session the workspace no longer accepts to sign-in, with the way back', async () => {
    findSsoGate.mockResolvedValue({ id: 'org-1', urlKey: 'old' });
    await expect(run()).rejects.toThrow(`REDIRECT:/login?sso=required&org=old&${NEXT}`);
  });

  it('lets impersonation through', async () => {
    state.claim = { ...state.claim, impersonatorId: 'admin-1' };
    findSsoGate.mockResolvedValue({ id: 'org-1', urlKey: 'old' });
    await expect(run()).resolves.toBeTruthy();
  });

  it('keeps an SSO session out of other workspaces without saying whether the user is in them', async () => {
    state.claim = { orgId: 'org-sso', ssoOrgId: 'org-sso', userId: 'u1' };
    for (const org of [{ id: 'org-1', name: 'X' }, null]) {
      findOrg.mockResolvedValue(org);
      await expect(run()).rejects.toThrow(`REDIRECT:/login?sso=bound&${NEXT}`);
    }
  });
});
