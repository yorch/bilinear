/**
 * Standalone WebSocket server for real-time sync broadcasting.
 *
 * Run with:  yarn ws:server
 *
 * It:
 *  1. Authenticates clients via a short-lived `ws_ticket` JWT passed as a
 *     `token` query param. Tickets are issued by `/api/auth/ws-ticket`.
 *  2. Subscribes to Redis PubSub channel `sync:<orgId>`
 *  3. Broadcasts incoming SyncActions to all connected org clients
 *  4. Sends periodic pings and handles pong / reconnection
 *  5. Periodically re-validates each connection's auth (see
 *     `revalidateConnections`) so a socket authenticated at connect time
 *     doesn't keep receiving the org's sync stream forever after the
 *     underlying user/org is deactivated/suspended — the 60s `ws_ticket`
 *     only proves auth was valid AT CONNECT TIME, and unlike an HTTP
 *     request, a long-lived socket never gives `extractAuthContext` another
 *     chance to re-check.
 */

import { createServer } from 'node:http';
import Redis from 'ioredis';
import { WebSocketServer } from 'ws';
import { SYNC_ACTION_PRUNE_INTERVAL_MS, WS_BROADCAST_COALESCE_MS } from '@/lib/sync-config';
import { config, startConfigInvalidation } from '@/server/config';
import { env } from '@/server/lib/env';
import { verifyWsTicket } from '@/server/lib/jwt';
import { childLogger } from '@/server/lib/logger';
import { prisma } from '@/server/lib/prisma';
import { SESSION_REVOKED_CHANNEL, type SessionRevocation } from '@/server/lib/session-revocation';
import { getSyncVisibility, getSyncVisibilityBatch } from '@/server/lib/sync-visibility';
import {
  checkSessionValidity,
  type SessionMembershipRow,
  type SessionOrgRow,
  type SessionUserRow,
  type SsoSettings,
  ssoRequiredFor,
} from '@/server/middleware/auth';
import { CycleService } from '@/server/services/cycle.service';
import { IssueReminderService } from '@/server/services/issue-reminder.service';
import { createIssueUpdateDeps } from '@/server/services/issue-update-deps';
import { StaleIssueService } from '@/server/services/stale-issue.service';
import { type SyncActionRow, SyncService } from '@/server/services/sync.service';
import { WebhookService } from '@/server/services/webhook.service';
import { restoreUnsavedText } from '@/server/yjs/restore-unsaved';
import { createConnectionHandler } from './connection-handler';
import { type ClientInfo, ConnectionManager } from './connection-manager';
import { OrgBroadcaster, refreshScopes } from './org-broadcaster';
import { SyncBroadcastBatcher } from './sync-batcher';

const log = childLogger({ module: 'ws' });

const PORT = env.WS_PORT;
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
// Run the webhook delivery scheduler every 30s. It picks up any pending
// deliveries whose nextAttemptAt has passed and retries them. Co-locating
// with the WS server (instead of the Next request path) keeps retries
// running between requests on serverless deployments.
const WEBHOOK_RETRY_INTERVAL_MS = 30_000;
// Check for cycles past their endsAt every 5 minutes and roll them over.
const CYCLE_ROLLOVER_INTERVAL_MS = 5 * 60_000;
// Close and archive issues past their team's configured period (in months).
const STALE_ISSUE_SWEEP_INTERVAL_MS = 10 * 60_000;
/** Look for text that a collaborative session never got to save. */
const UNSAVED_TEXT_SWEEP_INTERVAL_MS = 10 * 60_000;
const UNSAVED_TEXT_FIRST_SWEEP_MS = 20_000;
/** Issue reminders fire within this window of their due time. */
const REMINDER_SWEEP_INTERVAL_MS = 30_000;
// Re-validate every live connection's auth (user still active, org not
// suspended/archived) every 60s — matches the ws_ticket's own lifetime, so a
// revoked connection is caught about as fast as a fresh connect attempt
// would be rejected.
const REAUTH_SWEEP_INTERVAL_MS = 60_000;
// Close code for a connection whose auth was found revoked by the sweep.
// Distinct from 4001 (used for connect-time rejection) so the reason is
// unambiguous in logs/client handling.
const REVOKED_CLOSE_CODE = 4003;

// verifyWsTicket() reads JWT_SECRET via getSecret() and throws if unset
if (!process.env.JWT_SECRET) {
  log.fatal('JWT_SECRET is not set — cannot verify tokens');
  process.exit(1);
}

// ─── Redis ───────────────────────────────────────────────────────────────────

const redisSubscriber = new Redis(REDIS_URL, { lazyConnect: false });
const connectionManager = new ConnectionManager();

// Track which org channels we've already subscribed to
const subscribedOrgs = new Set<string>();
// Serialize subscribe/unsubscribe per orgId so a fast disconnect → connect
// cycle can't end up with the channel marked "subscribed" while the actual
// Redis SUBSCRIBE is still in flight (or vice versa).
const orgSubLocks = new Map<string, Promise<void>>();

/** Run `fn` after everything already queued for the org. Rejects if `fn` does. */
async function withOrgSubLock(orgId: string, fn: () => Promise<void>): Promise<void> {
  const run = (orgSubLocks.get(orgId) ?? Promise.resolve()).then(fn);
  const settled = run
    .catch(() => undefined)
    .finally(() => {
      if (orgSubLocks.get(orgId) === settled) {
        orgSubLocks.delete(orgId);
      }
    });
  orgSubLocks.set(orgId, settled);
  await run;
}

async function ensureOrgSubscription(orgId: string) {
  await withOrgSubLock(orgId, async () => {
    if (subscribedOrgs.has(orgId)) {
      return;
    }
    await redisSubscriber.subscribe(`sync:${orgId}`);
    subscribedOrgs.add(orgId);
    log.info({ orgId }, 'Subscribed to Redis channel');
  });
}

async function maybeReleaseOrgSubscription(orgId: string) {
  await withOrgSubLock(orgId, async () => {
    // Re-check inside the lock — a new client may have connected since
    // the disconnect handler queued this release.
    if (connectionManager.clientCount(orgId) > 0) {
      return;
    }
    if (!subscribedOrgs.has(orgId)) {
      return;
    }
    subscribedOrgs.delete(orgId);
    try {
      await redisSubscriber.unsubscribe(`sync:${orgId}`);
    } catch (err) {
      log.error({ err, orgId }, 'Failed to unsubscribe from Redis channel');
      // Re-add so a future client triggers a fresh subscribe attempt
      // rather than silently dropping messages.
      subscribedOrgs.add(orgId);
    }
  });
}

// Coalesce per-org SyncAction broadcasts over a short window (§3.2) so a busy
// org sends one batched `sync` frame per window instead of one per action.
// Each socket receives only what its scope allows (private teams, guest
// roles) — the same `filterVisibleActions` delta sync applies, so the live
// stream and the catch-up path cannot disagree. Serialised actions over Redis
// carry the same field names as `SyncActionRow` (see `serializeSyncAction`);
// the filter only reads `modelName`, `action` and `data`.
const loadScopes = (pairs: ReadonlyArray<{ orgId: string; userId: string }>) =>
  getSyncVisibilityBatch(prisma, pairs);
const broadcaster = new OrgBroadcaster(connectionManager, loadScopes, (visibility, batch) =>
  syncService.filterVisibleActions(batch, visibility),
);
const broadcastBatcher = new SyncBroadcastBatcher<SyncActionRow>((orgId, actions) => {
  void broadcaster.send(orgId, actions);
}, WS_BROADCAST_COALESCE_MS);

redisSubscriber.subscribe(SESSION_REVOKED_CHANNEL).catch((err: unknown) => {
  log.error({ err }, 'Failed to subscribe to session revocations');
});

redisSubscriber.on('message', (channel: string, message: string) => {
  if (channel === SESSION_REVOKED_CHANNEL) {
    const revoked = JSON.parse(message) as SessionRevocation;
    recheckNow(conn =>
      'orgId' in revoked ? conn.orgId === revoked.orgId : conn.userId === revoked.userId,
    );
    return;
  }
  // channel = "sync:<orgId>"
  const orgId = channel.slice('sync:'.length);
  const action = JSON.parse(message) as SyncActionRow;
  broadcastBatcher.add(orgId, action);
  if (action.modelName === 'OrganizationMember' && action.action === 'D') {
    const removedId = (action.data as { userId?: string } | null)?.userId;
    recheckNow(conn => conn.orgId === orgId && conn.userId === removedId);
  }
});

redisSubscriber.on('error', (err: Error) => {
  log.error({ err }, 'Redis subscriber error');
});

// Track whether the pubsub channel has been disrupted at least once.
// ioredis emits `ready` on initial connect and again after every reconnect;
// only reconnects need a catch-up broadcast. Messages published while the
// subscriber was disconnected are gone — the safe response is to ask
// every connected client to re-run deltaSync(), which will pull anything
// the WS missed via the HTTP catch-up endpoint.
//
// `reconnecting` covers the auto-retry path; `end` covers the case where
// retryStrategy gives up and an operator (or ioredis user code) later
// reconnects manually — without setting the flag in both places, a hard
// outage followed by a successful reconnect would silently skip the
// resync hint.
let pubsubWasDisrupted = false;
redisSubscriber.on('reconnecting', () => {
  pubsubWasDisrupted = true;
});
redisSubscriber.on('end', () => {
  pubsubWasDisrupted = true;
});
redisSubscriber.on('ready', () => {
  if (!pubsubWasDisrupted) {
    return;
  }
  pubsubWasDisrupted = false;
  log.warn('Redis subscriber reconnected — broadcasting resync hint');
  const payload = JSON.stringify({ cmd: 'resync' });
  for (const orgId of subscribedOrgs) {
    connectionManager.broadcastToOrgAll(orgId, payload);
  }
});

// ─── Re-auth sweep ───────────────────────────────────────────────────────────
// Connect-time auth (the ws_ticket) only proves the user/org were valid 60s
// ago. A socket can stay open indefinitely afterward, so we periodically
// re-derive the same suspension/deactivation checks `extractAuthContext`
// applies per-request (src/server/middleware/auth.ts) and force-close any
// connection that's no longer valid.

/**
 * Pure predicate: given freshly re-queried user/org/membership rows for a
 * live connection, decide whether it should be force-closed: the same
 * `checkSessionValidity` (fail-closed on a missing row) and "Enforce SSO"
 * checks `extractAuthContext` applies per-request.
 *
 * Kept as a standalone, side-effect-free function (no DB/socket access) so
 * it's unit-testable without a live connection or database.
 */
export function shouldTerminateConnection(
  user: SessionUserRow | null | undefined,
  org: (SessionOrgRow & { samlConfiguration: SsoSettings | null }) | null | undefined,
  membership: SessionMembershipRow | null | undefined,
  ssoExempt: boolean,
): boolean {
  if (!checkSessionValidity(user, org, membership).valid) {
    return true;
  }
  return !ssoExempt && !!membership && ssoRequiredFor(membership.role, org?.samlConfiguration);
}

/** Re-check the matching connections without waiting for the sweep. */
function recheckNow(matches: (conn: ClientInfo) => boolean): void {
  track(revalidateConnections(connectionManager.getAll().filter(matches))).catch((err: unknown) => {
    log.error({ err }, 'Re-checking revoked connections failed');
  });
}

/**
 * Re-validate live connections in one pass and close the ones whose session no
 * longer holds. Batches the
 * user/org/membership lookups into three `findMany` queries (keyed by the
 * distinct ids currently connected) instead of one query per connection, so
 * the sweep's DB cost is bounded by the number of distinct users/orgs, not
 * the number of sockets.
 */
async function revalidateConnections(conns: ClientInfo[]): Promise<void> {
  // `conns` is a snapshot taken by the caller — ConnectionManager is the single
  // source of truth for "what's connected right now" (see its `getAll()`).
  // The terminate loop below must only consider sockets whose user/org were
  // actually included in the batched lookups — a connection that joins
  // DURING the await would be present in a live re-read of the manager but
  // absent from the queried Maps, and shouldTerminateConnection(undefined,
  // undefined) fail-closes, so re-reading `getAll()` after the await would
  // spuriously kill brand-new, fully-authorized connections. Anything that
  // joins mid-sweep just authenticated at connect and is picked up on the
  // next cycle.
  if (conns.length === 0) {
    return;
  }

  const userIds = new Set<string>();
  const orgIds = new Set<string>();
  for (const conn of conns) {
    userIds.add(conn.userId);
    orgIds.add(conn.orgId);
  }

  const [users, orgs, memberships] = await Promise.all([
    prisma.user.findMany({
      select: { active: true, id: true },
      where: { id: { in: [...userIds] } },
    }),
    prisma.organization.findMany({
      select: {
        archivedAt: true,
        id: true,
        samlConfiguration: { select: { enabled: true, ssoEnforced: true } },
        suspendedAt: true,
      },
      where: { id: { in: [...orgIds] } },
    }),
    // Queried as the cross product of the connected users and orgs rather
    // than as the exact (org, user) pairs — an `OR` of N pair-clauses would
    // defeat the composite index. Only rows that actually exist come back,
    // and the map lookup below is keyed by the exact pair, so the extra
    // breadth costs nothing but a slightly wider index scan.
    prisma.organizationMember.findMany({
      select: { organizationId: true, role: true, userId: true },
      where: { organizationId: { in: [...orgIds] }, userId: { in: [...userIds] } },
    }),
  ]);
  const userById = new Map(users.map(u => [u.id, u]));
  const orgById = new Map(orgs.map(o => [o.id, o]));
  const membershipByPair = new Map(
    memberships.map(m => [`${m.organizationId}:${m.userId}`, m] as const),
  );

  // Refresh each live socket's replication scope in the same pass: a team
  // flipped private, or a membership dropped, must stop the stream within one
  // sweep — the same guarantee the sweep already gives a revoked session.
  await refreshScopes(connectionManager, conns, loadScopes);

  for (const conn of conns) {
    if (conn.ws.readyState !== 1 /* OPEN */) {
      continue;
    }
    if (
      shouldTerminateConnection(
        userById.get(conn.userId),
        orgById.get(conn.orgId),
        membershipByPair.get(`${conn.orgId}:${conn.userId}`),
        conn.ssoExempt,
      )
    ) {
      log.info(
        { orgId: conn.orgId, userId: conn.userId },
        'Re-auth sweep: connection revoked — closing socket',
      );
      conn.ws.close(REVOKED_CLOSE_CODE, 'Session revoked');
    }
  }
}

// ─── HTTP + WS server ────────────────────────────────────────────────────────

const httpServer = createServer((_req, res) => {
  res.writeHead(200);
  res.end('WebSocket server');
});

// The only legitimate inbound frame is `{cmd:'pong'}`; everything else the
// client sends is ignored. The `ws` default of 100 MiB per frame would let one
// socket make the server buffer and JSON.parse a hundred megabytes for nothing.
const MAX_INBOUND_PAYLOAD_BYTES = 16 * 1024;
const wss = new WebSocketServer({ maxPayload: MAX_INBOUND_PAYLOAD_BYTES, server: httpServer });

wss.on(
  'connection',
  createConnectionHandler({
    connections: connectionManager,
    getVisibility: (userId, orgId) => getSyncVisibility(prisma, userId, orgId),
    releaseOrg: orgId => {
      // Serialized through the per-org lock so a racing new connection's
      // ensureOrgSubscription() runs after this release completes (or is
      // skipped because the new client repopulated the count).
      void maybeReleaseOrgSubscription(orgId);
    },
    revalidate: client => track(revalidateConnections([client])),
    subscribeOrg: ensureOrgSubscription,
    verifyTicket: verifyWsTicket,
  }),
);

httpServer.listen(PORT, () => {
  log.info({ port: PORT }, 'WebSocket server listening');
});

/** Background work in progress, which shutdown waits for. */
const running = new Set<Promise<unknown>>();
function track<T>(work: Promise<T>): Promise<T> {
  running.add(work);
  const done = () => {
    running.delete(work);
  };
  work.then(done, done);
  return work;
}

// ─── Re-auth sweep scheduler ────────────────────────────────────────────────
const reauthTimer = setInterval(() => {
  track(revalidateConnections(connectionManager.getAll())).catch((err: unknown) => {
    log.error({ err }, 'Re-auth sweep failed');
  });
}, REAUTH_SWEEP_INTERVAL_MS);

// ─── Webhook retry scheduler ────────────────────────────────────────────────
// Periodically drain any due `pending` deliveries. The first attempt for
// each event runs inline in the request path; this loop only services
// retries from earlier failures.
// Both of these consume registry knobs (webhook.maxAttempts /
// autoDisableAfter / requestTimeoutMs, cycles.upcomingCount) from a process
// with no GraphQL request, which is exactly why ConfigService is standalone.
const webhookService = new WebhookService(prisma, config);
const webhookTimer = setInterval(() => {
  track(webhookService.processDuePending()).catch((err: Error) => {
    log.error({ err }, 'Webhook retry sweep failed');
  });
}, WEBHOOK_RETRY_INTERVAL_MS);

// ─── Cycle auto-rollover scheduler ──────────────────────────────────────────
// Find cycles whose endsAt has passed but haven't been marked completed and
// roll them over automatically — same logic as the manual cycleRollover
// mutation, but triggered by time rather than user action.
const redisPublisher = new Redis(REDIS_URL, { lazyConnect: false });
// Shared by the sync-action prune, the cycle rollover and the per-socket
// visibility filter in the broadcast batcher above.
const syncService = new SyncService(prisma, redisPublisher);

// Subscribe to config invalidations unconditionally at boot. This process
// cannot piggyback on the sync channel: it subscribes to `sync:<orgId>` only
// while an org has a live client (see handleConnection/handleClose below), so
// an org with nobody connected would never learn its config changed — while
// this same process is still retrying that org's webhooks.
startConfigInvalidation();

// ─── SyncAction retention scheduler ─────────────────────────────────────────
// `sync_actions` is append-only — one row per mutation in the workspace — so
// it needs an eviction policy or it grows forever and drags the delta query's
// (committed_at, id) scan down with it. Co-located with the other sweeps for
// the same reason the webhook retry loop is: it must run between requests.
const syncPruneTimer = setInterval(() => {
  track(syncService.pruneSyncActions()).catch((err: unknown) => {
    log.error({ err }, 'SyncAction retention sweep failed');
  });
}, SYNC_ACTION_PRUNE_INTERVAL_MS);

// ─── Webhook delivery retention ─────────────────────────────────────────────
// Same hourly cadence: a cheap delete that only has to run between requests.
const deliveryPruneTimer = setInterval(() => {
  track(webhookService.pruneDeliveries()).catch((err: unknown) => {
    log.error({ err }, 'Webhook delivery retention sweep failed');
  });
}, SYNC_ACTION_PRUNE_INTERVAL_MS);

// ─── Settings prune ─────────────────────────────────────────────────────────
// Drops rows for knobs explicitly retired with `deprecated: true`.
//
// This is about key lifecycle, not entity lifecycle. Orgs and teams are
// soft-deleted (`archivedAt`), so their settings must *survive* — an archived
// org can be restored, and losing its configuration would be a silent data
// loss. The polymorphic `scope_id` carries no FK and therefore no cascade,
// which matters only for a genuine hard delete; `ConfigService.deleteScope`
// exists for that case and for "reset every setting at this scope".
//
// What this sweep prevents is a retired key's rows lingering until someone
// reuses the key for a different knob, at which point a stale tenant value
// would silently resurrect with a new meaning.
//
// It deletes ONLY tombstoned keys, never merely-unknown ones: this process may
// be an older version than the one that wrote a row (a rollback, a blue/green
// window, a stale `yarn ws:server`), and treating a newer version's keys as
// garbage would irrecoverably delete every tenant's value for them.
//
// Shares the SyncAction sweep's cadence: both are cheap deletes whose only
// requirement is that they run between requests.
const settingsPruneTimer = setInterval(() => {
  track(config.pruneDeprecatedKeys()).catch((err: unknown) => {
    log.error({ err }, 'Settings prune failed');
  });
}, SYNC_ACTION_PRUNE_INTERVAL_MS);

// The service emits the Cycle/Issue SyncActions itself via the injected
// SyncService, so the sweep is one call.
const cycleService = new CycleService(prisma, config, { sync: syncService });
const cycleRolloverTimer = setInterval(() => {
  track(cycleService.processDueRollovers()).catch((err: Error) => {
    log.error({ err }, 'Cycle auto-rollover sweep failed');
  });
}, CYCLE_ROLLOVER_INTERVAL_MS);

// ─── Issue reminder scheduler ───────────────────────────────────────────────
// Claims due reminders with an atomic DELETE ... RETURNING (safe with several
// ws workers), emits one REMINDER notification each, and a delete SyncAction per
// reminder so open clients drop the chip and the inbox updates live. `sweep`
// loops over full batches within a time budget and guards against re-entrancy.
const issueReminderService = new IssueReminderService(prisma, { sync: syncService });
const reminderTimer = setInterval(() => {
  track(issueReminderService.sweep()).catch((err: Error) => {
    log.error({ err }, 'Issue reminder sweep failed');
  });
}, REMINDER_SWEEP_INTERVAL_MS);

// ─── Auto-close / auto-archive scheduler ────────────────────────────────────
const staleIssueService = new StaleIssueService(prisma, createIssueUpdateDeps(prisma, config));
const staleIssueTimer = setInterval(() => {
  track(staleIssueService.sweep()).catch((err: Error) => {
    log.error({ err }, 'Stale issue sweep failed');
  });
}, STALE_ISSUE_SWEEP_INTERVAL_MS);

// ─── Unsaved collaborative text ─────────────────────────────────────────────
// Here and not in the Yjs server: a workspace that switched collaboration off
// still has the texts it left behind.
const sweepUnsavedText = () => {
  track(restoreUnsavedText()).catch((err: Error) => {
    log.error({ err }, 'Unsaved text sweep failed');
  });
};
const unsavedTextFirstTimer = setTimeout(sweepUnsavedText, UNSAVED_TEXT_FIRST_SWEEP_MS);
const unsavedTextTimer = setInterval(sweepUnsavedText, UNSAVED_TEXT_SWEEP_INTERVAL_MS);

/** Shorter than the 10s most process managers allow before SIGKILL. */
const SHUTDOWN_DEADLINE_MS = 8_000;
let shuttingDown = false;

// Graceful shutdown — handle both SIGTERM (process manager) and SIGINT (Ctrl-C in dev)
async function shutdown() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  clearInterval(webhookTimer);
  clearInterval(deliveryPruneTimer);
  clearInterval(cycleRolloverTimer);
  clearInterval(reminderTimer);
  clearInterval(staleIssueTimer);
  clearTimeout(unsavedTextFirstTimer);
  clearInterval(unsavedTextTimer);
  clearInterval(reauthTimer);
  clearInterval(syncPruneTimer);
  clearInterval(settingsPruneTimer);
  // Flush any SyncActions still buffered in the coalescing window (§3.2) so a
  // graceful shutdown doesn't silently drop a just-published batch.
  broadcastBatcher.flushAll();
  // Sends and sweeps hold database work; exiting under them would abandon a
  // half-applied rollover or a claimed webhook delivery.
  await Promise.race([
    Promise.allSettled([broadcaster.idle(), ...running]),
    new Promise(resolve => setTimeout(resolve, SHUTDOWN_DEADLINE_MS)),
  ]);
  wss.close();
  redisSubscriber.disconnect();
  redisPublisher.disconnect();
  httpServer.close();
  await prisma.$disconnect().catch((err: unknown) => {
    log.error({ err }, 'Failed to close the database pool');
  });
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
