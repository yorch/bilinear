/**
 * The browser's view of the signed-in session: who this tab is acting as, how
 * an expired access token is renewed, and how tabs sharing one cookie jar and
 * one IndexedDB tell each other that the session changed.
 *
 * Tokens are httpOnly, so nothing here ever sees one. Renewal goes through
 * `POST /api/auth/refresh`, which rotates the cookies server-side and answers
 * with the identity they now carry.
 */

import { loginRedirectPath } from '@/lib/deep-link';
import { createClientLogger } from '@/lib/logger';
import { ACCOUNT_SUSPENDED, suspendedLoginPath } from '@/lib/session-renewal';
import { SESSION_REQUEST_TIMEOUT_MS } from '@/lib/sync-config';

const log = createClientLogger('ClientSession');

export interface ClientSession {
  orgId: string;
  userId: string;
}

/**
 * - `ended`: the user signed out (here or in another tab).
 * - `expired`: the server refused to renew the session.
 * - `replaced`: the cookies now belong to another user or workspace.
 */
export type SessionLoss = 'ended' | 'expired' | 'replaced';

/**
 * - `refreshed`: fresh cookies for the same identity; retry the request.
 * - `lost`: this tab's session is over (see `SessionLoss`); do not retry.
 * - `unavailable`: could not ask (offline, 5xx). The session may still be good.
 */
export type RefreshOutcome = 'lost' | 'refreshed' | 'unavailable';

type ChannelMessage = { type: 'ended' } | { session: ClientSession; type: 'active' };

const CHANNEL_NAME = 'bilinear:session';
const REFRESH_LOCK = 'bilinear:session-refresh';
const REFRESH_STAMP_KEY = 'bilinear:session-refreshed';

let active: ClientSession | null = null;
let refreshing: Promise<RefreshOutcome> | null = null;
let channel: BroadcastChannel | null = null;
const lossListeners = new Set<(loss: SessionLoss) => void>();

function sameSession(a: ClientSession, b: { orgId: string | null; userId: string }): boolean {
  return a.orgId === b.orgId && a.userId === b.userId;
}

function getChannel(): BroadcastChannel | null {
  if (!channel && typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event: MessageEvent<ChannelMessage>) => {
      if (!active) {
        return;
      }
      if (event.data.type === 'ended') {
        loseSession('ended');
      } else if (!sameSession(active, event.data.session)) {
        loseSession('replaced');
      }
    };
  }
  return channel;
}

/** Tell the other tabs which identity the shared cookies now carry. */
export function announceSession(session: ClientSession): void {
  getChannel()?.postMessage({ session, type: 'active' } satisfies ChannelMessage);
}

/** This tab is now acting as `session`. Enables silent renewal on a 401. */
export function beginClientSession(session: ClientSession): void {
  active = session;
  announceSession(session);
}

export function getClientSession(): ClientSession | null {
  return active;
}

/** Run `listener` when this tab stops being allowed to act as its session. */
export function onSessionLoss(listener: (loss: SessionLoss) => void): () => void {
  lossListeners.add(listener);
  return () => {
    lossListeners.delete(listener);
  };
}

/** Sign-out: tear this tab's session down and tell the other tabs. */
export function endClientSession(): void {
  getChannel()?.postMessage({ type: 'ended' } satisfies ChannelMessage);
  active = null;
  notifyLoss('ended');
}

function notifyLoss(loss: SessionLoss): void {
  for (const listener of [...lossListeners]) {
    listener(loss);
  }
}

/**
 * The session is over for a reason other than this tab signing out. Listeners
 * run first (they stop the sync engine and the write queue), then the page
 * leaves: to sign-in, or through a reload that re-derives everything from the
 * new cookies. `active` is cleared up front so nothing sent meanwhile starts
 * another renewal, which is also what makes this run once.
 */
function loseSession(loss: SessionLoss, reason?: string): void {
  if (!active) {
    return;
  }
  active = null;
  notifyLoss(loss);
  if (loss === 'replaced') {
    window.location.reload();
    return;
  }
  if (loss === 'ended') {
    window.location.assign('/login');
    return;
  }
  const path = window.location.pathname + window.location.search;
  window.location.assign(
    reason === ACCOUNT_SUSPENDED ? suspendedLoginPath(path) : loginRedirectPath(path, '/'),
  );
}

interface RefreshStamp extends ClientSession {
  at: number;
}

function readStamp(): RefreshStamp | null {
  try {
    const raw = localStorage.getItem(REFRESH_STAMP_KEY);
    return raw ? (JSON.parse(raw) as RefreshStamp) : null;
  } catch {
    return null;
  }
}

function writeStamp(stamp: RefreshStamp): void {
  try {
    localStorage.setItem(REFRESH_STAMP_KEY, JSON.stringify(stamp));
  } catch {
    // Storage blocked: every tab refreshes for itself, which the server's
    // rotation grace period tolerates.
  }
}

function settle(renewed: { orgId: string | null; userId: string }): RefreshOutcome {
  if (!active) {
    return 'lost';
  }
  if (!sameSession(active, renewed)) {
    loseSession('replaced');
    return 'lost';
  }
  return 'refreshed';
}

/** Rotate the cookies. Throws when the server could not be asked. */
async function rotate(): Promise<
  { orgId: string | null; userId: string } | { refused: true; reason?: string }
> {
  // Bounded because the other tabs wait for this one's lock.
  const res = await fetch('/api/auth/refresh', {
    credentials: 'include',
    method: 'POST',
    signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS),
  });
  if (res.status === 401) {
    const body = (await res.json().catch(() => null)) as { reason?: string } | null;
    return { reason: body?.reason, refused: true };
  }
  if (!res.ok) {
    throw new Error(`Session refresh failed: ${res.status}`);
  }
  const renewed = (await res.json()) as { orgId: string | null; userId: string };
  writeStamp({ at: Date.now(), orgId: renewed.orgId ?? '', userId: renewed.userId });
  return renewed;
}

function withRefreshLock<T>(run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  // `await` keeps the lock for the whole of `run`; the cast is lib.dom typing
  // `request` as returning the callback's (promise) type unflattened.
  return (locks ? locks.request(REFRESH_LOCK, run) : run()) as Promise<T>;
}

async function requestRefresh(requestedAt: number): Promise<RefreshOutcome> {
  // Another tab rotated the shared cookies after our rejected request left, so
  // the request only needs repeating. Rotating again would be harmless but
  // pointless.
  const stamp = readStamp();
  if (stamp && stamp.at > requestedAt) {
    return settle(stamp);
  }
  const renewed = await rotate();
  if ('refused' in renewed) {
    loseSession('expired', renewed.reason);
    return 'lost';
  }
  return settle(renewed);
}

/**
 * Renew the access token. One request at a time: callers in this tab share a
 * promise, and tabs queue on a Web Lock, because the refresh token rotates and
 * replaying a rotated one outside the grace window revokes the whole family.
 *
 * `requestedAt` is when the rejected request was SENT.
 */
export function refreshSession(requestedAt: number): Promise<RefreshOutcome> {
  if (!active) {
    return Promise.resolve('lost');
  }
  if (!refreshing) {
    refreshing = withRefreshLock(() => requestRefresh(requestedAt))
      .catch((err: unknown): RefreshOutcome => {
        log.warn('Session refresh unavailable', err);
        return 'unavailable';
      })
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

/**
 * Send a request that needs a session, renewing it once if the server says it
 * lapsed. Without an active session (sign-in, public pages) this is just
 * `send()`: those pages have nothing to renew.
 *
 * A request still rejected on fresh cookies means the account itself is no
 * longer usable (deactivated, removed), so the cookies are dropped too;
 * otherwise the sign-in page would bounce straight back here.
 */
export async function withSessionRetry<T>(
  send: () => Promise<T>,
  isRejected: (result: T) => boolean,
): Promise<T> {
  const requestedAt = Date.now();
  const first = await send();
  if (!active || !isRejected(first) || (await refreshSession(requestedAt)) !== 'refreshed') {
    return first;
  }
  const second = await send();
  if (isRejected(second) && active) {
    await fetch('/api/auth/session', {
      method: 'DELETE',
      signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS),
    }).catch(() => undefined);
    loseSession('expired');
  }
  return second;
}

/**
 * `fetch` for the session-authenticated REST endpoints. Each attempt, reading the
 * body included, rejects after `timeoutMs`.
 */
export function fetchWithSession(
  url: string,
  timeoutMs = SESSION_REQUEST_TIMEOUT_MS,
): Promise<Response> {
  return withSessionRetry(
    () =>
      fetch(url, {
        credentials: 'include',
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      }),
    res => res.status === 401,
  );
}

export interface WsTicket extends ClientSession {
  ticket: string;
  wsUrl: string | null;
}

/**
 * Fetch a WebSocket ticket. Throws when the server is unreachable or failing;
 * null when it refused one. Every reconnect passes through here, so it is also
 * where a tab finds out that the cookies changed hands without a broadcast
 * (SAML and impersonation set them server-side).
 */
export async function fetchWsTicket(): Promise<WsTicket | null> {
  const res = await fetchWithSession('/api/auth/ws-ticket');
  if (res.status === 401) {
    return null;
  }
  if (!res.ok) {
    throw new Error(`WebSocket ticket request failed: ${res.status}`);
  }
  const data = (await res.json()) as Partial<WsTicket>;
  if (!data.ticket || !data.userId || !data.orgId) {
    return null;
  }
  const session = { orgId: data.orgId, userId: data.userId };
  if (active && !sameSession(active, session)) {
    loseSession('replaced');
    return null;
  }
  return { ...session, ticket: data.ticket, wsUrl: data.wsUrl ?? null };
}

/** Test-only: reset singleton state. */
export function __resetClientSession(): void {
  active = null;
  refreshing = null;
  channel?.close();
  channel = null;
  lossListeners.clear();
}
