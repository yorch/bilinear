import type { SyncActionRow } from '../services/sync.service';
import type { GraphQLContext } from './context';
import { syncInitiativeRollups } from './initiative-rollup';

/**
 * What a project change moves in the initiatives it is linked to: archiving,
 * restoring or deleting it, its status, and whether it is hidden behind private
 * teams, which leaves it out of their progress.
 */
export async function syncLinkedInitiativeRollups(
  ctx: GraphQLContext,
  orgId: string,
  projectId: string,
  sync: SyncActionRow,
): Promise<SyncActionRow> {
  const initiatives = await ctx.services.initiative.getInitiativesForProject(projectId);
  return syncInitiativeRollups(
    ctx,
    orgId,
    initiatives.map(i => i.id),
    sync,
  );
}

/**
 * Call when a team turns private or public. Its projects may have become hidden
 * from some people, and only a `Project` action takes them off (or puts them
 * back on) a connected client. Returns the last SyncAction created.
 */
export async function syncProjectsOfTeam(
  ctx: GraphQLContext,
  orgId: string,
  teamId: string,
  sync: SyncActionRow,
): Promise<SyncActionRow> {
  const projects = await ctx.prisma.project.findMany({
    where: { archivedAt: null, organizationId: orgId, teams: { some: { teamId } }, trashed: false },
  });
  let last = sync;
  for (const project of projects) {
    last = await ctx.services.sync.createSyncAction(orgId, 'U', 'Project', project.id, project);
    last = await syncLinkedInitiativeRollups(ctx, orgId, project.id, last);
  }
  return last;
}
