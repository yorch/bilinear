import { GraphQLError } from 'graphql';
import { requireAuth, requireOrgAdmin } from '../../middleware/auth';
import { audit } from '../audit';
import type { GraphQLContext } from '../context';
import { mapServiceError } from '../types/errors';

export const slackResolvers = {
  Mutation: {
    slackDisconnect: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireOrgAdmin(ctx);
      await ctx.services.slack.disconnect(ctx.orgId);
      audit(ctx, 'slack.disconnected', 'SlackIntegration', ctx.orgId);
      return { success: true };
    },

    slackSetDefaultTeam: async (
      _parent: unknown,
      { teamId }: { teamId: string | null },
      ctx: GraphQLContext,
    ) => {
      requireOrgAdmin(ctx);
      // Any live team of this org will do: an org admin configures the
      // integration without having to belong to the team.
      if (teamId) {
        const team = await ctx.services.team.findById(teamId);
        if (!team || team.organizationId !== ctx.orgId || team.archivedAt) {
          throw new GraphQLError('Team not found', { extensions: { code: 'NOT_FOUND' } });
        }
      }
      try {
        const integration = await ctx.services.slack.setDefaultTeam(ctx.orgId, teamId ?? null);
        audit(ctx, 'slack.default_team_changed', 'SlackIntegration', ctx.orgId, {
          teamId: teamId ?? null,
        });
        return { integration, success: true };
      } catch (err) {
        mapServiceError(err, { NOT_FOUND: ['SlackIntegrationNotFoundError'] });
      }
    },
  },

  Query: {
    slackIntegration: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      return ctx.services.slack.findByOrg(ctx.orgId);
    },
  },
};
