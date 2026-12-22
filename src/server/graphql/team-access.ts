import type { Team } from '../../generated/prisma';
import { isTeamVisible } from '../lib/entity-visibility';
import { isOrgAdmin, requireTeamMemberNotGuest, requireTeamOwner } from '../middleware/auth';
import type { GraphQLContext } from './context';
import { getRequestVisibility } from './request-visibility';

type AuthedContext = GraphQLContext & { orgId: string; userId: string };

/**
 * Who may manage a team — its settings and its roster: an org owner/admin, or a
 * team owner who is not a guest. The org-admin path is what keeps a team whose
 * last owner left manageable.
 */
export async function requireTeamManager(ctx: AuthedContext, teamId: string): Promise<void> {
  if (isOrgAdmin(ctx)) {
    return;
  }
  await requireTeamOwner(ctx.prisma, teamId, ctx.userId, ctx.orgId);
  await requireTeamMemberNotGuest(ctx.prisma, teamId, ctx.userId, ctx.orgId);
}

/**
 * Whether the caller may see `team` when it is reached through another row
 * (`Team.parent`, `Team.children`). Same rule as the `teams` query: org admins
 * see every team of their org, everyone else sees public teams and their own
 * private ones.
 */
export async function canSeeTeam(
  ctx: GraphQLContext,
  team: Pick<Team, 'id' | 'organizationId'>,
): Promise<boolean> {
  if (!ctx.orgId || team.organizationId !== ctx.orgId) {
    return false;
  }
  return isOrgAdmin(ctx) || isTeamVisible(await getRequestVisibility(ctx), team.id);
}
