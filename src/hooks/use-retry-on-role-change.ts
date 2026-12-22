'use client';

import { reaction } from 'mobx';
import { useEffect, useRef } from 'react';
import { isPermissionError } from '@/lib/graphql';
import { useStore } from '@/providers/store-provider';

/**
 * Asks again for a read the server refused when the viewer's workspace role
 * changes. The settings nav follows a promotion live, so a page that kept its
 * "admins only" would contradict it. A read that worked is left alone.
 */
export function useRetryOnRoleChange(cause: unknown, refetch: () => unknown): void {
  const { organizationMemberStore, userStore } = useStore();
  const latest = useRef({ cause, refetch });
  latest.current = { cause, refetch };

  useEffect(
    () =>
      reaction(
        () => {
          const userId = userStore.currentUserId;
          return userId ? organizationMemberStore.rolesByUserId[userId] : undefined;
        },
        role => {
          if (role && isPermissionError(latest.current.cause)) {
            void latest.current.refetch();
          }
        },
      ),
    [organizationMemberStore, userStore],
  );
}
