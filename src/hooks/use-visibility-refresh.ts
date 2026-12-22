'use client';

import { compareStructural, reaction } from 'mobx';
import { useEffect, useRef } from 'react';
import { useStore } from '@/providers/store-provider';
import type { RootStore } from '@/stores/root-store';

/** A snapshot reload empties and refills the pools in steps; judge the result, not the steps. */
const SETTLE_MS = 100;

function isHeld(store: RootStore, id: string): boolean {
  return [
    store.issueStore,
    store.projectStore,
    store.documentStore,
    store.initiativeStore,
    store.cycleStore,
    store.customViewStore,
    store.teamStore,
  ].some(pool => pool.findById(id) !== null);
}

/**
 * For a list the server fetches with the names or text of other rows in it
 * (favourites, the inbox). The sync stream takes a row away when the viewer may
 * no longer see it, but not the copy in such a list. Calls `refresh` with the
 * ids `pointsAt` names that have just left the stores, and with none after a
 * snapshot reload, which can also bring rows back.
 */
export function useVisibilityRefresh(
  pointsAt: (store: RootStore) => string[],
  refresh: (lostIds: ReadonlySet<string>) => void,
): void {
  const store = useStore();
  const latest = useRef({ pointsAt, refresh });
  latest.current = { pointsAt, refresh };

  useEffect(
    () =>
      reaction(
        () => {
          const ids = [...new Set(latest.current.pointsAt(store))];
          return {
            held: ids.filter(id => isHeld(store, id)),
            ids,
            snapshots: store.syncStore.snapshotCount,
          };
        },
        (now, before) => {
          const held = new Set(now.held);
          const listed = new Set(now.ids);
          const lost = new Set(before?.held.filter(id => listed.has(id) && !held.has(id)));
          if (lost.size > 0 || now.snapshots !== before?.snapshots) {
            latest.current.refresh(lost);
          }
        },
        { delay: SETTLE_MS, equals: compareStructural },
      ),
    [store],
  );
}
