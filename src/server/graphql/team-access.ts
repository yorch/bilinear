import type { Team } from '../../generated/prisma';
import { type IssueVisibilityRow, isTeamVisible } from '../lib/entity-visibility';
import {
  getTeamRole,
  isOrgAdmin,
  requireIssueAccessNotGuestOrOwn,
  requireOrgNotGuest,
  requireTeamMember,
  requireTeamMemberNotGuest,
  requireTeamOwner,
} from '../middleware/auth';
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
  requireOrgNotGuest(ctx);
  await requireTeamOwner(ctx.prisma, teamId, ctx.userId, ctx.orgId);
  await requireTeamMemberNotGuest(ctx.prisma, teamId, ctx.userId, ctx.orgId);
}

/**
 * Who may change how a team works: its states, labels, templates, fields and
 * cycles. A team member who is a guest of neither the team nor the workspace.
 * The two roles are independent: a workspace guest added to a team is an
 * ordinary `member` of it, which is what lets them create issues there.
 */
export async function requireTeamConfigAccess(ctx: AuthedContext, teamId: string): Promise<void> {
  requireOrgNotGuest(ctx);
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

/**
 * Whether the caller reads this team from outside it: a workspace member (not a
 * guest) looking at a public team they are not on. Reading is all that gives
 * them; every write keeps requiring team membership.
 */
async function isPublicTeamReader(ctx: AuthedContext, teamId: string): Promise<boolean> {
  if (!ctx.orgRole || ctx.orgRole === 'guest') {
    return false;
  }
  if ((await getTeamRole(ctx.prisma, teamId, ctx.userId, ctx.orgId)) !== null) {
    return false;
  }
  const team = await ctx.loaders.team.load(teamId);
  if (!team || team.organizationId !== ctx.orgId || team.private) {
    return false;
  }
  // The role row outlives a membership, so a guest who left the team is still
  // held to a guest's view of it.
  return !(await getRequestVisibility(ctx)).guestTeamIds.includes(teamId);
}

/** Read gate for what belongs to a team rather than to one of its issues. */
export async function requireTeamReader(ctx: AuthedContext, teamId: string): Promise<void> {
  if (!(await isPublicTeamReader(ctx, teamId))) {
    await requireTeamMember(ctx.prisma, teamId, ctx.userId, ctx.orgId);
  }
}

/**
 * Read gate for figures that aggregate every issue of a team. Not for its
 * guests, who may only see their own issues.
 */
export async function requireTeamWideReader(ctx: AuthedContext, teamId: string): Promise<void> {
  if (!(await isPublicTeamReader(ctx, teamId))) {
    await requireTeamMemberNotGuest(ctx.prisma, teamId, ctx.userId, ctx.orgId);
  }
}

/**
 * Read gate for an issue and its sections (comments, relations, activity, …).
 * The write gate is `requireIssueAccessNotGuestOrOwn`. Callers have checked that
 * the issue belongs to `ctx.orgId`.
 */
export async function requireIssueReader(
  ctx: AuthedContext,
  issue: IssueVisibilityRow,
): Promise<void> {
  if (!(await isPublicTeamReader(ctx, issue.teamId))) {
    await requireIssueAccessNotGuestOrOwn(ctx.prisma, issue, ctx.userId, ctx.orgId);
  }
}
