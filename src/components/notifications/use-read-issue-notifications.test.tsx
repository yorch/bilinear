import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DBNotification } from '@/lib/db';
import { NotificationStore } from '@/stores/notification-store';

const { holder } = vi.hoisted(() => ({
  holder: {} as { store: { notificationStore: NotificationStore } },
}));
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.store }));
vi.mock('@/lib/graphql', () => ({ gqlMutate: vi.fn().mockResolvedValue({}) }));

const { useReadIssueNotifications } = await import('./use-read-issue-notifications');
const { gqlMutate } = await import('@/lib/graphql');

function row(id: string, issueId: string, extra: Partial<DBNotification> = {}): DBNotification {
  return {
    createdAt: '2026-01-01T00:00:00Z',
    data: {},
    id,
    issueId,
    organizationId: 'org',
    read: false,
    type: 'ISSUE_COMMENTED',
    updatedAt: '2026-01-01T00:00:00Z',
    userId: 'me',
    ...extra,
  };
}

let visibility: DocumentVisibilityState;
let store: NotificationStore;

beforeEach(() => {
  vi.mocked(gqlMutate).mockClear();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  store = new NotificationStore();
  holder.store = { notificationStore: store };
});
afterEach(() => {
  store.dispose();
  vi.restoreAllMocks();
});

describe('useReadIssueNotifications', () => {
  it('marks every unread row of the open issue, and only those', () => {
    store.upsertMany([
      row('a', 'i1'),
      row('b', 'i1'),
      row('later', 'i1', { snoozedUntilAt: '2999-01-01T00:00:00Z' }),
      row('other', 'i2'),
    ]);
    renderHook(() => useReadIssueNotifications('i1'));
    expect(store.all.filter(n => n.read).map(n => n.id)).toEqual(
      expect.arrayContaining(['a', 'b']),
    );
    expect(store.findById('later')?.read).toBe(false);
    expect(store.findById('other')?.read).toBe(false);
    expect(gqlMutate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(gqlMutate).mock.calls[0]?.[1]).toEqual({ issueId: 'i1' });
  });

  it('asks nothing of the server when there is nothing unread', () => {
    renderHook(() => useReadIssueNotifications('i1'));
    expect(gqlMutate).not.toHaveBeenCalled();
  });

  it('leaves a row that arrives in a background tab unread until the tab is looked at', () => {
    renderHook(() => useReadIssueNotifications('i1'));
    visibility = 'hidden';
    act(() => store.applySyncAction('I', 'n', row('n', 'i1')));
    expect(store.findById('n')?.read).toBe(false);
    visibility = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(store.findById('n')?.read).toBe(true);
  });
});
