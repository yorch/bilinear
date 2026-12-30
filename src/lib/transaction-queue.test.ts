import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFakeAbortTimeouts as fakeAbortTimeouts } from '@/test/abort-timeout';
import { QUEUED_MUTATION_TIMEOUT_MS } from './sync-config';
import { TransactionQueue, WRITE_UNCONFIRMED_EVENT } from './transaction-queue';

// `db` is Dexie-backed (IndexedDB) — unavailable in the node test
// environment, so we mock only the surface `transaction-queue.ts` touches.
const dbMocks = {
  bulkDelete: vi.fn().mockResolvedValue(undefined),
  delete: vi.fn().mockResolvedValue(undefined),
  put: vi.fn().mockResolvedValue(undefined),
};
/** What IndexedDB holds from earlier pages. */
let stored: {
  createdAt: string;
  id: string;
  orgId: string;
  tabId?: string;
  userId: string;
}[] = [];
let failRead = false;
let beforeUpdate = async () => {};
vi.mock('./db', () => ({
  db: {
    pendingTransactions: {
      bulkDelete: (...args: unknown[]) => dbMocks.bulkDelete(...args),
      delete: (...args: unknown[]) => dbMocks.delete(...args),
      put: (...args: unknown[]) => dbMocks.put(...args),
      update: async (id: string, changes: object) => {
        await beforeUpdate();
        stored = stored.map(r => (r.id === id ? { ...r, ...changes } : r));
      },
      where: () => {
        const split = ([orgId, userId]: string[], mine: boolean) => {
          if (failRead) {
            throw new Error('IndexedDB is unavailable');
          }
          return stored.filter(r => (r.orgId === orgId && r.userId === userId) === mine);
        };
        return {
          equals: (session: string[]) => ({
            delete: async () => {
              stored = split(session, false);
            },
            sortBy: async () =>
              split(session, true).sort((a, b) =>
                String(a.createdAt).localeCompare(String(b.createdAt)),
              ),
          }),
          notEqual: (session: string[]) => ({ toArray: async () => split(session, false) }),
        };
      },
    },
  },
}));

const gqlMock = vi.fn();
vi.mock('./graphql', () => ({
  gql: (...args: unknown[]) => gqlMock(...args),
}));

vi.mock('./logger', () => ({
  createClientLogger: () => ({
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  }),
}));

/** Flush pending microtask chains without relying on fake timers. */
function flushMicrotasks(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

describe('TransactionQueue', () => {
  beforeEach(() => {
    TransactionQueue.__reset();
    TransactionQueue.setActiveSession({ orgId: 'org-1', userId: 'user-1' });
    TransactionQueue.setDefaultErrorHandler(null);
    gqlMock.mockReset();
    dbMocks.put.mockClear();
    dbMocks.delete.mockClear();
    dbMocks.bulkDelete.mockClear();
    stored = [];
    failRead = false;
    beforeUpdate = async () => {};
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('drains successfully and invokes onSuccess with the mutation result', async () => {
    gqlMock.mockResolvedValue({ data: { issue: { id: '1' } } });
    const onSuccess = vi.fn();
    const onError = vi.fn();

    const queue = new TransactionQueue();
    queue.enqueue('mutation X { x }', {}, { onError, onSuccess });
    await flushMicrotasks();
    await flushMicrotasks();

    expect(onSuccess).toHaveBeenCalledWith({ issue: { id: '1' } });
    expect(onError).not.toHaveBeenCalled();
    expect(TransactionQueue.getPendingIds().size).toBe(0);
    expect(dbMocks.delete).toHaveBeenCalledTimes(1);
  });

  it('adds `lateInput` only to a write that is held up or replayed', async () => {
    gqlMock.mockResolvedValue({ data: {} });
    const lateInput = { textBase: 'old' };
    const queue = new TransactionQueue();
    queue.enqueue('m', { id: '1', input: { text: 'new' } }, undefined, { lateInput });
    await flushMicrotasks();
    expect(gqlMock.mock.lastCall?.slice(0, 2)).toEqual(['m', { id: '1', input: { text: 'new' } }]);

    const row = dbMocks.put.mock.calls[0][0];
    // A reload: the page that comes back does not know what the last one sent.
    TransactionQueue.__reset();
    TransactionQueue.setActiveSession({ orgId: 'org-1', userId: 'user-1' });
    stored = [{ ...row, createdAt: Date.now() - 3_600_000, tabId: 'closed' }];
    await TransactionQueue.hydrate({ orgId: 'org-1', userId: 'user-1' });
    await vi.waitFor(() => expect(gqlMock).toHaveBeenCalledTimes(2));
    expect(gqlMock.mock.lastCall?.slice(0, 2)).toEqual([
      'm',
      { id: '1', input: { text: 'new', textBase: 'old' } },
    ]);
  });

  it('treats GraphQL application errors as permanent: drops the tx and calls onError', async () => {
    gqlMock.mockResolvedValue({ errors: [{ message: 'validation failed' }] });
    const onSuccess = vi.fn();
    const onError = vi.fn();

    const queue = new TransactionQueue();
    queue.enqueue('mutation X { x }', {}, { onError, onSuccess });
    await flushMicrotasks();
    await flushMicrotasks();

    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toBe('validation failed');
    expect(TransactionQueue.getPendingIds().size).toBe(0);
  });

  // FIX 2 regression test: an onSuccess callback that throws (e.g. a MobX
  // mutation blowing up) must never cause the already-succeeded mutation to
  // be re-persisted or reported as failed — that would make hydrate() replay
  // it as a duplicate write on the next reload.
  it('does not re-persist or report an error when onSuccess throws after a successful drain', async () => {
    gqlMock.mockResolvedValue({ data: { ok: true } });
    const onSuccess = vi.fn(() => {
      throw new Error('boom in a MobX reaction');
    });
    const onError = vi.fn();

    const queue = new TransactionQueue();
    queue.enqueue('mutation X { x }', {}, { onError, onSuccess });
    await flushMicrotasks();
    await flushMicrotasks();

    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    // One put() from the initial enqueue, and exactly one delete() from the
    // successful drain — no second put() re-persisting a "failed" attempt.
    expect(dbMocks.put).toHaveBeenCalledTimes(1);
    expect(dbMocks.delete).toHaveBeenCalledTimes(1);
    expect(TransactionQueue.getPendingIds().size).toBe(0);
  });

  // FIX 1 regression test: while the browser genuinely reports itself
  // offline, a queued mutation must pause indefinitely — never even attempt
  // the network call, never count toward the permanent-failure budget, and
  // never roll back — then resume and drain normally once connectivity
  // (`navigator.onLine`) returns.
  it('pauses indefinitely without counting toward retries while offline, and resumes once back online', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: false });
    const onSuccess = vi.fn();
    const onError = vi.fn();

    const queue = new TransactionQueue();
    queue.enqueue('mutation X { x }', { id: 'issue-1' }, { onError, onSuccess });

    await vi.advanceTimersByTimeAsync(30_000);

    // Paused before ever attempting the mutation: nothing to classify as
    // permanent, so no retry-count bump, no rollback, no error surfaced.
    expect(gqlMock).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(dbMocks.delete).not.toHaveBeenCalled();
    expect(TransactionQueue.getPendingIds()).toEqual(new Set(['issue-1']));

    // Connectivity returns. This Node test environment has no `window`, so
    // the module's real 'online' DOM listener never fires here — but any
    // enqueue re-kicks the shared drain loop, which re-checks `isOffline()`
    // and proceeds to drain the still-queued transaction at the FIFO head,
    // the same recovery path a real 'online' event would trigger.
    vi.stubGlobal('navigator', { onLine: true });
    gqlMock.mockResolvedValue({ data: { ok: true } });
    new TransactionQueue().enqueue('mutation Y { y }', {}, {});
    await vi.advanceTimersByTimeAsync(30_000);

    expect(onSuccess).toHaveBeenCalledWith({ ok: true });
    expect(onError).not.toHaveBeenCalled();
  });

  // FIX 1 regression test: a persistent 5xx response is a real (if
  // hopefully transient) condition on a reachable server, not proof the
  // user is offline — it must NOT retry forever. It counts toward
  // MAX_RETRIES like any other error and eventually becomes permanent,
  // rolling back and unblocking the queue instead of stalling it forever.
  it('a persistent 5xx response while online eventually becomes permanent and rolls back', async () => {
    vi.useFakeTimers();
    gqlMock.mockRejectedValue(new Error('GraphQL request failed: 503 Service Unavailable'));
    const onSuccess = vi.fn();
    const onError = vi.fn();

    const queue = new TransactionQueue();
    queue.enqueue('mutation X { x }', {}, { onError, onSuccess });

    // RETRY_DELAYS_MS = [1_000, 3_000, 10_000] — enough fake time for all
    // MAX_RETRIES (3) retries plus the initial attempt to play out.
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toMatch(/503/);
    // Initial attempt + 3 retries = 4 total calls before giving up.
    expect(gqlMock).toHaveBeenCalledTimes(4);
    expect(TransactionQueue.getPendingIds().size).toBe(0);
    expect(dbMocks.delete).toHaveBeenCalledTimes(1);
  });

  // A genuine network-unreachable rejection (TypeError, as browsers throw
  // when a fetch can't even reach the network) that resolves within the
  // normal retry budget still succeeds — this is the ordinary bounded-retry
  // path, not the offline-pause path (the browser never reported itself
  // offline here), and it must not be short-circuited by FIX 1's changes.
  it('recovers from a transient fetch rejection within the retry budget', async () => {
    vi.useFakeTimers();
    gqlMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ data: { ok: true } });
    const onSuccess = vi.fn();
    const onError = vi.fn();

    const queue = new TransactionQueue();
    queue.enqueue('mutation X { x }', {}, { onError, onSuccess });

    await vi.advanceTimersByTimeAsync(30_000);

    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledWith({ ok: true });
    expect(gqlMock).toHaveBeenCalledTimes(3);
  });

  /** The server never answers `unanswered`, and answers everything else at once. */
  async function stallServer(unanswered: string) {
    vi.useFakeTimers();
    fakeAbortTimeouts();
    const { gql } = await vi.importActual<typeof import('./graphql')>('./graphql');
    gqlMock.mockImplementation(gql as never);
    const sent: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        const { query } = JSON.parse(init.body as string) as { query: string };
        sent.push(query);
        if (query === unanswered) {
          return new Promise((_, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          });
        }
        return Promise.resolve({ json: async () => ({ data: {} }), ok: true });
      }),
    );
    const page = new EventTarget();
    const unconfirmed: unknown[] = [];
    page.addEventListener(WRITE_UNCONFIRMED_EVENT, e =>
      unconfirmed.push((e as CustomEvent).detail),
    );
    vi.stubGlobal('window', page);
    return { sent, unconfirmed };
  }

  it.each([
    ['a create without a client id', '($i: I!) { issueCreate(input: $i) { success } }', {}],
    ['a relation', '($i: I!) {\n  issueRelationCreate(input: $i) { success }\n}', { id: 'r' }],
    ['a delete', '($id: ID!) { issueDelete(id: $id) { success } }', undefined],
  ])('never sends %s twice when the first got no answer', async (_what, body, input) => {
    const { sent, unconfirmed } = await stallServer(`mutation${body}`);
    let cursor = '10-1';
    TransactionQueue.setCursorSource(() => cursor);
    const onError = vi.fn();
    const onSuccess = vi.fn();
    const queue = new TransactionQueue();
    queue.enqueue(`mutation${body}`, input ? { input } : { id: 'a' }, { onError });
    queue.enqueue('mutation Second', { id: 'b' }, { onSuccess });
    await vi.advanceTimersByTimeAsync(1_000);
    cursor = '20-2';

    await vi.advanceTimersByTimeAsync(QUEUED_MUTATION_TIMEOUT_MS);

    expect(sent).toEqual([`mutation${body}`, 'mutation Second']);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(TransactionQueue.pendingCount()).toBe(0);
    // Where to look for the write, should the server have committed it.
    expect(unconfirmed).toEqual([{ since: '10-1' }]);
    await vi.advanceTimersByTimeAsync(4 * QUEUED_MUTATION_TIMEOUT_MS);
    expect(sent).toHaveLength(2);
    vi.mocked(AbortSignal.timeout).mockRestore();
  });

  it('does not keep an unanswered write for later when the connection is gone', async () => {
    const mutation = 'mutation D($id: ID!) { issueDelete(id: $id) { success } }';
    const { sent } = await stallServer(mutation);
    const onError = vi.fn();
    new TransactionQueue().enqueue(mutation, { id: 'a' }, { onError });
    await vi.advanceTimersByTimeAsync(1_000);
    vi.stubGlobal('navigator', { onLine: false });
    await vi.advanceTimersByTimeAsync(QUEUED_MUTATION_TIMEOUT_MS);
    expect(sent).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
    vi.mocked(AbortSignal.timeout).mockRestore();
  });

  it.each([
    [
      'an edit',
      'mutation IssueUpdate($id: ID!) {\n    issueUpdate(id: $id) { success } }',
      { id: 'a', input: {} },
    ],
    [
      'a create with a client id',
      'mutation C($input: I!) { issueCreate(input: $input) { success } }',
      { input: { id: 'a' } },
    ],
  ])('repeats %s that got no answer, then gives up and moves on', async (_w, mutation, vars) => {
    const { sent, unconfirmed } = await stallServer(mutation);
    const onError = vi.fn();
    const onSuccess = vi.fn();
    const queue = new TransactionQueue();
    queue.enqueue(mutation, vars, { onError });
    queue.enqueue('mutation Second', { id: 'b' }, { onSuccess });

    await vi.advanceTimersByTimeAsync(4 * QUEUED_MUTATION_TIMEOUT_MS + 14_000);

    expect(sent.filter(q => q === mutation)).toHaveLength(4);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(TransactionQueue.pendingCount()).toBe(0);
    expect(unconfirmed).toHaveLength(1);
    vi.mocked(AbortSignal.timeout).mockRestore();
  });

  // §1.5: a RATELIMITED GraphQL error is the one application error the server
  // explicitly says to retry. Unlike FORBIDDEN/NOT_FOUND/BAD_USER_INPUT (which
  // stay permanent and drop immediately), it must go through the bounded retry
  // path — otherwise the mutation silently vanishes with its optimistic state
  // never confirmed nor rolled back.
  it('retries a RATELIMITED error instead of dropping it, and succeeds on retry', async () => {
    vi.useFakeTimers();
    gqlMock
      .mockResolvedValueOnce({
        errors: [{ extensions: { code: 'RATELIMITED' }, message: 'slow down' }],
      })
      .mockResolvedValueOnce({
        errors: [{ extensions: { code: 'RATELIMITED' }, message: 'slow down' }],
      })
      .mockResolvedValueOnce({ data: { ok: true } });
    const onSuccess = vi.fn();
    const onError = vi.fn();

    const queue = new TransactionQueue();
    queue.enqueue('mutation X { x }', {}, { onError, onSuccess });

    await vi.advanceTimersByTimeAsync(30_000);

    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledWith({ ok: true });
    expect(gqlMock).toHaveBeenCalledTimes(3);
  });

  it('gives up on a persistently RATELIMITED mutation after MAX_RETRIES', async () => {
    vi.useFakeTimers();
    gqlMock.mockResolvedValue({
      errors: [{ extensions: { code: 'RATELIMITED' }, message: 'slow down' }],
    });
    const onError = vi.fn();

    const queue = new TransactionQueue();
    queue.enqueue('mutation X { x }', {}, { onError });

    await vi.advanceTimersByTimeAsync(60_000);

    // Initial attempt + 3 retries, then permanent.
    expect(gqlMock).toHaveBeenCalledTimes(4);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(TransactionQueue.getPendingIds().size).toBe(0);
  });

  it('drops a FORBIDDEN error immediately with no retry', async () => {
    vi.useFakeTimers();
    gqlMock.mockResolvedValue({
      errors: [{ extensions: { code: 'FORBIDDEN' }, message: 'nope' }],
    });
    const onError = vi.fn();

    const queue = new TransactionQueue();
    queue.enqueue('mutation X { x }', {}, { onError });

    await vi.advanceTimersByTimeAsync(60_000);

    expect(gqlMock).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  describe('a create', () => {
    const create = { input: { id: 'new', stateId: 'todo', title: 'Draft' } };

    it('marks its row as pending', () => {
      TransactionQueue.pause();
      new TransactionQueue().enqueue('mutation create', create);
      expect([...TransactionQueue.getPendingIds()]).toEqual(['new']);
    });

    it('takes the writes to its row along when refused, and hands their edits back', async () => {
      gqlMock.mockImplementation(async (mutation: string) =>
        mutation === 'mutation create' ? { errors: [{ message: 'No such status' }] } : { data: {} },
      );
      const onError = vi.fn();
      const laterError = vi.fn();
      const queue = new TransactionQueue();
      queue.enqueue('mutation create', structuredClone(create), { onError });
      queue.enqueue(
        'mutation update',
        { id: 'new', input: { stateId: 'doing' } },
        { onError: laterError },
      );
      queue.enqueue('mutation bulk', { ids: ['new', 'other'], input: { priority: 2 } });
      queue.enqueue('mutation relate', { input: { issueId: 'new', relatedIssueId: 'other' } });
      queue.enqueue('mutation child', { input: { id: 'child', parentId: 'new', title: 'Child' } });
      queue.enqueue('mutation unrelated', { id: 'other', input: { title: 'x' } });
      await vi.waitFor(() => expect(TransactionQueue.pendingCount()).toBe(0));

      expect(gqlMock.mock.calls.map(c => [c[0], c[1].ids ?? null])).toEqual([
        ['mutation create', null],
        ['mutation bulk', ['other']],
        ['mutation child', null],
        ['mutation unrelated', null],
      ]);
      expect(laterError).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][1]).toEqual({
        input: { id: 'new', priority: 2, stateId: 'doing', title: 'Draft' },
      });
    });
  });

  describe('sessions', () => {
    const me = { orgId: 'org-1', userId: 'user-1' };
    const row = (id: string, createdAt: string, session = me) => ({
      createdAt,
      id,
      mutation: `mutation ${id}`,
      retryCount: 0,
      variables: {},
      ...session,
    });
    const sent = () => gqlMock.mock.calls.map(c => c[0]);
    const settle = async () => {
      for (let i = 0; i < 6; i++) {
        await flushMicrotasks();
      }
    };

    it("replays this session's stored writes oldest first and deletes other users'", async () => {
      gqlMock.mockResolvedValue({ data: {} });
      stored = [
        row('second', '2026-01-02'),
        row('first', '2026-01-01'),
        row('foreign', '2026-01-01', { orgId: 'org-1', userId: 'user-2' }),
        row('elsewhere', '2026-01-01', { orgId: 'org-2', userId: 'user-1' }),
      ];

      await TransactionQueue.hydrate(me);
      await settle();

      expect(sent()).toEqual(['mutation first', 'mutation second']);
      // The user's own writes for another workspace wait until they return.
      expect(dbMocks.bulkDelete).toHaveBeenCalledWith(['foreign']);
    });

    it("leaves an open tab's writes to it, and takes them over once it closes", async () => {
      gqlMock.mockResolvedValue({ data: {} });
      let close: () => void = () => {};
      await new Promise<void>(resolve => {
        void navigator.locks.request('bilinear:queue-tab:other', () => {
          resolve();
          return new Promise<void>(done => {
            close = done;
          });
        });
      });
      stored = [
        { ...row('theirs', '2026-01-01'), tabId: 'other' },
        { ...row('orphan', '2026-01-02'), tabId: 'closed-long-ago' },
      ];

      await TransactionQueue.hydrate(me);
      await settle();
      expect(sent()).toEqual(['mutation orphan']);
      // Marked as this tab's, so a tab starting now leaves it alone.
      const claimed = stored.find(r => r.id === 'orphan')?.tabId;
      expect(claimed).not.toBe('closed-long-ago');
      const { held } = await navigator.locks.query();
      expect(held?.map(l => l.name)).toContain(`bilinear:queue-tab:${claimed}`);

      stored = stored.filter(r => r.id !== 'orphan');
      close();
      await vi.waitFor(() => expect(sent()).toEqual(['mutation orphan', 'mutation theirs']));
    });

    it('sends a stored write once when two tabs start together', async () => {
      gqlMock.mockResolvedValue({ data: {} });
      stored = [row('orphan', '2026-01-01')];
      const tabs = [];
      for (let i = 0; i < 2; i++) {
        vi.resetModules();
        tabs.push((await import('./transaction-queue')).TransactionQueue);
      }
      for (const tab of tabs) {
        tab.setActiveSession(me);
      }
      await Promise.all(tabs.map(tab => tab.hydrate(me)));
      await settle();
      expect(sent()).toEqual(['mutation orphan']);
    });

    it('does not send its own write again when it goes out during a takeover', async () => {
      let answer: (value: unknown) => void = () => {};
      gqlMock.mockReturnValueOnce(
        new Promise(resolve => {
          answer = resolve;
        }),
      );
      gqlMock.mockResolvedValue({ data: {} });
      new TransactionQueue().enqueue('mutation own', { id: 'a' });
      await settle();
      stored = [dbMocks.put.mock.calls[0][0], { ...row('orphan', '2026-01-02'), tabId: 'gone' }];
      // The rows have been read; the takeover is still writing its claim.
      beforeUpdate = async () => {
        answer({ data: {} });
        await settle();
      };
      await TransactionQueue.hydrate(me);
      await settle();
      expect(sent()).toEqual(['mutation own', 'mutation orphan']);
    });

    it('counts writes that carry no id', async () => {
      TransactionQueue.pause();
      new TransactionQueue().enqueue('mutation reorder', { input: { order: [] } });
      expect(TransactionQueue.getPendingIds().size).toBe(0);
      expect(TransactionQueue.pendingCount()).toBe(1);
    });

    it('takes over the writes of a tab that was opened later, without a reload', async () => {
      gqlMock.mockResolvedValue({ data: {} });
      await TransactionQueue.hydrate(me);
      await settle();
      let close: () => void = () => {};
      await new Promise<void>(resolve => {
        void navigator.locks.request('bilinear:queue-tab:late', () => {
          resolve();
          return new Promise<void>(done => {
            close = done;
          });
        });
      });
      const channel = new BroadcastChannel('bilinear:queue-tabs');
      channel.postMessage('late');
      await vi.waitFor(async () => {
        const { pending } = await navigator.locks.query();
        expect(pending?.map(l => l.name)).toContain('bilinear:queue-tab:late');
      });
      stored = [{ ...row('offline-create', '2026-01-03'), tabId: 'late' }];
      expect(sent()).toEqual([]);

      close();
      await vi.waitFor(() => expect(sent()).toEqual(['mutation offline-create']));
      channel.close();
    });

    it('announces itself to the tabs already open', async () => {
      const channel = new BroadcastChannel('bilinear:queue-tabs');
      const heard: unknown[] = [];
      channel.onmessage = event => heard.push(event.data);
      vi.resetModules();
      const tab = (await import('./transaction-queue')).TransactionQueue;
      tab.setActiveSession(me);
      await vi.waitFor(() => expect(heard).toEqual([expect.any(String)]));
      const { held } = await navigator.locks.query();
      expect(held?.map(l => l.name)).toContain(`bilinear:queue-tab:${heard[0]}`);
      channel.close();
      tab.__reset();
    });

    it('can hydrate again after a failed read', async () => {
      gqlMock.mockResolvedValue({ data: {} });
      stored = [row('first', '2026-01-01')];
      failRead = true;
      await TransactionQueue.hydrate(me);
      expect(sent()).toEqual([]);

      failRead = false;
      await TransactionQueue.hydrate(me);
      await settle();
      expect(sent()).toEqual(['mutation first']);
    });

    it('sends writes made while offline when the browser comes back online', async () => {
      const target = new EventTarget();
      vi.stubGlobal('window', target);
      vi.stubGlobal('navigator', { onLine: false });
      gqlMock.mockResolvedValue({ data: {} });
      new TransactionQueue().enqueue('mutation offline', {});
      await settle();
      expect(gqlMock).not.toHaveBeenCalled();

      vi.stubGlobal('navigator', { onLine: true });
      target.dispatchEvent(new Event('online'));
      await settle();
      expect(sent()).toEqual(['mutation offline']);
    });

    it('sends what a closing page could only store synchronously', async () => {
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        removeItem: (key: string) => values.delete(key),
        setItem(key: string, value: string) {
          values.set(key, value);
          (this as Record<string, unknown>)[key] = value;
        },
      };
      vi.stubGlobal('localStorage', storage);
      // The page is gone before IndexedDB answers.
      dbMocks.put.mockImplementationOnce(() => new Promise(() => {}));
      new TransactionQueue().enqueue('mutation leaving', { id: 'i-1' });
      expect(values.size).toBe(1);
      const [[key, value]] = values;
      const tx = JSON.parse(value);
      TransactionQueue.__reset();
      TransactionQueue.setActiveSession(me);
      storage.setItem(key, JSON.stringify({ ...tx, tabId: 'closed' }));

      gqlMock.mockResolvedValue({ data: {} });
      dbMocks.put.mockImplementationOnce(async saved => {
        stored.push(saved);
      });
      await TransactionQueue.hydrate(me);
      await settle();
      expect(sent()).toEqual(['mutation leaving']);
      expect(values.size).toBe(0);
    });

    it('stores such a write once when two tabs start together', async () => {
      const key = 'bilinear:queue-write:left';
      const tx = { ...row('left', '2026-01-01'), tabId: 'closed' };
      const storage: Record<string, unknown> = {
        getItem: (name: string) => storage[name] ?? null,
        [key]: JSON.stringify(tx),
        removeItem: (name: string) => delete storage[name],
        setItem: () => {},
      };
      vi.stubGlobal('localStorage', storage);
      gqlMock.mockResolvedValue({ data: {} });
      const tabs = [];
      for (let i = 0; i < 2; i++) {
        vi.resetModules();
        tabs.push((await import('./transaction-queue')).TransactionQueue);
      }
      for (const tab of tabs) {
        tab.setActiveSession(me);
      }
      await Promise.all(tabs.map(tab => tab.hydrate(me)));
      expect(dbMocks.put.mock.calls.filter(([saved]) => saved.id === 'left')).toHaveLength(1);
    });

    it('never drops a write because the session lapsed', async () => {
      gqlMock.mockResolvedValue({
        errors: [{ extensions: { code: 'UNAUTHENTICATED' }, message: 'Not authenticated' }],
      });
      const onError = vi.fn();
      new TransactionQueue().enqueue('mutation X', { id: 'i-1' }, { onError });
      await settle();
      expect(gqlMock).toHaveBeenCalledTimes(1);

      expect(onError).not.toHaveBeenCalled();
      expect(dbMocks.delete).not.toHaveBeenCalled();
      expect(TransactionQueue.getPendingIds().size).toBe(1);

      // Signed in again as the same user.
      gqlMock.mockResolvedValue({ data: {} });
      TransactionQueue.setActiveSession(me);
      await settle();
      expect(TransactionQueue.getPendingIds().size).toBe(0);
    });

    it('sends nothing while paused', async () => {
      TransactionQueue.pause();
      new TransactionQueue().enqueue('mutation X', {});
      await settle();
      expect(gqlMock).not.toHaveBeenCalled();
      expect(dbMocks.put).toHaveBeenCalledTimes(1);
    });

    it('forgets the unsent writes in memory at sign-out', async () => {
      gqlMock.mockImplementation(() => new Promise(() => {}));
      new TransactionQueue().enqueue('mutation m', { id: 'issue-1' });
      expect(TransactionQueue.getPendingIds()).toEqual(new Set(['issue-1']));
      TransactionQueue.clearActiveSession();
      expect(TransactionQueue.getPendingIds()).toEqual(new Set());
    });

    it("does not send one user's queued writes after another signs in", async () => {
      let finish: (v: unknown) => void = () => {};
      gqlMock.mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));
      gqlMock.mockResolvedValue({ data: {} });
      const queue = new TransactionQueue();
      queue.enqueue('mutation inflight', {});
      queue.enqueue('mutation waiting', {});
      await settle();

      TransactionQueue.clearActiveSession();
      queue.enqueue('mutation late', {});
      TransactionQueue.setActiveSession({ orgId: 'org-1', userId: 'user-2' });
      queue.enqueue('mutation theirs', {});
      finish({ data: {} });
      await settle();

      expect(sent()).toEqual(['mutation inflight', 'mutation theirs']);
    });
  });
});
