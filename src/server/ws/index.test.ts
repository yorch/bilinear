/**
 * Unit tests for the WS server's periodic re-auth sweep.
 *
 * `ws/index.ts` is a standalone entry-point script: importing it opens a
 * Redis connection, binds an HTTP server, and registers process signal
 * handlers as module-level side effects (`yarn ws:server` is its only
 * intended runner). To exercise the pure, exported `shouldTerminateConnection`
 * predicate in isolation, every side-effecting dependency is mocked below and
 * fake timers keep the module's own `setInterval` schedulers from ever firing
 * during the test run.
 *
 * The predicate is the only part of the re-auth sweep that's meaningfully
 * unit-testable this way — the sweep's DB batching and actual socket
 * termination (`sweepRevokedConnections`, walking live connections via
 * `ConnectionManager.getAll()`) need a real socket/Redis/DB and are covered
 * by reasoning + code review here; a staging pass should verify a revoked
 * user's WS connection is actually closed within one sweep interval.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
      on: vi.fn(),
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

vi.mock('@/server/lib/prisma', () => ({
  prisma: {
    cycle: { findUnique: vi.fn() },
    issue: { findMany: vi.fn() },
    organization: { findMany: vi.fn().mockResolvedValue([]) },
    user: { findMany: vi.fn().mockResolvedValue([]) },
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
