'use client';

import { useCallback, useRef, useState } from 'react';
import { readCommentDraft, writeCommentDraft } from '@/lib/comment-drafts';

/**
 * The text of a comment composer, kept until it is posted or discarded. The third
 * value is for a post that succeeded: it clears the draft unless there has been
 * more typing since.
 */
export function useCommentDraft(issueId: string, parentId?: string) {
  const id = `${issueId}:${parentId ?? ''}`;
  const [draft, setDraft] = useState(() => ({ id, text: readCommentDraft(issueId, parentId) }));
  let { text } = draft;
  if (draft.id !== id) {
    // Another issue in the same composer. Set during render, so that its text
    // never shows, or gets saved, under the wrong issue.
    text = readCommentDraft(issueId, parentId);
    setDraft({ id, text });
  }
  const update = useCallback(
    (next: string) => {
      setDraft({ id, text: next });
      writeCommentDraft(next, issueId, parentId);
    },
    [id, issueId, parentId],
  );
  const latest = useRef({ id, text });
  latest.current = { id, text };
  const clearPosted = useCallback(
    (posted: string) => {
      const current =
        latest.current.id === id ? latest.current.text : readCommentDraft(issueId, parentId);
      if (current === posted) {
        update('');
      }
    },
    [id, issueId, parentId, update],
  );
  return [text, update, clearPosted] as const;
}
