'use client';

import { useEffect } from 'react';
import { clearViewerTeamRoles, loadViewerTeamRoles } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';

/**
 * Keeps `viewer-team-roles` current. Mount once per workspace, in an
 * `observer()`. A change to the viewer's own membership makes the sync engine
 * refill the team pool, which gives `teamStore.all` a new identity.
 */
export function useViewerTeamRoleSync(): void {
  const { teamStore, userStore } = useStore();
  const teams = teamStore.all;
  const userId = userStore.currentUserId;

  useEffect(() => {
    if (!userId || teams.length === 0) {
      clearViewerTeamRoles();
      return;
    }
    void loadViewerTeamRoles(teams.map(team => team.id));
  }, [teams, userId]);
}
