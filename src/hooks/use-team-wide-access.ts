'use client';

import { useOrgRole } from '@/hooks/use-org-role';
import { isOffTeam, isTeamRolePending, isViewerTeamGuest } from '@/lib/viewer-team-roles';

/**
 * Whether the viewer may read figures that cover every issue of a team, by the
 * server's rule: people on the team, and workspace members reading a public one,
 * but no guest of either. Call it from an `observer()` component.
 */
export function useTeamWideAccess(teamId: string | undefined): 'allowed' | 'pending' | 'refused' {
  const { isGuest } = useOrgRole();
  if (!teamId || isTeamRolePending(teamId)) {
    return 'pending';
  }
  return isViewerTeamGuest(teamId) || (isGuest && isOffTeam(teamId)) ? 'refused' : 'allowed';
}
