import { MAX_LIST_LIMIT } from '../../lib/limits';
import { clampLimit } from '../../lib/pagination';
import { getGuestTeamIds, requireAuth } from '../../middleware/auth';
import type { GraphQLContext } from '../context';

export const searchResolvers = {
  Query: {
    searchIssues: async (
      _parent: unknown,
      args: { query: string; first?: number; includeArchived?: boolean },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const { query, includeArchived = false } = args;
      const first = clampLimit(args.first, MAX_LIST_LIMIT, 20);

      // Scope results to the teams the caller belongs to (+ guest creator/
      // assignee restriction on guest teams) — deliberately members-only, same rule as the top-level
      // `issues` query. Without this, search only filtered on org, so a
      // guest or non-member of a private team could search up full issue
      // rows from teams they can't otherwise see at all.
      const memberships = await ctx.prisma.teamMembership.findMany({
        select: { team: { select: { organizationId: true } }, teamId: true },
        where: { team: { organizationId: ctx.orgId }, userId: ctx.userId },
      });
      const memberTeamIds = memberships
        .filter(m => m.team.organizationId === ctx.orgId)
        .map(m => m.teamId);
      // Reuse the shared helper (also used by the sync bootstrap path)
      // instead of a raw `role: 'guest'` query — the raw query missed
      // getTeamRole's "unknown/unexpected role value defaults to guest
      // (least privilege)" fallback, so a corrupted team_member_roles row
      // would leak full (non-guest-scoped) search results here while every
      // other guest-gated read path still restricted correctly.
      const guestTeamIds = await getGuestTeamIds(ctx.prisma, ctx.userId, ctx.orgId);

      const issues = await ctx.services.search.searchIssues(
        ctx.orgId,
        query,
        first,
        includeArchived,
        {
          guestTeamIds,
          memberTeamIds,
          userId: ctx.userId,
        },
      );

      const edges = issues.map(node => ({ cursor: node.id, node }));

      return {
        edges,
        nodes: issues,
        pageInfo: {
          endCursor: issues[issues.length - 1]?.id ?? null,
          hasNextPage: false,
          hasPreviousPage: false,
          startCursor: issues[0]?.id ?? null,
        },
        totalCount: issues.length,
      };
    },
  },
};
