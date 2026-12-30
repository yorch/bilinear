import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';
import {
  COLLAB_LINEAGE,
  COLLAB_MERGE_REQUEST,
  COLLAB_MERGE_TURN,
  COLLAB_MERGED,
  COLLAB_META,
  COLLAB_SAVE_REQUEST,
  COLLAB_SAVED,
  COLLAB_SAVING,
  COLLAB_SEED_ANSWER,
  COLLAB_SEED_REQUEST,
  COLLAB_STALE_REASON,
  COLLAB_TOKEN_SEPARATOR,
} from '@/lib/collab';
import { SESSION_REQUEST_TIMEOUT_MS } from '@/lib/sync-config';

/** How long joining may take before the room counts as out of reach. */
const GIVE_UP_MS = 4_000;
/** The same, right after an attempt that got nowhere. */
const GIVE_UP_AGAIN_MS = 800;
const UNREACHABLE_MEMORY_MS = 60_000;
const TOKEN_RETRY_MS = 10_000;
const REJOIN_MS = 1_000;
const NOT_NOW_RETRY_MS = 100;
/** How long to wait for a turn to merge before doing it anyway. */
const TURN_MS = 4_000;

let unreachableAt = Number.NEGATIVE_INFINITY;

export interface CollabRoom {
  doc: Y.Doc;
  provider: HocuspocusProvider;
}

export interface CollabConnectionOptions {
  /** Whether `onReady` is going to add text to a room that has some. */
  hasText: () => boolean;
  /** Whether these hold something that this version of the editor would delete. */
  isUnknown: (types: Iterable<unknown>) => boolean;
  name: string;
  /** Edits are, or stopped, reaching the room; `unsent` if some already did not. */
  onConnected: (connected: boolean, unsent?: boolean) => void;
  /** The room is gone for this document: carry on without it. A new one may follow. */
  onLost: () => void;
  /** The room holds something this version of the editor does not know. Final. */
  onOutdated: () => void;
  /**
   * The document is up to date with the room. `html` is set when the room is
   * empty and this client has to fill it with that text, at once. Return `false`
   * if that is not possible right now.
   */
  onReady: (room: CollabRoom, html: string | null) => boolean;
  /** The document as it was at the last `onSaving` is what the stored text holds now. */
  onSaved: () => void;
  /** `complete` unless this client has edits the server did not know of. */
  onSaving: (complete: boolean) => void;
  /** No answer so far. Joining is still being tried. */
  onUnreachable: () => void;
  url: string;
}

// A short-lived ticket: the Yjs server never sees the long-lived access cookie.
async function fetchWsTicket(): Promise<string> {
  // A rejection, the timeout's included, reaches `onAuthenticationFailed`.
  const res = await fetch('/api/auth/ws-ticket', {
    cache: 'no-store',
    credentials: 'include',
    signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS),
  });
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
  private turn: 'asked' | 'given' | null = null;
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

  /**
   * Has the server save the text now. False when it may not have all of it: then
   * that is up to the client.
   */
  saveNow(): boolean {
    const provider = this.room?.provider;
    if (
      !(this.ready && provider?.synced) ||
      provider.hasUnsyncedChanges ||
      provider.configuration.websocketProvider.status !== 'connected'
    ) {
      return false;
    }
    provider.sendStateless(COLLAB_SAVE_REQUEST);
    return true;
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
    this.turn = null;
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
        if (this.room?.doc !== doc) {
          return;
        }
        if (payload.startsWith(COLLAB_SEED_ANSWER)) {
          this.enter(payload.slice(COLLAB_SEED_ANSWER.length));
        } else if (payload === COLLAB_MERGE_TURN) {
          if (this.ready) {
            provider.sendStateless(COLLAB_MERGED);
          } else {
            this.turn = 'given';
            this.enter(null);
          }
        } else if (this.ready && payload === COLLAB_SAVING) {
          this.options.onSaving(!provider.hasUnsyncedChanges);
        } else if (this.ready && payload === COLLAB_SAVED) {
          this.options.onSaved();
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
    const seed = collabFragment(room.doc).length > 0 ? null : (html ?? '');
    if (seed === null && this.turn !== 'given' && this.options.hasText()) {
      if (!this.turn) {
        this.turn = 'asked';
        room.provider.sendStateless(COLLAB_MERGE_REQUEST);
        this.after(TURN_MS, () => {
          if (this.room === room && !this.ready) {
            this.turn = 'given';
            this.enter(null);
          }
        });
      }
      return;
    }
    if (this.options.isUnknown([collabFragment(room.doc)])) {
      this.outdated();
      return;
    }
    this.ready = true;
    if (!this.options.onReady(room, seed)) {
      this.ready = false;
      this.after(NOT_NOW_RETRY_MS, () => this.room === room && this.enter(html));
      return;
    }
    // Before the editor sees the change, which deletes what it cannot read.
    room.doc.on('beforeObserverCalls', transaction => {
      if (this.room === room && this.options.isUnknown(transaction.changed.keys())) {
        this.outdated();
      }
    });
    unreachableAt = Number.NEGATIVE_INFINITY;
    if (this.turn) {
      room.provider.sendStateless(COLLAB_MERGED);
      this.turn = null;
    }
    this.fillUnconfirmed = seed !== null && room.provider.hasUnsyncedChanges;
    this.options.onConnected(true);
  }

  private outdated(): void {
    this.options.onOutdated();
    this.stop();
  }

  private closed(provider: HocuspocusProvider, reason: string): void {
    const wasReady = this.ready;
    this.turn = null;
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
