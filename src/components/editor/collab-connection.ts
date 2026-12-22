import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';
import {
  COLLAB_LINEAGE,
  COLLAB_META,
  COLLAB_SEED_ANSWER,
  COLLAB_SEED_REQUEST,
  COLLAB_STALE_REASON,
  COLLAB_TOKEN_SEPARATOR,
} from '@/lib/collab';

/** How long the stored text stays read-only while the room is being joined. */
const GIVE_UP_MS = 4_000;
/** The same, right after an attempt that got nowhere. */
const GIVE_UP_AGAIN_MS = 800;
const UNREACHABLE_MEMORY_MS = 60_000;
const TOKEN_RETRY_MS = 10_000;
const REJOIN_MS = 1_000;
const NOT_NOW_RETRY_MS = 100;

let unreachableAt = Number.NEGATIVE_INFINITY;

export interface CollabRoom {
  doc: Y.Doc;
  provider: HocuspocusProvider;
}

export interface CollabConnectionOptions {
  name: string;
  /** Edits are, or stopped, reaching the room; `unsent` if some already did not. */
  onConnected: (connected: boolean, unsent?: boolean) => void;
  /** The room is gone for this document: carry on without it. A new one may follow. */
  onLost: () => void;
  /**
   * The document is up to date with the room. `html` is set when the room is
   * empty and this client has to fill it with that text, at once. Return `false`
   * if that is not possible right now.
   */
  onReady: (room: CollabRoom, html: string | null) => boolean;
  /** No answer so far. Joining is still being tried. */
  onUnreachable: () => void;
  url: string;
}

// A short-lived ticket: the Yjs server never sees the long-lived access cookie.
async function fetchWsTicket(): Promise<string> {
  const res = await fetch('/api/auth/ws-ticket', { cache: 'no-store', credentials: 'include' });
  if (!res.ok) {
    throw new Error('Failed to fetch ws-ticket for YJS');
  }
  const json = (await res.json()) as { ticket: string };
  return json.ticket;
}

/** Whether the room holds a document, an empty one included. */
export const collabFragment = (doc: Y.Doc) => doc.getXmlFragment('default');

/**
 * Joins one collaborative room and says when its document may be edited.
 *
 * A Yjs document that has not synced is empty, which says nothing about the
 * stored text. So nobody gets to see it before `onReady`.
 */
export class CollabConnection {
  private room: CollabRoom | null = null;
  private ready = false;
  /** This client filled the room and has no word yet that it arrived. */
  private fillUnconfirmed = false;
  private timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly options: CollabConnectionOptions) {}

  start(): void {
    this.join();
    if (navigator.onLine === false) {
      this.options.onUnreachable();
      return;
    }
    const recent = Date.now() - unreachableAt < UNREACHABLE_MEMORY_MS;
    this.after(recent ? GIVE_UP_AGAIN_MS : GIVE_UP_MS, () => this.giveUp());
  }

  stop(): void {
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.leave();
  }

  private after(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
  }

  private giveUp(): void {
    if (!this.ready) {
      unreachableAt = Date.now();
      this.options.onUnreachable();
    }
  }

  private leave(): void {
    const room = this.room;
    this.room = null;
    this.ready = false;
    this.fillUnconfirmed = false;
    room?.provider.destroy();
    room?.doc.destroy();
  }

  private join(): void {
    const doc = new Y.Doc();
    const provider: HocuspocusProvider = new HocuspocusProvider({
      document: doc,
      name: this.options.name,
      onAuthenticationFailed: ({ reason }) => {
        if (this.room?.doc !== doc) {
          return;
        }
        console.warn('[collab] Authentication failed:', reason);
        this.options.onConnected(false);
        this.giveUp();
        // A refusal is final; a ticket that could not be fetched is not, and the
        // provider does not ask for another by itself.
        if (reason.startsWith('Failed to get token')) {
          this.after(TOKEN_RETRY_MS, () => {
            if (this.room?.doc === doc && !provider.isAuthenticated) {
              void provider.onOpen(new Event('open'));
            }
          });
        }
      },
      onClose: ({ event }) => {
        if (this.room?.doc !== doc) {
          return;
        }
        this.options.onConnected(false, this.ready && provider.hasUnsyncedChanges);
        // Called before the socket's own handler has updated its status, which
        // tells a lost connection from a dismissal.
        queueMicrotask(() => {
          if (this.room?.doc === doc) {
            this.closed(provider, event.reason);
          }
        });
      },
      onStateless: ({ payload }) => {
        if (this.room?.doc === doc && payload.startsWith(COLLAB_SEED_ANSWER)) {
          this.enter(payload.slice(COLLAB_SEED_ANSWER.length));
        }
      },
      onSynced: () => {
        if (this.room?.doc !== doc) {
          return;
        }
        if (this.ready) {
          this.options.onConnected(true);
        } else if (collabFragment(doc).length > 0) {
          this.enter(null);
        } else {
          provider.sendStateless(COLLAB_SEED_REQUEST);
        }
      },
      onUnsyncedChanges: ({ number }) => {
        if (this.room?.doc === doc && number === 0) {
          this.fillUnconfirmed = false;
        }
      },
      token: async () => {
        const ticket = await fetchWsTicket();
        const lineage = doc.getMap(COLLAB_META).get(COLLAB_LINEAGE);
        return lineage ? `${ticket}${COLLAB_TOKEN_SEPARATOR}${lineage}` : ticket;
      },
      url: this.options.url,
    });
    this.room = { doc, provider };
    // Somebody else was given the turn to fill the room, and now has.
    doc.on('update', () => {
      if (this.room?.doc === doc && !this.ready && provider.synced && collabFragment(doc).length) {
        this.enter(null);
      }
    });
  }

  private enter(html: string | null): void {
    const { room } = this;
    // A turn to fill the room ends with the connection it was given to.
    if (!room || this.ready || !room.provider.synced) {
      return;
    }
    this.ready = true;
    const seed = collabFragment(room.doc).length > 0 ? null : (html ?? '');
    if (!this.options.onReady(room, seed)) {
      this.ready = false;
      this.after(NOT_NOW_RETRY_MS, () => this.room === room && this.enter(html));
      return;
    }
    unreachableAt = Number.NEGATIVE_INFINITY;
    this.fillUnconfirmed = seed !== null && room.provider.hasUnsyncedChanges;
    this.options.onConnected(true);
  }

  private closed(provider: HocuspocusProvider, reason: string): void {
    const wasReady = this.ready;
    // The server closed this document but not the socket, so the provider will
    // not come back by itself.
    const dismissed = provider.configuration.websocketProvider.status === 'connected';
    // If the text put into an empty room never arrived, someone else will be
    // asked to; coming back with this copy would then add it a second time.
    if (dismissed || this.fillUnconfirmed) {
      if (wasReady) {
        this.options.onLost();
      }
      this.leave();
      this.after(reason === COLLAB_STALE_REASON ? 0 : REJOIN_MS, () => this.join());
    }
    if (!wasReady) {
      this.giveUp();
    }
  }
}
