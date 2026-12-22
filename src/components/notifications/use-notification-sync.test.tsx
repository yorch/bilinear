import { act, renderHook } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RootStore } from '@/stores/root-store';

const { gqlMutate, holder } = vi.hoisted(() => ({
  gqlMutate: vi.fn(),
  holder: {} as { store: RootStore },
}));
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.store }));
vi.mock('@/lib/graphql', () => ({ gqlMutate }));
vi.mock('@/lib/after-hydration', () => ({
  afterHydration: (fn: () => void) => {
    fn();
    return () => undefined;
  },
}));

const { useNotificationSync } = await import('./use-notification-sync');

const DOC = '00000000-0000-4000-8000-0000000000d1';
const row = (id: string, extra: object) => ({
  createdAt: '2026-01-01T00:00:00Z',
  id,
  read: false,
  type: 'ISSUE_MENTIONED',
  updatedAt: '2026-01-01T00:00:00Z',
  ...extra,
});
const inDocument = row('n1', { data: { documentId: DOC, excerpt: 'secret' }, issueId: null });
const onIssue = row('n2', { data: {}, issueId: 'i1' });
const put = row('later', {
  data: { documentId: DOC, excerpt: 'secret' },
  snoozedUntilAt: '2999-01-01T00:00:00Z',
});

/** Lets `useVisibilityRefresh` take note of what is loaded before it changes. */
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 150)));

const ids = () => holder.store.notificationStore.all.map(n => n.id).sort();
const answer = (rows: object[]) =>
  gqlMutate.mockResolvedValue({ notifications: rows, notificationUnreadCount: rows.length });

beforeEach(async () => {
  holder.store = new RootStore();
  holder.store.documentStore.upsertMany([{ id: DOC, title: 'Plan' }] as never);
  holder.store.issueStore.upsertMany([{ id: 'i1', identifier: 'A-1', title: 'x' }] as never);
  gqlMutate.mockReset();
  answer([inDocument, onIssue]);
  await act(async () => {
    renderHook(() => useNotificationSync());
  });
  act(() => holder.store.notificationStore.upsertMany([put] as never));
  expect(ids()).toEqual(['later', 'n1', 'n2']);
  await settle();
});

describe('useNotificationSync', () => {
  it('drops what was written in a document the viewer loses, and corrects the count', async () => {
    answer([onIssue]);
    act(() => holder.store.documentStore.applySyncAction('D', DOC, null));
    await vi.waitFor(() => expect(ids()).toEqual(['n2']));
    await vi.waitFor(() => expect(holder.store.notificationStore.unreadCount).toBe(1));
  });

  it('asks again after a snapshot reload, and keeps rows whose document came back', async () => {
    gqlMutate.mockClear();
    runInAction(() => holder.store.clearEntityPools());
    runInAction(() => {
      holder.store.documentStore.upsertMany([{ id: DOC, title: 'Plan' }] as never);
      holder.store.issueStore.upsertMany([{ id: 'i1', identifier: 'A-1', title: 'x' }] as never);
      holder.store.syncStore.snapshotLoaded();
    });
    await vi.waitFor(() => expect(gqlMutate).toHaveBeenCalledTimes(1));
    expect(ids()).toEqual(['later', 'n1', 'n2']);
  });
});
