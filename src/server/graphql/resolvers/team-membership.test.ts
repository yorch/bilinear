import { GraphQLError } from 'graphql';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockContext, type MockGraphQLContext } from '../../../test/context-mock';
import { TEST_ORG, TEST_TEAM, TEST_TEAM_MEMBERSHIP, TEST_USER_2 } from '../../../test/fixtures';
import { teamMembershipResolvers } from './team-membership';

// Simulate a membership record that includes the related team (for org-scope checks)
const MEMBERSHIP_WITH_TEAM = {
  ...TEST_TEAM_MEMBERSHIP,
  team: { ...TEST_TEAM, organizationId: TEST_ORG.id },
};

describe('teamMembershipResolvers', () => {
  let ctx: MockGraphQLContext;

  beforeEach(() => {
    // A plain org member: org admins bypass the team-owner checks below.
    ctx = createMockContext({ orgRole: 'member' });
    // Default: the target user belongs to the workspace, caller is a team owner
    ctx.prisma.organizationMember.findUnique.mockResolvedValue({ id: 'om-1' });
    ctx.prisma.teamMembership.findUnique.mockResolvedValue(TEST_TEAM_MEMBERSHIP);
  });

  describe('Mutation.teamMembershipCreate', () => {
    it('adds a member when caller is team owner and team is in same org', async () => {
      ctx.prisma.team.findUnique.mockResolvedValue(TEST_TEAM);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        ...TEST_TEAM_MEMBERSHIP,
        isOwner: true,
      });
      ctx.prisma.teamMembership.create.mockResolvedValue({
        ...TEST_TEAM_MEMBERSHIP,
        userId: TEST_USER_2.id,
      });

      const result = await teamMembershipResolvers.Mutation.teamMembershipCreate(
        null,
        { input: { teamId: TEST_TEAM.id, userId: TEST_USER_2.id } },
        ctx as never,
      );

      expect(result.success).toBe(true);
    });

    it('throws NOT_FOUND when team belongs to different org', async () => {
      ctx.prisma.team.findUnique.mockResolvedValue({
        ...TEST_TEAM,
        organizationId: 'other-org-id',
      });

      try {
        await teamMembershipResolvers.Mutation.teamMembershipCreate(
          null,
          { input: { teamId: TEST_TEAM.id, userId: TEST_USER_2.id } },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('NOT_FOUND');
      }
    });

    it('throws FORBIDDEN when caller is not a team owner', async () => {
      ctx.prisma.team.findUnique.mockResolvedValue(TEST_TEAM);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        ...TEST_TEAM_MEMBERSHIP,
        isOwner: false,
      });

      try {
        await teamMembershipResolvers.Mutation.teamMembershipCreate(
          null,
          { input: { teamId: TEST_TEAM.id, userId: TEST_USER_2.id } },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('FORBIDDEN');
      }
    });

    it('throws UNAUTHENTICATED when not logged in', async () => {
      ctx = createMockContext({ userId: null });

      try {
        await teamMembershipResolvers.Mutation.teamMembershipCreate(
          null,
          { input: { teamId: TEST_TEAM.id, userId: TEST_USER_2.id } },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('UNAUTHENTICATED');
      }
    });

    it('throws BAD_USER_INPUT on duplicate membership (P2002)', async () => {
      ctx.prisma.team.findUnique.mockResolvedValue(TEST_TEAM);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        ...TEST_TEAM_MEMBERSHIP,
        isOwner: true,
      });
      ctx.prisma.teamMembership.create.mockRejectedValue(
        Object.assign(new Error('Unique'), { code: 'P2002' }),
      );

      try {
        await teamMembershipResolvers.Mutation.teamMembershipCreate(
          null,
          { input: { teamId: TEST_TEAM.id, userId: TEST_USER_2.id } },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('BAD_USER_INPUT');
      }
    });
  });

  it('refuses to add someone who is not in the workspace', async () => {
    ctx.prisma.team.findUnique.mockResolvedValue(TEST_TEAM);
    ctx.prisma.organizationMember.findUnique.mockResolvedValue(null);

    await expect(
      teamMembershipResolvers.Mutation.teamMembershipCreate(
        null,
        { input: { teamId: TEST_TEAM.id, userId: 'foreign-user' } },
        ctx as never,
      ),
    ).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(ctx.prisma.teamMembership.create).not.toHaveBeenCalled();
  });

  describe('who may change what someone can do', () => {
    const OTHER = { ...MEMBERSHIP_WITH_TEAM, id: 'tm-other', userId: TEST_USER_2.id };

    /** `target` is the row being edited; the caller's own row is never an owner's. */
    function arm(target: typeof MEMBERSHIP_WITH_TEAM, callerRole: string) {
      ctx.prisma.teamMembership.findUnique.mockImplementation(({ where }) =>
        Promise.resolve(where.id ? target : { ...MEMBERSHIP_WITH_TEAM, isOwner: false }),
      );
      ctx.prisma.teamMemberRole.findUnique.mockResolvedValue({ role: callerRole });
      ctx.prisma.teamMembership.update.mockResolvedValue(target);
    }

    const update = (id: string, input: { isOwner?: boolean; role?: string; sortOrder?: number }) =>
      teamMembershipResolvers.Mutation.teamMembershipUpdate(null, { id, input }, ctx as never);

    it.each([
      ['a guest promoting itself', MEMBERSHIP_WITH_TEAM, 'guest', { role: 'member' }],
      ['a member making itself admin', MEMBERSHIP_WITH_TEAM, 'member', { role: 'admin' }],
      ['a member demoting a peer', OTHER, 'member', { role: 'guest' }],
      ["a member reordering a peer's row", OTHER, 'member', { sortOrder: 3 }],
      [
        'a role change hidden behind a sortOrder',
        MEMBERSHIP_WITH_TEAM,
        'guest',
        { role: 'admin', sortOrder: 1 },
      ],
    ])('refuses %s', async (_label, target, callerRole, input) => {
      arm(target, callerRole);
      await expect(update(target.id, input)).rejects.toMatchObject({
        extensions: { code: 'FORBIDDEN' },
      });
      expect(ctx.prisma.teamMembership.update).not.toHaveBeenCalled();
      expect(ctx.prisma.teamMemberRole.upsert).not.toHaveBeenCalled();
    });

    it('lets an org admin who is not in the team create, change and remove members', async () => {
      ctx.orgRole = 'admin';
      ctx.prisma.team.findUnique.mockResolvedValue(TEST_TEAM);
      ctx.prisma.teamMembership.findUnique.mockImplementation(({ where }) =>
        Promise.resolve(where.id ? OTHER : null),
      );
      ctx.prisma.teamMembership.create.mockResolvedValue(OTHER);
      ctx.prisma.teamMembership.update.mockResolvedValue(OTHER);
      ctx.prisma.teamMembership.delete.mockResolvedValue(OTHER);

      await teamMembershipResolvers.Mutation.teamMembershipCreate(
        null,
        { input: { teamId: TEST_TEAM.id, userId: TEST_USER_2.id } },
        ctx as never,
      );
      await update(OTHER.id, { role: 'guest' });
      await teamMembershipResolvers.Mutation.teamMembershipDelete(
        null,
        { id: OTHER.id },
        ctx as never,
      );
      expect(ctx.prisma.teamMembership.delete).toHaveBeenCalled();
    });

    it('names the removed member in the delete SyncAction', async () => {
      ctx.orgRole = 'admin';
      ctx.prisma.teamMembership.findUnique.mockResolvedValue(OTHER);
      ctx.prisma.teamMembership.delete.mockResolvedValue(OTHER);
      const createSyncAction = vi.spyOn(ctx.services.sync, 'createSyncAction');

      await teamMembershipResolvers.Mutation.teamMembershipDelete(
        null,
        { id: OTHER.id },
        ctx as never,
      );

      expect(createSyncAction).toHaveBeenCalledWith(TEST_ORG.id, 'D', 'TeamMembership', OTHER.id, {
        id: OTHER.id,
        teamId: OTHER.teamId,
        userId: TEST_USER_2.id,
      });
    });
  });

  describe('Mutation.teamMembershipDelete', () => {
    it('allows a team owner to remove any member', async () => {
      ctx.prisma.teamMembership.findUnique.mockResolvedValueOnce(MEMBERSHIP_WITH_TEAM);
      // requireTeamManager checks
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        ...TEST_TEAM_MEMBERSHIP,
        isOwner: true,
      });
      ctx.prisma.teamMembership.delete.mockResolvedValue(TEST_TEAM_MEMBERSHIP);

      const result = await teamMembershipResolvers.Mutation.teamMembershipDelete(
        null,
        { id: TEST_TEAM_MEMBERSHIP.id },
        ctx as never,
      );

      expect(result.success).toBe(true);
    });

    it('allows a user to remove their own membership', async () => {
      // Membership belongs to TEST_USER (same as ctx.userId)
      ctx.prisma.teamMembership.findUnique.mockResolvedValueOnce(MEMBERSHIP_WITH_TEAM);
      ctx.prisma.teamMembership.delete.mockResolvedValue(TEST_TEAM_MEMBERSHIP);

      const result = await teamMembershipResolvers.Mutation.teamMembershipDelete(
        null,
        { id: TEST_TEAM_MEMBERSHIP.id },
        ctx as never,
      );

      expect(result.success).toBe(true);
    });

    it('throws NOT_FOUND when membership belongs to different org', async () => {
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        ...MEMBERSHIP_WITH_TEAM,
        team: { ...TEST_TEAM, organizationId: 'other-org-id' },
      });

      try {
        await teamMembershipResolvers.Mutation.teamMembershipDelete(
          null,
          { id: TEST_TEAM_MEMBERSHIP.id },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('NOT_FOUND');
      }
    });

    it('throws NOT_FOUND when membership does not exist', async () => {
      ctx.prisma.teamMembership.findUnique.mockResolvedValue(null);

      try {
        await teamMembershipResolvers.Mutation.teamMembershipDelete(
          null,
          { id: 'nonexistent' },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('NOT_FOUND');
      }
    });
  });

  describe('Mutation.teamMembershipUpdate', () => {
    it('allows a team owner to change isOwner', async () => {
      ctx.prisma.teamMembership.findUnique.mockResolvedValueOnce(MEMBERSHIP_WITH_TEAM);
      // requireTeamManager checks
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        ...TEST_TEAM_MEMBERSHIP,
        isOwner: true,
      });
      ctx.prisma.teamMembership.update.mockResolvedValue({
        ...TEST_TEAM_MEMBERSHIP,
        isOwner: false,
      });

      const result = await teamMembershipResolvers.Mutation.teamMembershipUpdate(
        null,
        { id: TEST_TEAM_MEMBERSHIP.id, input: { isOwner: false } },
        ctx as never,
      );

      expect(result.success).toBe(true);
    });

    it('throws FORBIDDEN when non-owner tries to change isOwner', async () => {
      ctx.prisma.teamMembership.findUnique.mockResolvedValueOnce(MEMBERSHIP_WITH_TEAM);
      // requireTeamOwner returns non-owner
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        ...TEST_TEAM_MEMBERSHIP,
        isOwner: false,
      });

      try {
        await teamMembershipResolvers.Mutation.teamMembershipUpdate(
          null,
          { id: TEST_TEAM_MEMBERSHIP.id, input: { isOwner: true } },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('FORBIDDEN');
      }
    });

    it('allows any member to update their own sortOrder', async () => {
      ctx.prisma.teamMembership.findUnique.mockResolvedValueOnce(MEMBERSHIP_WITH_TEAM);
      // requireTeamMember check
      ctx.prisma.teamMembership.findUnique.mockResolvedValueOnce(TEST_TEAM_MEMBERSHIP);
      ctx.prisma.teamMembership.update.mockResolvedValue({
        ...TEST_TEAM_MEMBERSHIP,
        sortOrder: 5,
      });

      const result = await teamMembershipResolvers.Mutation.teamMembershipUpdate(
        null,
        { id: TEST_TEAM_MEMBERSHIP.id, input: { sortOrder: 5 } },
        ctx as never,
      );

      expect(result.success).toBe(true);
    });

    it('throws NOT_FOUND when membership belongs to different org', async () => {
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        ...MEMBERSHIP_WITH_TEAM,
        team: { ...TEST_TEAM, organizationId: 'other-org-id' },
      });

      try {
        await teamMembershipResolvers.Mutation.teamMembershipUpdate(
          null,
          { id: TEST_TEAM_MEMBERSHIP.id, input: { sortOrder: 1 } },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('NOT_FOUND');
      }
    });
  });

  describe('Mutation.teamJoin', () => {
    const join = () =>
      teamMembershipResolvers.Mutation.teamJoin(null, { teamId: TEST_TEAM.id }, ctx as never);

    beforeEach(() => {
      ctx.prisma.team.findUnique.mockResolvedValue({
        ...TEST_TEAM,
        archivedAt: null,
        private: false,
      });
      ctx.prisma.team.findMany.mockResolvedValue([{ id: TEST_TEAM.id }]);
      ctx.prisma.teamMemberRole.findMany.mockResolvedValue([]);
      ctx.prisma.teamMembership.createManyAndReturn.mockResolvedValue([TEST_TEAM_MEMBERSHIP]);
    });

    it('adds the caller to a public team and announces it', async () => {
      const sync = vi.spyOn(ctx.services.sync, 'createSyncAction');
      const result = await join();
      expect(result.teamMembership).toEqual(TEST_TEAM_MEMBERSHIP);
      expect(sync).toHaveBeenCalledWith(
        TEST_ORG.id,
        'I',
        'TeamMembership',
        TEST_TEAM_MEMBERSHIP.id,
        TEST_TEAM_MEMBERSHIP,
      );
      expect(ctx.prisma.teamMembership.createManyAndReturn).toHaveBeenCalledWith(
        expect.objectContaining({ data: [{ teamId: TEST_TEAM.id, userId: ctx.userId }] }),
      );
    });

    it('answers for a private team as for one that does not exist', async () => {
      ctx.prisma.team.findUnique.mockResolvedValue({ ...TEST_TEAM, private: true });
      await expect(join()).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } });
      expect(ctx.prisma.teamMembership.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('refuses a workspace guest, and someone who was made a guest of the team', async () => {
      ctx.prisma.teamMemberRole.findMany.mockResolvedValue([
        { role: 'guest', teamId: TEST_TEAM.id, userId: ctx.userId },
      ]);
      await expect(join()).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      ctx.orgRole = 'guest';
      ctx.prisma.teamMemberRole.findMany.mockResolvedValue([]);
      await expect(join()).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(ctx.prisma.teamMembership.createManyAndReturn).not.toHaveBeenCalled();
    });
  });
});
