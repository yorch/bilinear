'use client';

import { useStore } from '@/providers/store-provider';

export interface ViewerOrgRole {
  /** Owner or admin: may change workspace-level settings. */
  canManageOrg: boolean;
  /**
   * May create and edit projects and initiatives. False only for a known
   * guest, so controls do not flicker away for members while the roster loads;
   * the server refuses a guest regardless.
   */
  canWriteContent: boolean;
  isGuest: boolean;
  /** Undefined until the roster has loaded. */
  role: string | undefined;
}

/**
 * The signed-in user's role in the current workspace, for hiding controls the
 * server would refuse. Call it from an `observer()` component.
 */
export function useOrgRole(): ViewerOrgRole {
  const { organizationMemberStore, userStore } = useStore();
  const userId = userStore.currentUser?.id;
  const role = userId ? organizationMemberStore.rolesByUserId[userId] : undefined;
  const isGuest = role === 'guest';
  return {
    canManageOrg: role === 'owner' || role === 'admin',
    canWriteContent: !isGuest,
    isGuest,
    role,
  };
}
