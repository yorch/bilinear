'use client';

import { useEffect } from 'react';
import { useVisibilityRefresh } from '@/hooks/use-visibility-refresh';
import { afterHydration } from '@/lib/after-hydration';
import type { DBNotification } from '@/lib/db';
import { gqlMutate } from '@/lib/graphql';
import { useStore } from '@/providers/store-provider';
import type { LaneUnread, NotificationStore } from '@/stores/notification-store';
import { classifyNotification } from './notification-priority';
import { NOTIFICATIONS_PAGE_QUERY, NOTIFICATIONS_WITH_COUNT_QUERY } from './notification-queries';
import { notificationEntityIds } from './notification-target';

/**
 * Keeps `notificationStore` warm for the whole shell, so the Inbox unread
 * badge is correct on every page and not only after the Inbox has been opened.
 *
 * New notifications arrive over the WebSocket like any other row (delivered to
 * their owner only). This fetch provides what that stream does not: the first
 * page and the server's exact counts, refreshed when the tab becomes visible
 * again and once a minute, which also covers a dropped connection. Each result reconciles the pool (rows the server
 * dropped, e.g. snoozed elsewhere, leave the badge count). Failures are
 * silent here: the Inbox reads `loadState` from the store and owns the error UI.
 */
const PAGE_LIMIT = 50;
/** Background refresh while the tab stays visible (a backstop for the live stream). */
const REFRESH_INTERVAL_MS = 60_000;

function parseLaneCounts(raw: unknown): LaneUnread | undefined {
  const c = raw as Partial<LaneUnread> | null | undefined;
  return typeof c?.priority === 'number' && typeof c.other === 'number'
    ? { other: c.other, priority: c.priority }
    : undefined;
}

/**
 * Fetch one page and reconcile it into the store. Also the Inbox's retry path.
 * A failure after a successful load keeps the rows already shown; only a
 * never-loaded store reports `error`.
 */
export async function fetchNotifications(
  notificationStore: NotificationStore,
  isCancelled: () => boolean = () => false,
): Promise<void> {
  try {
    const data = await gqlMutate(NOTIFICATIONS_WITH_COUNT_QUERY, { limit: PAGE_LIMIT });
    if (!isCancelled()) {
      notificationStore.reconcile(
        (data.notifications as DBNotification[] | null) ?? [],
        PAGE_LIMIT,
        typeof data.notificationUnreadCount === 'number' ? data.notificationUnreadCount : undefined,
        parseLaneCounts(data.notificationLaneUnreadCounts),
      );
      notificationStore.setLoadState('loaded');
    }
  } catch {
    if (!isCancelled() && notificationStore.loadState !== 'loaded') {
      notificationStore.setLoadState('error');
    }
  }
}

/** "Load more": the page older than everything the inbox already holds. */
export async function fetchOlderNotifications(notificationStore: NotificationStore): Promise<void> {
  const beforeCursor = notificationStore.oldestActiveCursor;
  const data = await gqlMutate(NOTIFICATIONS_PAGE_QUERY, { beforeCursor, limit: PAGE_LIMIT });
  notificationStore.appendPage((data.notifications as DBNotification[] | null) ?? [], PAGE_LIMIT);
}

/** The Snoozed view: rows the default list hides until they wake. */
export async function fetchSnoozedNotifications(
  notificationStore: NotificationStore,
): Promise<void> {
  const data = await gqlMutate(NOTIFICATIONS_PAGE_QUERY, { limit: 200, snoozed: true });
  notificationStore.upsertMany((data.notifications as DBNotification[] | null) ?? []);
}

export function useNotificationSync(): void {
  const store = useStore();
  const { notificationStore } = store;
  const viewerId = store.userStore.currentUserId;

  // A mention's text must go with the row it was written in. Dropped here too:
  // the fetch only answers for the first page, and not for snoozed rows.
  useVisibilityRefresh(
    ({ notificationStore: inbox }) => inbox.all.flatMap(notificationEntityIds),
    lost => {
      notificationStore.dropMany(
        notificationStore.all
          .filter(n => notificationEntityIds(n).some(id => lost.has(id)))
          .map(n => n.id),
      );
      void fetchNotifications(notificationStore);
    },
  );

  useEffect(() => {
    // The store counts per-lane unread locally between fetches, so it needs
    // the same lane rule the Inbox renders with.
    notificationStore.setLaneClassifier(n =>
      classifyNotification(n, viewerId, {
        issueAssigneeId: id => store.issueStore.findById(id)?.assigneeId ?? null,
      }),
    );
    let cancelled = false;
    const load = () => {
      void fetchNotifications(notificationStore, () => cancelled);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        load();
      }
    };
    // The Inbox renders from this store, so its first render must not see rows.
    const cancelFirstLoad = afterHydration(load);
    const timer = setInterval(onVisible, REFRESH_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      cancelFirstLoad();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [notificationStore, store, viewerId]);
}
