import { describe, expect, it } from 'vitest';
import { createMockPrisma } from '../../test/prisma-mock';
import {
  getSyncVisibility,
  getSyncVisibilityBatch,
  isUnrestricted,
  type SyncVisibility,
} from './sync-visibility';

describe('getSyncVisibilityBatch', () => {
  it('derives hidden private teams and guest teams per (org, user) pair from two queries', async () => {
    const prisma = createMockPrisma();
    prisma.team.findMany.mockResolvedValue([
      { id: 't-secret', memberships: [{ userId: 'alice' }], organizationId: 'org-1' },
      { id: 't-other-org', memberships: [], organizationId: 'org-2' },
    ]);
    prisma.teamMemberRole.findMany.mockResolvedValue([
      { team: { organizationId: 'org-1' }, teamId: 't-guest', userId: 'bob' },
    ]);

    const scopes = await getSyncVisibilityBatch(prisma as never, [
      { orgId: 'org-1', userId: 'alice' },
      { orgId: 'org-1', userId: 'bob' },
    ]);
    const [alice, bob] = scopes as [SyncVisibility, SyncVisibility];

    expect(alice).toEqual({
      guestTeamIds: [],
      hiddenProjectIds: [],
      hiddenTeamIds: [],
      userId: 'alice',
    });
    expect(bob).toEqual({
      guestTeamIds: ['t-guest'],
      hiddenProjectIds: [],
      hiddenTeamIds: ['t-secret'],
      userId: 'bob',
    });
    expect(isUnrestricted(alice)).toBe(true);
    expect(isUnrestricted(bob)).toBe(false);
    expect(prisma.team.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.teamMemberRole.findMany).toHaveBeenCalledTimes(1);
    // Public teams never hide anything. Archived ones do: archiving a private
    // team must not reveal it, nor lift a guest's restriction.
    expect(prisma.team.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: { in: ['org-1'] }, private: true },
      }),
    );
    expect(prisma.teamMemberRole.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          role: 'guest',
          team: { organizationId: { in: ['org-1'] } },
          userId: { in: ['alice', 'bob'] },
        },
      }),
    );
  });

  it('returns nothing for no pairs without touching the database', async () => {
    const prisma = createMockPrisma();
    expect(await getSyncVisibilityBatch(prisma as never, [])).toEqual([]);
    expect(prisma.team.findMany).not.toHaveBeenCalled();
  });

  it('getSyncVisibility is the single-pair form', async () => {
    const prisma = createMockPrisma();
    prisma.team.findMany.mockResolvedValue([
      { id: 't-secret', memberships: [], organizationId: 'org-1' },
    ]);
    prisma.teamMemberRole.findMany.mockResolvedValue([]);
    expect(await getSyncVisibility(prisma as never, 'carol', 'org-1')).toEqual({
      guestTeamIds: [],
      hiddenProjectIds: [],
      hiddenTeamIds: ['t-secret'],
      userId: 'carol',
    });
  });
});
