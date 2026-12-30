import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFakeAbortTimeouts } from '@/test/abort-timeout';
import {
  __resetClientSession,
  beginClientSession,
  endClientSession,
  fetchWithSession,
  fetchWsTicket,
  getClientSession,
  onSessionLoss,
} from './client-session';
import { gql } from './graphql';
import { SESSION_REQUEST_TIMEOUT_MS } from './sync-config';

const me = { orgId: 'org-1', userId: 'me' };
const json = (status: number, body: unknown = {}) => ({
  json: async () => body,
  ok: status < 400,
  status,
});

/** Channels in one "browser"; each `postMessage` reaches the others only. */
class FakeChannel {
  static open: FakeChannel[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  posted: unknown[] = [];
  constructor() {
    FakeChannel.open.push(this);
  }
  postMessage(data: unknown) {
    this.posted.push(data);
  }
  close() {}
}

const calls: string[] = [];
const location = {
  assign: vi.fn(),
  pathname: '/acme/team/ENG',
  reload: vi.fn(),
  search: '?view=board',
};
let responses: Record<string, ReturnType<typeof json>[]>;
let storage: Map<string, string>;

beforeEach(() => {
  __resetClientSession();
  FakeChannel.open = [];
  calls.length = 0;
  location.assign.mockReset();
  location.reload.mockReset();
  storage = new Map();
  responses = {};
  vi.stubGlobal('window', { location });
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url);
      const queue = responses[url] ?? [];
      return queue.length > 1 ? queue.shift() : (queue[0] ?? json(200));
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('session renewal', () => {
  it('renews once for concurrent rejections, then repeats each request', async () => {
    beginClientSession(me);
    responses['/a'] = [json(401), json(200)];
    responses['/b'] = [json(401), json(200)];
    responses['/api/auth/refresh'] = [json(200, me)];

    const [a, b] = await Promise.all([fetchWithSession('/a'), fetchWithSession('/b')]);

    expect([a.status, b.status]).toEqual([200, 200]);
    expect(calls.filter(u => u === '/api/auth/refresh')).toHaveLength(1);
  });

  it('repeats a GraphQL request the server rejected as unauthenticated', async () => {
    beginClientSession(me);
    responses['/api/graphql'] = [
      json(200, { data: null, errors: [{ extensions: { code: 'UNAUTHENTICATED' } }] }),
      json(200, { data: { ok: true } }),
    ];
    responses['/api/auth/refresh'] = [json(200, me)];

    expect(await gql('mutation X { x }')).toEqual({ data: { ok: true } });
  });

  it('does not rotate again when another tab just did', async () => {
    beginClientSession(me);
    responses['/a'] = [json(401), json(200)];
    storage.set('bilinear:session-refreshed', JSON.stringify({ at: Date.now() + 1_000, ...me }));

    expect((await fetchWithSession('/a')).status).toBe(200);
    expect(calls).toEqual(['/a', '/a']);
  });

  it('queues behind other tabs, and only repeats the request once one of them has renewed', async () => {
    beginClientSession(me);
    responses['/a'] = [json(401), json(200)];
    const request = vi.fn(async (_name: string, run: () => Promise<unknown>) => {
      storage.set('bilinear:session-refreshed', JSON.stringify({ at: Date.now() + 1, ...me }));
      return run();
    });
    vi.stubGlobal('navigator', { locks: { request } });
    expect((await fetchWithSession('/a')).status).toBe(200);
    expect(request).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['/a', '/a']);
  });

  it('never tries on a page with no session', async () => {
    responses['/a'] = [json(401)];
    expect((await fetchWithSession('/a')).status).toBe(401);
    expect(calls).toEqual(['/a']);
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('goes to sign-in once, with the way back, when renewal is refused', async () => {
    const loss = vi.fn();
    onSessionLoss(loss);
    beginClientSession(me);
    responses['/a'] = [json(401)];
    responses['/api/auth/refresh'] = [json(401)];

    await fetchWithSession('/a');
    await fetchWithSession('/a');

    expect(loss.mock.calls).toEqual([['expired']]);
    expect(location.assign).toHaveBeenCalledTimes(1);
    expect(location.assign.mock.calls[0][0]).toBe(
      `/login?next=${encodeURIComponent('/acme/team/ENG?view=board')}`,
    );
    expect(calls.filter(u => u === '/api/auth/refresh')).toHaveLength(1);
  });

  it('keeps the session when renewal could not be asked for', async () => {
    beginClientSession(me);
    responses['/a'] = [json(401)];
    responses['/api/auth/refresh'] = [json(503)];

    expect((await fetchWithSession('/a')).status).toBe(401);
    expect(getClientSession()).toEqual(me);
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('reloads instead of carrying on as somebody else', async () => {
    const loss = vi.fn();
    onSessionLoss(loss);
    beginClientSession(me);
    responses['/a'] = [json(401)];
    // What renewing an expired impersonation answers with.
    responses['/api/auth/refresh'] = [json(200, { orgId: 'org-1', userId: 'admin' })];

    await fetchWithSession('/a');

    expect(calls.filter(u => u === '/a')).toHaveLength(1);
    expect(loss.mock.calls).toEqual([['replaced']]);
    expect(location.reload).toHaveBeenCalledTimes(1);
  });

  it('drops the cookies when even a renewed session is refused', async () => {
    beginClientSession(me);
    responses['/a'] = [json(401)];
    responses['/api/auth/refresh'] = [json(200, me)];

    await fetchWithSession('/a');

    expect(calls.at(-1)).toBe('/api/auth/session');
    expect(location.assign).toHaveBeenCalledTimes(1);
  });
});

describe('requests that are never answered', () => {
  const hang = (url: string, init?: RequestInit) => {
    calls.push(url);
    return new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });
  };
  beforeEach(() => {
    vi.useFakeTimers();
    useFakeAbortTimeouts();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('gives up on a renewal, so that other tabs get the lock', async () => {
    beginClientSession(me);
    let isLocked = false;
    vi.stubGlobal('navigator', {
      locks: {
        request: async (_name: string, run: () => Promise<unknown>) => {
          isLocked = true;
          try {
            return await run();
          } finally {
            isLocked = false;
          }
        },
      },
    });
    responses['/a'] = [json(401)];
    const answer = vi.mocked(fetch).getMockImplementation() as unknown as typeof hang;
    vi.mocked(fetch).mockImplementation(((url: string, init?: RequestInit) =>
      url === '/api/auth/refresh' ? hang(url, init) : answer(url)) as never);

    const request = fetchWithSession('/a');
    await vi.advanceTimersByTimeAsync(SESSION_REQUEST_TIMEOUT_MS - 1);
    expect(isLocked).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(isLocked).toBe(false);
    expect((await request).status).toBe(401);
    expect(getClientSession()).toEqual(me);
  });

  it('gives up on a WebSocket ticket', async () => {
    vi.mocked(fetch).mockImplementation(hang as never);
    const failed = expect(fetchWsTicket()).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(SESSION_REQUEST_TIMEOUT_MS);
    await failed;
  });

  it('limits a GraphQL request only when asked to', async () => {
    vi.mocked(fetch).mockImplementation(hang as never);
    const settled = vi.fn();
    void gql('mutation { summarize }').finally(settled);
    const failed = expect(gql('mutation { rename }', {}, { timeoutMs: 1_000 })).rejects.toThrow(
      'timed out',
    );
    await vi.advanceTimersByTimeAsync(3_600_000);
    await failed;
    expect(settled).not.toHaveBeenCalled();
  });
});

describe('other tabs', () => {
  const receive = (data: unknown) => FakeChannel.open[0].onmessage?.({ data });

  it('leaves for sign-in when another tab signs out', () => {
    const loss = vi.fn();
    onSessionLoss(loss);
    beginClientSession(me);
    receive({ type: 'ended' });
    expect(loss.mock.calls).toEqual([['ended']]);
    expect(location.assign).toHaveBeenCalledWith('/login');
  });

  it('reloads when another tab signs in as someone else, and only then', () => {
    beginClientSession(me);
    receive({ session: me, type: 'active' });
    expect(location.reload).not.toHaveBeenCalled();
    receive({ session: { orgId: 'org-1', userId: 'colleague' }, type: 'active' });
    expect(location.reload).toHaveBeenCalledTimes(1);
  });

  it('tells them when this one signs out, and leaves navigation to the caller', () => {
    beginClientSession(me);
    endClientSession();
    expect(FakeChannel.open[0].posted).toContainEqual({ type: 'ended' });
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('notices on reconnect that the cookies changed hands', async () => {
    beginClientSession(me);
    responses['/api/auth/ws-ticket'] = [
      json(200, { orgId: 'org-1', ticket: 't', userId: 'colleague', wsUrl: null }),
    ];
    expect(await fetchWsTicket()).toBeNull();
    expect(location.reload).toHaveBeenCalledTimes(1);
  });
});
