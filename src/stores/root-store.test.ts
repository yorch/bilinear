import { describe, expect, it } from 'vitest';
import { RootStore } from './root-store';

describe('RootStore.clearEntityPools', () => {
  it('empties every entity map across every store', () => {
    const store = new RootStore();

    store.teamStore.upsertMany([{ id: 't-1' }] as never);
    store.issueStore.upsertMany([{ id: 'i-1', identifier: 'ENG-1' }] as never);
    store.projectStore.upsertMany([{ id: 'p-1' }] as never);

    expect(store.teamStore.pool.size).toBe(1);
    expect(store.issueStore.pool.size).toBe(1);

    store.clearEntityPools();

    expect(store.teamStore.pool.size).toBe(0);
    expect(store.issueStore.pool.size).toBe(0);
    expect(store.projectStore.pool.size).toBe(0);
  });

  it('leaves the per-user fetch-owned stores alone', () => {
    // Regression: the bootstrap stream carries no Notification or Favorite
    // rows, so wiping them after `useNotificationSync` / the sidebar had filled
    // them emptied the inbox (and zeroed its unread badge) and un-starred every
    // favourite until the next poll.
    const store = new RootStore();
    store.notificationStore.upsertMany([{ id: 'n-1' }] as never);
    store.favoriteStore.replaceAll([
      { entityId: 'p-1', entityType: 'Project', id: 'f-1', sortOrder: 1 },
    ] as never);

    store.clearEntityPools();

    expect(store.notificationStore.pool.size).toBe(1);
    expect(store.favoriteStore.getByEntityId('p-1')).not.toBeNull();
  });

  it('reaches the secondary maps on stores that hold more than one', () => {
    // This is why the clear is reflective rather than a hand-written list:
    // several stores hold more than a `pool`, and a list misses the next one.
    const store = new RootStore();
    store.customFieldStore.definitions.set('d-1', { id: 'd-1' } as never);
    store.customFieldStore.values.set('v-1', { id: 'v-1' } as never);

    store.clearEntityPools();

    expect(store.customFieldStore.definitions.size).toBe(0);
    expect(store.customFieldStore.values.size).toBe(0);
  });

  it('leaves session state alone', () => {
    // Wiping `syncStore` mid-bootstrap would drop the very status the bootstrap
    // reports through, and `userStore.currentUserId` gates the Notification
    // recipient filter in SyncManager.
    const store = new RootStore();
    store.syncStore.setLastSyncId('123-456');
    store.userStore.setCurrentUserId('u-1');

    store.clearEntityPools();

    expect(store.syncStore.lastSyncId).toBe('123-456');
    expect(store.userStore.currentUserId).toBe('u-1');
  });
});

describe('RootStore.clearSession', () => {
  it('forgets the inbox, favourites, identity and sync state too', () => {
    const store = new RootStore();
    store.userStore.setCurrentUserId('u-1');
    store.syncStore.setLastSyncId('123-456');
    store.syncStore.setStatus('connected');
    store.notificationStore.reconcile([{ createdAt: '2026-01-01', id: 'n-1' }] as never, 50, 7);
    store.favoriteStore.replaceAll([
      { entityId: 'p-1', entityType: 'Project', id: 'f-1', sortOrder: 1 },
    ] as never);
    store.issueStore.upsertMany([{ id: 'i-1', teamId: 't-1' }] as never);

    store.clearSession();

    expect(store.notificationStore.unreadCount).toBe(0);
    expect(store.favoriteStore.getByEntityId('p-1')).toBeNull();
    expect(store.issueStore.pool.size).toBe(0);
    expect(store.userStore.currentUserId).toBeNull();
    expect(store.syncStore.lastSyncId).toBe('0');
    expect(store.syncStore.status).toBe('idle');
  });
});

describe('RootStore.removeTeamData', () => {
  it("drops everything on the team and nothing on another team's", () => {
    const store = new RootStore();
    const on = (id: string, teamId: string | null) => ({ id, teamId }) as never;
    store.issueStore.upsertMany([on('i-1', 't-1'), on('i-2', 't-2')]);
    store.cycleStore.upsertMany([on('c-1', 't-1'), on('c-2', 't-2')]);
    store.workflowStateStore.upsertMany([on('w-1', 't-1'), on('w-2', 't-2')]);
    store.documentStore.upsertMany([on('d-1', 't-1'), on('d-org', null)]);
    store.issueRelationStore.upsertMany([
      { id: 'r-1', issueId: 'i-2', relatedIssueId: 'i-1' },
    ] as never);
    store.customFieldStore.definitions.set('f-1', on('f-1', 't-1'));
    store.customFieldStore.values.set('v-1', { id: 'v-1', issueId: 'i-1' } as never);
    store.customFieldStore.values.set('v-2', { id: 'v-2', issueId: 'i-2' } as never);

    expect([...store.removeTeamData('t-1')]).toEqual(['i-1']);

    expect([...store.issueStore.pool.keys()]).toEqual(['i-2']);
    expect(store.issueStore.findByTeamId('t-1')).toEqual([]);
    expect([...store.cycleStore.pool.keys()]).toEqual(['c-2']);
    expect([...store.workflowStateStore.pool.keys()]).toEqual(['w-2']);
    expect([...store.documentStore.pool.keys()]).toEqual(['d-org']);
    expect(store.issueRelationStore.pool.size).toBe(0);
    expect(store.customFieldStore.definitions.size).toBe(0);
    expect([...store.customFieldStore.values.keys()]).toEqual(['v-2']);
  });
});
