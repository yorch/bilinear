import { GraphQLError } from 'graphql';
import { requireAuth, requireOrgNotGuest } from '../../middleware/auth';
import { audit } from '../audit';
import type { GraphQLContext } from '../context';
import { requireTeamManager } from '../team-access';

export const teamMembershipResolvers = {
  Mutation: {
    /** Join a public team yourself. Everyone else is added by a manager. */
    teamJoin: async (_parent: unknown, { teamId }: { teamId: string }, ctx: GraphQLContext) => {
      requireOrgNotGuest(ctx);
      const team = await ctx.services.team.findById(teamId);
      // A private team answers as a missing one: its existence is not public.
      if (!team || team.organizationId !== ctx.orgId || team.archivedAt || team.private) {
        throw new GraphQLError('Team not found', { extensions: { code: 'NOT_FOUND' } });
      }
      // The role row outlives a membership. Someone a manager made a guest of
      // this team must not shed that by leaving and joining again.
      const role = await ctx.loaders.roleByTeamUser.load(`${teamId}::${ctx.userId}`);
      if (role === 'guest') {
        throw new GraphQLError('Guests are added to a team by its owner or an admin', {
          extensions: { code: 'FORBIDDEN' },
        });
      }
      const [teamMembership] = await ctx.services.team.joinTeams(ctx.orgId, ctx.userId, [teamId]);
      if (!teamMembership) {
        throw new GraphQLError('You are already a member of this team', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'I',
        'TeamMembership',
        teamMembership.id,
        teamMembership,
      );
      return { lastSyncId: sync.id.toString(), success: true, teamMembership };
    },

    teamMembershipCreate: async (
      _parent: unknown,
      {
        input,
      }: {
        input: {
          isOwner?: boolean;
          role?: string;
          teamId: string;
          userId: string;
        };
      },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const team = await ctx.services.team.findById(input.teamId);
      if (!team || team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Team not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      await requireTeamManager(ctx, input.teamId);

      // The FK only proves the user exists somewhere on the platform; without
      // this a foreign user id would join the roster and leak its name/email.
      if (!(await ctx.services.organization.isMember(ctx.orgId, input.userId))) {
        throw new GraphQLError('User is not a member of this workspace', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }

      try {
        const teamMembership = await ctx.services.team.addMember(
          input.teamId,
          input.userId,
          input.isOwner ?? false,
          input.role ?? 'member',
        );
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'I',
          'TeamMembership',
          teamMembership.id,
          teamMembership,
        );
        audit(ctx, 'team.member_added', 'TeamMembership', teamMembership.id, {
          isOwner: teamMembership.isOwner,
          role: input.role ?? 'member',
          targetUserId: input.userId,
          teamId: input.teamId,
        });
        return {
          lastSyncId: sync.id.toString(),
          success: true,
          teamMembership,
        };
      } catch (err) {
        const error = err as Error & { code?: string };
        if (error.code === 'P2002') {
          throw new GraphQLError('User is already a member of this team', {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        throw err;
      }
    },

    teamMembershipDelete: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);

      const membership = await ctx.services.team.findMembershipWithTeam(id);
      if (!membership || membership.team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Membership not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const isSelf = membership.userId === ctx.userId;
      if (!isSelf) {
        await requireTeamManager(ctx, membership.teamId);
      }

      await ctx.services.team.removeMember(id);
      // The payload names the member so their own client can recognise that it
      // just lost the team and drop the team's cached data.
      const sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'D', 'TeamMembership', id, {
        id,
        teamId: membership.teamId,
        userId: membership.userId,
      });
      audit(ctx, 'team.member_removed', 'TeamMembership', id, {
        self: isSelf,
        targetUserId: membership.userId,
        teamId: membership.teamId,
      });
      return { lastSyncId: sync.id.toString(), success: true };
    },

    teamMembershipUpdate: async (
      _parent: unknown,
      {
        id,
        input,
      }: {
        id: string;
        input: { isOwner?: boolean; role?: string; sortOrder?: number };
      },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const membership = await ctx.services.team.findMembershipWithTeam(id);
      if (!membership || membership.team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Membership not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      // Members (guests included) may only reorder their own row. Anything that
      // changes what someone can do — `role` as much as `isOwner` — is the
      // manager's: a guest who could write `role` would simply promote itself.
      const isSelfReorder =
        membership.userId === ctx.userId && input.isOwner === undefined && input.role === undefined;
      if (!isSelfReorder) {
        await requireTeamManager(ctx, membership.teamId);
      }

      const teamMembership = await ctx.services.team.updateMembership(id, input);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'TeamMembership',
        id,
        teamMembership,
      );
      // A reorder of one's own row changes nobody's access and is not audited.
      if (input.role !== undefined || input.isOwner !== undefined) {
        audit(ctx, 'team.member_role_changed', 'TeamMembership', id, {
          ...(input.isOwner !== undefined && { isOwner: input.isOwner }),
          ...(input.role !== undefined && { role: input.role }),
          targetUserId: membership.userId,
          teamId: membership.teamId,
        });
      }
      return { lastSyncId: sync.id.toString(), success: true, teamMembership };
    },
  },
};
