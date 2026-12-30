import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { table } = vi.hoisted(() => ({
  table: () => ({ clear: vi.fn(async () => undefined) }),
}));
vi.mock('@/lib/db', () => {
  const issues = table();
  const pendingTransactions = table();
  return { db: { issues, pendingTransactions, tables: [issues, pendingTransactions] } };
});

import { installSessionCookies, signOut } from './auth-session';
import { __resetClientSession, beginClientSession, getClientSession } from './client-session';
import { db } from './db';
import { TransactionQueue } from './transaction-queue';

const me = { orgId: 'org-1', userId: 'me' };
const token = (claims: object) => `h.${btoa(JSON.stringify(claims))}.s`;
let cookieStatus = 200;

beforeEach(() => {
  __resetClientSession();
  vi.clearAllMocks();
  cookieStatus = 200;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url === '/api/auth/session'
        ? { ok: cookieStatus < 400, status: cookieStatus }
        : // Signing out must work when the session is already gone server-side.
          { ok: false, status: 500, statusText: 'nope' },
    ),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('signOut', () => {
  it('clears the cached workspace but keeps unsent writes for their owner', async () => {
    beginClientSession(me);
    await signOut();
    expect(getClientSession()).toBeNull();
    expect(db.issues.clear).toHaveBeenCalledTimes(1);
    expect(db.pendingTransactions.clear).not.toHaveBeenCalled();
  });

  it('forgets which issues were opened, also in lists from older versions', async () => {
    const stored = new Map([
      ['bilinear:acme:me:recent-issues', '[]'],
      ['bilinear:acme:recent-issues', '[{"title":"classified"}]'],
      ['bilinear:queue-write:1', '{}'],
    ]);
    vi.stubGlobal(
      'localStorage',
      new Proxy(
        { removeItem: (key: string) => stored.delete(key) },
        {
          getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true }),
          ownKeys: () => ['removeItem', ...stored.keys()],
        },
      ),
    );
    beginClientSession(me);
    await signOut();
    expect([...stored.keys()]).toEqual(['bilinear:queue-write:1']);
  });

  it('fails with everything intact when the cookies are still there', async () => {
    beginClientSession(me);
    cookieStatus = 500;
    await expect(signOut()).rejects.toThrow('Sign-out failed');
    expect(getClientSession()).toEqual(me);
    expect(db.issues.clear).not.toHaveBeenCalled();
  });
});

describe('installSessionCookies', () => {
  it('discards unsent writes on a workspace switch, not on signing in again', async () => {
    const discard = vi.spyOn(TransactionQueue, 'discardPending').mockResolvedValue();
    const tokens = {
      accessToken: token({ orgId: 'org-2', userId: 'me' }),
      refreshToken: 'r',
    };

    await installSessionCookies(tokens);
    expect(discard).not.toHaveBeenCalled();

    beginClientSession(me);
    await installSessionCookies(tokens);
    expect(discard).toHaveBeenCalledTimes(1);
  });
});
