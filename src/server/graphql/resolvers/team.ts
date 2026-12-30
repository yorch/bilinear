import { GraphQLError } from 'graphql';
import type { Team, TeamMembership } from '../../../generated/prisma';
import { childLogger } from '../../lib/logger';
import { isOrgAdmin, isTeamGuest, requireAuth, requireOrgRole } from '../../middleware/auth';
import type {
  TeamCreateInput,
  TeamDeleteInput,
  TeamUpdateInput,
  TeamUpdateResult,
} from '../../services/team.service';
import { audit } from '../audit';
import type { GraphQLContext } from '../context';
import { syncProjectsOfTeam } from '../project-sync';
import { canSeeTeam, requireTeamManager, requireTeamReader } from '../team-access';

const log = childLogger({ module: 'resolver/team' });

/**
 * A private team the caller can't see must be refused exactly like one that does
 * not exist (the service answers the latter), or `parentId` becomes an oracle.
 */
async function requireVisibleParent(ctx: GraphQLContext, parentId: string): Promise<void> {
  const parent = await ctx.services.team.findById(parentId);
  if (!parent || !(await canSeeTeam(ctx, parent))) {
    throw new GraphQLError('parentId must be a team in this workspace', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
}

export const teamResolvers = {
  Mutation: {
    teamCreate: async (
      _parent: unknown,
      { input }: { input: TeamCreateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      requireOrgRole(ctx, ['owner', 'admin']);

      try {
        const result = await ctx.services.team.create(ctx.orgId, ctx.userId, input);

        // Emit sync actions for the workflow states so clients receive them
        for (const state of result.states) {
          await ctx.services.sync.createSyncAction(
            ctx.orgId,
            'I',
            'WorkflowState',
            state.id,
            state,
          );
        }

        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'I',
          'Team',
          result.team.id,
          result.team,
        );
        // Fire-and-forget audit log — errors are non-fatal
        ctx.services.auditLog
          .log({
            action: 'team.created',
            ipAddress: ctx.clientIp,
            metadata: { key: input.key, name: input.name },
            orgId: ctx.orgId,
            resourceId: result.team.id,
            resourceType: 'Team',
            userId: ctx.userId,
          })
          .catch(err => log.warn({ err }, 'audit log failed'));
        return {
          lastSyncId: sync.id.toString(),
          success: true,
          team: result.team,
        };
      } catch (err) {
        const error = err as Error & { code?: string };
        if (error.name === 'TeamKeyInvalidError' || error.name === 'TeamInvalidSettingError') {
          throw new GraphQLError(error.message, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        if (error.code === 'P2002') {
          throw new GraphQLError('A team with this key already exists in the organization', {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        throw err;
      }
    },

    teamDelete: async (
      _parent: unknown,
      { id, input }: { id: string; input: TeamDeleteInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      requireOrgRole(ctx, ['owner', 'admin']);

      const team = await ctx.services.team.findById(id);
      if (!team || team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Team not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      // Validate target team belongs to the same org
      if (input.moveToTeamId) {
        const targetTeam = await ctx.services.team.findById(input.moveToTeamId);
        if (!targetTeam || targetTeam.organizationId !== ctx.orgId) {
          throw new GraphQLError('Target team not found', {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
      }

      try {
        const result = await ctx.services.team.delete(id, input);

        // Create sync actions for moved issues
        for (const issue of result.movedIssues) {
          await ctx.services.sync.createSyncAction(ctx.orgId, 'U', 'Issue', issue.id, issue);
        }

        const sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'D', 'Team', id, null);
        // Fire-and-forget audit log — errors are non-fatal
        ctx.services.auditLog
          .log({
            action: 'team.deleted',
            ipAddress: ctx.clientIp,
            orgId: ctx.orgId,
            resourceId: id,
            resourceType: 'Team',
            userId: ctx.userId,
          })
          .catch(err => log.warn({ err }, 'audit log failed'));
        return { lastSyncId: sync.id.toString(), success: true };
      } catch (err) {
        const error = err as Error;
        if (
          error.name === 'TeamDeleteMoveTargetRequiredError' ||
          error.name === 'TeamDeleteMoveToSelfError' ||
          error.name === 'TeamDeleteMoveNoStatesError' ||
          error.name === 'TeamNotFoundError'
        ) {
          throw new GraphQLError(error.message, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        throw err;
      }
    },

    teamUpdate: async (
      _parent: unknown,
      { id, input }: { id: string; input: TeamUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const existing = await ctx.services.team.findById(id);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Team not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      await requireTeamManager(ctx, id);

      if (input.parentId && input.parentId !== existing.parentId) {
        await requireVisibleParent(ctx, input.parentId);
      }

      let team: Team;
      let triageState: TeamUpdateResult['triageState'];
      try {
        ({ team, triageState } = await ctx.services.team.update(id, input));
      } catch (err) {
        if ((err as Error).name === 'TeamInvalidSettingError') {
          throw new GraphQLError((err as Error).message, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        throw err;
      }
      let sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'U', 'Team', id, team);
      if (triageState) {
        sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          triageState.action,
          'WorkflowState',
          triageState.state.id,
          triageState.state,
        );
      }

      if (team.private !== existing.private) {
        sync = await syncProjectsOfTeam(ctx, ctx.orgId, id, sync);
      }

      // Which settings were sent, and the visibility flip spelled out: making a
      // private team public (or the reverse) changes who can read its issues.
      audit(ctx, 'team.updated', 'Team', id, {
        changed: Object.keys(input).filter(
          k => (input as Record<string, unknown>)[k] !== undefined,
        ),
        ...(team.private !== existing.private && {
          previousPrivate: existing.private,
          private: team.private,
        }),
      });

      // Turning cycles on (or re-tuning their length while they're on) is
      // what makes upcoming cycles exist at all — nothing else ever calls
      // autoCreateUpcomingCycles. It is idempotent (fills up to the
      // configured count), so a redundant `cyclesEnabled: true` is harmless.
      const cycleConfigChanged =
        team.cyclesEnabled &&
        (input.cycleDuration !== undefined ||
          input.cycleStartDay !== undefined ||
          input.cycleCooldownTime !== undefined);
      if (input.cyclesEnabled === true || cycleConfigChanged) {
        const created = await ctx.services.cycle.autoCreateUpcomingCycles(ctx.orgId, id);
        for (const cycle of created) {
          sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'I', 'Cycle', cycle.id, cycle);
        }
      }
      return { lastSyncId: sync.id.toString(), success: true, team };
    },
  },

  Query: {
    team: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      const team = await ctx.services.team.findById(id);
      if (!team || team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Team not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      if (team.private && !isOrgAdmin(ctx)) {
        const isMember = await ctx.services.team.isTeamMember(id, ctx.userId);
        if (!isMember) {
          throw new GraphQLError('Team not found', {
            extensions: { code: 'NOT_FOUND' },
          });
        }
      }
      return team;
    },

    teams: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      const allTeams = await ctx.services.team.findByOrgId(ctx.orgId);

      if (isOrgAdmin(ctx)) {
        return allTeams;
      }

      // Non-admins: filter out private teams they're not members of
      const memberTeamIds = await ctx.services.team.findMemberTeamIds(
        allTeams.map(t => t.id),
        ctx.userId,
      );

      return allTeams.filter(t => !t.private || memberTeamIds.has(t.id));
    },

    viewerTeamMemberships: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      return ctx.services.team.findMembershipsOfUser(ctx.orgId, ctx.userId);
    },
  },

  Team: {
    children: async (team: Team, _args: unknown, ctx: GraphQLContext) => {
      const children = await ctx.services.team.findChildren(team.id);
      const visible = await Promise.all(children.map(child => canSeeTeam(ctx, child)));
      return children.filter((_, i) => visible[i]);
    },

    issues: async (team: Team, _args: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      await requireTeamReader(ctx, team.id);
      // Guest visibility + snooze-hide: findByTeamId used to return every
      // non-archived, non-trashed issue on the team with no guest scoping
      // or snooze filter at all — a backdoor around the guarded top-level
      // `issues` query. Mirror Cycle.issues/Project.issues/Issue.children.
      const guest = await isTeamGuest(ctx.prisma, team.id, ctx.userId, ctx.orgId);
      return ctx.services.issue.findByTeamId(team.id, false, guest ? ctx.userId : undefined);
    },

    members: async (team: Team, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.team.getMembers(team.id),

    organization: async (team: Team, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.organization.findById(team.organizationId),

    parent: async (team: Team, _args: unknown, ctx: GraphQLContext) => {
      if (!team.parentId) {
        return null;
      }
      const parent = await ctx.services.team.findById(team.parentId);
      return parent && (await canSeeTeam(ctx, parent)) ? parent : null;
    },

    states: async (team: Team, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.workflowState.findByTeamId(team.id),
  },

  TeamMembership: {
    owner: (membership: TeamMembership) => membership.isOwner,
    role: async (membership: TeamMembership, _args: unknown, ctx: GraphQLContext) =>
      // Batched via roleByTeamUser — a `Team.members` list of N
      // TeamMembership rows previously fired N `teamMemberRole.findUnique`
      // calls; the loader coalesces concurrent `.load()`s into one
      // `findMany({ teamId: in, userId: in })` per request tick.
      ctx.loaders.roleByTeamUser.load(`${membership.teamId}::${membership.userId}`),

    team: async (membership: TeamMembership, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.team.findById(membership.teamId),

    user: async (membership: TeamMembership, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.user.findById(membership.userId),
  },
};
