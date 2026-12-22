import type { SyncActionRow } from '../services/sync.service';
import type { GraphQLContext } from './context';

/**
 * Recompute the stored progress of `initiativeIds` and broadcast every row that
 * moved — each initiative and its ancestors, or ancestor progress drifts on
 * connected clients until the next bootstrap (PATTERNS.md §46). Call it after
 * any write that changes what an initiative rolls up. Returns the last
 * SyncAction created, or `sync` unchanged when no value moved.
 */
export async function syncInitiativeRollups(
  ctx: GraphQLContext,
  orgId: string,
  initiativeIds: ReadonlyArray<string | null | undefined>,
  sync: SyncActionRow,
): Promise<SyncActionRow> {
  let last = sync;
  for (const id of new Set(initiativeIds)) {
    if (!id) {
      continue;
    }
    const { self, ancestors } = await ctx.services.initiative.recomputeProgressCascade(id);
    for (const updated of [self, ...ancestors]) {
      if (updated) {
        last = await ctx.services.sync.createSyncAction(
          orgId,
          'U',
          'Initiative',
          updated.id,
          updated,
        );
      }
    }
  }
  return last;
}
