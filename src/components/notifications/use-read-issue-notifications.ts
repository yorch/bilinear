'use client';

import { reaction } from 'mobx';
import { useEffect } from 'react';
import { gqlMutate } from '@/lib/graphql';
import { useStore } from '@/providers/store-provider';
import { NOTIFICATION_MARK_ISSUE_READ_MUTATION } from './notification-queries';

/**
 * Whoever has an issue open has seen what its notifications were about, so they
 * are marked read, including one that arrives meanwhile. Not in a background
 * tab: nobody is looking, and the badge must still light up.
 */
export function useReadIssueNotifications(issueId: string): void {
  const { notificationStore } = useStore();

  useEffect(() => {
    const hasUnread = () => notificationStore.unread.some(n => n.issueId === issueId);
    const markRead = () => {
      if (document.visibilityState !== 'visible' || !hasUnread()) {
        return;
      }
      notificationStore.markIssueRead(issueId);
      // A failure needs no message: the next refresh brings the rows back
      // unread, and this runs again.
      void gqlMutate(NOTIFICATION_MARK_ISSUE_READ_MUTATION, { issueId }).catch(() => {});
    };
    const dispose = reaction(hasUnread, unread => unread && markRead(), { fireImmediately: true });
    document.addEventListener('visibilitychange', markRead);
    return () => {
      dispose();
      document.removeEventListener('visibilitychange', markRead);
    };
  }, [issueId, notificationStore]);
}
