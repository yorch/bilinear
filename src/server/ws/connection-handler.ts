import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';
import { WS_PING_INTERVAL_MS, WS_PONG_TIMEOUT_MS } from '@/lib/sync-config';
import type { WsTicketPayload } from '@/server/lib/jwt';
import { childLogger } from '@/server/lib/logger';
import type { SyncVisibility } from '@/server/lib/sync-visibility';
import {
  type ClientInfo,
  type ConnectionManager,
  MAX_SOCKETS_PER_USER,
} from './connection-manager';

const log = childLogger({ module: 'ws' });

const OPEN = 1;

interface ConnectionDeps {
  connections: ConnectionManager;
  getVisibility: (userId: string, orgId: string) => Promise<SyncVisibility>;
  /** Called after an org's last socket closed. */
  releaseOrg: (orgId: string) => void;
  /** Closes the socket if its session no longer holds, else refreshes its scope. */
  revalidate: (client: ClientInfo) => Promise<void>;
  /** Resolves once the org's stream is flowing; rejects if it cannot. */
  subscribeOrg: (orgId: string) => Promise<void>;
  verifyTicket: (token: string) => Promise<WsTicketPayload>;
}

/**
 * Admit one socket. Never rejects: `ws` ignores the promise, so anything thrown
 * here would be an unhandled rejection and take the whole process down.
 */
export function createConnectionHandler(deps: ConnectionDeps) {
  const { connections } = deps;

  return async (ws: WebSocket, req: Pick<IncomingMessage, 'url'>): Promise<void> => {
    let client: ClientInfo | null = null;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let lastPongAt = Date.now();

    // Every listener goes on before the first await. An 'error' event with no
    // listener is thrown, and a close that happens while authenticating must
    // still be seen or the client would be tracked forever.
    ws.on('error', (err: Error) => {
      log.error({ err, orgId: client?.orgId }, 'Client error');
    });
    ws.on('close', () => {
      clearInterval(pingTimer);
      if (!client) {
        return;
      }
      const { orgId, userId } = client;
      const orgEmpty = connections.remove(client);
      client = null;
      log.info({ orgId, total: connections.clientCount(), userId }, 'Client disconnected');
      if (orgEmpty) {
        deps.releaseOrg(orgId);
      }
    });
    // Native pong control frame, the transport-level liveness signal.
    ws.on('pong', () => {
      lastPongAt = Date.now();
    });
    ws.on('message', (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString()) as { cmd: string };
        if (msg.cmd === 'pong') {
          lastPongAt = Date.now();
        }
      } catch {
        // Ignore malformed messages
      }
    });

    try {
      // ws_ticket from the query string: ws://host:3001/?token=<ticket>
      const token = new URL(req.url ?? '/', 'http://localhost').searchParams.get('token');
      if (!token) {
        ws.close(4001, 'Missing token');
        return;
      }

      const session = await deps.verifyTicket(token).catch(() => null);
      if (!session?.orgId || !session.userId) {
        ws.close(4001, 'Invalid token');
        return;
      }
      const { orgId, ssoExempt, userId } = session;

      const refuseOverCap = () => {
        const isOver = connections.countForUser(orgId, userId) >= MAX_SOCKETS_PER_USER;
        if (isOver) {
          ws.close(4004, 'Too many connections');
        }
        return isOver;
      };
      if (refuseOverCap()) {
        return;
      }

      // Resolve what this socket may receive BEFORE it is registered, so no
      // batch can reach it unfiltered in the gap.
      const visibility = await deps.getVisibility(userId, orgId);
      if (ws.readyState !== OPEN) {
        return;
      }

      // Again, with no await before `add`: sockets opened at the same time all
      // passed the check above.
      if (refuseOverCap()) {
        return;
      }

      const admitted = connections.add(orgId, userId, ws, visibility, ssoExempt);
      client = admitted;
      await deps.subscribeOrg(orgId);
      // The ticket only says the session was good when it was issued. Checked once
      // subscribed, so that a revocation from here on reaches this socket too.
      await deps.revalidate(admitted);
      if (ws.readyState !== OPEN) {
        return;
      }

      log.info({ orgId, total: connections.clientCount(), userId }, 'Client connected');

      // The client treats this ack, not the open socket, as "connected".
      ws.send(JSON.stringify({ cmd: 'connected', orgId }));

      // Heartbeat: ping every WS_PING_INTERVAL_MS; if no pong arrives within
      // WS_PONG_TIMEOUT_MS the socket is dropped, so half-open connections don't
      // accumulate ConnectionManager entries.
      //
      // Two ping mechanisms run together on purpose, and each covers what the
      // other can't:
      //   - A native `ws.ping()` control frame. The peer's transport auto-replies
      //     with a `pong` frame WITHOUT its JS event loop running, so
      //     `lastPongAt` advances even when a browser tab is backgrounded/janked
      //     but its TCP is alive. A connection that survived a TCP reset (no
      //     transport underneath) can no longer answer it, so this is what
      //     actually reaps those.
      //   - The app-level `{cmd:'ping'}` frame. A browser cannot observe native
      //     ping/pong from JavaScript, so this is the only heartbeat the CLIENT
      //     can see to reset its own idle-liveness timer (see ws-client.ts).
      // `lastPongAt` is refreshed by EITHER pong, so a socket is terminated only
      // when both the transport AND the app layer have gone silent.
      lastPongAt = Date.now();
      pingTimer = setInterval(() => {
        if (ws.readyState !== OPEN) {
          return;
        }
        if (Date.now() - lastPongAt > WS_PONG_TIMEOUT_MS) {
          log.info({ orgId, userId }, 'Pong timeout — terminating socket');
          ws.terminate();
          return;
        }
        ws.ping();
        ws.send(JSON.stringify({ cmd: 'ping' }));
      }, WS_PING_INTERVAL_MS);
    } catch (err) {
      log.error({ err }, 'Failed to admit client');
      // The client retries with backoff. Leaving the socket open would look
      // like a live connection that never receives anything.
      ws.close(1011, 'Server error');
    }
  };
}
