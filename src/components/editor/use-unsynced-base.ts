'use client';

import { useRef } from 'react';
import type { EditorChange } from './tiptap-editor';

export interface SaveBase {
  base: string;
  /**
   * The live document has this text too, so the save may replace what is stored.
   * That stops being true if it is delivered late (offline, or replayed after the
   * tab was closed): then the base is needed after all.
   */
  onlyIfLate: boolean;
  /** For a save that failed: the next one then still starts from the same text. */
  undo: () => void;
}

/**
 * The text a save has to be merged against, for edits the live document does not
 * have (`EditorChange.synced`). Such edits may rest on an outdated copy, so the
 * server is told what they started from (`descriptionBase`, `contentBase`).
 *
 * Saves are sent in order, so each one starts from the one before it.
 */
export function useUnsyncedBase() {
  const base = useRef<string | null>(null);
  const live = useRef<string | null>(null);
  const loaded = useRef<EditorChange['loaded']>(undefined);
  return useRef({
    /**
     * Call for every change. `stored` is the saved text as this client knows it.
     * Returns whether it is for this client to save. What the live document has, the
     * server saves, and it knows what else is stored; only the first such text after
     * saves of our own has to replace those.
     */
    note(change: EditorChange, stored: string): boolean {
      const isOurs = !change.synced || base.current !== null;
      if (change.synced) {
        base.current = null;
        live.current = stored;
      } else if (change.loaded !== loaded.current) {
        // The editor was given other text since; that is where this starts from.
        base.current = change.loaded?.html ?? stored;
      } else {
        base.current ??= stored;
      }
      loaded.current = change.loaded;
      return isOurs;
    },
    reset() {
      base.current = null;
      live.current = null;
      loaded.current = undefined;
    },
    /** The base to send with `saved`. */
    take(saved: string): SaveBase | null {
      const from = base.current;
      if (from === null) {
        return live.current === null
          ? null
          : { base: live.current, onlyIfLate: true, undo: () => {} };
      }
      base.current = saved;
      return {
        base: from,
        onlyIfLate: false,
        undo: () => {
          base.current = from;
        },
      };
    },
  }).current;
}
