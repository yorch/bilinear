import type { PrismaClient } from '../../generated/prisma';

/**
 * What one caller may receive from the replicated dataset.
 *
 * The GraphQL layer enforces two visibility rules per request: a `guest` on a
 * team sees only the issues they created or are assigned to, and a *private*
 * team is invisible to everyone who is not a member of it. The offline-first
 * paths (bootstrap, delta, the WebSocket fan-out) ship rows without going
 * through those resolvers, so they need the same two facts up front. This is
 * that scope, computed once per request (or once per socket) and threaded
 * into every place rows leave the server.
 *
 * `hiddenTeamIds` is the set of private teams in the org the caller is NOT a
 * member of: nothing team-scoped from those teams may be sent — not the team
 * row, not its workflow states, cycles, templates, views, documents, issues
 * or anything derived from an issue. `guestTeamIds` is the set of teams where
 * the caller holds the `guest` role: team-scoped metadata is visible there,
 * but issues (and issue-derived rows) are narrowed to the caller's own work.
 *
 * `hiddenProjectIds` is the set of projects that have at least one team, all of
 * them in `hiddenTeamIds`, and that the caller neither leads nor is a member
 * of. The project and everything hanging off it (updates, milestones,
 * documents, initiative links, progress) may not be sent. A project with any
 * public team, or with no team, is never in it. Like `hiddenTeamIds` it applies
 * to org admins too.
 */
export interface SyncVisibility {
  guestTeamIds: string[];
  hiddenProjectIds: string[];
  hiddenTeamIds: string[];
  userId: string;
}

/** True when the scope narrows nothing — the fast path skips every filter. */
export function isUnrestricted(v: SyncVisibility): boolean {
  return (
    v.guestTeamIds.length === 0 && v.hiddenTeamIds.length === 0 && v.hiddenProjectIds.length === 0
  );
}

/** Resolve the visibility scope for one (user, org) pair. */
export async function getSyncVisibility(
  prisma: PrismaClient,
  userId: string,
  orgId: string,
): Promise<SyncVisibility> {
  const [scope] = await getSyncVisibilityBatch(prisma, [{ orgId, userId }]);
  return scope ?? { guestTeamIds: [], hiddenProjectIds: [], hiddenTeamIds: [], userId };
}

/**
 * Resolve visibility for many (user, org) pairs in at most three queries,
 * regardless of how many pairs there are. The WebSocket server's re-auth sweep uses this to
 * refresh every live socket at once — a private flag flipped or a membership
 * removed must stop the stream within one sweep, and one round-trip per
 * socket would make the sweep cost scale with connections rather than with
 * distinct users.
 *
 * Archived teams count too. Their rows still travel (a delta replays history
 * from before the archive, and a document or issue can outlive its team), and
 * archiving a private team must not publish it.
 */
export async function getSyncVisibilityBatch(
  prisma: PrismaClient,
  pairs: ReadonlyArray<{ orgId: string; userId: string }>,
): Promise<SyncVisibility[]> {
  if (pairs.length === 0) {
    return [];
  }
  const orgIds = [...new Set(pairs.map(p => p.orgId))];
  const userIds = [...new Set(pairs.map(p => p.userId))];

  const [privateTeams, guestRoles] = await Promise.all([
    prisma.team.findMany({
      select: {
        id: true,
        memberships: { select: { userId: true }, where: { userId: { in: userIds } } },
        organizationId: true,
      },
      where: { organizationId: { in: orgIds }, private: true },
    }),
    prisma.teamMemberRole.findMany({
      select: { team: { select: { organizationId: true } }, teamId: true, userId: true },
      where: {
        role: 'guest',
        team: { organizationId: { in: orgIds } },
        userId: { in: userIds },
      },
    }),
  ]);

  const scopes = pairs.map(({ orgId, userId }) => ({
    guestTeamIds: guestRoles
      .filter(r => r.userId === userId && r.team.organizationId === orgId)
      .map(r => r.teamId),
    hiddenProjectIds: [] as string[],
    hiddenTeamIds: privateTeams
      .filter(t => t.organizationId === orgId && !t.memberships.some(m => m.userId === userId))
      .map(t => t.id),
    userId,
  }));

  // A project can only be hidden behind a team that hides it from someone, so
  // workspaces without such a team never pay for the project lookup.
  const hiddenFromSomeone = [...new Set(scopes.flatMap(s => s.hiddenTeamIds))];
  if (hiddenFromSomeone.length === 0) {
    return scopes;
  }
  // Archived and trashed projects count: their rows still travel in deltas.
  const projects = await prisma.project.findMany({
    select: {
      id: true,
      leadId: true,
      members: { select: { userId: true }, where: { userId: { in: userIds } } },
      organizationId: true,
      teams: { select: { teamId: true } },
    },
    where: {
      organizationId: { in: orgIds },
      teams: { every: { teamId: { in: hiddenFromSomeone } }, some: {} },
    },
  });
  for (const [i, scope] of scopes.entries()) {
    const hiddenTeams = new Set(scope.hiddenTeamIds);
    scope.hiddenProjectIds = projects
      .filter(
        p =>
          p.organizationId === pairs[i].orgId &&
          p.leadId !== scope.userId &&
          !p.members.some(m => m.userId === scope.userId) &&
          p.teams.every(t => hiddenTeams.has(t.teamId)),
      )
      .map(p => p.id);
  }
  return scopes;
}
