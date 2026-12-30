'use client';

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  addRecentIssue,
  dropLegacyRecentIssues,
  parseRecentIssues,
  readRecentIssues,
  recentIssuesKey,
  subscribeRecentIssues,
} from '@/lib/recent-issues';
import { useStore } from '@/providers/store-provider';

export type { RecentItem } from '@/lib/recent-issues';

/**
 * The issues the signed-in user last opened in this workspace, newest first. Ids
 * only: look the rest up in the issue store, which also leaves out what the user
 * can no longer see. Call it from an `observer()` component; the list is empty
 * until the user is known.
 */
export function useRecentItems(workspaceKey: string) {
  const { userStore } = useStore();
  const userId = userStore.currentUserId;
  const key = userId ? recentIssuesKey(workspaceKey, userId) : null;

  const raw = useSyncExternalStore(
    subscribeRecentIssues,
    () => (key ? readRecentIssues(key) : null),
    () => null,
  );
  const items = useMemo(() => parseRecentIssues(raw), [raw]);

  useEffect(() => dropLegacyRecentIssues(), []);

  const addRecent = useCallback(
    // Callers may pass more of the issue; only its id is kept.
    ({ id }: { [detail: string]: unknown; id: string }) => {
      if (key) {
        addRecentIssue(key, id);
      }
    },
    [key],
  );

  return { addRecent, items };
}
