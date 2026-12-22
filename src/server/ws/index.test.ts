/**
 * Unit tests for how the WS server re-checks and closes revoked connections.
 *
 * `ws/index.ts` is a standalone entry-point script: importing it opens a
 * Redis connection, binds an HTTP server, and registers process signal
 * handlers as module-level side effects (`yarn ws:server` is its only
 * intended runner). To exercise the pure, exported `shouldTerminateConnection`
 * predicate in isolation, every side-effecting dependency is mocked below and
 * fake timers keep the module's own `setInterval` schedulers from ever firing
 * during the test run.
 *
 * The connection manager is replaced by a list the tests control, so what a
 * revocation message closes can be asserted too. The connection handler and the
 * real manager have their own tests.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const live = vi.hoisted(() => ({
  conns: [] as object[],
  memberships: [] as object[],
  onMessage: [] as Array<(channel: string, message: string) => void>,
}));

vi.mock('./connection-manager', () => ({
  ConnectionManager: class {
    broadcastActions = () => {};
    broadcastToOrgAll = () => {};
    getAll = () => live.conns;
  },
}));

vi.mock('ioredis', () => {
  // `duplicate()` matters: the WS server calls startConfigInvalidation() at
  // boot, which needs its own connection because a client in subscriber mode
  // can issue no other commands. Without it, importing this module throws.
  // A function declaration, not an arrow: this stands in for a constructor
  // (`new Redis(...)`) and an arrow cannot be `new`ed.
  function makeClient(): Record<string, unknown> {
    return {
      disconnect: vi.fn(),
      duplicate: vi.fn(() => makeClient()),
      on: vi.fn((event: string, handler: (channel: string, message: string) => void) => {
        if (event === 'message') {
          live.onMessage.push(handler);
        }
      }),
      publish: vi.fn().mockResolvedValue(1),
      subscribe: vi.fn().mockResolvedValue(undefined),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    };
  }
  return { default: vi.fn().mockImplementation(makeClient) };
});

vi.mock('ws', () => ({
  WebSocketServer: vi.fn().mockImplementation(function MockWebSocketServer() {
    return {
      close: vi.fn(),
      on: vi.fn(),
    };
  }),
}));

vi.mock('node:http', () => ({
  createServer: vi.fn(() => ({
    close: vi.fn(),
    listen: vi.fn((_port: number, cb?: () => void) => cb?.()),
  })),
}));

vi.mock('./org-broadcaster', async original => ({
  ...(await original<typeof import('./org-broadcaster')>()),
  refreshScopes: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/server/lib/prisma', () => ({
  prisma: {
    cycle: { findUnique: vi.fn() },
    issue: { findMany: vi.fn() },
    organization: {
      findMany: vi.fn(async () => [
        { archivedAt: null, id: 'o1', samlConfiguration: null, suspendedAt: null },
      ]),
    },
    organizationMember: { findMany: vi.fn(async () => live.memberships) },
    user: {
      findMany: vi.fn(async () => [
        { active: true, id: 'gone' },
        { active: true, id: 'stays' },
      ]),
    },
  },
}));

describe('ws/index shouldTerminateConnection', () => {
  // biome-ignore lint/suspicious/noExplicitAny: dynamically imported module shape
  let shouldTerminateConnection: any;

  beforeAll(async () => {
    // Prevent the module's own webhook/cycle-rollover/re-auth setIntervals
    // from ever firing a real callback against the mocked prisma above.
    vi.useFakeTimers();
    const mod = await import('./index');
    shouldTerminateConnection = mod.shouldTerminateConnection;
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  const activeUser = { active: true };
  const deactivatedUser = { active: false };
  const liveOrg = { archivedAt: null, samlConfiguration: null, suspendedAt: null };
  const suspendedOrg = { archivedAt: null, suspendedAt: new Date('2026-07-01T00:00:00Z') };
  const archivedOrg = { archivedAt: new Date('2026-07-01T00:00:00Z'), suspendedAt: null };
  const member = { role: 'member' };

  it('keeps a connection whose user is active, org is live, and membership holds', () => {
    expect(shouldTerminateConnection(activeUser, liveOrg, member, false)).toBe(false);
  });

  it('terminates when the user has been deactivated', () => {
    expect(shouldTerminateConnection(deactivatedUser, liveOrg, member, false)).toBe(true);
  });

  it('terminates when the user row is missing (deleted)', () => {
    expect(shouldTerminateConnection(undefined, liveOrg, member, false)).toBe(true);
    expect(shouldTerminateConnection(null, liveOrg, member, false)).toBe(true);
  });

  it('terminates when the org is suspended', () => {
    expect(shouldTerminateConnection(activeUser, suspendedOrg, member, false)).toBe(true);
  });

  it('terminates when the org is archived', () => {
    expect(shouldTerminateConnection(activeUser, archivedOrg, member, false)).toBe(true);
  });

  it('terminates when the org row is missing (deleted)', () => {
    expect(shouldTerminateConnection(activeUser, undefined, member, false)).toBe(true);
    expect(shouldTerminateConnection(activeUser, null, member, false)).toBe(true);
  });

  // The multi-org case: the org is fine and the user is fine, but they no
  // longer belong to it. Before the membership arm existed, this connection
  // stayed open (and kept receiving the org's SyncActions) until the
  // 24h access token expired.
  it('terminates when the user has been removed from the org', () => {
    expect(shouldTerminateConnection(activeUser, liveOrg, null, false)).toBe(true);
    expect(shouldTerminateConnection(activeUser, liveOrg, undefined, false)).toBe(true);
  });

  it('terminates an ordinary session once the org enforces SSO, sparing SSO sessions and owners', () => {
    const org = { ...liveOrg, samlConfiguration: { enabled: true, ssoEnforced: true } };
    expect(shouldTerminateConnection(activeUser, org, member, false)).toBe(true);
    expect(shouldTerminateConnection(activeUser, org, member, true)).toBe(false);
    expect(shouldTerminateConnection(activeUser, org, { role: 'owner' }, false)).toBe(false);

    const optional = { ...liveOrg, samlConfiguration: { enabled: true, ssoEnforced: false } };
    expect(shouldTerminateConnection(activeUser, optional, member, false)).toBe(false);
  });

  it('terminates when both user and org checks fail', () => {
    expect(shouldTerminateConnection(deactivatedUser, suspendedOrg, member, false)).toBe(true);
  });
});

describe('ws/index immediate revocation', () => {
  const socket = (userId: string) => ({
    orgId: 'o1',
    ssoExempt: false,
    userId,
    ws: { close: vi.fn(), readyState: 1 },
  });

  beforeAll(async () => {
    vi.useFakeTimers();
    await import('./index');
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  it.each([
    [
      'a removal on the sync channel',
      'sync:o1',
      {
        action: 'D',
        data: { userId: 'gone' },
        id: '1',
        modelId: 'm1',
        modelName: 'OrganizationMember',
      },
    ],
    ['a locked workspace', 'session:revoked', { orgId: 'o1' }],
    ['a locked account', 'session:revoked', { userId: 'gone' }],
  ])('closes the socket at once on %s, and no other', async (_name, channel, message) => {
    const gone = socket('gone');
    const stays = socket('stays');
    live.conns = [gone, stays];
    live.memberships = [{ organizationId: 'o1', role: 'member', userId: 'stays' }];
    for (const handle of live.onMessage) {
      handle(channel, JSON.stringify(message));
    }
    // Well inside the 60 s sweep interval.
    await vi.advanceTimersByTimeAsync(100);
    expect(gone.ws.close).toHaveBeenCalledWith(4003, expect.any(String));
    expect(stays.ws.close).not.toHaveBeenCalled();
  });
});
