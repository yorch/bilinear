import type { Table } from 'dexie';
import { type ClientSession, fetchWithSession } from '@/lib/client-session';
import { announceDiscussionChange, isDiscussionModel } from '@/lib/discussion-events';
import {
  BOOTSTRAP_TIMEOUT_MS,
  COMMIT_WATERMARK_LAG_MS,
  DELTA_PAGE_SIZE,
  DELTA_TIMEOUT_MS,
  MAX_PLAUSIBLE_XACT_ID,
} from '@/lib/sync-config';
import { normalizeIssueRow } from '@/stores/issue-store';
import type { RootStore } from '@/stores/root-store';
import type { IssueSyncRow } from './db';
import { db } from './db';
import {
  CACHED_COLLECTIONS,
  COLLECTIONS_STAMP_KEY,
  clearCachedData,
  stampCoversRequiredCollections,
} from './db-collections';
import { createClientLogger } from './logger';
import {
  TransactionQueue,
  WRITE_UNCONFIRMED_EVENT,
  type WriteUnconfirmedDetail,
} from './transaction-queue';
import type { SerializedSyncAction, WsClient } from './ws-client';

const log = createClientLogger('SyncManager');

/**
 * Cursor for delta-sync is a `(xactId, id)` tuple encoded as
 * `<xactId>-<id>`. Using id alone races when transactions commit out of
 * order — a slow-committing earlier-id row would be permanently skipped if
 * we just kept `max(id)`. `xactId` is the writing transaction's Postgres
 * xid8; the server fences delta reads on it so the tuple never advances past
 * a still-in-flight transaction. See `src/server/services/sync.service.ts`.
 */
function compareCursor(a: string, b: string): number {
  const [aXact, aId] = splitCursor(a);
  const [bXact, bId] = splitCursor(b);
  if (aXact < bXact) {
    return -1;
  }
  if (aXact > bXact) {
    return 1;
  }
  if (aId < bId) {
    return -1;
  }
  if (aId > bId) {
    return 1;
  }
  return 0;
}

function splitCursor(c: string): [bigint, bigint] {
  // Legacy `<id>` is treated as `(0, id)` so a re-read after upgrade
  // pulls in any rows the new encoding cares about.
  const dash = c.indexOf('-');
  if (dash === -1) {
    try {
      return [BigInt(0), BigInt(c)];
    } catch {
      return [BigInt(0), BigInt(0)];
    }
  }
  try {
    const xact = BigInt(c.slice(0, dash));
    // A first component above the plausible-xid ceiling is a stale
    // `<committedAtMicros>-<id>` cursor from before the xact_id migration;
    // collapse it to the zero cursor so a real incoming action's small xactId
    // overtakes it (and the persisted cursor heals) instead of the stale huge
    // value pinning `max()` forever. See MAX_PLAUSIBLE_XACT_ID.
    if (xact >= MAX_PLAUSIBLE_XACT_ID) {
      return [BigInt(0), BigInt(0)];
    }
    return [xact, BigInt(c.slice(dash + 1))];
  } catch {
    return [BigInt(0), BigInt(0)];
  }
}

function actionCursor(action: SerializedSyncAction): string {
  // xactId is the server-assigned xid8 (decimal string); pair it with id to
  // form the `(xactId, id)` cursor the server-side encoder produces.
  return `${action.xactId}-${action.id}`;
}

// Upper bound on delta pages consumed per deltaSync call. Server returns
// `DELTA_PAGE_SIZE` rows/page, so this covers a 1M-row backlog — far more
// than any realistic offline gap. A finite loop prevents a malformed server
// response (always returning hasMore=true) from spinning forever.
const MAX_DELTA_PAGES = 1_000_000 / DELTA_PAGE_SIZE;

const RETRY_DELAY_MIN_MS = 5_000;
const RETRY_DELAY_MAX_MS = 60_000;

/**
 * Live actions remembered before a delta is run just to confirm them. Bounds
 * both the bookkeeping and how far behind the persisted cursor can fall on a
 * tab whose connection never drops.
 */
const MAX_UNCONFIRMED_LIVE_ACTIONS = 500;

/** Dexie tables whose rows live and die with a team (all index `teamId`). */
const TEAM_SCOPED_TABLES = [
  'customFieldDefinitions',
  'customViews',
  'cycles',
  'documents',
  'issueLabels',
  'issues',
  'issueTemplates',
  'workflowStates',
] as const;

/**
 * What an action overwrites. A custom-field-value payload rides the `Issue`
 * stream without touching the issue row, so the two never supersede each other.
 */
function entityKey(action: SerializedSyncAction): string {
  const key = `${action.modelName}:${action.modelId}`;
  const fields = action.data && action.modelName === 'Issue' ? Object.keys(action.data) : [];
  return fields.length === 1 && fields[0] === 'customFieldValues' ? `${key}:values` : key;
}

/**
 * SyncManager orchestrates the full sync lifecycle:
 *
 * 1. App loads → check IndexedDB for cached data
 * 2. If no cache → Full Bootstrap → store in IndexedDB + MobX
 * 3. If cache exists → load into MobX → Delta sync from lastSyncId
 * 4. Open WebSocket → subscribe to org channel
 * 5. On WebSocket message → apply SyncActions to MobX + IndexedDB; only delta
 *    and bootstrap move `lastSyncId`, so a missed message is always re-fetched
 * 6. On disconnect → reconnect → Delta sync to catch up
 */
/**
 * The Dexie tables the uniform sync path writes to. Named once so the registry
 * below and the deferred delete/upsert buckets cannot drift apart.
 */
type DexieCacheTable =
  | 'customFieldDefinitions'
  | 'customViews'
  | 'cycles'
  | 'documents'
  | 'favorites'
  | 'initiativeProjects'
  | 'initiatives'
  | 'issueLabels'
  | 'issueRelations'
  | 'issueReminders'
  | 'issueTemplates'
  | 'organizationMembers'
  | 'projectMilestones'
  | 'projectUpdates'
  | 'projects'
  | 'teams'
  | 'users'
  | 'workflowStates';

/** Every table an incremental batch can write a row to. */
type DexieTable = DexieCacheTable | 'issues' | 'notifications' | 'organizations';

/**
 * Models the server emits that this client deliberately does not cache. Those
 * surfaces fetch over GraphQL on mount, so dropping the action costs only a live
 * update, not correctness. (Comments and reactions are not dropped: the open
 * issue fetches them again, see `discussion-events.ts`.)
 *
 * Exported because it is half of a contract `sync-manager.models.test.ts`
 * enforces: every model the server can emit must be handled here, handled as a
 * bespoke `case`, or listed below. A model that is none of those is the failure
 * this list exists to make loud — `Organization` was emitted and silently
 * dropped for months because nothing said out loud that it was missing.
 */
export const UNCACHED_MODELS = [
  'Comment',
  'CommentReaction',
  'File',
  'InitiativeUpdate',
  // Configuration. There is no settings store and no Dexie table: `/admin/config`
  // and the workspace settings pages read resolved values over GraphQL, and the
  // action's payload is `{scope, scopeId}` — a hint that something changed, not
  // the values themselves, which are per-caller anyway (the same key resolves
  // differently for a different team or user). The action exists because every
  // mutation emits one; a client that wants live config would refetch on it.
  'Setting',
  // Membership rows are not replicated (the client reads team members over
  // GraphQL), but a change to the CURRENT user's own membership is the one
  // event that changes what the server will let this client see: joining a
  // private team makes its history visible, and that history predates every
  // cursor, so no delta can replay it. `applyActions` re-bootstraps on it.
  'TeamMembership',
  // Reactions are fetched with the issue's comments and reaction bar over
  // GraphQL; there is no reaction store. Emitted via `recordSyncAction`.
  'IssueReaction',
] as const;

/**
 * The models whose handling is entirely uniform: hand the action to a store,
 * then mirror it into one Dexie table. Seventeen `case` arms repeated those
 * twelve lines verbatim, and the failure mode was silent — pair a model with the
 * wrong table, or forget one entirely, and rows vanish from the offline cache
 * with nothing failing — see `UNCACHED_MODELS` above for how that has already
 * played out once.
 *
 * Module-level and store-parameterised rather than built per call, so the table
 * is importable: `sync-manager.models.test.ts` reads `CACHED_MODELS` directly
 * instead of regex-scanning this file, which is both stronger (no pattern can
 * miss an entry) and one less thing coupled to how this file is indented.
 *
 * The models that genuinely are not uniform — `Organization` (no store, strips
 * two settings blobs), `Issue` (two payload shapes, secondary index) and
 * `Notification` (scoped to one recipient) — keep their own `case` arm, listed
 * in `BESPOKE_MODELS`.
 *
 * `cache` is generic so each entry keeps its store method's own parameter type,
 * and the method is bound so `.bind` carries the MobX `action` wrapper with it.
 * Note what this does *not* buy: the payload cast is unchecked, exactly as the
 * old per-arm `data as Parameters<…>[2]` was, and nothing at the type level ties
 * a key to the store it names. `sync-manager.models.test.ts` catches that, not
 * the compiler.
 */
function cache<T>(
  resolve: (stores: RootStore) => (action: string, id: string, data: T | null) => void,
  table: DexieCacheTable,
): CachedModel {
  return {
    apply: (stores, action, id, data) => resolve(stores)(action, id, data as T | null),
    table,
  };
}

export const CACHED_MODELS = new Map<string, CachedModel>(
  Object.entries({
    CustomFieldDefinition: cache(
      s => s.customFieldStore.applyDefinitionSyncAction.bind(s.customFieldStore),
      'customFieldDefinitions',
    ),
    CustomView: cache(
      s => s.customViewStore.applySyncAction.bind(s.customViewStore),
      'customViews',
    ),
    Cycle: cache(s => s.cycleStore.applySyncAction.bind(s.cycleStore), 'cycles'),
    Document: cache(s => s.documentStore.applySyncAction.bind(s.documentStore), 'documents'),
    Favorite: cache(s => s.favoriteStore.applySyncAction.bind(s.favoriteStore), 'favorites'),
    Initiative: cache(
      s => s.initiativeStore.applySyncAction.bind(s.initiativeStore),
      'initiatives',
    ),
    InitiativeProject: cache(
      s => s.initiativeStore.applyInitiativeProjectSyncAction.bind(s.initiativeStore),
      'initiativeProjects',
    ),
    IssueLabel: cache(s => s.labelStore.applySyncAction.bind(s.labelStore), 'issueLabels'),
    IssueRelation: cache(
      s => s.issueRelationStore.applySyncAction.bind(s.issueRelationStore),
      'issueRelations',
    ),
    IssueReminder: cache(
      s => s.issueReminderStore.applySyncAction.bind(s.issueReminderStore),
      'issueReminders',
    ),
    IssueTemplate: cache(
      s => s.issueTemplateStore.applySyncAction.bind(s.issueTemplateStore),
      'issueTemplates',
    ),
    OrganizationMember: cache(
      s => s.organizationMemberStore.applySyncAction.bind(s.organizationMemberStore),
      'organizationMembers',
    ),
    Project: cache(s => s.projectStore.applySyncAction.bind(s.projectStore), 'projects'),
    ProjectMilestone: cache(
      s => s.projectStore.applyMilestoneSyncAction.bind(s.projectStore),
      'projectMilestones',
    ),
    ProjectUpdate: cache(
      s => s.projectStore.applyUpdateSyncAction.bind(s.projectStore),
      'projectUpdates',
    ),
    Team: cache(s => s.teamStore.applySyncAction.bind(s.teamStore), 'teams'),
    User: cache(s => s.userStore.applySyncAction.bind(s.userStore), 'users'),
    WorkflowState: cache(
      s => s.workflowStateStore.applySyncAction.bind(s.workflowStateStore),
      'workflowStates',
    ),
  }),
);

/** Models handled by their own `case` arm because their handling is not uniform. */
export const BESPOKE_MODELS = ['Organization', 'Issue', 'Notification'] as const;

/** A model whose SyncAction handling is "apply to a store, mirror into a table". */
interface CachedModel {
  apply: (stores: RootStore, action: string, id: string, data: unknown) => void;
  table: DexieCacheTable;
}

export class SyncManager {
  private wsClient: WsClient;
  private stores: RootStore;
  private wsUnsubscribers: Array<() => void> = [];
  private isBootstrapping = false;
  private isDeltaSyncing = false;
  private stopped = false;
  // Single coalesced timer for post-drain catch-up — multiple drains in
  // rapid succession (e.g. a hydrate replay batch) collapse to one
  // delta-sync after the last one settles.
  private drainedRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** A delta was asked for while one was running, and may have missed its reason. */
  private deltaRequested = false;
  /** The cache cannot be caught up incrementally: the next sync must reload it. */
  private bootstrapOwed = false;
  /**
   * Where the next delta has to start instead of at the confirmed cursor: a write
   * was rolled back here that the server may have committed, and the action saying
   * so may have been applied before the rollback. A new object per request, so
   * that one made during a delta outlives it.
   */
  private replay: { from: string } | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelay = RETRY_DELAY_MIN_MS;
  /** Whose rows this manager may write to the IndexedDB the tabs share. */
  private owner: ClientSession | null = null;

  /**
   * Actions applied from the WebSocket that no delta has covered yet. The delta
   * cursor deliberately ignores live actions (one arriving says nothing about
   * the ones before it), so the next delta re-delivers these; `ids` is how it
   * knows to skip them, and `latest` how it knows that an action it did find
   * missing is older than what the entity already shows. Both hold cursors.
   */
  private unconfirmed = { ids: new Map<string, string>(), latest: new Map<string, string>() };

  /** Live actions applied since a delta last started. */
  private liveSinceDelta = 0;

  // Follow-up delta scheduled ~800ms after every successful (re)connect and
  // after fullBootstrap — catches actions that land in the gap between the
  // server's commit-order fence (a row is delta-visible only once its
  // transaction settles) and Redis pub/sub's no-replay semantics (a message
  // published before this client's SUBSCRIBE completed is gone forever).
  // Coalesced the same way as drainedRetryTimer.
  private connectFollowUpTimer: ReturnType<typeof setTimeout> | null = null;
  // The 'resync' WS message's jittered retry timer — tracked so stop() can
  // cancel it instead of leaving a stray deltaSync() to fire after teardown.
  private resyncJitterTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(stores: RootStore, wsClient: WsClient) {
    this.stores = stores;
    this.wsClient = wsClient;
  }

  async start(session: ClientSession) {
    const { syncStore } = this.stores;
    syncStore.setStatus('bootstrapping');

    this.owner = session;
    // Wipe a cache left by anyone else before loading it, or their rows are on
    // screen until the first sync corrects them.
    await this.claimCache(session);

    // Load cached data from IndexedDB into MobX stores
    const hasCachedData = await this.loadFromIndexedDB();

    if (hasCachedData) {
      // We have cached data — apply delta sync to catch up
      syncStore.setStatus('syncing');
      await this.deltaSync();
    } else {
      // No cache — do a full bootstrap
      await this.fullBootstrap();
      // Bootstrap's own lastSyncId comes from the server at request time, so
      // it has exactly the same commit-order-fence/pub-sub-no-replay gap as a
      // post-connect delta (see scheduleFollowUpDelta docstring) — schedule
      // the same catch-up.
      this.scheduleFollowUpDelta();
    }

    // Don't open a WS connection if stop() was called while we were bootstrapping
    if (this.stopped) {
      return;
    }

    // Connect WebSocket for real-time updates. WsClient self-fetches a
    // fresh ws-ticket on each (re)connect so we don't pass one here.
    this.setupWebSocket();

    // Offline / online detection
    window.addEventListener('online', this.handleOnline);
    window.addEventListener('offline', this.handleOffline);

    // When a TransactionQueue mutation drains successfully, the server
    // creates a SyncAction and publishes it to Redis. If our WS connection
    // happened to be mid-handshake at that moment, the broadcast went to
    // an empty subscriber set and pub/sub doesn't replay. Schedule a
    // delta-sync once the mutation's transaction has settled to catch it up —
    // this is the post-reload-hydrate case the offline tests exercise.
    window.addEventListener('bilinear:transaction-drained', this.handleTransactionDrained);
    window.addEventListener(WRITE_UNCONFIRMED_EVENT, this.handleWriteUnconfirmed);
    TransactionQueue.setCursorSource(this.readCursor);
  }

  stop() {
    this.stopped = true;
    if (this.drainedRetryTimer) {
      clearTimeout(this.drainedRetryTimer);
      this.drainedRetryTimer = null;
    }
    if (this.connectFollowUpTimer) {
      clearTimeout(this.connectFollowUpTimer);
      this.connectFollowUpTimer = null;
    }
    if (this.resyncJitterTimer) {
      clearTimeout(this.resyncJitterTimer);
      this.resyncJitterTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    window.removeEventListener('bilinear:transaction-drained', this.handleTransactionDrained);
    window.removeEventListener(WRITE_UNCONFIRMED_EVENT, this.handleWriteUnconfirmed);
    for (const unsub of this.wsUnsubscribers) {
      unsub();
    }
    this.wsUnsubscribers = [];
    this.wsClient.disconnect();
    window.removeEventListener('online', this.handleOnline);
    window.removeEventListener('offline', this.handleOffline);
  }

  // ─── Private methods ────────────────────────────────────────────────────────

  /**
   * Make the IndexedDB cache this session's, wiping it if it belonged to anyone
   * else. Both halves of the identity matter: two members of one workspace see
   * different private teams and different inboxes. An unstamped cache has no
   * known owner and is wiped too.
   */
  private async claimCache({ orgId, userId }: ClientSession): Promise<void> {
    await db.transaction('rw', db.tables, async () => {
      const cached = await this.cacheOwner();
      if (cached.orgId === orgId && cached.userId === userId) {
        return;
      }
      await clearCachedData(db);
      await db.syncMetadata.put({ key: 'activeOrgId', value: orgId });
      await db.syncMetadata.put({ key: 'activeUserId', value: userId });
    });
  }

  private async cacheOwner(): Promise<{ orgId?: unknown; userId?: unknown }> {
    const [org, user] = await Promise.all([
      db.syncMetadata.get('activeOrgId'),
      db.syncMetadata.get('activeUserId'),
    ]);
    return { orgId: org?.value, userId: user?.value };
  }

  /**
   * Call inside the write transaction. False once another tab has claimed the
   * cache for a different session; this tab is about to be told and reload, and
   * must not mix its rows into the new owner's meanwhile.
   */
  private async mayWriteCache(): Promise<boolean> {
    const { orgId, userId } = await this.cacheOwner();
    return (
      !this.owner ||
      ((orgId === undefined || orgId === this.owner.orgId) &&
        (userId === undefined || userId === this.owner.userId))
    );
  }

  /**
   * Bootstrap or delta failed. Whatever is already on screen stays there; the
   * full-page error is only for having nothing to show.
   */
  private syncFailed(): void {
    if (this.stopped) {
      return;
    }
    const { syncStore, teamStore } = this.stores;
    if (this.bootstrapOwed && teamStore.pool.size === 0) {
      syncStore.setStatus('error');
      syncStore.setError('Bootstrap failed');
    } else {
      syncStore.setStatus(navigator.onLine === false ? 'offline' : 'connected');
    }
    if (this.retryTimer) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.deltaSync();
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_DELAY_MAX_MS);
  }

  private async loadFromIndexedDB(): Promise<boolean> {
    const [
      orgs,
      teams,
      users,
      states,
      labels,
      issues,
      cycles,
      documents,
      projects,
      projectMilestones,
      projectUpdates,
      customViews,
      notifications,
      issueRelations,
      issueTemplates,
      customFieldDefinitions,
      customFieldValues,
      initiatives,
      initiativeProjects,
      favorites,
      issueReminders,
      organizationMembers,
      meta,
      collectionsStamp,
    ] = await Promise.all([
      db.organizations.toArray(),
      db.teams.toArray(),
      db.users.toArray(),
      db.workflowStates.toArray(),
      db.issueLabels.toArray(),
      db.issues.toArray(),
      db.cycles.toArray(),
      db.documents.toArray(),
      db.projects.toArray(),
      db.projectMilestones.toArray(),
      db.projectUpdates.toArray(),
      db.customViews.toArray(),
      db.notifications.toArray(),
      db.issueRelations.toArray(),
      db.issueTemplates.toArray(),
      db.customFieldDefinitions.toArray(),
      db.customFieldValues.toArray(),
      db.initiatives.toArray(),
      db.initiativeProjects.toArray(),
      db.favorites.toArray(),
      db.issueReminders.toArray(),
      db.organizationMembers.toArray(),
      db.syncMetadata.get('lastSyncId'),
      db.syncMetadata.get(COLLECTIONS_STAMP_KEY),
    ]);

    if (!meta?.value) {
      return false;
    }

    // A cursor alone doesn't mean the cache is *complete*. A Dexie upgrade
    // that adds a collection creates that table empty and carries the rest
    // over, so `lastSyncId` survives and this would report a usable cache —
    // after which `start` takes the delta path, which only carries rows that
    // changed. The new collection would never backfill.
    //
    // The stamp is written by `fullBootstrap` in the same transaction as the
    // rows it describes, so it can only claim what was actually persisted.
    // Refusing here costs one bootstrap; accepting a cache with a hole in it
    // renders an empty state for as long as nothing happens to touch those
    // rows. Caches written before the stamp existed have no stamp and are
    // correctly refused once.
    if (!stampCoversRequiredCollections(collectionsStamp?.value)) {
      return false;
    }

    const {
      teamStore,
      userStore,
      workflowStateStore,
      labelStore,
      issueStore,
      cycleStore,
      documentStore,
      favoriteStore,
      initiativeStore,
      projectStore,
      customViewStore,
      customFieldStore,
      notificationStore,
      issueRelationStore,
      issueReminderStore,
      issueTemplateStore,
      organizationMemberStore,
      syncStore,
    } = this.stores;

    if (orgs.length > 0 || teams.length > 0) {
      if (orgs[0]?.name) {
        syncStore.setOrganizationName(orgs[0].name);
      }
      teamStore.upsertMany(teams);
      userStore.upsertMany(users);
      organizationMemberStore.upsertMany(organizationMembers);
      workflowStateStore.upsertMany(states);
      labelStore.upsertMany(labels);
      issueStore.upsertMany(issues);
      cycleStore.upsertMany(cycles);
      documentStore.upsertMany(documents);
      favoriteStore.upsertMany(favorites as Parameters<typeof favoriteStore.upsertMany>[0]);
      initiativeStore.upsertMany(initiatives);
      initiativeStore.upsertProjectLinks(initiativeProjects);
      projectStore.upsertMany(projects);
      projectStore.upsertMilestones(projectMilestones);
      projectStore.upsertUpdates(projectUpdates);
      customViewStore.upsertMany(customViews);
      notificationStore.upsertMany(notifications);
      issueRelationStore.upsertMany(issueRelations);
      issueReminderStore.upsertMany(
        issueReminders as Parameters<typeof issueReminderStore.upsertMany>[0],
      );
      issueTemplateStore.upsertMany(issueTemplates);
      customFieldStore.upsertDefinitions(customFieldDefinitions);
      customFieldStore.upsertValues(customFieldValues);
      syncStore.setLastSyncId(String(meta.value));
      return true;
    }
    return false;
  }

  private async fullBootstrap() {
    if (this.isBootstrapping) {
      return;
    }
    this.isBootstrapping = true;
    // Cleared at the start: a reason that arises while this snapshot is loading
    // may not be reflected in it.
    this.bootstrapOwed = false;

    const {
      syncStore,
      teamStore,
      userStore,
      workflowStateStore,
      labelStore,
      issueStore,
      cycleStore,
      documentStore,
      initiativeStore,
      projectStore,
      customViewStore,
      customFieldStore,
      notificationStore,
      issueRelationStore,
      issueReminderStore,
      issueTemplateStore,
      organizationMemberStore,
    } = this.stores;

    try {
      const res = await fetchWithSession('/api/sync/bootstrap', BOOTSTRAP_TIMEOUT_MS);

      if (!res.ok) {
        this.bootstrapOwed = true;
        this.syncFailed();
        return;
      }

      const text = await res.text();
      const lines = text.split('\n').filter(Boolean);

      const batches = {
        customFieldDefinitions: [] as object[],
        customFieldValues: [] as object[],
        customViews: [] as object[],
        cycles: [] as object[],
        documents: [] as object[],
        initiativeProjects: [] as object[],
        initiatives: [] as object[],
        issueLabels: [] as object[],
        issueRelations: [] as object[],
        issueReminders: [] as object[],
        issues: [] as object[],
        issueTemplates: [] as object[],
        notifications: [] as object[],
        organizationMembers: [] as object[],
        organizations: [] as object[],
        projectMilestones: [] as object[],
        projects: [] as object[],
        projectUpdates: [] as object[],
        teams: [] as object[],
        users: [] as object[],
        workflowStates: [] as object[],
      };

      let lastSyncId = '0';

      for (const line of lines) {
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) {
          continue;
        }
        const modelName = line.slice(0, eqIdx);
        const jsonStr = line.slice(eqIdx + 1);
        const data = JSON.parse(jsonStr);

        if (modelName === '_metadata_') {
          lastSyncId = (data as { lastSyncId: string }).lastSyncId;
          continue;
        }

        const key = `${modelName.charAt(0).toLowerCase() + modelName.slice(1)}s`;
        if (key in batches) {
          (batches as Record<string, object[]>)[key].push(data);
        }
      }

      // Clear and write in a single Dexie transaction to prevent data loss if
      // a write fails — and on the apply chain, so a live WS action cannot
      // interleave with (or be erased by) this authoritative load.
      const loaded = await this.runExclusive(async () => {
        if (this.stopped) {
          return false;
        }
        const written = await db.transaction(
          'rw',
          [
            db.organizations,
            db.organizationMembers,
            db.teams,
            db.users,
            db.workflowStates,
            db.issueLabels,
            db.issues,
            db.cycles,
            db.documents,
            db.initiatives,
            db.initiativeProjects,
            db.projects,
            db.projectMilestones,
            db.projectUpdates,
            db.customViews,
            db.notifications,
            db.issueRelations,
            db.issueReminders,
            db.issueTemplates,
            db.customFieldDefinitions,
            db.customFieldValues,
            db.syncMetadata,
          ],
          async () => {
            if (!(await this.mayWriteCache())) {
              return false;
            }
            await Promise.all([
              db.organizations.clear(),
              db.organizationMembers.clear(),
              db.teams.clear(),
              db.users.clear(),
              db.workflowStates.clear(),
              db.issueLabels.clear(),
              db.issues.clear(),
              db.cycles.clear(),
              db.documents.clear(),
              db.initiatives.clear(),
              db.initiativeProjects.clear(),
              db.projects.clear(),
              db.projectMilestones.clear(),
              db.projectUpdates.clear(),
              db.customViews.clear(),
              db.notifications.clear(),
              db.issueRelations.clear(),
              db.issueReminders.clear(),
              db.issueTemplates.clear(),
              db.customFieldDefinitions.clear(),
              db.customFieldValues.clear(),
            ]);
            await Promise.all([
              db.organizations.bulkPut(
                batches.organizations as Parameters<typeof db.organizations.bulkPut>[0],
              ),
              db.organizationMembers.bulkPut(
                batches.organizationMembers as Parameters<typeof db.organizationMembers.bulkPut>[0],
              ),
              db.teams.bulkPut(batches.teams as Parameters<typeof db.teams.bulkPut>[0]),
              db.users.bulkPut(batches.users as Parameters<typeof db.users.bulkPut>[0]),
              db.workflowStates.bulkPut(
                batches.workflowStates as Parameters<typeof db.workflowStates.bulkPut>[0],
              ),
              db.issueLabels.bulkPut(
                batches.issueLabels as Parameters<typeof db.issueLabels.bulkPut>[0],
              ),
              db.issues.bulkPut(batches.issues as Parameters<typeof db.issues.bulkPut>[0]),
              db.cycles.bulkPut(batches.cycles as Parameters<typeof db.cycles.bulkPut>[0]),
              db.documents.bulkPut(batches.documents as Parameters<typeof db.documents.bulkPut>[0]),
              db.projects.bulkPut(batches.projects as Parameters<typeof db.projects.bulkPut>[0]),
              db.projectMilestones.bulkPut(
                batches.projectMilestones as Parameters<typeof db.projectMilestones.bulkPut>[0],
              ),
              db.projectUpdates.bulkPut(
                batches.projectUpdates as Parameters<typeof db.projectUpdates.bulkPut>[0],
              ),
              db.customViews.bulkPut(
                batches.customViews as Parameters<typeof db.customViews.bulkPut>[0],
              ),
              db.notifications.bulkPut(
                batches.notifications as Parameters<typeof db.notifications.bulkPut>[0],
              ),
              db.issueRelations.bulkPut(
                batches.issueRelations as Parameters<typeof db.issueRelations.bulkPut>[0],
              ),
              db.issueReminders.bulkPut(
                batches.issueReminders as Parameters<typeof db.issueReminders.bulkPut>[0],
              ),
              db.issueTemplates.bulkPut(
                batches.issueTemplates as Parameters<typeof db.issueTemplates.bulkPut>[0],
              ),
              db.customFieldDefinitions.bulkPut(
                batches.customFieldDefinitions as Parameters<
                  typeof db.customFieldDefinitions.bulkPut
                >[0],
              ),
              db.customFieldValues.bulkPut(
                batches.customFieldValues as Parameters<typeof db.customFieldValues.bulkPut>[0],
              ),
              db.initiatives.bulkPut(
                batches.initiatives as Parameters<typeof db.initiatives.bulkPut>[0],
              ),
              db.initiativeProjects.bulkPut(
                batches.initiativeProjects as Parameters<typeof db.initiativeProjects.bulkPut>[0],
              ),
              db.syncMetadata.put({ key: 'lastSyncId', value: lastSyncId }),
              // Stamped here, inside the same transaction as the rows above,
              // so it can never outlive a write that failed — the claim "this
              // cache holds these collections" commits or rolls back with the
              // rows that make it true.
              db.syncMetadata.put({
                key: COLLECTIONS_STAMP_KEY,
                value: [...CACHED_COLLECTIONS],
              }),
            ]);
            return true;
          },
        );
        if (!written) {
          return false;
        }

        // Replace, don't merge. IndexedDB was just wiped and refilled above; the
        // MobX pools have to be too, or an entity deleted while this client was
        // offline lingers in memory until a page reload — which is exactly the
        // state a `staleCursor` re-bootstrap exists to repair. `replaceAll` on
        // the membership store below is the same rule, applied per-store.
        this.stores.clearEntityPools();

        // Populate MobX stores
        const firstOrg = batches.organizations[0] as { name?: string } | undefined;
        if (firstOrg?.name) {
          syncStore.setOrganizationName(firstOrg.name);
        }
        // `replaceAll`, not `upsertMany`: a bootstrap is an authoritative load,
        // and `fullBootstrap` is also the delta-failure fallback — it runs
        // *after* `loadFromIndexedDB` filled the pool from a warm cache.
        // Membership is hard-deleted, so a row the server omitted means the
        // person left; merging would keep them in the roster with a role
        // dropdown and a remove button the server answers with NOT_FOUND.
        organizationMemberStore.replaceAll(
          batches.organizationMembers as Parameters<typeof organizationMemberStore.replaceAll>[0],
        );
        teamStore.upsertMany(batches.teams as Parameters<typeof teamStore.upsertMany>[0]);
        userStore.upsertMany(batches.users as Parameters<typeof userStore.upsertMany>[0]);
        workflowStateStore.upsertMany(
          batches.workflowStates as Parameters<typeof workflowStateStore.upsertMany>[0],
        );
        labelStore.upsertMany(batches.issueLabels as Parameters<typeof labelStore.upsertMany>[0]);
        issueStore.upsertMany(batches.issues as Parameters<typeof issueStore.upsertMany>[0]);
        cycleStore.upsertMany(batches.cycles as Parameters<typeof cycleStore.upsertMany>[0]);
        documentStore.upsertMany(
          batches.documents as Parameters<typeof documentStore.upsertMany>[0],
        );
        projectStore.upsertMany(batches.projects as Parameters<typeof projectStore.upsertMany>[0]);
        projectStore.upsertMilestones(
          batches.projectMilestones as Parameters<typeof projectStore.upsertMilestones>[0],
        );
        projectStore.upsertUpdates(
          batches.projectUpdates as Parameters<typeof projectStore.upsertUpdates>[0],
        );
        customViewStore.upsertMany(
          batches.customViews as Parameters<typeof customViewStore.upsertMany>[0],
        );
        notificationStore.upsertMany(
          batches.notifications as Parameters<typeof notificationStore.upsertMany>[0],
        );
        issueRelationStore.upsertMany(
          batches.issueRelations as Parameters<typeof issueRelationStore.upsertMany>[0],
        );
        // Authoritative load: replace, so a reminder fired or cleared while this
        // client was offline does not linger.
        issueReminderStore.replaceAll(
          batches.issueReminders as Parameters<typeof issueReminderStore.replaceAll>[0],
        );
        issueTemplateStore.upsertMany(
          batches.issueTemplates as Parameters<typeof issueTemplateStore.upsertMany>[0],
        );
        customFieldStore.upsertDefinitions(
          batches.customFieldDefinitions as Parameters<
            typeof customFieldStore.upsertDefinitions
          >[0],
        );
        customFieldStore.upsertValues(
          batches.customFieldValues as Parameters<typeof customFieldStore.upsertValues>[0],
        );
        initiativeStore.upsertMany(
          batches.initiatives as Parameters<typeof initiativeStore.upsertMany>[0],
        );
        initiativeStore.upsertProjectLinks(
          batches.initiativeProjects as Parameters<typeof initiativeStore.upsertProjectLinks>[0],
        );
        syncStore.setLastSyncId(lastSyncId);
        syncStore.snapshotLoaded();
        // Live actions applied while the snapshot was loading were just
        // overwritten by it, so the next delta has to apply them again.
        this.unconfirmed.ids.clear();
        this.unconfirmed.latest.clear();
        return true;
      });
      if (loaded) {
        this.retryDelay = RETRY_DELAY_MIN_MS;
        syncStore.setStatus('connected');
      }
    } catch (err) {
      log.error('Bootstrap error', err);
      this.bootstrapOwed = true;
      this.syncFailed();
    } finally {
      this.isBootstrapping = false;
    }
  }

  /**
   * Catch up from the confirmed cursor. A call made while one is running makes
   * it run again: the caller's reason (a reconnect, a drained write, a server
   * hint) may postdate the pages already read.
   */
  private async deltaSync() {
    if (this.stopped) {
      return;
    }
    if (this.isDeltaSyncing) {
      this.deltaRequested = true;
      return;
    }
    this.isDeltaSyncing = true;
    try {
      do {
        this.deltaRequested = false;
        this.liveSinceDelta = 0;
        await this.runDelta();
      } while (this.deltaRequested && !this.stopped);
    } finally {
      this.isDeltaSyncing = false;
    }
  }

  /** Reload the snapshot, then catch up on what committed while it loaded. */
  private async rebootstrap() {
    this.bootstrapOwed = false;
    // The snapshot has whatever a replay would have found.
    this.replay = null;
    await this.fullBootstrap();
    // Needed even with the WebSocket live: an action that applied while the
    // snapshot was in flight is erased by the authoritative write, and
    // `fullBootstrap` moves the cursor back to the snapshot's, so the follow-up
    // re-delivers it.
    this.scheduleFollowUpDelta();
  }

  private async runDelta() {
    if (this.bootstrapOwed) {
      await this.rebootstrap();
      return;
    }

    const { syncStore } = this.stores;

    // Local pagination cursor, captured once and advanced only from each page's
    // own contents, so nothing applied concurrently can move what is requested
    // next.
    let cursor = syncStore.lastSyncId;
    const { replay } = this;
    if (replay) {
      if (compareCursor(replay.from, cursor) < 0) {
        cursor = replay.from;
      }
      // Applied from the socket before the rollback, so they are due again.
      // `latest` stays, which keeps an older action from undoing a newer one.
      this.unconfirmed.ids.clear();
    }

    try {
      // Server caps each delta response; loop until hasMore=false so a
      // long-offline client catches up fully.
      for (let page = 0; page < MAX_DELTA_PAGES; page++) {
        if (this.stopped) {
          return;
        }
        const res = await fetchWithSession(
          `/api/sync/delta?lastSyncId=${encodeURIComponent(cursor)}`,
          DELTA_TIMEOUT_MS,
        );

        if (res.status === 401 || res.status === 429 || res.status >= 500) {
          // The server is struggling, not disagreeing with us. The cache is as
          // good as it was, and a full bootstrap is the last thing to ask for.
          // A 401 that gets this far means renewal was unreachable: a session
          // that is over has already stopped this manager.
          this.syncFailed();
          return;
        }
        if (!res.ok) {
          // The server will not page from this cursor; start over.
          await this.rebootstrap();
          return;
        }

        const body = (await res.json()) as {
          actions: SerializedSyncAction[];
          hasMore: boolean;
          nextCursor?: string | null;
          staleCursor?: boolean;
        };
        // Our cursor predates the server's `sync_actions` retention window, so
        // the actions needed to catch up have been pruned. Continuing would
        // look like a successful sync while leaving the cache permanently
        // missing whatever was deleted — discard it and re-bootstrap instead.
        if (body.staleCursor) {
          log.warn('Delta cursor older than server retention window — re-bootstrapping');
          await this.rebootstrap();
          return;
        }
        // Advance the LOCAL cursor from this page's own actions before
        // applying them (see rationale above) so a concurrent WS apply
        // can't affect what page we request next.
        for (const action of body.actions) {
          const actionC = actionCursor(action);
          if (compareCursor(actionC, cursor) > 0) {
            cursor = actionC;
          }
        }
        // The server filters each page to what this user may see AFTER
        // slicing it, so a page can come back with fewer actions than it
        // covered — or none at all, when everything in it belonged to a
        // private team or another guest's issues. `nextCursor` is the end of
        // the unfiltered page; paging from the last *visible* action would
        // re-fetch the same rows, and breaking on an empty page would pin the
        // cursor until the retention window forced a re-bootstrap.
        if (body.nextCursor && compareCursor(body.nextCursor, cursor) > 0) {
          cursor = body.nextCursor;
        }
        if (body.actions.length > 0) {
          await this.applyActions(body.actions, cursor);
          if (this.bootstrapOwed) {
            // `scheduleRebootstrap` takes it from here. Later pages would persist
            // a cursor past the action that asked for the reload.
            return;
          }
        } else if (!body.nextCursor) {
          break;
        }
        if (!body.hasMore) {
          break;
        }
      }
      // A page that filtered down to nothing moved the cursor without an apply.
      if (compareCursor(cursor, syncStore.lastSyncId) > 0) {
        syncStore.setLastSyncId(cursor);
      }
      if (this.replay === replay) {
        this.replay = null;
      }
      this.retryDelay = RETRY_DELAY_MIN_MS;
      syncStore.setStatus('connected');
    } catch (err) {
      log.error('Delta sync error', err);
      this.syncFailed();
    }
  }

  /**
   * Serialize every apply — delta pages AND live WS messages — through a
   * single-slot promise chain. `applyActions` is invoked from both `deltaSync`
   * and the WS `onMessage` handler; without a lock a WS message arriving while a
   * delta is mid-`await` interleaves its MobX/Dexie writes with the delta's and
   * can leave the two disagreeing about which row is newer.
   */
  private applyLock: Promise<void> = Promise.resolve();

  /**
   * Queue `task` on the apply chain. Also used by `fullBootstrap`, whose
   * write phase is an *authoritative* load and so must not interleave with an
   * incremental one either: it clears Dexie and (for the roster, the one
   * hard-deleted model) clears the MobX pool, so a live action landing
   * mid-bootstrap would be dropped rather than merely overwritten. Reached
   * from `deltaSync`'s failure fallback while the WebSocket is live, which is
   * exactly when that overlap is possible.
   */
  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.applyLock.then(task);
    // Keep the chain alive if one task throws — a rejected lock would wedge
    // every subsequent apply. Callers still see the real rejection via `run`.
    this.applyLock = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /**
   * Apply one delta page. `confirmed` is the cursor the page reaches, which is
   * past its last action when the server filtered some out.
   */
  private applyActions(actions: SerializedSyncAction[], confirmed?: string): Promise<void> {
    if (actions.length === 0) {
      return Promise.resolve();
    }
    return this.runExclusive(async () => {
      const { syncStore } = this.stores;
      let cursor = syncStore.lastSyncId;
      for (const candidate of [...actions.map(actionCursor), confirmed ?? cursor]) {
        if (compareCursor(candidate, cursor) > 0) {
          cursor = candidate;
        }
      }
      if (
        !(await this.doApplyActions(
          actions.filter(a => !this.isSuperseded(a)),
          cursor,
        ))
      ) {
        return;
      }
      syncStore.setLastSyncId(cursor);
      for (const seen of [this.unconfirmed.ids, this.unconfirmed.latest]) {
        for (const [key, at] of seen) {
          if (compareCursor(at, cursor) <= 0) {
            seen.delete(key);
          }
        }
      }
    });
  }

  /**
   * Apply a batch pushed over the WebSocket. Leaves the delta cursor alone:
   * pub/sub does not replay, so receiving an action does not mean the earlier
   * ones arrived. Advancing past them would lose them for good.
   */
  private applyLive(received: SerializedSyncAction[]): Promise<void> {
    return this.runExclusive(async () => {
      // A push can trail the delta that already covered it, and must not put an
      // older row back.
      const covered = this.stores.syncStore.lastSyncId;
      const actions = received.filter(
        a => compareCursor(actionCursor(a), covered) > 0 && !this.isSuperseded(a),
      );
      if (actions.length === 0 || !(await this.doApplyActions(actions))) {
        return;
      }
      // Recorded only now: a batch whose cache write failed must come again.
      for (const action of actions) {
        const at = actionCursor(action);
        this.unconfirmed.ids.set(action.id, at);
        const keys = [entityKey(action)];
        if (action.modelName === 'Issue' && action.action === 'D') {
          keys.push(`${keys[0]}:values`);
        }
        for (const key of keys) {
          const latest = this.unconfirmed.latest.get(key);
          if (!latest || compareCursor(at, latest) > 0) {
            this.unconfirmed.latest.set(key, at);
          }
        }
      }
      this.liveSinceDelta += actions.length;
      // Counted since the last attempt, and left to the backoff while one is
      // failing: otherwise every push would start a delta that confirms nothing.
      if (this.liveSinceDelta >= MAX_UNCONFIRMED_LIVE_ACTIONS && !this.retryTimer) {
        void this.deltaSync();
      }
    });
  }

  private isSuperseded(action: SerializedSyncAction): boolean {
    const latest = this.unconfirmed.latest.get(entityKey(action));
    // Deleting a team or an issue takes other rows along. An older action for one
    // of those may only arrive with the delta, so the cascade has to run again.
    const cascades =
      action.action === 'D' && (action.modelName === 'Team' || action.modelName === 'Issue');
    return (
      (!cascades && this.unconfirmed.ids.has(action.id)) ||
      (latest !== undefined && compareCursor(latest, actionCursor(action)) > 0)
    );
  }

  /**
   * Write a batch to the stores and to Dexie, persisting `cursor` with it when
   * given. False when this manager may no longer write.
   */
  private async doApplyActions(actions: SerializedSyncAction[], cursor?: string): Promise<boolean> {
    if (this.stopped) {
      return false;
    }
    // Only the stores the bespoke `case` arms below reach for directly; the
    // uniform models resolve theirs through CACHED_MODELS.
    const {
      issueStore,
      issueRelationStore,
      issueReminderStore,
      customFieldStore,
      notificationStore,
      projectStore,
      teamStore,
      userStore,
    } = this.stores;

    // Final state per row (`null` = deleted), flushed in one transaction at the
    // end. Keyed so that only a row's last action in the batch reaches the
    // cache: a delete followed by a re-insert must leave the row there.
    const staged = new Map<DexieTable, Map<string, object | null>>();
    const stage = (table: DexieTable, id: string, row: object | null) => {
      let rows = staged.get(table);
      if (!rows) {
        rows = new Map();
        staged.set(table, rows);
      }
      rows.set(id, row);
    };
    /**
     * Issue-scoped value replacements: key is the issueId, value is the list
     * of new rows. We defer Dexie writes so we can delete stale rows and
     * insert fresh ones atomically in the closing transaction.
     */
    const customFieldValueReplaces = new Map<string, object[]>();
    /** Hard-deleted (or no longer visible) in this batch; dependents go too. */
    const deletedIssueIds = new Set<string>();
    const deletedTeamIds = new Set<string>();
    const dropIssueDependents = (issueId: string) => {
      deletedIssueIds.add(issueId);
      customFieldValueReplaces.delete(issueId);
      for (const [id, row] of staged.get('issueRelations') ?? []) {
        const edge = row as { issueId?: string; relatedIssueId?: string } | null;
        if (edge?.issueId === issueId || edge?.relatedIssueId === issueId) {
          stage('issueRelations', id, null);
        }
      }
      for (const [id, row] of staged.get('issueReminders') ?? []) {
        if ((row as { issueId?: string } | null)?.issueId === issueId) {
          stage('issueReminders', id, null);
        }
      }
    };
    let visibilityChanged = false;

    for (const action of actions) {
      const { action: act, modelName, modelId, data } = action;

      switch (modelName) {
        // There is no organization store — the org row is only read back out of
        // Dexie at bootstrap (for the workspace name). Persist it so an admin's
        // settings change survives to the next load; without this case the
        // action was emitted by the server and silently dropped here.
        case 'Organization':
          if (act === 'D' || data) {
            stage('organizations', modelId, act === 'D' ? null : (data as object));
          }
          break;
        case 'Issue': {
          // Two different payload shapes ride the 'Issue' stream:
          //
          //   1. A full issue row (every column, always including `identifier`).
          //   2. `{ customFieldValues: [...] }` and nothing else — emitted by
          //      `issueCustomFieldValuesSet`, with no `id` and no issue columns.
          //
          // Shape 2 must NOT reach the issue store or `db.issues`. The store's
          // apply is a whole-object replace, so it would erase every column of
          // the issue; and `db.issues` has an inbound `id` keyPath, so a row
          // with no `id` fails the put and aborts the entire Dexie transaction
          // — which is also where the lastSyncId cursor is persisted, so the
          // poisoned action would replay and re-abort on every reload.
          //
          // Discriminate on the payload carrying anything *beyond* the value
          // set, rather than on a specific column, so a future partial issue
          // payload still applies.
          const payload = data as Record<string, unknown> | null;
          const isIssueRow =
            act === 'D' ||
            (payload !== null && Object.keys(payload).some(k => k !== 'customFieldValues'));
          if (isIssueRow) {
            // Normalize ONCE and hand the same object to both sinks. Computing
            // it separately for the store and for Dexie made "they agree" a
            // prose claim rather than something the code enforces.
            const normalized =
              act === 'D'
                ? null
                : normalizeIssueRow(data as IssueSyncRow, issueStore.pool.get(modelId)?.labelIds);
            issueStore.applySyncAction(act, modelId, normalized);
            if (act === 'D') {
              stage('issues', modelId, null);
              // Postgres cascades the issue's values, relations and reminders; the
              // server emits nothing for those rows, so mirror the cascade
              // here or they linger in both MobX and Dexie until the next
              // bootstrap — a dangling relation edge points at an issue that
              // no longer exists.
              dropIssueDependents(modelId);
              customFieldStore.removeValuesForIssue(modelId);
              issueRelationStore.removeForIssue(modelId);
              issueReminderStore.clearForIssue(modelId);
            } else if (normalized?.id) {
              // `db.issues` has an inbound `id` keyPath, and a put with no `id`
              // throws inside the shared transaction, rolling back every other
              // entity in the batch.
              stage('issues', modelId, normalized);
            }
          }
          if (payload !== null && 'customFieldValues' in payload) {
            customFieldStore.applyValueSyncAction(
              act,
              modelId,
              data as Parameters<typeof customFieldStore.applyValueSyncAction>[2],
            );
            const values = payload.customFieldValues as object[] | undefined;
            if (values) {
              customFieldValueReplaces.set(modelId, values);
            }
          }
          break;
        }
        case 'Notification': {
          // SyncActions broadcast org-wide, but a notification belongs to one
          // recipient. `NotificationStore` documents its pool as "already
          // scoped to the current user" — and `markAllRead()` relies on that —
          // so another user's mark-read broadcast must not land in it.
          const recipientId = (data as { userId?: string } | null)?.userId;
          if (act !== 'D' && recipientId && recipientId !== userStore.currentUserId) {
            break;
          }
          notificationStore.applySyncAction(
            act,
            modelId,
            data as Parameters<typeof notificationStore.applySyncAction>[2],
          );
          if (act === 'D' || data) {
            stage('notifications', modelId, act === 'D' ? null : (data as object));
          }
          break;
        }
        // Everything else is either uniform (CACHED_MODELS) or deliberately not
        // cached (UNCACHED_MODELS). The warn is why a missing model is loud
        // rather than silent — see UNCACHED_MODELS for the story behind that.
        case 'TeamMembership': {
          const memberId = (data as { userId?: string } | null)?.userId;
          if (memberId && memberId === userStore.currentUserId) {
            visibilityChanged = true;
          }
          break;
        }
        default: {
          // A `Map`, not an object literal: a bare index on a literal walks
          // `Object.prototype`, so a model named `constructor` or `toString`
          // resolves to an inherited function, slips past this guard, and throws
          // out of the whole batch — losing every other model's update and
          // stalling the cursor.
          const cached = CACHED_MODELS.get(modelName);
          if (!cached) {
            if (isDiscussionModel(modelName)) {
              announceDiscussionChange({
                issueId: (data as { issueId?: string } | null)?.issueId,
                model: modelName,
                modelId,
              });
            }
            if (!(UNCACHED_MODELS as readonly string[]).includes(modelName)) {
              log.warn('Unhandled SyncAction model — not cached', undefined, {
                modelName: action.modelName,
              });
            }
            break;
          }
          // Favorites and reminders belong to one user, exactly like
          // notifications. The server already drops other members' rows
          // (`dropForeignUserRows`); this re-checks so a colleague starring a
          // project or setting a reminder can never land in this user's pools.
          // Deletes keyed by id match nothing foreign here.
          if ((modelName === 'Favorite' || modelName === 'IssueReminder') && act !== 'D') {
            const owner = (data as { userId?: string } | null)?.userId;
            if (owner && owner !== userStore.currentUserId) {
              break;
            }
          }
          if (modelName === 'Team') {
            if (act === 'D') {
              // The server sends nothing for the rows inside the team. Applied
              // here, in stream order, so an issue moved out earlier in the
              // batch survives.
              deletedTeamIds.add(modelId);
              for (const table of TEAM_SCOPED_TABLES) {
                for (const [id, row] of staged.get(table) ?? []) {
                  if ((row as { teamId?: string } | null)?.teamId === modelId) {
                    stage(table, id, null);
                  }
                }
              }
              for (const issueId of this.stores.removeTeamData(modelId)) {
                dropIssueDependents(issueId);
              }
            } else if (act !== 'I' && data && !teamStore.pool.has(modelId)) {
              // A team this client was not shown before (it was private, or in
              // the trash). Its contents predate the cursor.
              visibilityChanged = true;
            }
          }
          if (modelName === 'Project') {
            const row = data as { archivedAt?: unknown; hidden?: true; trashed?: boolean } | null;
            const held = projectStore.pool.has(modelId);
            if (act === 'D') {
              // `hidden`: the project still exists but this user lost sight of
              // it, so its updates, milestones and documents must go as well.
              visibilityChanged ||= held && row?.hidden === true;
            } else if (act !== 'I' && row && !held && !row.archivedAt && !row.trashed) {
              // Like an unknown team: newly visible, and its contents predate
              // the cursor.
              visibilityChanged = true;
            }
          }
          cached.apply(this.stores, act, modelId, data);
          if (act === 'D' || data) {
            stage(cached.table, modelId, act === 'D' ? null : (data as object));
          }
          break;
        }
      }
    }

    // Persist to IndexedDB so real-time updates survive a page refresh
    const written = await db.transaction(
      'rw',
      [
        db.teams,
        db.users,
        db.workflowStates,
        db.issueLabels,
        db.issues,
        db.cycles,
        db.documents,
        db.initiatives,
        db.initiativeProjects,
        db.projects,
        db.projectMilestones,
        db.projectUpdates,
        db.customViews,
        db.notifications,
        db.issueRelations,
        db.issueTemplates,
        db.customFieldDefinitions,
        db.customFieldValues,
        db.favorites,
        db.issueReminders,
        db.organizations,
        db.organizationMembers,
        db.syncMetadata,
      ],
      async () => {
        if (!(await this.mayWriteCache())) {
          return false;
        }
        // Mirror the cascades Postgres performs without telling anyone. First,
        // so that whatever the batch staged afterwards for the same rows wins.
        for (const teamId of deletedTeamIds) {
          for (const table of TEAM_SCOPED_TABLES) {
            await db[table].where('teamId').equals(teamId).delete();
          }
        }
        if (deletedIssueIds.size > 0) {
          const ids = [...deletedIssueIds];
          await db.customFieldValues.where('issueId').anyOf(ids).delete();
          await db.issueRelations.where('issueId').anyOf(ids).delete();
          await db.issueRelations.where('relatedIssueId').anyOf(ids).delete();
          await db.issueReminders.where('issueId').anyOf(ids).delete();
        }
        // Replace each affected issue's value rows: delete the stale set by
        // issueId index, then bulkPut the fresh list.
        for (const [issueId, values] of customFieldValueReplaces) {
          await db.customFieldValues.where('issueId').equals(issueId).delete();
          if (values.length > 0) {
            await db.customFieldValues.bulkPut(
              values as Parameters<typeof db.customFieldValues.bulkPut>[0],
            );
          }
        }
        for (const [table, rows] of staged) {
          const puts: object[] = [];
          for (const [id, row] of rows) {
            if (row) {
              puts.push(row);
              continue;
            }
            await db[table].delete(id);
            if (table === 'customFieldDefinitions') {
              await db.customFieldValues.where('definitionId').equals(id).delete();
            }
          }
          if (puts.length > 0) {
            // The model name chose both the table and the row's shape; nothing
            // relates the two at the type level.
            await (db[table] as unknown as Table<object, string>).bulkPut(puts);
          }
        }
        // Not past an action that calls for a reload: if the tab closes before
        // the reload succeeds, the next one has to be told again.
        if (cursor && !visibilityChanged) {
          await db.syncMetadata.put({ key: 'lastSyncId', value: cursor });
        }
        return true;
      },
    );

    if (written && visibilityChanged) {
      this.scheduleRebootstrap();
    }
    return written;
  }

  /**
   * Re-fetch the whole snapshot after what this user may see changed: their own
   * team membership, or a hidden team becoming visible.
   *
   * The server narrows bootstrap, delta and the live stream to what the
   * caller may see (private teams, guest scope). Joining a private team makes
   * its history visible, and that history predates every cursor this client
   * holds, so no delta can replay it; leaving one leaves rows behind that the
   * server will never send a delete for. Deferred to a fresh task because
   * `applyActions` runs under the same lock the bootstrap's write phase takes.
   */
  private scheduleRebootstrap(): void {
    if (this.stopped) {
      return;
    }
    this.bootstrapOwed = true;
    setTimeout(() => {
      void this.deltaSync();
    }, 0);
  }

  private setupWebSocket() {
    const unsub1 = this.wsClient.onMessage(async msg => {
      if (msg.cmd === 'sync') {
        try {
          await this.applyLive(msg.sync);
        } catch (err) {
          // A failed Dexie flush here used to surface as an unhandled
          // rejection with no context. The delta cursor has not moved past the
          // batch, so the next delta re-delivers it — log and move on.
          log.error('Failed to apply live sync batch', err);
        }
      } else if (msg.cmd === 'resync') {
        // Server lost messages (typically after a Redis subscriber blip).
        // Re-run delta from our cursor to pull whatever the WS dropped.
        // Stagger the request with a small jitter so a fleet-wide hint
        // doesn't trigger a thundering herd against /api/sync/delta.
        const jitterMs = Math.floor(Math.random() * 500);
        if (this.resyncJitterTimer) {
          clearTimeout(this.resyncJitterTimer);
        }
        this.resyncJitterTimer = setTimeout(() => {
          this.resyncJitterTimer = null;
          if (this.stopped) {
            return;
          }
          void this.deltaSync();
        }, jitterMs);
      }
    });

    const unsub2 = this.wsClient.onStatusChange(connected => {
      const { syncStore } = this.stores;
      syncStore.setWsConnected(connected);
      // With nothing loaded yet the error state stands until a sync clears it.
      if (!this.bootstrapOwed) {
        syncStore.setStatus(connected ? 'connected' : 'offline');
      }
      if (connected) {
        // Catch up on any missed actions
        this.deltaSync();
        this.scheduleFollowUpDelta();
      }
    });

    this.wsUnsubscribers.push(unsub1, unsub2);
    this.wsClient.connect();
  }

  /**
   * Schedule one follow-up delta-sync ~800ms after a (re)connect or a
   * fullBootstrap. Redis pub/sub only delivers messages published after
   * this client's SUBSCRIBE completes — it has no replay — and the delta
   * endpoint's commit-order fence excludes a row until its transaction has
   * settled. An action committing right around connect time can therefore be
   * neither delta'd (its tx hadn't settled at the delta read) nor pushed
   * (published before the subscribe), leaving it invisible until the next
   * reconnect. Re-running delta a short debounce later (once the tx has
   * settled) closes that gap. `COMMIT_WATERMARK_LAG_MS` is reused purely as
   * that client-side settle delay — the server no longer applies a wall-clock
   * watermark. Coalesced like `handleTransactionDrained` so rapid reconnects
   * collapse to a single follow-up.
   */
  private scheduleFollowUpDelta = () => {
    if (this.stopped) {
      return;
    }
    if (this.connectFollowUpTimer) {
      clearTimeout(this.connectFollowUpTimer);
    }
    this.connectFollowUpTimer = setTimeout(() => {
      this.connectFollowUpTimer = null;
      if (this.stopped) {
        return;
      }
      void this.deltaSync();
    }, COMMIT_WATERMARK_LAG_MS + 300);
  };

  /**
   * Coalesce drain notifications into a single delta-sync a short settle delay
   * (`COMMIT_WATERMARK_LAG_MS`) after the last drain. By the time this fires
   * the drained mutation's transaction has settled, so the next delta's
   * commit-order fence includes its SyncAction even if the WS broadcast was
   * lost in a reconnect handshake gap.
   */
  private handleTransactionDrained = () => {
    if (this.stopped) {
      return;
    }
    if (this.drainedRetryTimer) {
      clearTimeout(this.drainedRetryTimer);
    }
    this.drainedRetryTimer = setTimeout(() => {
      this.drainedRetryTimer = null;
      void this.deltaSync();
    }, COMMIT_WATERMARK_LAG_MS + 100);
  };

  private readCursor = () => this.stores.syncStore.lastSyncId;

  /** Kept until a delta succeeds, however long the connection is down. */
  private handleWriteUnconfirmed = (event: Event) => {
    const { since } = (event as CustomEvent<WriteUnconfirmedDetail>).detail;
    const from = since ?? this.readCursor();
    const owed = this.replay?.from;
    this.replay = { from: owed !== undefined && compareCursor(owed, from) < 0 ? owed : from };
    // The same settle delay: the rollback comes right after this event.
    this.handleTransactionDrained();
  };

  private handleOnline = () => {
    const { syncStore } = this.stores;
    syncStore.setStatus('syncing');
    this.deltaSync();
    this.wsClient.reconnectNow();
  };

  private handleOffline = () => {
    this.stores.syncStore.setStatus('offline');
  };
}
