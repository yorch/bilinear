'use client';

import { useEffect } from 'react';

/**
 * Drops this browser's offline copy of a workspace its user can no longer open.
 * Rendered where that is found out; a copy of any other workspace is left alone.
 */
export function ForgetWorkspace({ urlKey }: { urlKey: string }) {
  useEffect(() => {
    void (async () => {
      // Loaded on demand: the auth pages otherwise need no Dexie.
      const [{ db }, { clearCachedData }] = await Promise.all([
        import('@/lib/db'),
        import('@/lib/db-collections'),
      ]);
      const cached = await db.organizations.toArray();
      if (cached.some(org => org.urlKey === urlKey)) {
        await clearCachedData(db);
      }
      // Without IndexedDB there is no copy to drop.
    })().catch(() => undefined);
  }, [urlKey]);
  return null;
}
