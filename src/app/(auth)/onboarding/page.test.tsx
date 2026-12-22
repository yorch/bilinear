import { beforeEach, describe, expect, it, vi } from 'vitest';

const findMember = vi.fn();
const listForEmail = vi.fn();
vi.mock('next/headers', () => ({ headers: async () => new Headers({ host: 'localhost' }) }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/lib/page-metadata', () => ({ titleMetadata: async () => ({}) }));
vi.mock('@/components/auth/onboarding-flow', () => ({ OnboardingFlow: () => null }));
vi.mock('@/server/lib/prisma', () => ({
  prisma: { organizationMember: { findFirst: (...a: unknown[]) => findMember(...a) } },
}));
vi.mock('@/server/lib/session-claim', () => ({
  readSessionClaim: async () => ({ orgId: null, userId: 'u1' }),
}));
vi.mock('@/server/services/organization-invite.service', () => ({
  OrganizationInviteService: class {
    listForEmail = (...a: unknown[]) => listForEmail(...a);
  },
}));
vi.mock('@/server/services/user.service', () => ({
  UserService: class {
    findById = async () => ({ email: 'ada@x.com', name: 'Ada' });
    findUsableMembership = async () => null;
  },
}));

import OnboardingPage from './page';

type Props = { email: unknown; invites: unknown; resume: unknown };
async function render(search: { org?: string; step?: string }) {
  const el = (await OnboardingPage({ searchParams: Promise.resolve(search) })) as {
    props: Props;
  };
  return el.props.resume;
}

describe('OnboardingPage resume', () => {
  beforeEach(() => {
    findMember.mockReset();
    listForEmail.mockReset().mockResolvedValue([]);
  });

  it('names the account and lists the invitations waiting for it, without their roles or tokens', async () => {
    listForEmail.mockResolvedValue([
      { id: 'i1', organization: { name: 'Acme' }, role: 'admin', tokenHash: 'h' },
    ]);
    const el = (await OnboardingPage({ searchParams: Promise.resolve({}) })) as { props: Props };
    expect(listForEmail).toHaveBeenCalledWith('ada@x.com');
    expect(el.props.email).toBe('ada@x.com');
    expect(el.props.invites).toEqual([{ id: 'i1', organizationName: 'Acme' }]);
  });

  it('restores a step only for a workspace the viewer owns', async () => {
    findMember.mockResolvedValue({ organization: { name: 'Acme', urlKey: 'acme' } });
    expect(await render({ org: 'acme', step: 'team' })).toEqual({
      name: 'Acme',
      step: 'team',
      urlKey: 'acme',
    });
    expect(findMember).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ role: 'owner', userId: 'u1' }),
      }),
    );
  });

  it('ignores a workspace the viewer does not own', async () => {
    findMember.mockResolvedValue(null);
    expect(await render({ org: 'someone-elses', step: 'invite' })).toBeNull();
  });

  it('does not look anything up for a missing or unknown step', async () => {
    expect(await render({ org: 'acme' })).toBeNull();
    expect(await render({ org: 'acme', step: 'workspace' })).toBeNull();
    expect(findMember).not.toHaveBeenCalled();
  });
});
