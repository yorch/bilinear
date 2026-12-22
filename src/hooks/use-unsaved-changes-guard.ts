'use client';

import { useCallback, useEffect, useState } from 'react';
import { destinationOf, useOfflineSafeRouter } from '@/hooks/use-offline-navigation';

interface UnsavedChangesGuard {
  /** Leave for the link that was clicked, dropping the draft. */
  leave: () => void;
  /** True while a click on a link waits for `leave` or `stay`. */
  leaving: boolean;
  stay: () => void;
}

/**
 * Keeps an unsaved draft from being lost by accident: the browser asks before a
 * reload or a closed tab, and a click on an in-app link is held until the page
 * confirms it. Navigation that is not a link (`router.push`, the back button)
 * is not covered: the App Router offers no way to hold it.
 */
export function useUnsavedChangesGuard(dirty: boolean): UnsavedChangesGuard {
  const router = useOfflineSafeRouter();
  const [pendingHref, setPendingHref] = useState<string | null>(null);

  useEffect(() => {
    if (!dirty) {
      return;
    }
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    // Capture phase on the document: it has to run before `next/link` handles
    // the click.
    const onClick = (e: MouseEvent) => {
      const url = e.defaultPrevented ? null : destinationOf(e);
      if (!url) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      setPendingHref(`${url.pathname}${url.search}${url.hash}`);
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, [dirty]);

  const leave = useCallback(() => {
    if (pendingHref) {
      setPendingHref(null);
      router.push(pendingHref);
    }
  }, [pendingHref, router]);
  const stay = useCallback(() => setPendingHref(null), []);

  return { leave, leaving: pendingHref !== null, stay };
}
