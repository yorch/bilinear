'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo } from 'react';
import { useTranslations } from '@/hooks/use-translations';
import { toast } from '@/lib/toast';

/**
 * Every page is rendered per request, so opening another one needs the network.
 * Without it Next falls back to a full page load, which replaces the running app
 * (its data, its queued writes, whatever is half typed) with the offline page.
 * These two refuse the navigation instead and say why.
 */
function isOffline(): boolean {
  return navigator.onLine === false;
}

/** `useRouter` whose `push` stays put, with a message, while offline. */
export function useOfflineSafeRouter(): ReturnType<typeof useRouter> {
  const router = useRouter();
  const t = useTranslations();
  return useMemo(
    () => ({
      ...router,
      push: (href, options) => {
        if (isOffline()) {
          toast.warning(t('sync.cannotOpenOffline'));
          return;
        }
        router.push(href, options);
      },
    }),
    [router, t],
  );
}

/** Where a plain click on this link would take the current tab, if it leaves the page. */
export function destinationOf(event: MouseEvent): URL | null {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return null;
  }
  const link = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (!link || link.isContentEditable || link.hasAttribute('download')) {
    return null;
  }
  if (link.target && link.target !== '_self') {
    return null;
  }
  const url = new URL(link.href, window.location.href);
  const samePage =
    url.pathname === window.location.pathname && url.search === window.location.search;
  return url.origin === window.location.origin && url.protocol.startsWith('http') && !samePage
    ? url
    : null;
}

/** Applies the same rule to links, wherever on the page they are. */
export function useOfflineLinkGuard(): void {
  const t = useTranslations();
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (isOffline() && destinationOf(event)) {
        event.preventDefault();
        event.stopPropagation();
        toast.warning(t('sync.cannotOpenOffline'));
      }
    };
    // Captured on the document: `Link` navigates from its own click handler.
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [t]);
}
