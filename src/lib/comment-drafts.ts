import { getClientSession } from '@/lib/client-session';

/**
 * Comments that were typed but not posted, in localStorage so that closing the
 * panel or reloading keeps them. Per user, workspace and issue (and, for a
 * reply, the comment it answers).
 */
const PREFIX = 'bilinear:comment-draft:';

function keyFor(issueId: string, parentId?: string): string | null {
  const session = getClientSession();
  return session
    ? `${PREFIX}${session.orgId}:${session.userId}:${issueId}${parentId ? `:${parentId}` : ''}`
    : null;
}

export function isBlankComment(html: string): boolean {
  return !/<(?:img|hr)\b/i.test(html) && html.replace(/<[^>]*>|&nbsp;/g, '').trim() === '';
}

export function readCommentDraft(issueId: string, parentId?: string): string {
  const key = keyFor(issueId, parentId);
  try {
    return (key && localStorage.getItem(key)) || '';
  } catch {
    return '';
  }
}

export function writeCommentDraft(html: string, issueId: string, parentId?: string): void {
  const key = keyFor(issueId, parentId);
  if (!key) {
    return;
  }
  try {
    if (isBlankComment(html)) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, html);
    }
  } catch {
    // Storage is full or blocked: the text still lives in the open composer.
  }
}

/** Forget every draft: the browser is about to act as someone, or somewhere, else. */
export function clearCommentDrafts(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PREFIX)) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Nothing was stored either.
  }
}
