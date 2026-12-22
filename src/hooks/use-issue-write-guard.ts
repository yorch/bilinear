'use client';

import { useCallback } from 'react';
import { useTranslations } from '@/hooks/use-translations';
import { toast } from '@/lib/toast';
import { isOffTeam } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';

/**
 * Asked before an optimistic issue write. False, with a toast that says why,
 * when one of the issues is in a team the viewer only reads: the write would
 * show, be refused, and snap back.
 */
export function useIssueWriteGuard(): (issueIds: readonly string[]) => boolean {
  const { issueStore, teamStore } = useStore();
  const t = useTranslations();
  return useCallback(
    issueIds => {
      for (const id of issueIds) {
        const teamId = issueStore.findById(id)?.teamId;
        if (teamId && isOffTeam(teamId)) {
          toast.error(t('issues.joinTeamToEdit', { team: teamStore.findById(teamId)?.name ?? '' }));
          return false;
        }
      }
      return true;
    },
    [issueStore, teamStore, t],
  );
}
