import { childLogger } from '@/server/lib/logger';
import type { SyncVisibility } from '@/server/lib/sync-visibility';
import type { SyncActionRow } from '@/server/services/sync.service';
import type { ClientInfo, ConnectionManager, VisibilityFilter } from './connection-manager';

const log = childLogger({ module: 'ws' });

/** Rows whose arrival may change who is allowed to see the rest of the batch. */
const SCOPE_MODELS: ReadonlySet<string> = new Set(['Project', 'Team', 'TeamMembership']);

/**
 * A lookup slower than this stops holding up the org. The batch may still go out
 * late, which clients tolerate: they ignore actions older than what they show.
 */
const DELIVERY_DEADLINE_MS = 10_000;
/** Batches waiting per org beyond which new ones are replaced by a resync. */
const MAX_WAITING_BATCHES = 200;

type LoadScopes = (
  pairs: ReadonlyArray<{ orgId: string; userId: string }>,
) => Promise<SyncVisibility[]>;

/**
 * Re-read what each client may receive. Not only on the periodic sweep: scope
 * changes have to take effect no later than the action that announces them.
 */
export async function refreshScopes(
  connections: ConnectionManager,
  clients: readonly ClientInfo[],
  loadScopes: LoadScopes,
): Promise<void> {
  const readAt = Date.now();
  const pairs = new Map(
    clients.map(({ orgId, userId }) => [`${orgId}:${userId}`, { orgId, userId }]),
  );
  const keys = [...pairs.keys()];
  const scopes = await loadScopes([...pairs.values()]);
  const scopeByKey = new Map(keys.map((key, i) => [key, scopes[i]]));
  for (const client of clients) {
    const scope = scopeByKey.get(`${client.orgId}:${client.userId}`);
    if (scope) {
      connections.setVisibility(client, scope, readAt);
    }
  }
}

interface OrgQueue {
  /** A batch was dropped, so clients must catch up over HTTP. */
  overflowed: boolean;
  tail: Promise<void>;
  waiting: number;
}

function withDeadline(work: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out')), DELIVERY_DEADLINE_MS);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Sends each org's batches one after another. Filtering a batch may query the
 * database, so without the queue a later batch could overtake an earlier one,
 * and clients apply live actions in arrival order.
 */
export class OrgBroadcaster {
  private queues = new Map<string, OrgQueue>();

  constructor(
    private readonly connections: ConnectionManager,
    private readonly loadScopes: LoadScopes,
    private readonly filter: VisibilityFilter<SyncActionRow>,
  ) {}

  send(orgId: string, actions: SyncActionRow[]): Promise<void> {
    const queue = this.queues.get(orgId) ?? {
      overflowed: false,
      tail: Promise.resolve(),
      waiting: 0,
    };
    this.queues.set(orgId, queue);
    if (queue.waiting >= MAX_WAITING_BATCHES) {
      queue.overflowed = true;
      return queue.tail;
    }
    queue.waiting += 1;
    queue.tail = queue.tail
      .then(() => withDeadline(this.deliver(orgId, actions)))
      .catch((err: unknown) => {
        log.error({ err, orgId }, 'Failed to broadcast sync batch, asking clients to resync');
        // Never fall back to the unfiltered batch. The delta endpoint works out
        // the caller's scope for itself.
        this.askToResync(orgId);
      })
      .then(() => {
        queue.waiting -= 1;
        if (queue.waiting > 0) {
          return;
        }
        this.queues.delete(orgId);
        if (queue.overflowed) {
          log.warn({ orgId }, 'Sync batches were dropped, asking clients to resync');
          this.askToResync(orgId);
        }
      });
    return queue.tail;
  }

  /** Resolves once everything handed to `send` so far has gone out. */
  async idle(): Promise<void> {
    await Promise.all([...this.queues.values()].map(queue => queue.tail));
  }

  private askToResync(orgId: string): void {
    this.connections.broadcastToOrgAll(orgId, JSON.stringify({ cmd: 'resync' }));
  }

  private async deliver(orgId: string, actions: SyncActionRow[]): Promise<void> {
    if (actions.some(a => SCOPE_MODELS.has(a.modelName))) {
      await refreshScopes(this.connections, this.connections.getForOrg(orgId), this.loadScopes);
    }
    await this.connections.broadcastActions(orgId, actions, this.filter);
  }
}
