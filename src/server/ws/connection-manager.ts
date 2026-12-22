import type { WebSocket } from 'ws';
import { isUnrestricted, type SyncVisibility } from '@/server/lib/sync-visibility';
import { dropForeignUserRows } from '@/server/services/sync.service';

export interface ClientInfo {
  orgId: string;
  /** From the ticket: may stay when the org enforces SSO. */
  ssoExempt: boolean;
  userId: string;
  /**
   * What this socket may receive. `null` means unrestricted — the common
   * case, which takes the shared pre-serialised frame. A restricted scope
   * (guest somewhere, or locked out of a private team) has the batch filtered
   * per socket before it is sent. Refreshed before any batch that carries a
   * team or team-membership change (see `OrgBroadcaster`), and by the re-auth
   * sweep for changes that were not broadcast.
   */
  visibility: SyncVisibility | null;
  /** When `visibility` was read, so a slower, older read cannot replace it. */
  visibilityReadAt: number;
  ws: WebSocket;
}

/** Narrows a batch of actions to what one restricted scope may receive. */
export type VisibilityFilter<T> = (visibility: SyncVisibility, actions: T[]) => Promise<T[]>;

/**
 * Cap on simultaneous sockets per (org, user). A browser with a dozen tabs is
 * well under this; a script opening sockets in a loop is what it bounds.
 */
export const MAX_SOCKETS_PER_USER = 32;

// Back-pressure threshold: a client whose outbound buffer has grown past this
// (a paused tab, a dead-but-not-yet-reaped socket) is disconnected rather than
// left to pin memory for the whole org. It reconnects and re-runs delta, so no
// data is lost. ~1MB — comfortably above a normal batched frame.
const MAX_BUFFERED_BYTES = 1_000_000;
// Close code for a slow-client disconnect (application range 4000–4999).
export const SLOW_CLIENT_CLOSE_CODE = 4002;

/**
 * Tracks all connected WebSocket clients, indexed by organization ID.
 * Provides broadcast methods for sync actions.
 */
export class ConnectionManager {
  private clients = new Map<string, Set<ClientInfo>>();

  add(
    orgId: string,
    userId: string,
    ws: WebSocket,
    visibility: SyncVisibility | null = null,
    ssoExempt = false,
  ) {
    if (!this.clients.has(orgId)) {
      this.clients.set(orgId, new Set());
    }
    const info: ClientInfo = {
      orgId,
      ssoExempt,
      userId,
      visibility: visibility && !isUnrestricted(visibility) ? visibility : null,
      visibilityReadAt: 0,
      ws,
    };
    this.clients.get(orgId)?.add(info);
    return info;
  }

  /**
   * Replace a live socket's scope with one read from the database at `readAt`.
   * Unrestricted collapses to `null`.
   */
  setVisibility(info: ClientInfo, visibility: SyncVisibility, readAt = Date.now()): void {
    if (readAt < info.visibilityReadAt) {
      return;
    }
    info.visibilityReadAt = readAt;
    info.visibility = isUnrestricted(visibility) ? null : visibility;
  }

  /** Open sockets held by one user in one org. */
  countForUser(orgId: string, userId: string): number {
    let n = 0;
    for (const info of this.clients.get(orgId) ?? []) {
      if (info.userId === userId) {
        n += 1;
      }
    }
    return n;
  }

  /** Returns true if the org now has no remaining clients. */
  remove(info: ClientInfo): boolean {
    const set = this.clients.get(info.orgId);
    if (!set) {
      return true;
    }
    set.delete(info);
    if (set.size === 0) {
      this.clients.delete(info.orgId);
      return true;
    }
    return false;
  }

  /**
   * Broadcast a message to ALL clients in an organization including the sender.
   */
  broadcastToOrgAll(orgId: string, message: string) {
    const set = this.clients.get(orgId);
    if (!set) {
      return;
    }
    for (const info of set) {
      this.sendTo(info, message);
    }
  }

  /**
   * Broadcast one batch of SyncActions to an org, narrowing it per socket.
   *
   * Unrestricted sockets (the common case) all get the same pre-serialised
   * frame. A restricted socket gets the batch run through `filter` first;
   * the filtered result is computed once per distinct scope-holder (keyed by
   * user, since scope is a property of the user in the org, not of the tab)
   * and a batch that filters down to nothing sends no frame at all. The
   * filter may hit the database, so restricted sends complete later than the
   * unrestricted ones. Clients apply live batches in arrival order, so a caller
   * must await one batch before sending the org's next (`OrgBroadcaster` does).
   */
  broadcastActions<T>(orgId: string, actions: T[], filter: VisibilityFilter<T>): Promise<void> {
    const set = this.clients.get(orgId);
    if (!set || actions.length === 0) {
      return Promise.resolve();
    }
    const full = JSON.stringify({ cmd: 'sync', sync: actions });
    const filteredByUser = new Map<string, Promise<string | null>>();
    const pending: Promise<void>[] = [];
    for (const info of set) {
      // A per-user row (Notification, Favorite, IssueReminder) belongs to one recipient and must never reach any
      // other socket, restricted or not — so the shared frame is only safe
      // when this user's own view of the batch is identical to the whole batch.
      const own = dropForeignUserRows(
        actions as unknown as Array<{ action?: string; data: unknown; modelName: string }>,
        info.userId,
      ) as unknown as T[];
      if (!info.visibility) {
        // Identity, not length: a row rewritten for this user (an unshared view
        // turned into a delete) keeps the count but must not get the shared frame.
        if (own.length === actions.length && own.every((row, i) => row === actions[i])) {
          this.sendTo(info, full);
        } else if (own.length > 0) {
          this.sendTo(info, JSON.stringify({ cmd: 'sync', sync: own }));
        }
        continue;
      }
      let frame = filteredByUser.get(info.userId);
      if (!frame) {
        frame = filter(info.visibility, own).then(visible =>
          visible.length > 0 ? JSON.stringify({ cmd: 'sync', sync: visible }) : null,
        );
        filteredByUser.set(info.userId, frame);
      }
      pending.push(
        frame.then(message => {
          if (message) {
            this.sendTo(info, message);
          }
        }),
      );
    }
    return Promise.all(pending).then(() => undefined);
  }

  private sendTo(info: ClientInfo, message: string): void {
    if (info.ws.readyState !== 1 /* OPEN */) {
      return;
    }
    // Back-pressure: a client that can't keep up (buffer past the threshold)
    // is closed rather than sent to — its buffer would otherwise grow
    // unbounded and a slow client would pin memory / block the event loop for
    // the whole org. It reconnects and re-runs delta to catch up.
    if (info.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      info.ws.close(SLOW_CLIENT_CLOSE_CODE, 'slow client');
      return;
    }
    info.ws.send(message);
  }

  /**
   * Every currently-tracked client across all orgs, flattened to a single
   * array. Used by the WS server's periodic re-auth sweep, which needs to
   * walk every live connection regardless of org — this is the single
   * source of truth for "what's connected right now", so callers don't need
   * to maintain their own parallel bookkeeping of the same connect/close
   * events this class already tracks.
   */
  getAll(): ClientInfo[] {
    const all: ClientInfo[] = [];
    for (const set of this.clients.values()) {
      for (const info of set) {
        all.push(info);
      }
    }
    return all;
  }

  /** One org's connected clients. */
  getForOrg(orgId: string): ClientInfo[] {
    return [...(this.clients.get(orgId) ?? [])];
  }

  clientCount(orgId?: string): number {
    if (orgId) {
      return this.clients.get(orgId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.clients.values()) {
      total += set.size;
    }
    return total;
  }
}
