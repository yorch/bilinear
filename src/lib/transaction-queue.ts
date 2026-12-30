import { type DBPendingTransaction, db } from './db';
import { gql } from './graphql';
import { createClientLogger } from './logger';
import { QUEUED_MUTATION_TIMEOUT_MS } from './sync-config';

const log = createClientLogger('TransactionQueue');

export interface Transaction {
  createdAt: number;
  id: string;
  /** Added to `variables.input` when the write goes out late; see `isLate`. */
  lateInput?: Record<string, unknown>;
  mutation: string;
  orgId: string;
  retryCount: number;
  tabId?: string;
  userId: string;
  variables: Record<string, unknown>;
}

interface Callbacks {
  /**
   * The server refused the write for good. `variables` are the ones it was
   * queued with; for a create they also carry the edits made to the unsaved row
   * since (see `dropWritesTo`).
   */
  onError?: (err: Error, variables: Record<string, unknown>) => void;
  onSuccess?: (result: unknown) => void;
}

interface ActiveSession {
  orgId: string;
  userId: string;
}

const MAX_RETRIES = 3;
const RETRY_DELAYS_MS = [1_000, 3_000, 10_000];
/** How soon to try again when a write bounced on a session we could not renew. */
const UNAUTHENTICATED_RETRY_MS = 15_000;
/**
 * Mutations the server may receive twice without harm. They set fields to given
 * values, or (`issueCreate`) return the existing row for an id already used.
 * Anything not listed counts as unsafe: a second relation or a second "not
 * found" for a delete is worse than asking the user to try again.
 */
const REPEATABLE_MUTATIONS = new Set([
  'documentUpdate',
  'issueCreate',
  'issueUpdate',
  'issuesBulkUpdate',
]);
/** A write is normally sent at once. One this old was held up, or is a replay. */
const LATE_AFTER_MS = 5_000;

/**
 * Module-scoped singleton state. All `TransactionQueue` instances share the
 * same in-memory FIFO and IndexedDB-persisted backing store. Each enqueue
 * writes to IndexedDB before processing so a page reload (or crash) preserves
 * the pending mutations; `hydrate()` (called once at app boot) re-loads them
 * and resumes draining.
 *
 * Rows carry the `orgId`/`userId` they were enqueued under and are only ever
 * sent while that exact session is active, so a sign-out + sign-in on the same
 * browser never replays one user's mutations under another's cookies. Hydrating
 * deletes other users' persisted rows. The same user's rows for another
 * workspace stay put until they come back to it: signing in again after an
 * expired session may land on a different workspace first.
 *
 * Tabs share the table, so each row names the tab that sends it (`tabId`), and
 * `hydrate()` takes over only rows whose tab is gone. Two tabs would otherwise
 * both send the same write. Every tab watches every other one's lock, so the
 * writes of a tab that closes go out from whichever is still open.
 *
 * An expired session never drops a write: the queue pauses and the persisted
 * rows replay after the user signs in again.
 *
 * Callbacks live in-memory only — they hold component-scoped closures
 * (`optimisticUpdate` rollback, toast on error) that don't survive a reload.
 * Re-hydrated transactions are processed without callbacks; on permanent
 * failure they go to the default error handler. The optimistic store mutation already
 * persisted to IndexedDB will reconcile via the WebSocket SyncAction stream
 * when the server confirms (or be corrected on the next deltaSync if it
 * doesn't).
 */
const queue: Transaction[] = [];
const callbackMap = new Map<string, Callbacks>();
/**
 * Writes this page has finished with. `hydrate()` reads the table while the queue
 * is being sent, so what it read may have gone out by the time it is used.
 */
const finished = new Set<string>();
let processing = false;
let hydrated = false;
let activeSession: ActiveSession | null = null;
/** Signed out: this page has no session to stamp new writes with. */
let closed = false;
/** Session lapsed: accept and persist writes, send nothing. */
let paused = false;
let authRetryTimer: ReturnType<typeof setTimeout> | null = null;
/** The write at the head since its first send, across its retries. */
let sending: { cursor?: string; id: string; timedOut: boolean } | null = null;
/** Reads the delta cursor; see `setCursorSource`. */
let cursorSource: (() => string) | null = null;

/**
 * Fired when a write is given up on although the server may have committed it.
 * `since` is the delta cursor from before it was first sent: what this client has
 * received since then may include the write, which the rollback just undid.
 */
export const WRITE_UNCONFIRMED_EVENT = 'bilinear:write-unconfirmed';
export interface WriteUnconfirmedDetail {
  since?: string;
}

const TAB_LOCK_PREFIX = 'bilinear:queue-tab:';
const CLAIM_LOCK = 'bilinear:queue-claim';
/** Each new tab posts its id here, once it holds its lock. */
const TAB_CHANNEL = 'bilinear:queue-tabs';
let tabChannel: BroadcastChannel | null = null;
let tabId: string | undefined;
/** Settles once this tab's own lock is held, which is what says it is alive. */
let tabRegistered: Promise<void> | null = null;
/** Other tabs whose closing this one is waiting for. */
const watchedTabs = new Set<string>();
// Notified whenever the queue's contents change (enqueue, drain, drop) so
// `usePending()` can re-render rows with an in-flight write indicator.
const queueListeners = new Set<() => void>();
// Cached so getPendingIds() returns a stable reference between changes —
// useSyncExternalStore requires this to avoid re-rendering every commit.
let cachedPendingIds: Set<string> | null = null;

function notifyQueueChanged(): void {
  cachedPendingIds = null;
  for (const listener of queueListeners) {
    listener();
  }
}

/** The input object of a mutation, or an empty one. */
function inputOf(variables: Record<string, unknown>): Record<string, unknown> {
  const { input } = variables;
  return typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
}

/** The id a create gives its new row; undefined for every other mutation. */
function createdId(variables: Record<string, unknown>): string | undefined {
  const { id } = inputOf(variables);
  return variables.id === undefined && typeof id === 'string' ? id : undefined;
}

/** True when sending `tx` a second time cannot apply it twice. */
function isRepeatable({ mutation, variables }: Transaction): boolean {
  const field = /^\s*mutation[^{]*\{\s*(\w+)/.exec(mutation)?.[1];
  if (!field || !REPEATABLE_MUTATIONS.has(field)) {
    return false;
  }
  return field !== 'issueCreate' || createdId(variables) !== undefined;
}

/**
 * Every row a transaction writes: `id`, `ids`, or the client-generated
 * `input.id` of a create.
 */
function idsFromVariables(variables: Record<string, unknown>): string[] {
  const ids: string[] = [];
  if (typeof variables.id === 'string') {
    ids.push(variables.id);
  }
  const created = createdId(variables);
  if (created) {
    ids.push(created);
  }
  if (Array.isArray(variables.ids)) {
    for (const v of variables.ids) {
      if (typeof v === 'string') {
        ids.push(v);
      }
    }
  }
  return ids;
}
// Fallback error surface for permanent failures with no per-call onError —
// rehydrated transactions (callbacks don't survive reload) and enqueue sites
// that omit callbacks would otherwise fail silently. Registered by
// SyncProvider so the message can be localized.
let defaultErrorHandler: Callbacks['onError'] | null = null;

/**
 * Queues GraphQL mutations and processes them serially with IndexedDB
 * persistence. On permanent failure, calls onError so the caller can roll back
 * optimistic changes.
 */
export class TransactionQueue {
  enqueue(
    mutation: string,
    variables: Record<string, unknown>,
    callbacks?: Callbacks,
    { lateInput }: Pick<Transaction, 'lateInput'> = {},
  ): string {
    const tx: Transaction = {
      createdAt: Date.now(),
      id: crypto.randomUUID(),
      ...(lateInput && { lateInput }),
      mutation,
      orgId: activeSession?.orgId ?? '',
      retryCount: 0,
      tabId,
      userId: activeSession?.userId ?? '',
      variables,
    };
    if (closed) {
      // A component of the signed-out user, still mounted while the page
      // navigates away. There is nobody left to send this as.
      log.warn('enqueue after sign-out, ignored');
      return tx.id;
    }
    if (!activeSession) {
      // The session is resolved asynchronously at boot, so a very early write
      // can get here first. It waits, unstamped, for `setActiveSession`.
      log.warn('enqueue before setActiveSession');
    }
    queue.push(tx);
    if (callbacks) {
      callbackMap.set(tx.id, callbacks);
    }
    notifyQueueChanged();
    void persist(tx).then(() => {
      void processNext();
    });
    return tx.id;
  }

  /**
   * Bind the queue to a session and start sending its writes. Anything in
   * memory for a different session is let go (its persisted row, if any, is
   * `hydrate()`'s business).
   */
  static setActiveSession(session: ActiveSession): void {
    const previous = activeSession;
    activeSession = { orgId: session.orgId, userId: session.userId };
    closed = false;
    paused = false;
    void registerTab();
    if (previous && !belongsTo(previous, activeSession)) {
      hydrated = false;
    }
    let changed = false;
    for (const tx of [...queue]) {
      if (!tx.userId) {
        tx.orgId = session.orgId;
        tx.tabId = tabId;
        tx.userId = session.userId;
        void persist(tx);
      } else if (!belongsTo(tx, activeSession)) {
        removeFromMemory(tx.id);
        callbackMap.delete(tx.id);
        changed = true;
      }
    }
    if (changed) {
      notifyQueueChanged();
    }
    void processNext();
  }

  /**
   * Stop sending but keep accepting writes: the session lapsed and the user is
   * on their way to sign in again. `setActiveSession` resumes.
   */
  static pause(): void {
    paused = true;
  }

  /** Unsent writes in this tab, including those `getPendingIds` has no id for. */
  static pendingCount(): number {
    return queue.length;
  }

  /**
   * Ids (`variables.id`, `variables.ids`, a create's `input.id`) in the queue —
   * i.e. rows with an unconfirmed optimistic write. Used to render a
   * pending-write indicator; a false negative (mutation shapes that don't
   * carry `id`/`ids`) just means no dot, never a stuck one.
   */
  static getPendingIds(): Set<string> {
    if (!cachedPendingIds) {
      cachedPendingIds = new Set<string>();
      for (const tx of queue) {
        for (const id of idsFromVariables(tx.variables)) {
          cachedPendingIds.add(id);
        }
      }
    }
    return cachedPendingIds;
  }

  /** Subscribe to queue-content changes (enqueue, drain, drop). Returns an unsubscribe fn. */
  static subscribe(listener: () => void): () => void {
    queueListeners.add(listener);
    return () => {
      queueListeners.delete(listener);
    };
  }

  /**
   * Tell the queue where to read the delta cursor, so that a write whose outcome
   * stays unknown can be looked up in everything received since it was sent.
   */
  static setCursorSource(source: (() => string) | null): void {
    cursorSource = source;
  }

  /** Register the fallback surface for permanent failures without onError. */
  static setDefaultErrorHandler(handler: NonNullable<Callbacks['onError']> | null): void {
    defaultErrorHandler = handler;
  }

  /**
   * Sign-out. Forgets the session and everything held in memory for it, so
   * nothing it queued can go out under the next user's cookies. Persisted rows
   * are left for their owner to replay on their next sign-in.
   */
  static clearActiveSession(): void {
    activeSession = null;
    closed = true;
    hydrated = false;
    queue.length = 0;
    // The callbacks reference component closures that are about to unmount.
    callbackMap.clear();
    notifyQueueChanged();
  }

  /**
   * Throw away every unsent write of the active session, on disk too. For
   * leaving a workspace deliberately, which the UI warns about first.
   */
  static async discardPending(): Promise<void> {
    const session = activeSession;
    TransactionQueue.clearActiveSession();
    if (!session) {
      return;
    }
    for (const tx of readHandovers()) {
      if (belongsTo(tx, session)) {
        dropHandover(tx.id);
      }
    }
    try {
      await db.pendingTransactions
        .where('[orgId+userId]')
        .equals([session.orgId, session.userId])
        .delete();
    } catch (err) {
      log.warn('Discard failed', err);
    }
  }

  /**
   * Load pending transactions from IndexedDB (carried over from a previous
   * session) and resume draining. Filters to the active session via the
   * compound `[orgId+userId]` index; other users' rows are deleted, never
   * replayed, and rows an open tab is still sending are left to it. Idempotent
   * on success; transient Dexie failures leave `hydrated` clear so a later boot
   * can retry.
   */
  static async hydrate(session: ActiveSession): Promise<void> {
    if (hydrated) {
      return;
    }
    let mine: DBPendingTransaction[];
    let foreign: DBPendingTransaction[];
    try {
      mine = await claimRows(session);
      foreign = await db.pendingTransactions
        .where('[orgId+userId]')
        .notEqual([session.orgId, session.userId])
        .toArray();
    } catch (err) {
      log.warn('Hydrate failed', err);
      return;
    }
    if (!activeSession || !belongsTo(activeSession, session)) {
      // The session ended while Dexie was reading.
      return;
    }
    hydrated = true;

    // These predate anything enqueued in this page, so they go out first.
    const restored: Transaction[] = [];
    for (const row of mine) {
      // StrictMode double-mount can hydrate twice in quick succession; skip
      // rows already in-memory, or sent since they were read.
      if (finished.has(row.id) || queue.some(t => t.id === row.id)) {
        continue;
      }
      // Reset retry count: a reload typically means a long gap during which
      // the network may have recovered, so give a fresh budget.
      restored.push({ ...row, retryCount: 0 });
    }
    // Behind the head when it is already being sent.
    queue.splice(processing ? 1 : 0, 0, ...restored);
    const otherUsers = foreign.filter(r => r.userId !== session.userId);
    if (otherUsers.length > 0) {
      try {
        await db.pendingTransactions.bulkDelete(otherUsers.map(r => r.id));
      } catch (err) {
        log.warn('Stale-row cleanup failed', err);
      }
    }
    if (queue.length > 0) {
      notifyQueueChanged();
      void processNext();
    }
  }

  /** Test-only: reset singleton state. */
  static __reset() {
    queue.length = 0;
    callbackMap.clear();
    finished.clear();
    queueListeners.clear();
    cachedPendingIds = null;
    processing = false;
    hydrated = false;
    activeSession = null;
    closed = false;
    paused = false;
    sending = null;
    cursorSource = null;
    onlineListenerRegistered = false;
    tabId = undefined;
    tabRegistered = null;
    watchedTabs.clear();
    tabChannel?.close();
    tabChannel = null;
    if (authRetryTimer) {
      clearTimeout(authRetryTimer);
      authRetryTimer = null;
    }
  }
}

function belongsTo(tx: ActiveSession, session: ActiveSession): boolean {
  return tx.orgId === session.orgId && tx.userId === session.userId;
}

/**
 * Drop one transaction from the in-memory queue. By id, not `shift()`: the
 * queue can be emptied and refilled for another session while a request is in
 * flight. Returns false when it was no longer there.
 */
function removeFromMemory(id: string): boolean {
  const index = queue.findIndex(t => t.id === id);
  if (index === -1) {
    return false;
  }
  queue.splice(index, 1);
  return true;
}

function webLocks(): LockManager | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.locks;
}

/** Hold a lock for as long as this page lives, so other tabs can tell it does. */
function registerTab(): Promise<void> {
  const locks = webLocks();
  if (!locks) {
    return Promise.resolve();
  }
  tabId ??= crypto.randomUUID();
  const name = TAB_LOCK_PREFIX + tabId;
  tabRegistered ??= new Promise<void>(resolve => {
    locks
      .request(name, () => {
        resolve();
        announceTab();
        return new Promise<never>(() => {});
      })
      .catch(() => resolve());
  });
  return tabRegistered;
}

/**
 * Tell the open tabs about this one, and hear about later ones. Only once the
 * lock is held: a tab told earlier could take the lock first and conclude that
 * this one is gone.
 */
function announceTab(): void {
  if (tabChannel || typeof BroadcastChannel === 'undefined') {
    return;
  }
  tabChannel = new BroadcastChannel(TAB_CHANNEL);
  tabChannel.onmessage = event => {
    if (typeof event.data === 'string') {
      adoptWhenClosed(event.data);
    }
  };
  tabChannel.postMessage(tabId);
}

/**
 * The session's stored writes that are this tab's to send, oldest first. Rows
 * left by a closed tab become this tab's; the claim lock keeps two tabs starting
 * together from both taking them.
 */
async function claimRows(session: ActiveSession): Promise<DBPendingTransaction[]> {
  const read = () =>
    db.pendingTransactions
      .where('[orgId+userId]')
      .equals([session.orgId, session.userId])
      .sortBy('createdAt');
  const locks = webLocks();
  if (!locks) {
    await finishHandovers();
    return read();
  }
  await registerTab();
  const claim = async (): Promise<DBPendingTransaction[]> => {
    // Under the lock too: a slower tab would store again what this one has sent.
    await finishHandovers();
    const { held = [] } = await locks.query();
    // A tab holds its own lock exclusively; the ones watching it, shared.
    const open = new Set(held.filter(l => l.mode === 'exclusive').map(l => l.name));
    const rows: DBPendingTransaction[] = [];
    for (const row of await read()) {
      if (!row.tabId || row.tabId === tabId || !open.has(TAB_LOCK_PREFIX + row.tabId)) {
        rows.push(row);
      }
    }
    for (const name of open) {
      if (name?.startsWith(TAB_LOCK_PREFIX) && name !== TAB_LOCK_PREFIX + tabId) {
        adoptWhenClosed(name.slice(TAB_LOCK_PREFIX.length));
      }
    }
    // `update`, not `put`: it must not bring back a row deleted meanwhile.
    const taken = rows.filter(row => row.tabId !== tabId);
    await Promise.all(taken.map(row => db.pendingTransactions.update(row.id, { tabId })));
    return rows.map(row => ({ ...row, tabId }));
  };
  // The cast is lib.dom typing `request` as returning the promise unflattened.
  return (await locks.request(CLAIM_LOCK, claim)) as DBPendingTransaction[];
}

/** Take over whatever another tab has left unsent when it closes. */
function adoptWhenClosed(otherTab: string): void {
  if (watchedTabs.has(otherTab)) {
    return;
  }
  watchedTabs.add(otherTab);
  webLocks()
    ?.request(TAB_LOCK_PREFIX + otherTab, { mode: 'shared' }, () => {
      watchedTabs.delete(otherTab);
    })
    .then(() => {
      if (activeSession) {
        hydrated = false;
        return TransactionQueue.hydrate(activeSession);
      }
    })
    .catch(err => log.warn('Taking over a closed tab failed', err));
}

/**
 * A refused create takes the writes queued behind it along: its row never
 * existed, so each would only fail with "not found". Field edits are folded into
 * the create's own input first, for `onError` to hand back to the user.
 */
async function dropWritesTo(rejected: Transaction): Promise<void> {
  const id = createdId(rejected.variables);
  if (!id) {
    return;
  }
  const input = inputOf(rejected.variables);
  const settled: Promise<void>[] = [];
  for (const tx of [...queue]) {
    const { ids } = tx.variables;
    const inBatch = Array.isArray(ids) && ids.includes(id);
    if (tx.variables.id === id || inBatch) {
      Object.assign(input, inputOf(tx.variables));
    }
    if (inBatch && ids.length > 1) {
      tx.variables = { ...tx.variables, ids: ids.filter(other => other !== id) };
      settled.push(persist(tx));
      continue;
    }
    // A sub-issue of the refused row stays: it is new text of its own, and its
    // own refusal hands it back.
    const { parentId: _parentId, ...rest } = inputOf(tx.variables);
    if (inBatch || [...Object.values(tx.variables), ...Object.values(rest)].includes(id)) {
      finished.add(tx.id);
      removeFromMemory(tx.id);
      callbackMap.delete(tx.id);
      settled.push(unpersist(tx.id));
    }
  }
  await Promise.all(settled);
}

/**
 * A page that is closed or reloaded does not get to finish an IndexedDB write, and
 * leaving is when the last edit is saved. So each write is also here, which is
 * synchronous, until IndexedDB has it.
 */
const HANDOVER_PREFIX = 'bilinear:queue-write:';

function handOver(tx: Transaction): void {
  try {
    localStorage.setItem(HANDOVER_PREFIX + tx.id, JSON.stringify(tx));
  } catch {
    // Full or not available: IndexedDB alone, as good as it gets.
  }
}

function dropHandover(id: string): void {
  try {
    localStorage.removeItem(HANDOVER_PREFIX + id);
  } catch {
    // Not available, so there is nothing to remove.
  }
}

function readHandovers(): Transaction[] {
  const found: Transaction[] = [];
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(HANDOVER_PREFIX)) {
        found.push(JSON.parse(localStorage.getItem(key) ?? '') as Transaction);
      }
    }
  } catch (err) {
    log.warn('Reading unfinished writes failed', err);
  }
  return found;
}

/** Stores what closed tabs could not. A tab that is open finishes its own. */
async function finishHandovers(): Promise<void> {
  const left = readHandovers().filter(tx => !queue.some(own => own.id === tx.id));
  if (left.length === 0) {
    return;
  }
  const { held = [] } = (await webLocks()?.query()) ?? {};
  const open = new Set(held.filter(l => l.mode === 'exclusive').map(l => l.name));
  for (const tx of left) {
    if (!(tx.tabId && open.has(TAB_LOCK_PREFIX + tx.tabId))) {
      await db.pendingTransactions.put(tx);
      dropHandover(tx.id);
    }
  }
}

async function persist(tx: Transaction): Promise<void> {
  handOver(tx);
  try {
    await db.pendingTransactions.put(tx);
    dropHandover(tx.id);
  } catch (err) {
    // If IndexedDB is unavailable (private browsing quota, schema mismatch),
    // fall through and process from memory only. Reload-survival is lost but
    // the in-flight retry loop still works.
    log.warn('Persist failed', err);
  }
}

async function unpersist(id: string): Promise<void> {
  dropHandover(id);
  try {
    await db.pendingTransactions.delete(id);
  } catch (err) {
    log.warn('Unpersist failed', err);
  }
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/**
 * True only when the browser itself reports it is offline
 * (`navigator.onLine === false`) at the moment of failure. This is the ONLY
 * case that must never count toward the permanent-failure budget and never
 * roll back — the write is still valid, just undeliverable right now, and
 * draining resumes automatically via the `'online'` listener below.
 *
 * Deliberately NOT included here: a fetch rejection (`TypeError`, "Failed to
 * fetch", etc.) or a 5xx/429 HTTP response while the browser reports itself
 * online. Those mean the server (or some hop in front of it) is reachable
 * but erroring — a real, if hopefully transient, condition on THIS specific
 * mutation, not proof the user is disconnected. Treating them the same as
 * true offline previously caused a persistently-failing mutation (e.g. an
 * unhandled resolver exception that always 500s) to retry forever on a
 * fixed short delay, without ever counting toward `MAX_RETRIES` — since
 * `processNext` only ever drains `queue[0]`, that single bad
 * transaction blocked the entire FIFO for every other queued mutation,
 * indefinitely, with no rollback and no user-visible error. Excluding them
 * here routes them through the normal bounded `RETRY_DELAYS_MS`/`MAX_RETRIES`
 * path below, so they eventually become permanent (shift/unpersist/
 * rollback/onError) and unblock the queue instead of stalling it forever.
 *
 * Genuine GraphQL application errors are already flagged `permanent: true`
 * where they're thrown (see `processNext`) and are excluded here too, so
 * they always go through the bounded path regardless of connectivity.
 */
function isTransportFailure(error: Error & { permanent?: boolean }): boolean {
  if (error.permanent) {
    return false;
  }
  return isOffline();
}

// Re-kick the drain the moment the browser reports connectivity back.
// Registered once at module scope (guarded for SSR/non-DOM) rather than
// per-instance so multiple `TransactionQueue` mounts never accumulate
// duplicate 'online' listeners — every instance shares this one module-
// scoped queue/drain loop anyway.
let onlineListenerRegistered = false;
function ensureOnlineListenerRegistered(): void {
  if (onlineListenerRegistered || typeof window === 'undefined') {
    return;
  }
  onlineListenerRegistered = true;
  window.addEventListener('online', () => {
    void processNext();
  });
}

async function processNext(): Promise<void> {
  // No session, no send: the cookies may already belong to someone else.
  if (processing || paused || !activeSession || queue.length === 0) {
    return;
  }
  ensureOnlineListenerRegistered();
  if (isOffline()) {
    // Don't burn a doomed-to-fail fetch while the browser reports us
    // offline — stay paused. The 'online' listener above re-kicks the
    // drain the moment connectivity returns.
    return;
  }
  processing = true;

  const tx = queue[0];
  if (sending?.id !== tx.id) {
    sending = { cursor: cursorSource?.(), id: tx.id, timedOut: false };
  }
  const attempt = sending;
  try {
    const result = await gql(tx.mutation, variablesToSend(tx), {
      timeoutMs: QUEUED_MUTATION_TIMEOUT_MS,
    });
    if (result.errors?.length) {
      const firstError = result.errors[0] as {
        message: string;
        extensions?: { code?: string };
      };
      // A `RATELIMITED` error is the one GraphQL application error the server
      // explicitly says to retry — route it through the bounded
      // RETRY_DELAYS_MS path (like a transient 5xx), not the permanent-drop
      // path. Without this it was tagged `permanent: true` and dequeued
      // immediately: the optimistic state it applied was never rolled back and
      // never confirmed, so the mutation silently vanished. Every other code
      // (FORBIDDEN / NOT_FOUND / BAD_USER_INPUT / …) is a real rejection that
      // retrying can't fix, so it stays permanent. A RATELIMITED that keeps
      // failing still becomes permanent once `retryCount` hits MAX_RETRIES.
      const retryable = firstError.extensions?.code === 'RATELIMITED';
      throw Object.assign(new Error(firstError.message), {
        permanent: !retryable,
        unauthenticated: firstError.extensions?.code === 'UNAUTHENTICATED',
      });
    }
    // Signal a successful drain so SyncManager can schedule a delta-sync
    // catch-up past the server's commit-watermark window. Without this,
    // a mutation that drains while WS is in the middle of its handshake
    // can land in the Redis broadcast gap (pub/sub has no replay) and
    // the just-emitted SyncAction is invisible to this client until the
    // next WS push. Best-effort: skip on SSR / non-DOM environments.
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('bilinear:transaction-drained'));
    }
    finished.add(tx.id);
    removeFromMemory(tx.id);
    notifyQueueChanged();
    await unpersist(tx.id);
    const cb = callbackMap.get(tx.id);
    callbackMap.delete(tx.id);
    processing = false;
    // The server mutation already succeeded — everything past this point
    // is best-effort notification. Run onSuccess in its own try/catch,
    // OUTSIDE the block that guards the network call: onSuccess typically
    // runs MobX mutations that can throw, and if that exception propagated
    // into the outer catch below, it would be misclassified as a failed
    // mutation — bumping retryCount and re-persisting an already-succeeded
    // tx, which `hydrate()` would then replay as a duplicate server
    // mutation on the next reload.
    try {
      cb?.onSuccess?.(result.data);
    } catch (err) {
      log.error('onSuccess callback threw after a successful mutation; not retrying', err);
    }
    if (queue.length > 0) {
      void processNext();
    }
    return;
  } catch (err) {
    const error = err as Error & { permanent?: boolean; unauthenticated?: boolean };

    if (!queue.includes(tx)) {
      // The session ended while this was in flight. Its persisted row waits for
      // its owner; carry on with whatever the queue holds now.
      processing = false;
      void processNext();
      return;
    }

    if (error.unauthenticated) {
      // `gql` already tried to renew the session. Nothing is wrong with the
      // write itself, so it stays at the head: either the page is on its way to
      // sign-in, or renewal was unreachable and is worth another go shortly.
      processing = false;
      authRetryTimer ??= setTimeout(() => {
        authRetryTimer = null;
        void processNext();
      }, UNAUTHENTICATED_RETRY_MS);
      return;
    }

    // No answer in time. The server may still have committed the write, so only
    // one that can be repeated goes out again.
    const timedOut = error.name === 'TimeoutError';
    attempt.timedOut ||= timedOut;
    const giveUp = timedOut && !isRepeatable(tx);

    if (!giveUp && isTransportFailure(error)) {
      // Genuinely offline: never counts toward the permanent-drop budget
      // and never rolls back — the write is still valid, just undeliverable
      // right now. `retryCount` (and the persisted row) are left untouched
      // so a later genuine application error still gets its full retry
      // budget. Fully pause; resume is driven by the 'online' listener
      // above (or the next enqueue, which also re-kicks the drain).
      processing = false;
      return;
    }

    const isPermanent = giveUp || error.permanent || tx.retryCount >= MAX_RETRIES;

    if (isPermanent) {
      finished.add(tx.id);
      removeFromMemory(tx.id);
      await dropWritesTo(tx);
      notifyQueueChanged();
      await unpersist(tx.id);
      const cb = callbackMap.get(tx.id);
      callbackMap.delete(tx.id);
      processing = false;
      if (attempt.timedOut && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent<WriteUnconfirmedDetail>(WRITE_UNCONFIRMED_EVENT, {
            detail: { since: attempt.cursor },
          }),
        );
      }
      (cb?.onError ?? defaultErrorHandler)?.(error, tx.variables);
    } else {
      tx.retryCount++;
      // Persist the bumped count for same-session continuity. `hydrate()`
      // resets to 0 on reload — see its docstring for the rationale.
      await persist(tx);
      const delay = RETRY_DELAYS_MS[tx.retryCount - 1] ?? 10_000;
      await sleep(delay);
      processing = false;
    }
    if (queue.length > 0) {
      void processNext();
    }
  }
}

/** Others may have written in the meantime, which `lateInput` allows for. */
function isLate(tx: Transaction): boolean {
  return Date.now() - tx.createdAt > LATE_AFTER_MS;
}

function variablesToSend(tx: Transaction): Record<string, unknown> {
  return tx.lateInput && isLate(tx)
    ? { ...tx.variables, input: { ...inputOf(tx.variables), ...tx.lateInput } }
    : tx.variables;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
