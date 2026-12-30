/**
 * WebSocket client with automatic reconnection and ping/pong handling.
 * Connects to the standalone WS server (default port 3001).
 *
 * Authentication uses short-lived (60s) WS tickets fetched from
 * `/api/auth/ws-ticket`. The endpoint reads the httpOnly access cookie
 * server-side and returns a narrowly-scoped ticket — the long-lived
 * access token never reaches client JavaScript. A fresh ticket is
 * fetched on every (re)connect, so reconnects after the 60s ticket
 * lifetime still authenticate.
 *
 * That same response carries the endpoint URL (`wsUrl`), because it is the
 * one channel that can deliver a RUNTIME-configured value: `NEXT_PUBLIC_*`
 * is inlined by `next build`, so a deployment running the published image
 * has no way to set it. See `src/lib/ws-url.ts` for the resolution rules.
 */

import { fetchWsTicket, type WsTicket } from '@/lib/client-session';
import { WS_HEARTBEAT_CLIENT_TIMEOUT_MS } from '@/lib/sync-config';
import { resolveBrowserWsUrl } from '@/lib/ws-url';

export type WsMessage =
  | { cmd: 'connected'; orgId: string }
  | { cmd: 'sync'; sync: SerializedSyncAction[] }
  | { cmd: 'ping' }
  | { cmd: 'pong' }
  | { cmd: 'resync' };

export interface SerializedSyncAction {
  action: string;
  createdAt: string;
  data: object | null;
  id: string;
  modelId: string;
  modelName: string;
  organizationId: string;
  /**
   * The writing transaction's xid8 (`sync_actions.xact_id`) as a decimal
   * string. The delta-sync cursor is a `(xactId, id)` tuple — BIGSERIAL ids
   * alone race when transactions commit out of order, so this field is what
   * the client uses to advance `lastSyncId` (encoded as `xactId-id`). See
   * `SyncService.getDeltaSyncActions` for the server-side commit-order fence.
   */
  xactId: string;
}

type MessageHandler = (msg: WsMessage) => void;
type StatusHandler = (connected: boolean) => void;

const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
// If we haven't received any frame (data or ping) for this long, the
// underlying socket is presumed dead even if the OS hasn't reaped it.
// Server pings every 30s, so 75s gives 2 missed pings of slack before
// we force a reconnect. Sourced from the shared `sync-config` module so
// client and server can't silently drift — see `src/lib/sync-config.ts`.
const HEARTBEAT_TIMEOUT_MS = WS_HEARTBEAT_CLIENT_TIMEOUT_MS;

export class WsClient {
  private ws: WebSocket | null = null;
  private reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  /** Not running: before `connect()` and after `disconnect()`. */
  private destroyed = true;
  private connected = false;
  /** Fetching a ticket, with no socket to show for it yet. */
  private opening = false;
  /** Tells an attempt that finished late that a newer one replaced it. */
  private attempt = 0;

  private messageHandlers: Set<MessageHandler> = new Set();
  private statusHandlers: Set<StatusHandler> = new Set();

  /**
   * Explicit override (tests, or an embedder that already knows the URL).
   * When set it wins over both the server-provided and build-time values.
   */
  private wsUrlOverride: string | null;

  constructor(wsUrl?: string) {
    this.wsUrlOverride = wsUrl ?? null;
  }

  /**
   * Resolved per connect rather than once in the constructor, so a change to
   * the server-side `WS_PUBLIC_URL` takes effect on the next reconnect
   * instead of requiring a page reload.
   */
  private resolveUrl(serverProvided: string | null): string {
    if (this.wsUrlOverride) {
      return this.wsUrlOverride;
    }
    return resolveBrowserWsUrl(
      serverProvided ?? process.env.NEXT_PUBLIC_WS_URL,
      process.env.NEXT_PUBLIC_WS_PORT,
    );
  }

  onMessage(handler: MessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onStatusChange(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  connect() {
    this.destroyed = false;
    void this.openSocket();
  }

  /**
   * Skip what is left of the backoff, e.g. because the network is back. Does
   * nothing while a socket is open or an attempt is under way.
   */
  reconnectNow() {
    if (this.destroyed || this.isBusy()) {
      return;
    }
    // A socket still closing (a dead connection can take minutes) would report
    // its end during the new attempt.
    const wasConnected = this.connected;
    this.dropSocket();
    if (wasConnected) {
      this.connected = false;
      this.notifyStatus(false);
    }
    this.clearReconnectTimer();
    this.reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
    void this.openSocket();
  }

  disconnect() {
    this.destroyed = true;
    this.opening = false;
    this.attempt++;
    this.clearReconnectTimer();
    this.dropSocket();
  }

  /** An attempt is under way, or there is a socket that is not on its way out. */
  private isBusy(): boolean {
    return this.opening || (this.ws !== null && this.ws.readyState <= 1); /* CONNECTING or OPEN */
  }

  /** Close the current socket, if any, and hear nothing more from it. */
  private dropSocket() {
    const { ws } = this;
    this.ws = null;
    this.clearHeartbeatTimer();
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.close();
    }
  }

  private async openSocket() {
    // Two sockets would both deliver messages, and only the last one is tracked.
    if (this.destroyed || this.isBusy()) {
      return;
    }

    const attempt = ++this.attempt;
    this.opening = true;
    let session: WsTicket | null = null;
    try {
      session = await fetchWsTicket();
    } catch {
      // Unreachable, failing or not answering; retried below.
    }
    if (attempt !== this.attempt) {
      return;
    }
    this.opening = false;
    if (!session) {
      // Usually a transient failure on the ticket endpoint. When the session
      // itself is gone `fetchWsTicket` has already started the navigation that
      // ends this client.
      this.scheduleReconnect();
      return;
    }

    const base = this.resolveUrl(session.wsUrl);
    if (!base) {
      return;
    }

    this.clearReconnectTimer();
    const url = `${base}?token=${encodeURIComponent(session.ticket)}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.resetHeartbeat();
    };

    ws.onmessage = (event: MessageEvent) => {
      this.resetHeartbeat();
      try {
        const msg = JSON.parse(event.data as string) as WsMessage;
        if (msg.cmd === 'ping') {
          ws.send(JSON.stringify({ cmd: 'pong' }));
          return;
        }
        if (msg.cmd === 'connected') {
          // The server's ack, sent once this socket is subscribed to the org's
          // stream. An open socket alone is not that: the server may still
          // refuse it, and counting it as success would reset the backoff on
          // every attempt.
          this.reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
          this.connected = true;
          this.notifyStatus(true);
        }
        for (const handler of this.messageHandlers) {
          handler(msg);
        }
      } catch {
        // Ignore malformed messages
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) {
        // Superseded: the live socket is another one.
        return;
      }
      this.clearHeartbeatTimer();
      // Only notify "disconnected" if we had previously notified "connected".
      // A failed handshake should not flip status downstream — scheduleReconnect
      // already handles the retry.
      if (this.connected) {
        this.connected = false;
        this.notifyStatus(false);
      }
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose fires after onerror, so reconnect is handled there
    };
  }

  private scheduleReconnect() {
    if (this.destroyed) {
      return;
    }
    // Clear any pending timer first — without this, rapid open/close churn
    // can stack timers and produce duplicate sockets on every reconnect.
    this.clearReconnectTimer();
    // Spread out, or every client would come back at once after a server restart.
    const delay = this.reconnectDelay * (0.5 + Math.random() / 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
      void this.openSocket();
    }, delay);
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private resetHeartbeat() {
    this.clearHeartbeatTimer();
    this.heartbeatTimer = setTimeout(() => {
      // No frames for too long — force a reconnect rather than wait for
      // the OS to reap a half-open TCP connection.
      this.ws?.close();
    }, HEARTBEAT_TIMEOUT_MS);
  }

  private clearHeartbeatTimer() {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private notifyStatus(connected: boolean) {
    for (const handler of this.statusHandlers) {
      handler(connected);
    }
  }
}
