import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RootStore } from '@/stores/root-store';
import { useFakeAbortTimeouts } from '@/test/abort-timeout';
import { CACHED_COLLECTIONS, COLLECTIONS_STAMP_KEY } from './db-collections';
import { onDiscussionChange } from './discussion-events';
import { COMMIT_WATERMARK_LAG_MS, DELTA_TIMEOUT_MS } from './sync-config';
import type { SerializedSyncAction, WsClient, WsMessage } from './ws-client';

// `db` is Dexie-backed (IndexedDB) — unavailable in the node test environment,
// so we mock only the surface `sync-manager.ts` touches, mirroring the
// established pattern in `transaction-queue.test.ts`.
function createFakeTable() {
  return {
    bulkPut: vi.fn().mockResolvedValue(undefined),
    clear: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(undefined),
    put: vi.fn().mockResolvedValue(undefined),
    toArray: vi.fn().mockResolvedValue([]),
    where: vi.fn(() => ({
      anyOf: vi.fn(() => ({
        delete: vi.fn().mockResolvedValue(undefined),
      })),
      equals: vi.fn(() => ({
        delete: vi.fn().mockResolvedValue(undefined),
      })),
    })),
  };
}

const TABLE_NAMES = [
  'organizations',
  'teams',
  'users',
  'workflowStates',
  'issueLabels',
  'issues',
  'cycles',
  'documents',
  'projects',
  'projectMilestones',
  'projectUpdates',
  'customViews',
  'notifications',
  'issueRelations',
  'issueReminders',
  'issueTemplates',
  'customFieldDefinitions',
  'customFieldValues',
  'initiatives',
  'initiativeProjects',
  'favorites',
  'organizationMembers',
  'syncMetadata',
  'pendingTransactions',
] as const;

// Populated fresh in beforeEach via resetFakeDb().
const fakeTables: Record<
  (typeof TABLE_NAMES)[number],
  ReturnType<typeof createFakeTable>
> = {} as never;
for (const name of TABLE_NAMES) {
  fakeTables[name] = createFakeTable();
}

const fakeDb = {
  ...fakeTables,
  tables: Object.values(fakeTables),
  transaction: vi.fn(async (_mode: string, _tables: unknown, cb: () => unknown) => cb()),
};

vi.mock('./db', () => ({ db: fakeDb }));

vi.mock('./logger', () => ({
  createClientLogger: () => ({
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  }),
}));

// Imported after the mocks above so `sync-manager.ts` picks up the fakes.
const { SyncManager: RealSyncManager } = await import('./sync-manager');
const { TransactionQueue, WRITE_UNCONFIRMED_EVENT } = await import('./transaction-queue');

/** Every manager a test creates, stopped afterwards so no timer outlives it. */
const created: InstanceType<typeof RealSyncManager>[] = [];
class SyncManager extends RealSyncManager {
  constructor(...args: ConstructorParameters<typeof RealSyncManager>) {
    super(...args);
    created.push(this);
  }
}

function resetFakeDb() {
  for (const table of Object.values(fakeTables)) {
    table.bulkPut.mockClear();
    table.clear.mockClear();
    table.delete.mockClear();
    table.get.mockClear();
    table.put.mockClear();
    table.toArray.mockClear();
  }
  fakeDb.transaction.mockClear();
}

/**
 * Make the fake Dexie look like a populated cache: a cursor, at least one
 * entity row (`loadFromIndexedDB` short-circuits on an empty org+team pair),
 * and whatever collection stamp the test wants to exercise.
 */
function seedWarmCache({ stamp }: { stamp: readonly string[] | undefined }) {
  fakeTables.organizations.toArray.mockResolvedValue([{ id: 'org-1', name: 'Acme' }]);
  fakeTables.syncMetadata.get.mockImplementation(async (key: string) => {
    if (key === 'lastSyncId') {
      return { key, value: '42-1' };
    }
    if (key === COLLECTIONS_STAMP_KEY) {
      return stamp === undefined ? undefined : { key, value: [...stamp] };
    }
    return undefined;
  });
}

/** Minimal fake RootStore — every store method is a spy; `syncStore` keeps
 * real mutable state so cursor-advancement assertions are meaningful. */
function createFakeStores() {
  const syncStore = {
    lastSyncId: '0',
    setError: vi.fn(),
    setLastSyncId(id: string) {
      this.lastSyncId = id;
    },
    setOrganizationName: vi.fn(),
    setStatus: vi.fn(),
    setWsConnected: vi.fn(),
  };

  const storeNames = [
    'teamStore',
    'userStore',
    'workflowStateStore',
    'labelStore',
    'issueStore',
    'cycleStore',
    'documentStore',
    'favoriteStore',
    'initiativeStore',
    'projectStore',
    'customViewStore',
    'customFieldStore',
    'notificationStore',
    'issueRelationStore',
    'issueReminderStore',
    'issueTemplateStore',
    'organizationMemberStore',
  ] as const;

  const stores: Record<string, unknown> = { syncStore };
  for (const name of storeNames) {
    stores[name] = {
      applyDefinitionSyncAction: vi.fn(),
      applyInitiativeProjectSyncAction: vi.fn(),
      applyMilestoneSyncAction: vi.fn(),
      applySyncAction: vi.fn(),
      applyUpdateSyncAction: vi.fn(),
      applyValueSyncAction: vi.fn(),
      clearForIssue: vi.fn(),
      // Real stores expose an entity pool; SyncManager reads `issueStore.pool`
      // to carry a previously-cached label set onto a bare issue payload.
      pool: new Map<string, unknown>(),
      removeForIssue: vi.fn(),
      removeValuesForIssue: vi.fn(),
      replaceAll: vi.fn(),
      upsertDefinitions: vi.fn(),
      upsertMany: vi.fn(),
      upsertMilestones: vi.fn(),
      upsertProjectLinks: vi.fn(),
      upsertUpdates: vi.fn(),
      upsertValues: vi.fn(),
    };
  }
  // `fullBootstrap` clears every entity pool before repopulating, so the fake
  // RootStore needs the method too — without it the bootstrap throws before it
  // reaches the store writes these tests assert on.
  stores.clearEntityPools = vi.fn();
  stores.removeTeamData = vi.fn(() => new Set<string>());
  return stores as unknown as RootStore & { syncStore: typeof syncStore };
}

function createFakeWsClient() {
  const messageHandlers: Array<(msg: WsMessage) => void> = [];
  const statusHandlers: Array<(connected: boolean) => void> = [];
  return {
    connect: vi.fn(),
    disconnect: vi.fn(),
    emitMessage(msg: WsMessage) {
      for (const h of [...messageHandlers]) {
        h(msg);
      }
    },
    emitStatus(connected: boolean) {
      for (const h of [...statusHandlers]) {
        h(connected);
      }
    },
    onMessage: vi.fn((h: (msg: WsMessage) => void) => {
      messageHandlers.push(h);
      return () => {
        const i = messageHandlers.indexOf(h);
        if (i >= 0) {
          messageHandlers.splice(i, 1);
        }
      };
    }),
    onStatusChange: vi.fn((h: (connected: boolean) => void) => {
      statusHandlers.push(h);
      return () => {
        const i = statusHandlers.indexOf(h);
        if (i >= 0) {
          statusHandlers.splice(i, 1);
        }
      };
    }),
    reconnectNow: vi.fn(),
  };
}

function makeAction(overrides: Partial<SerializedSyncAction> = {}): SerializedSyncAction {
  return {
    action: 'U',
    createdAt: '2026-01-01T00:00:00.000Z',
    data: { id: 'x' },
    id: '1',
    modelId: 'x',
    modelName: 'Issue',
    organizationId: 'org-1',
    xactId: '1000',
    ...overrides,
  };
}

/** Mirrors `sync-manager.ts`'s own `actionCursor` encoding so tests can
 * predict expected cursor values without reaching into the private fn. The
 * cursor is the `(xactId, id)` tuple joined by a dash. */
function expectedCursor(xactId: string, id: string): string {
  return `${xactId}-${id}`;
}

function cursorParam(url: string): string {
  const parsed = new URL(url, 'http://localhost');
  return decodeURIComponent(parsed.searchParams.get('lastSyncId') ?? '');
}

function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 400) {
  return { json: async () => body, ok, status };
}

// biome-ignore lint/suspicious/noExplicitAny: private-member test access
type Instance = any;

describe('SyncManager', () => {
  beforeEach(() => {
    resetFakeDb();
    // sync-manager's stop() touches window.add/removeEventListener; node env
    // has no window global, so stub a minimal one for the duration of a test.
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    for (const manager of created.splice(0)) {
      manager.stop();
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // ─── Cursor comparison (exercised through the public applyActions path,
  // since compareCursor/splitCursor/actionCursor are not exported) ─────────
  describe('cursor comparison semantics', () => {
    it('advances the shared cursor to the max (xactId, id) tuple regardless of array order', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      const earlier = makeAction({
        id: '1',
        modelId: 'i-early',
        xactId: '1000',
      });
      const later = makeAction({
        id: '2',
        modelId: 'i-late',
        xactId: '2000',
      });

      // Later action listed FIRST in the array — max-tracking must not just
      // take the last-processed action's cursor.
      await (manager as Instance).applyActions([later, earlier]);

      expect(stores.syncStore.lastSyncId).toBe(expectedCursor(later.xactId, later.id));
    });

    it('breaks ties on id (numerically, not lexicographically) when xactId is identical', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      // Same writing transaction, id '9' vs id '10' — a naive string compare
      // would put '10' before '9'; the real comparator must use BigInt.
      const idNine = makeAction({ id: '9', xactId: '1000' });
      const idTen = makeAction({ id: '10', xactId: '1000' });

      await (manager as Instance).applyActions([idNine, idTen]);

      expect(stores.syncStore.lastSyncId).toBe(expectedCursor(idTen.xactId, idTen.id));
    });

    it('treats a legacy no-dash cursor as (0, id) and only overtakes it once a real cursor exceeds it', async () => {
      const stores = createFakeStores();
      stores.syncStore.lastSyncId = '9'; // legacy pre-migration format
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      // xactId '0' matches the legacy cursor's implicit xactId, so this is
      // purely an id tie-break against the legacy value — id '3' should NOT
      // overtake legacy '9'. (Real xid8 values are never 0; this only
      // exercises the legacy-compat path.)
      await (manager as Instance).applyActions([makeAction({ id: '3', xactId: '0' })]);
      expect(stores.syncStore.lastSyncId).toBe('9');

      // id '10' > legacy '9' numerically — must overtake, and does so by
      // rewriting into the new dash-encoded format.
      await (manager as Instance).applyActions([makeAction({ id: '10', xactId: '0' })]);
      expect(stores.syncStore.lastSyncId).toBe('0-10');
    });

    it('heals a stale `<committedAtMicros>-<id>` cursor instead of letting its huge value pin max()', async () => {
      const stores = createFakeStores();
      // A cursor persisted before the xact_id migration: the first component is
      // an epoch-microseconds value (~1.7e15) far above any real xid8. Left as
      // a raw BigInt it would dominate every real (small-xactId) action forever,
      // so the persisted cursor would never advance and delta would keep
      // re-reading from a wedged position.
      stores.syncStore.lastSyncId = '1750000000000000-12345';
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      await (manager as Instance).applyActions([makeAction({ id: '5', xactId: '1001' })]);

      // The stale cursor collapses to (0,0), so the real action overtakes it and
      // the persisted cursor heals to a real `<xactId>-<id>` value.
      expect(stores.syncStore.lastSyncId).toBe('1001-5');
    });
  });

  // ─── deltaSync local-cursor pagination ──────────────────────────────────
  // §78 shipped `'D' OrganizationMember` SyncActions with no client handler,
  // so removing someone left every other admin's open tab showing them until
  // reload. These assert the action now reaches a store.
  it('announces comment and reaction changes, which it does not cache', async () => {
    const manager = new SyncManager(
      createFakeStores() as unknown as RootStore,
      createFakeWsClient() as unknown as WsClient,
    );
    const seen: unknown[] = [];
    const off = onDiscussionChange(change => seen.push(change));
    await (manager as Instance).applyActions([
      makeAction({
        action: 'I',
        data: { issueId: 'i1' },
        id: '3',
        modelId: 'c1',
        modelName: 'Comment',
      }),
      makeAction({ action: 'D', data: null, id: '4', modelId: 'r1', modelName: 'IssueReaction' }),
    ]);
    off();
    expect(seen).toEqual([
      { issueId: 'i1', model: 'Comment', modelId: 'c1' },
      { issueId: undefined, model: 'IssueReaction', modelId: 'r1' },
    ]);
  });

  describe('organization roster actions', () => {
    it('routes a member removal to the roster store', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      await (manager as Instance).applyActions([
        makeAction({ action: 'D', data: null, modelId: 'mem-1', modelName: 'OrganizationMember' }),
      ]);

      expect(stores.organizationMemberStore.applySyncAction).toHaveBeenCalledWith(
        'D',
        'mem-1',
        null,
      );
    });

    it('replaces the roster on bootstrap rather than merging into it', async () => {
      // Membership is hard-deleted, so a bootstrap is authoritative about
      // absence: merging would leave someone who has been removed in the
      // roster of any client that re-bootstrapped (the delta-failure
      // fallback), showing controls the server answers with NOT_FOUND.
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      const row = { id: 'mem-1', organizationId: 'org-1', role: 'owner', userId: 'user-1' };
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          text: async () =>
            [
              `OrganizationMember=${JSON.stringify(row)}`,
              `_metadata_=${JSON.stringify({ lastSyncId: '42-1' })}`,
            ].join('\n'),
        }),
      );

      await (manager as Instance).fullBootstrap();

      expect(stores.organizationMemberStore.replaceAll).toHaveBeenCalledWith([row]);
      expect(stores.organizationMemberStore.upsertMany).not.toHaveBeenCalled();
    });

    it('accepts a warm cache whose stamp covers every required collection', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      seedWarmCache({ stamp: [...CACHED_COLLECTIONS] });

      expect(await (manager as Instance).loadFromIndexedDB()).toBe(true);
    });

    it('refuses a warm cache written before the stamp existed', async () => {
      // The cursor is there and every table has rows, so the old check would
      // have said "usable" and taken the delta path. Without a stamp we cannot
      // know which collections that cache was built from, so it costs one
      // bootstrap rather than risking a permanently empty collection.
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      seedWarmCache({ stamp: undefined });

      expect(await (manager as Instance).loadFromIndexedDB()).toBe(false);
    });

    it('refuses a warm cache whose stamp is missing a collection this build needs', async () => {
      // This is the shape a Dexie upgrade produces when it *adds* a synced
      // collection: everything else carries over, the new table is created
      // empty, and the delta path would never backfill it.
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      seedWarmCache({ stamp: CACHED_COLLECTIONS.filter(name => name !== 'issues') });

      expect(await (manager as Instance).loadFromIndexedDB()).toBe(false);
    });

    it('stamps the collection set during fullBootstrap', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          text: async () => `_metadata_=${JSON.stringify({ lastSyncId: '42-1' })}`,
        }),
      );

      await (manager as Instance).fullBootstrap();

      expect(fakeTables.syncMetadata.put).toHaveBeenCalledWith({
        key: COLLECTIONS_STAMP_KEY,
        value: [...CACHED_COLLECTIONS],
      });
    });

    it('bootstrap replaces the reminder pool with the IssueReminder lines and caches them', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const reminder = { id: 'r1', issueId: 'i1', userId: 'me' };
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          text: async () =>
            `IssueReminder=${JSON.stringify(reminder)}\n_metadata_=${JSON.stringify({ lastSyncId: '42-1' })}`,
        }),
      );

      await (manager as Instance).fullBootstrap();

      expect(stores.issueReminderStore.replaceAll).toHaveBeenCalledWith([reminder]);
      expect(fakeTables.issueReminders.clear).toHaveBeenCalled();
      expect(fakeTables.issueReminders.bulkPut).toHaveBeenCalledWith([reminder]);
    });

    it('loads cached reminders from IndexedDB into the store on a warm start', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      seedWarmCache({ stamp: CACHED_COLLECTIONS });
      const reminder = { id: 'r1', issueId: 'i1', userId: 'me' };
      fakeTables.issueReminders.toArray.mockResolvedValue([reminder]);

      expect(await (manager as Instance).loadFromIndexedDB()).toBe(true);
      expect(stores.issueReminderStore.upsertMany).toHaveBeenCalledWith([reminder]);
    });

    it('serializes fullBootstrap against a live apply that arrives mid-write', async () => {
      // The bootstrap write is an authoritative load: it clears Dexie and
      // clears the roster pool outright. It is reached from deltaSync's
      // failure fallback while the WebSocket is live, so without the lock a
      // live action could land between the clear and the repopulate.
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      let releaseBootstrap: () => void = () => {};
      const bootstrapFlush = new Promise<void>(resolve => {
        releaseBootstrap = resolve;
      });
      let flushCall = 0;
      fakeDb.transaction.mockImplementation(async (_m: string, _t: unknown, cb: () => unknown) => {
        flushCall += 1;
        if (flushCall === 1) {
          await bootstrapFlush;
        }
        return cb();
      });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          text: async () => `_metadata_=${JSON.stringify({ lastSyncId: '42-1' })}`,
        }),
      );

      const bootstrap = (manager as Instance).fullBootstrap();
      // Let the bootstrap get past its fetch and into the exclusive section,
      // where it parks on the gated flush.
      await new Promise(resolve => setTimeout(resolve, 0));

      const live = (manager as Instance).applyActions([
        makeAction({ action: 'U', data: null, modelId: 'mem-1', modelName: 'OrganizationMember' }),
      ]);
      await new Promise(resolve => setTimeout(resolve, 0));

      // Queued behind the bootstrap rather than racing its clear/repopulate.
      expect(stores.organizationMemberStore.applySyncAction).not.toHaveBeenCalled();

      releaseBootstrap();
      await Promise.all([bootstrap, live]);

      expect(
        vi.mocked(stores.organizationMemberStore.replaceAll).mock.invocationCallOrder[0],
      ).toBeLessThan(
        vi.mocked(stores.organizationMemberStore.applySyncAction).mock.invocationCallOrder[0],
      );
    });

    it('routes a role change to the roster store', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const row = { id: 'mem-1', organizationId: 'org-1', role: 'admin', userId: 'u1' };

      await (manager as Instance).applyActions([
        makeAction({ action: 'U', data: row, modelId: 'mem-1', modelName: 'OrganizationMember' }),
      ]);

      expect(stores.organizationMemberStore.applySyncAction).toHaveBeenCalledWith(
        'U',
        'mem-1',
        row,
      );
    });
  });

  describe('visibility-aware delta paging', () => {
    it('advances the cursor from nextCursor when a page filters down to nothing', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const visible = makeAction({ id: '9', xactId: '1600' });
      const fetchMock = vi
        .fn()
        // Everything in this page belonged to a private team the caller is
        // not on; the server sends the page end so the client can move past it.
        .mockResolvedValueOnce(jsonResponse({ actions: [], hasMore: true, nextCursor: '1500-7' }))
        .mockResolvedValueOnce(
          jsonResponse({ actions: [visible], hasMore: false, nextCursor: '1600-9' }),
        );
      vi.stubGlobal('fetch', fetchMock);

      await (manager as Instance).deltaSync();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(cursorParam(fetchMock.mock.calls[1][0])).toBe('1500-7');
      expect(stores.syncStore.lastSyncId).toBe('1600-9');
      expect(stores.issueStore.applySyncAction).toHaveBeenCalledTimes(1);
    });

    it('still stops on an empty page from a server that sends no nextCursor', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ actions: [], hasMore: true }));
      vi.stubGlobal('fetch', fetchMock);

      await (manager as Instance).deltaSync();

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('schedules the follow-up delta after a stale-cursor re-bootstrap', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      (manager as Instance).fullBootstrap = vi.fn().mockResolvedValue(undefined);
      (manager as Instance).scheduleFollowUpDelta = vi.fn();
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(jsonResponse({ actions: [], hasMore: false, staleCursor: true })),
      );

      await (manager as Instance).deltaSync();

      expect((manager as Instance).fullBootstrap).toHaveBeenCalledTimes(1);
      expect((manager as Instance).scheduleFollowUpDelta).toHaveBeenCalledTimes(1);
    });
  });

  describe('per-user and cascade semantics in applyActions', () => {
    it("drops another user's favorite and keeps the current user's", async () => {
      const stores = createFakeStores();
      (stores.userStore as unknown as { currentUserId: string }).currentUserId = 'me';
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      await (manager as Instance).applyActions([
        makeAction({
          data: { entityId: 'p1', id: 'f-other', userId: 'colleague' },
          id: '1',
          modelId: 'f-other',
          modelName: 'Favorite',
        }),
        makeAction({
          data: { entityId: 'p2', id: 'f-mine', userId: 'me' },
          id: '2',
          modelId: 'f-mine',
          modelName: 'Favorite',
        }),
      ]);

      expect(stores.favoriteStore.applySyncAction).toHaveBeenCalledTimes(1);
      expect(stores.favoriteStore.applySyncAction).toHaveBeenCalledWith(
        'U',
        'f-mine',
        expect.objectContaining({ id: 'f-mine' }),
      );
      // Skipping the row must not stall the cursor.
      expect(stores.syncStore.lastSyncId).toBe(expectedCursor('1000', '2'));
    });

    it("applies the current user's IssueReminder I/U/D to the store and Dexie, and drops another user's", async () => {
      const stores = createFakeStores();
      (stores.userStore as unknown as { currentUserId: string }).currentUserId = 'me';
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const mine = { id: 'r-mine', issueId: 'i1', userId: 'me' };

      await (manager as Instance).applyActions([
        makeAction({
          data: { id: 'r-other', issueId: 'i1', userId: 'colleague' },
          id: '1',
          modelId: 'r-other',
          modelName: 'IssueReminder',
        }),
        makeAction({
          action: 'I',
          data: mine,
          id: '2',
          modelId: 'r-mine',
          modelName: 'IssueReminder',
        }),
      ]);
      await (manager as Instance).applyActions([
        makeAction({
          action: 'D',
          data: mine,
          id: '3',
          modelId: 'r-mine',
          modelName: 'IssueReminder',
        }),
      ]);

      const apply = stores.issueReminderStore.applySyncAction as ReturnType<typeof vi.fn>;
      expect(apply.mock.calls.map(c => [c[0], c[1]])).toEqual([
        ['I', 'r-mine'],
        ['D', 'r-mine'],
      ]);
      expect(fakeTables.issueReminders.bulkPut).toHaveBeenCalledWith([mine]);
      expect(fakeTables.issueReminders.delete).toHaveBeenCalledWith('r-mine');
    });

    it('cascades a hard-deleted issue to its custom-field values and relation edges', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      await (manager as Instance).applyActions([
        makeAction({ action: 'D', data: null, modelId: 'i-gone', modelName: 'Issue' }),
      ]);

      expect(stores.customFieldStore.removeValuesForIssue).toHaveBeenCalledWith('i-gone');
      expect(stores.issueRelationStore.removeForIssue).toHaveBeenCalledWith('i-gone');
      expect(fakeDb.customFieldValues.where).toHaveBeenCalledWith('issueId');
      expect(fakeDb.issueRelations.where).toHaveBeenCalledWith('issueId');
      expect(fakeDb.issueRelations.where).toHaveBeenCalledWith('relatedIssueId');
    });

    it('takes the reminder of a hard-deleted issue along, one from the same batch included', async () => {
      const stores = createFakeStores();
      stores.userStore.currentUserId = 'me';
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      await (manager as Instance).applyActions([
        makeAction({
          data: { id: 'r-1', issueId: 'i-gone', userId: 'me' },
          id: '1',
          modelId: 'r-1',
          modelName: 'IssueReminder',
        }),
        makeAction({ action: 'D', data: null, id: '2', modelId: 'i-gone', modelName: 'Issue' }),
      ]);

      expect(stores.issueReminderStore.clearForIssue).toHaveBeenCalledWith('i-gone');
      expect(fakeTables.issueReminders.bulkPut).not.toHaveBeenCalled();
    });

    it("re-bootstraps when the current user's own team membership changes", async () => {
      const stores = createFakeStores();
      (stores.userStore as unknown as { currentUserId: string }).currentUserId = 'me';
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const bootstrap = vi.fn().mockResolvedValue(undefined);
      (manager as Instance).fullBootstrap = bootstrap;
      (manager as Instance).scheduleFollowUpDelta = vi.fn();

      await (manager as Instance).applyActions([
        makeAction({
          data: { id: 'tm-1', teamId: 't-private', userId: 'someone-else' },
          modelName: 'TeamMembership',
        }),
      ]);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(bootstrap).not.toHaveBeenCalled();

      await (manager as Instance).applyActions([
        makeAction({
          data: { id: 'tm-2', teamId: 't-private', userId: 'me' },
          id: '2',
          modelName: 'TeamMembership',
        }),
      ]);
      await new Promise(resolve => setTimeout(resolve, 0));
      await Promise.resolve();
      expect(bootstrap).toHaveBeenCalledTimes(1);
      expect((manager as Instance).scheduleFollowUpDelta).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a project it holds is hidden from the user', true, 'D', { hidden: true }, 1],
      ['a project it never held is hidden', false, 'D', { hidden: true }, 0],
      ['a project it holds is deleted', true, 'D', null, 0],
      ['a project becomes visible', false, 'U', { id: 'p', name: 'x' }, 1],
      ['a project is created', false, 'I', { id: 'p', name: 'x' }, 0],
      ['a project it holds changes', true, 'U', { id: 'p', name: 'x' }, 0],
      ['an unknown archived project changes', false, 'U', { archivedAt: 'now', id: 'p' }, 0],
    ] as const)('when %s, reloads %#', async (_case, held, act, data, reloads) => {
      const stores = createFakeStores();
      if (held) {
        (stores.projectStore.pool as Map<string, unknown>).set('p', { id: 'p' });
      }
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const bootstrap = vi.fn().mockResolvedValue(undefined);
      (manager as Instance).fullBootstrap = bootstrap;
      (manager as Instance).scheduleFollowUpDelta = vi.fn();
      await (manager as Instance).applyActions([
        makeAction({ action: act, data, modelId: 'p', modelName: 'Project' }),
      ]);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(bootstrap).toHaveBeenCalledTimes(reloads);
    });
  });

  describe('deltaSync pagination', () => {
    it('pages through hasMore results until the server reports hasMore=false', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      const page1 = makeAction({ id: '1', xactId: '1001' });
      const page2 = makeAction({ id: '2', xactId: '1002' });
      const page3 = makeAction({ id: '3', xactId: '1003' });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ actions: [page1], hasMore: true }))
        .mockResolvedValueOnce(jsonResponse({ actions: [page2], hasMore: true }))
        .mockResolvedValueOnce(jsonResponse({ actions: [page3], hasMore: false }));
      vi.stubGlobal('fetch', fetchMock);

      await (manager as Instance).deltaSync();

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(cursorParam(fetchMock.mock.calls[0][0])).toBe('0');
      expect(cursorParam(fetchMock.mock.calls[1][0])).toBe(expectedCursor(page1.xactId, page1.id));
      expect(cursorParam(fetchMock.mock.calls[2][0])).toBe(expectedCursor(page2.xactId, page2.id));
      expect(stores.syncStore.lastSyncId).toBe(expectedCursor(page3.xactId, page3.id));
      expect(stores.syncStore.setStatus).toHaveBeenCalledWith('connected');
    });

    it('is not derailed by a concurrent live WS batch mid-pagination (#92)', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      const page1 = makeAction({
        id: '1',
        modelId: 'i-1',
        xactId: '1001',
      });
      const page2 = makeAction({
        id: '2',
        modelId: 'i-2',
        xactId: '1002',
      });
      // A "live" WS action arriving mid-backlog, far ahead of the backlog
      // itself — simulates the real-time stream racing ahead of a slow
      // delta-sync catching up an offline client.
      const liveAction = makeAction({
        id: '999999',
        modelId: 'live-team',
        modelName: 'Team',
        xactId: '9999999',
      });

      let secondCallCursor: string | null = null;
      const fetchMock = vi.fn(async (url: string) => {
        if (fetchMock.mock.calls.length === 1) {
          return jsonResponse({ actions: [page1], hasMore: true });
        }
        if (fetchMock.mock.calls.length === 2) {
          // Fires exactly at the moment the second page is about to be
          // requested — i.e. after page 1 was fully paginated locally, but
          // before this loop iteration's fetch happens. A real WS message
          // handler calls applyActions() the exact same way.
          secondCallCursor = cursorParam(url);
          await (manager as Instance).applyLive([liveAction]);
          return jsonResponse({ actions: [page2], hasMore: false });
        }
        throw new Error(`unexpected extra fetch call: ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      await (manager as Instance).deltaSync();

      // The SECOND page request must have used the cursor derived from page 1.
      expect(secondCallCursor).toBe(expectedCursor(page1.xactId, page1.id));
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // And the live action, far ahead of the backlog, must not have moved the
      // cursor past actions between it and page 2 that nobody delivered.
      expect(stores.syncStore.lastSyncId).toBe(expectedCursor(page2.xactId, page2.id));
    });

    it('serializes concurrent applyActions calls (delta + live WS) through the mutex (#1.6)', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      // Gate the FIRST apply's Dexie flush on a manual deferred so we can prove
      // the SECOND apply doesn't start its store writes until the first fully
      // completes — the whole point of the single-slot lock.
      let releaseFirst: () => void = () => {};
      const firstFlush = new Promise<void>(resolve => {
        releaseFirst = resolve;
      });
      let flushCall = 0;
      fakeDb.transaction.mockImplementation(async (_m: string, _t: unknown, cb: () => unknown) => {
        flushCall += 1;
        if (flushCall === 1) {
          await firstFlush;
        }
        return cb();
      });

      const a1 = makeAction({ id: '1', modelId: 'i-1', xactId: '100' });
      const a2 = makeAction({ id: '2', modelId: 'i-2', xactId: '200' });

      const p1 = (manager as Instance).applyActions([a1]);
      const p2 = (manager as Instance).applyActions([a2]);

      // Let p1 run up to its gated Dexie flush. p2 is queued behind the lock,
      // so only the first batch's store apply has happened so far.
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(stores.issueStore.applySyncAction).toHaveBeenCalledTimes(1);

      releaseFirst();
      await Promise.all([p1, p2]);

      // Both applied, strictly ordered; the final cursor is the batch max, never
      // regressed by the second flush completing after the first.
      expect(stores.issueStore.applySyncAction).toHaveBeenCalledTimes(2);
      expect(stores.syncStore.lastSyncId).toBe(expectedCursor(a2.xactId, a2.id));
    });

    it('bails out of the loop immediately once stopped, without requesting further pages', async () => {
      const stores = createFakeStores();
      const wsClient = createFakeWsClient();
      const manager = new SyncManager(stores, wsClient as unknown as WsClient);

      const page1 = makeAction({ id: '1', xactId: '1001' });
      const fetchMock = vi.fn(async () => {
        // Simulate stop() racing in while page 1's request is in flight
        // (e.g. the component unmounted mid-fetch).
        manager.stop();
        return jsonResponse({ actions: [page1], hasMore: true });
      });
      vi.stubGlobal('fetch', fetchMock);

      await (manager as Instance).deltaSync();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(stores.syncStore.setStatus).not.toHaveBeenCalledWith('connected');
    });

    it('does not call fetch at all when deltaSync is invoked after stop()', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      manager.stop();

      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await (manager as Instance).deltaSync();

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('falls back to fullBootstrap when a delta page request fails, and resets isDeltaSyncing so a later call is not permanently blocked', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const fullBootstrapSpy = vi.fn().mockResolvedValue(undefined);
      (manager as Instance).fullBootstrap = fullBootstrapSpy;

      const failingFetch = vi.fn().mockResolvedValueOnce(jsonResponse({}, false));
      vi.stubGlobal('fetch', failingFetch);

      await (manager as Instance).deltaSync();
      expect(fullBootstrapSpy).toHaveBeenCalledTimes(1);

      // isDeltaSyncing must have been reset to false before falling back —
      // otherwise every subsequent deltaSync() call would silently no-op.
      const okFetch = vi.fn().mockResolvedValueOnce(jsonResponse({ actions: [], hasMore: false }));
      vi.stubGlobal('fetch', okFetch);
      await (manager as Instance).deltaSync();
      expect(okFetch).toHaveBeenCalledTimes(1);
    });
  });

  // ─── applyActions ordering / upsert semantics ───────────────────────────
  describe('applyActions upsert/delete semantics', () => {
    it('routes a U action to the matching store.applySyncAction and stages a Dexie bulkPut', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      const data = { id: 'i-1', title: 'Fix bug' };
      await (manager as Instance).applyActions([
        makeAction({ action: 'U', data, id: '1', modelId: 'i-1', modelName: 'Issue' }),
      ]);

      // The row is normalized ONCE and the same object goes to both sinks, so
      // the store and Dexie cannot disagree about an issue's labels.
      const normalized = { ...data, labelIds: [] };
      expect(stores.issueStore.applySyncAction).toHaveBeenCalledWith('U', 'i-1', normalized);
      expect(fakeTables.issues.bulkPut).toHaveBeenCalledWith([normalized]);
      expect(fakeTables.issues.delete).not.toHaveBeenCalled();
    });

    it('routes a D action to store.applySyncAction and stages a Dexie delete instead of a bulkPut', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      await (manager as Instance).applyActions([
        makeAction({ action: 'D', data: null, id: '1', modelId: 'i-1', modelName: 'Issue' }),
      ]);

      expect(stores.issueStore.applySyncAction).toHaveBeenCalledWith('D', 'i-1', null);
      expect(fakeTables.issues.delete).toHaveBeenCalledWith('i-1');
      expect(fakeTables.issues.bulkPut).not.toHaveBeenCalled();
    });

    it('dispatches each modelName to its own store, leaving others untouched', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      await (manager as Instance).applyActions([
        makeAction({ id: '1', modelId: 't-1', modelName: 'Team' }),
      ]);

      expect(stores.teamStore.applySyncAction).toHaveBeenCalledTimes(1);
      expect(stores.issueStore.applySyncAction).not.toHaveBeenCalled();
      expect(stores.userStore.applySyncAction).not.toHaveBeenCalled();
    });

    it('replaces an issue custom-field-value set atomically (delete-by-issueId then bulkPut the fresh rows)', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      const values = [{ definitionId: 'd-1', issueId: 'i-1', value: '42' }];
      await (manager as Instance).applyActions([
        makeAction({
          // The exact payload `issueCustomFieldValuesSet` emits: the value set
          // and nothing else — no `id`, no issue columns.
          data: { customFieldValues: values },
          id: '1',
          modelId: 'i-1',
          modelName: 'Issue',
        }),
      ]);

      expect(stores.customFieldStore.applyValueSyncAction).toHaveBeenCalledTimes(1);
      expect(fakeTables.customFieldValues.where).toHaveBeenCalledWith('issueId');
      expect(fakeTables.customFieldValues.bulkPut).toHaveBeenCalledWith(values);
    });

    it('does not let a custom-field-value payload reach the issue store or db.issues', async () => {
      // Regression: this payload carries no issue columns. Routing it into
      // `issueStore.applySyncAction` (a whole-object replace) erased the issue
      // on every connected client, and pushing it into `db.issues` — whose
      // inbound keyPath is `id` — failed the put and aborted the whole
      // transaction, including the lastSyncId write.
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      await (manager as Instance).applyActions([
        makeAction({
          data: { customFieldValues: [{ definitionId: 'd-1', issueId: 'i-1', value: '42' }] },
          id: '1',
          modelId: 'i-1',
          modelName: 'Issue',
        }),
      ]);

      expect(stores.issueStore.applySyncAction).not.toHaveBeenCalled();
      expect(fakeTables.issues.bulkPut).not.toHaveBeenCalled();
    });

    it('still applies a full issue row that happens to carry custom-field values', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      const row = {
        customFieldValues: [{ definitionId: 'd-1', issueId: 'i-1', value: '42' }],
        id: 'i-1',
        identifier: 'ENG-1',
        title: 'Real issue row',
      };
      await (manager as Instance).applyActions([
        makeAction({ data: row, id: '1', modelId: 'i-1', modelName: 'Issue' }),
      ]);

      expect(stores.issueStore.applySyncAction).toHaveBeenCalledTimes(1);
      expect(stores.customFieldStore.applyValueSyncAction).toHaveBeenCalledTimes(1);
    });

    it('does nothing for an empty actions array (no store calls, no transaction)', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      await (manager as Instance).applyActions([]);

      expect(fakeDb.transaction).not.toHaveBeenCalled();
      expect(stores.issueStore.applySyncAction).not.toHaveBeenCalled();
    });

    it('advances the shared cursor to the batch max even when a later-committed action is applied first within the same call', async () => {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);

      const first = makeAction({
        id: '50',
        modelId: 'a',
        xactId: '5000',
      });
      const second = makeAction({
        id: '10',
        modelId: 'b',
        xactId: '1000',
      });

      await (manager as Instance).applyActions([first, second]);

      // Both get applied (order doesn't gate application)...
      expect(stores.issueStore.applySyncAction).toHaveBeenCalledTimes(2);
      // ...but the cursor reflects the max, not "whichever came last in the array".
      expect(stores.syncStore.lastSyncId).toBe(expectedCursor(first.xactId, first.id));
    });
  });

  // ─── stop() cancels timers ──────────────────────────────────────────────
  describe('stop()', () => {
    it('cancels a pending scheduleFollowUpDelta timer so no fetch happens after teardown', async () => {
      vi.useFakeTimers();
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ actions: [], hasMore: false }));
      vi.stubGlobal('fetch', fetchMock);

      (manager as Instance).scheduleFollowUpDelta();
      manager.stop();
      await vi.advanceTimersByTimeAsync(COMMIT_WATERMARK_LAG_MS + 1000);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('cancels a pending handleTransactionDrained timer so no fetch happens after teardown', async () => {
      vi.useFakeTimers();
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ actions: [], hasMore: false }));
      vi.stubGlobal('fetch', fetchMock);

      (manager as Instance).handleTransactionDrained();
      manager.stop();
      await vi.advanceTimersByTimeAsync(COMMIT_WATERMARK_LAG_MS + 1000);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('cancels a pending resync jitter timer so no fetch happens after teardown', async () => {
      vi.useFakeTimers();
      const stores = createFakeStores();
      const wsClient = createFakeWsClient();
      const manager = new SyncManager(stores, wsClient as unknown as WsClient);
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ actions: [], hasMore: false }));
      vi.stubGlobal('fetch', fetchMock);

      // Registers the onMessage handler without going through start() (which
      // needs `window` event wiring beyond what stop() itself touches).
      (manager as Instance).setupWebSocket();
      wsClient.emitMessage({ cmd: 'resync' });
      manager.stop();
      await vi.advanceTimersByTimeAsync(1000);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('control case: an unstopped scheduleFollowUpDelta timer DOES fire a deltaSync', async () => {
      vi.useFakeTimers();
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ actions: [], hasMore: false }));
      vi.stubGlobal('fetch', fetchMock);

      (manager as Instance).scheduleFollowUpDelta();
      await vi.advanceTimersByTimeAsync(COMMIT_WATERMARK_LAG_MS + 1000);

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('coalesces rapid handleTransactionDrained calls into a single delta-sync', async () => {
      vi.useFakeTimers();
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ actions: [], hasMore: false }));
      vi.stubGlobal('fetch', fetchMock);

      (manager as Instance).handleTransactionDrained();
      (manager as Instance).handleTransactionDrained();
      (manager as Instance).handleTransactionDrained();
      await vi.advanceTimersByTimeAsync(COMMIT_WATERMARK_LAG_MS + 1000);

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('unsubscribes WS handlers and disconnects the WsClient', () => {
      const stores = createFakeStores();
      const wsClient = createFakeWsClient();
      const manager = new SyncManager(stores, wsClient as unknown as WsClient);

      (manager as Instance).setupWebSocket();
      expect(wsClient.connect).toHaveBeenCalledTimes(1);

      manager.stop();
      expect(wsClient.disconnect).toHaveBeenCalledTimes(1);

      // A message emitted post-stop should reach no handlers (unsubscribed).
      const resyncHandlerCallsBefore = wsClient.onMessage.mock.calls.length;
      expect(resyncHandlerCallsBefore).toBeGreaterThan(0);
      wsClient.emitMessage({ cmd: 'resync' });
      // No assertion needed beyond "doesn't throw" — the handler list was
      // cleared by stop(), so emitMessage is a no-op after teardown.
    });
  });

  // ─── Model dispatch ────────────────────────────────────────────────────────

  describe('live batches and the delta cursor', () => {
    function setup() {
      const stores = createFakeStores();
      const manager = new SyncManager(stores, createFakeWsClient() as unknown as WsClient);
      return { manager: manager as Instance, stores };
    }
    const applied = (stores: RootStore) =>
      (stores.issueStore.applySyncAction as ReturnType<typeof vi.fn>).mock.calls.map(c => c[2]?.v);

    it('does not advance the cursor past actions the socket never delivered', async () => {
      const { manager, stores } = setup();
      await manager.applyLive([makeAction({ id: '9', xactId: '2000' })]);

      expect(stores.syncStore.lastSyncId).toBe('0');
      expect(fakeTables.syncMetadata.put).not.toHaveBeenCalled();
    });

    it('applies what the socket missed, skips what it delivered, and never goes back in time', async () => {
      const { manager, stores } = setup();
      const issue = (id: string, modelId: string, v: string) =>
        makeAction({ data: { id: modelId, v }, id, modelId, xactId: `10${id}` });
      await manager.applyLive([issue('3', 'a', 'a-new')]);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          jsonResponse({
            actions: [
              issue('1', 'a', 'a-old'),
              issue('2', 'b', 'b-missed'),
              issue('3', 'a', 'a-new'),
            ],
            hasMore: false,
          }),
        ),
      );

      await manager.deltaSync();

      expect(applied(stores)).toEqual(['a-new', 'b-missed']);
      expect(stores.syncStore.lastSyncId).toBe('103-3');
      expect(fakeTables.syncMetadata.put).toHaveBeenCalledWith({
        key: 'lastSyncId',
        value: '103-3',
      });
      expect(manager.unconfirmed.ids.size).toBe(0);
    });

    it('applies a write again when it was rolled back after the socket delivered it', async () => {
      vi.useFakeTimers();
      const { manager, stores } = setup();
      const issue = (id: string, v: string) =>
        makeAction({ data: { id: 'a', v }, id, modelId: 'a', xactId: `10${id}` });
      await manager.applyActions([issue('1', 'before')]);
      const since = stores.syncStore.lastSyncId;
      // Committed, answered too late, delivered live, and covered by a delta.
      await manager.applyLive([issue('2', 'written')]);
      stores.syncStore.lastSyncId = '102-2';
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValue(jsonResponse({ actions: [issue('2', 'written')], hasMore: false }));
      vi.stubGlobal('fetch', fetchMock);

      manager.handleWriteUnconfirmed(new CustomEvent('x', { detail: { since } }));
      await vi.advanceTimersByTimeAsync(COMMIT_WATERMARK_LAG_MS + 100);
      expect(applied(stores)).toEqual(['before', 'written']);
      // A failed attempt does not forget what is owed.
      await manager.deltaSync();
      expect(fetchMock.mock.calls.map(c => cursorParam(c[0]))).toEqual([since, since]);
      expect(applied(stores)).toEqual(['before', 'written', 'written']);

      await manager.deltaSync();
      expect(cursorParam(fetchMock.mock.lastCall?.[0])).toBe('102-2');
    });

    it('hears from the queue about unconfirmed writes, and lends it the cursor', async () => {
      const target = new EventTarget();
      vi.stubGlobal('window', target);
      const setCursorSource = vi.spyOn(TransactionQueue, 'setCursorSource');
      const { manager, stores } = setup();
      manager.loadFromIndexedDB = async () => true;
      manager.deltaSync = async () => {};
      await manager.start({ orgId: 'org-1', userId: 'me' });

      stores.syncStore.lastSyncId = '7-1';
      expect(setCursorSource.mock.lastCall?.[0]?.()).toBe('7-1');
      target.dispatchEvent(new CustomEvent(WRITE_UNCONFIRMED_EVENT, { detail: { since: '5-1' } }));
      target.dispatchEvent(new CustomEvent(WRITE_UNCONFIRMED_EVENT, { detail: {} }));
      expect(manager.replay).toEqual({ from: '5-1' });
    });

    it('ignores a push that trails the delta which already covered it', async () => {
      const { manager, stores } = setup();
      stores.syncStore.lastSyncId = '1002-2';
      await manager.applyLive([
        makeAction({ data: { id: 'a', v: 'old' }, id: '1', modelId: 'a', xactId: '1001' }),
      ]);
      expect(applied(stores)).toEqual([]);
    });

    it('repeats a team deletion so a missed older row does not outlive it', async () => {
      const { manager, stores } = setup();
      const gone = makeAction({
        action: 'D',
        data: null,
        id: '2',
        modelId: 't-1',
        modelName: 'Team',
        xactId: '1002',
      });
      await manager.applyLive([gone]);
      await manager.applyActions([
        makeAction({ data: { id: 'i', teamId: 't-1' }, id: '1', modelId: 'i', xactId: '1001' }),
        gone,
      ]);
      expect(stores.removeTeamData).toHaveBeenCalledTimes(2);
      const lastIssueWrite = (stores.issueStore.applySyncAction as ReturnType<typeof vi.fn>).mock
        .invocationCallOrder[0];
      expect(
        (stores.removeTeamData as ReturnType<typeof vi.fn>).mock.invocationCallOrder[1],
      ).toBeGreaterThan(lastIssueWrite);
    });

    it('leaves confirming to the backoff while deltas are failing', async () => {
      vi.useFakeTimers();
      const { manager } = setup();
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse({}, false, 503));
      vi.stubGlobal('fetch', fetchMock);
      const batch = (from: number) =>
        Array.from({ length: 500 }, (_, i) =>
          makeAction({ id: String(from + i), modelId: `m-${from + i}`, xactId: '2000' }),
        );
      await manager.applyLive(batch(1));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await manager.applyLive(batch(1000));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('retries when the session could not be renewed for now', async () => {
      vi.useFakeTimers();
      const { manager } = setup();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({}, false, 401))
        .mockResolvedValue(jsonResponse({ actions: [], hasMore: false }));
      vi.stubGlobal('fetch', fetchMock);
      await manager.deltaSync();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not persist a cursor past an action that calls for a reload', async () => {
      const { manager } = setup();
      const fetchMock = vi.fn(async (url: string) =>
        url.includes('bootstrap')
          ? jsonResponse({}, false, 503)
          : jsonResponse({
              actions: [makeAction({ data: { id: 't-9' }, modelId: 't-9', modelName: 'Team' })],
              hasMore: true,
            }),
      );
      vi.stubGlobal('fetch', fetchMock);
      await manager.deltaSync();
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(fetchMock.mock.calls.map(c => String(c[0]).split('?')[0])).toEqual([
        '/api/sync/delta',
        '/api/sync/bootstrap',
      ]);
      expect(fakeTables.syncMetadata.put).not.toHaveBeenCalledWith(
        expect.objectContaining({ key: 'lastSyncId' }),
      );
    });

    it('runs again when asked while a delta is in flight', async () => {
      const { manager } = setup();
      let release: (v: unknown) => void = () => {};
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(() => new Promise(resolve => (release = resolve)))
        .mockResolvedValue(jsonResponse({ actions: [], hasMore: false }));
      vi.stubGlobal('fetch', fetchMock);

      const run = manager.deltaSync();
      await manager.deltaSync();
      release(jsonResponse({ actions: [], hasMore: false }));
      await run;

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('recovers from a delta request that is never answered', async () => {
      vi.useFakeTimers();
      useFakeAbortTimeouts();
      const { manager } = setup();
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(
          (_url: string, init: RequestInit) =>
            new Promise((_, reject) => {
              init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            }),
        )
        .mockResolvedValue(jsonResponse({ actions: [], hasMore: false }));
      vi.stubGlobal('fetch', fetchMock);

      void manager.deltaSync();
      await vi.advanceTimersByTimeAsync(DELTA_TIMEOUT_MS);
      vi.mocked(AbortSignal.timeout).mockRestore();
      expect(manager.isDeltaSyncing).toBe(false);
      await manager.deltaSync();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('wakes the socket when the browser is back online', () => {
      const wsClient = createFakeWsClient();
      const manager = new SyncManager(createFakeStores(), wsClient as unknown as WsClient);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ actions: [] })));
      (manager as Instance).handleOnline();
      expect(wsClient.reconnectNow).toHaveBeenCalledTimes(1);
    });

    it('keeps the cached data on screen and retries when the server is failing', async () => {
      vi.useFakeTimers();
      const { manager, stores } = setup();
      stores.teamStore.pool.set('t-1', {} as never);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({}, false, 503))
        .mockResolvedValue(jsonResponse({ actions: [], hasMore: false }));
      vi.stubGlobal('fetch', fetchMock);

      await manager.deltaSync();
      expect(stores.syncStore.setStatus).not.toHaveBeenCalledWith('error');
      expect(fetchMock.mock.calls.map(c => String(c[0]))).not.toContain('/api/sync/bootstrap');

      await vi.advanceTimersByTimeAsync(6_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('shows the error page only when a failed bootstrap leaves nothing to show', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonResponse({}, false, 500)),
      );
      const empty = setup();
      await empty.manager.fullBootstrap();
      expect(empty.stores.syncStore.setStatus).toHaveBeenCalledWith('error');

      const warm = setup();
      warm.stores.teamStore.pool.set('t-1', {} as never);
      await warm.manager.fullBootstrap();
      expect(warm.stores.syncStore.setStatus).not.toHaveBeenCalledWith('error');
      expect(warm.manager.bootstrapOwed).toBe(true);
    });
  });

  describe('batch reduction and team cascade', () => {
    it('leaves a row that was deleted and re-inserted in one batch in the cache', async () => {
      const manager = new SyncManager(
        createFakeStores(),
        createFakeWsClient() as unknown as WsClient,
      ) as Instance;
      const label = { id: 'l-1', name: 'Bug' };
      await manager.applyActions([
        makeAction({ action: 'D', data: null, id: '1', modelId: 'l-1', modelName: 'IssueLabel' }),
        makeAction({ action: 'I', data: label, id: '2', modelId: 'l-1', modelName: 'IssueLabel' }),
      ]);
      expect(fakeTables.issueLabels.bulkPut).toHaveBeenCalledWith([label]);
      expect(fakeTables.issueLabels.delete).not.toHaveBeenCalled();
    });

    it("drops a deleted team's rows but keeps an issue moved out of it earlier in the batch", async () => {
      const stores = createFakeStores();
      (stores.removeTeamData as ReturnType<typeof vi.fn>).mockReturnValue(new Set(['i-stays']));
      const wiped: string[] = [];
      for (const [name, table] of Object.entries(fakeTables)) {
        table.where.mockImplementation(((index: string) => {
          const matching = (value: string | string[]) => ({
            delete: async () => {
              wiped.push(`${name}.${index}=${value}`);
            },
          });
          return { anyOf: matching, equals: matching };
        }) as never);
      }
      const manager = new SyncManager(
        stores,
        createFakeWsClient() as unknown as WsClient,
      ) as Instance;

      await manager.applyActions([
        makeAction({ data: { id: 'i-moved', teamId: 't-2' }, id: '1', modelId: 'i-moved' }),
        makeAction({ data: { id: 'i-stays', teamId: 't-1' }, id: '2', modelId: 'i-stays' }),
        makeAction({ action: 'D', data: null, id: '3', modelId: 't-1', modelName: 'Team' }),
      ]);

      expect(stores.removeTeamData).toHaveBeenCalledWith('t-1');
      const kept = fakeTables.issues.bulkPut.mock.calls.flatMap(c => c[0] as { id: string }[]);
      expect(kept.map(i => i.id)).toEqual(['i-moved']);
      expect(wiped).toEqual(
        expect.arrayContaining([
          'issues.teamId=t-1',
          'cycles.teamId=t-1',
          'documents.teamId=t-1',
          'workflowStates.teamId=t-1',
          'customFieldValues.issueId=i-stays',
          'issueRelations.issueId=i-stays',
        ]),
      );
    });

    it('re-bootstraps when a team it was never shown appears', async () => {
      const manager = new SyncManager(
        createFakeStores(),
        createFakeWsClient() as unknown as WsClient,
      ) as Instance;
      await manager.applyActions([
        makeAction({ data: { id: 't-9' }, modelId: 't-9', modelName: 'Team' }),
      ]);
      expect(manager.bootstrapOwed).toBe(true);
    });
  });

  describe('cache ownership', () => {
    function stampCache(orgId: string | undefined, userId: string | undefined) {
      fakeTables.syncMetadata.get.mockImplementation(async (key: string) => {
        const value = key === 'activeOrgId' ? orgId : key === 'activeUserId' ? userId : undefined;
        return value === undefined ? undefined : { key, value };
      });
    }
    afterEach(() => {
      fakeTables.syncMetadata.get.mockResolvedValue(undefined);
    });

    it.each([
      ['the same session', 'org-1', 'me', false],
      ['another member of the same workspace', 'org-1', 'colleague', true],
      ['another workspace', 'org-2', 'me', true],
      ['an unknown owner', 'org-1', undefined, true],
    ])('cache left by %s', async (_label, orgId, userId, wiped) => {
      stampCache(orgId, userId);
      const manager = new SyncManager(
        createFakeStores(),
        createFakeWsClient() as unknown as WsClient,
      ) as Instance;

      await manager.claimCache({ orgId: 'org-1', userId: 'me' });

      expect(fakeTables.issues.clear).toHaveBeenCalledTimes(wiped ? 1 : 0);
      // Unsent writes exist nowhere else; the queue decides whose they are.
      expect(fakeTables.pendingTransactions.clear).not.toHaveBeenCalled();
    });

    it('does not write into a cache another tab claimed for someone else', async () => {
      stampCache('org-1', 'colleague');
      const manager = new SyncManager(
        createFakeStores(),
        createFakeWsClient() as unknown as WsClient,
      ) as Instance;
      manager.owner = { orgId: 'org-1', userId: 'me' };

      await manager.applyActions([makeAction({ data: { id: 'x', teamId: 't' } })]);
      expect(fakeTables.issues.bulkPut).not.toHaveBeenCalled();

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: true,
          status: 200,
          text: async () => '_metadata_={"lastSyncId":"1-1"}',
        })),
      );
      await manager.fullBootstrap();
      expect(fakeTables.issues.clear).not.toHaveBeenCalled();
    });
  });

  describe('unknown model names', () => {
    // The uniform models are dispatched through an object-literal registry keyed
    // by model name. A bare index would walk `Object.prototype`, so a model
    // called `constructor` or `toString` resolves to an inherited function, slips
    // past the "not cached" guard, and throws — out of `doApplyActions`, before
    // the cursor advances and before the Dexie transaction, taking every other
    // action in the batch with it.
    it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'])(
      'treats the prototype key %s as uncached instead of throwing',
      async modelName => {
        const stores = createFakeStores();
        const wsClient = createFakeWsClient();
        const manager = new SyncManager(stores, wsClient as unknown as WsClient);

        await expect(
          (manager as Instance).applyActions([makeAction({ id: '5', modelName, xactId: '1000' })]),
        ).resolves.not.toThrow();
      },
    );

    it('still advances the cursor past an action whose model is a prototype key', async () => {
      const stores = createFakeStores();
      const wsClient = createFakeWsClient();
      const manager = new SyncManager(stores, wsClient as unknown as WsClient);

      await (manager as Instance).applyActions([
        makeAction({ id: '7', modelName: 'constructor', xactId: '1000' }),
      ]);

      // The whole point: an unhandled model is skipped, not fatal — so the batch
      // it arrived in still commits and the client does not replay it forever.
      expect(stores.syncStore.lastSyncId).toBe(expectedCursor('1000', '7'));
    });
  });
});
