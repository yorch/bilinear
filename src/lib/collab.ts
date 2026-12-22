/**
 * Collaborative-editing (YJS) configuration as the browser sees it.
 *
 * Both fields were previously `NEXT_PUBLIC_*` constants read at module scope
 * in `tiptap-editor.tsx`. `next build` inlines those, so a deployment running
 * the published image could neither enable collab nor point it anywhere
 * reachable — the feature was unreachable for image users regardless of how
 * they configured it. They are now resolved server-side per request and
 * handed down through `CollabProvider`, with the build-time values kept as
 * fallbacks so build-from-source setups are unaffected.
 */

/** Default port of the standalone YJS server (`yarn yjs:server`). */
export const DEFAULT_YJS_PORT = '1234';

export interface CollabConfig {
  /** Whether multi-cursor collaborative editing is active. */
  enabled: boolean;
  /**
   * Endpoint the browser should connect to — a path (`/collab`), an absolute
   * URL, or a bare host. `null` means unconfigured, in which case the client
   * falls back to its build-time value. Resolved by `resolveBrowserWsUrl`.
   */
  serverUrl: string | null;
}

/**
 * Collab off, nothing configured. Used as the context default so a tree
 * rendered without `CollabProvider` (tests, isolated stories) degrades to a
 * plain non-collaborative editor rather than dialing a wrong endpoint.
 */
export const DISABLED_COLLAB_CONFIG: CollabConfig = Object.freeze({
  enabled: false,
  serverUrl: null,
});

// ─── Room protocol ──────────────────────────────────────────────────────────
// Shared by the editor and `src/server/yjs/server.ts`.

/** Yjs map for what a room knows about itself, next to the editor's `default` fragment. */
export const COLLAB_META = 'meta';
/**
 * `COLLAB_META` key naming the history a room's document belongs to. A client
 * coming back with another history holds the same text under other Yjs ids, and
 * merging the two would write everything twice.
 */
export const COLLAB_LINEAGE = 'lineage';
/** Joins the lineage a client holds to its ws_ticket. */
export const COLLAB_TOKEN_SEPARATOR = ' ';
/** Close reason for a client whose lineage is not the room's: start afresh. */
export const COLLAB_STALE_REASON = 'stale-document';
/** Stateless message: the room is empty, may I put the stored text in? */
export const COLLAB_SEED_REQUEST = 'seed?';
/** Prefix of the answer, which goes to one client; the stored HTML follows. */
export const COLLAB_SEED_ANSWER = 'seed:';
/** The room is not empty, but this client has text to add: may it do so now? */
export const COLLAB_MERGE_REQUEST = 'merge?';
/** The answer, to one client at a time. It has everything the ones before it added. */
export const COLLAB_MERGE_TURN = 'merge!';
/** That client is done. */
export const COLLAB_MERGED = 'merged';
/** To all: the document as it is now is about to be written to the HTML column. */
export const COLLAB_SAVING = 'saving';
/** From a client that is done with it: save what the room holds without waiting. */
export const COLLAB_SAVE_REQUEST = 'save!';
/** It has been. */
export const COLLAB_SAVED = 'saved';
