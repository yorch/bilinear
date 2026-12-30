import { announceSession, endClientSession, getClientSession } from '@/lib/client-session';
import { clearCommentDrafts } from '@/lib/comment-drafts';
import { gql } from '@/lib/graphql';
import { clearRecentIssues } from '@/lib/recent-issues';

let signedInHere = false;

/** Whether this document has completed a sign-in; a sign-out ends the document. */
export function hasSignedIn(): boolean {
  return signedInHere;
}

/**
 * Install a GraphQL auth result as httpOnly session cookies. Shared by every
 * login entry point (magic-link verify, OAuth callbacks) so the
 * `/api/auth/session` contract lives in one place.
 *
 * Returns whether the cookie install succeeded.
 */
export async function installSessionCookies(tokens: {
  accessToken: string;
  refreshToken: string;
}): Promise<boolean> {
  const res = await fetch('/api/auth/session', {
    body: JSON.stringify(tokens),
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
  });
  if (res.ok) {
    signedInHere = true;
    await adoptSession(tokens.accessToken);
  }
  return res.ok;
}

/** The shared cookies changed hands; settle this browser's local state to match. */
async function adoptSession(accessToken: string): Promise<void> {
  const next = readSession(accessToken);
  if (!next) {
    return;
  }
  const current = getClientSession();
  if (current?.userId === next.userId && current.orgId !== next.orgId) {
    // Switched or left the workspace from inside the app, after the warning
    // that unsent changes are discarded. (Signing in from the login page has no
    // current session: writes queued before an expiry survive it.)
    const { TransactionQueue } = await import('@/lib/transaction-queue');
    await TransactionQueue.discardPending();
    clearCommentDrafts();
  }
  announceSession(next);
}

/** Read, not verify: the server has just accepted this token. */
function readSession(accessToken: string): { orgId: string; userId: string } | null {
  try {
    const payload = accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const { orgId, userId } = JSON.parse(atob(payload)) as { orgId?: string; userId?: string };
    return userId ? { orgId: orgId ?? '', userId } : null;
  } catch {
    return null;
  }
}

/**
 * Sign out and leave nothing of the session behind in this browser: cookies,
 * stores, write queue, IndexedDB cache, other tabs. The caller must follow with
 * a full document load. Throws, with the session intact, if the cookies could
 * not be cleared.
 *
 * Unsent offline writes stay in IndexedDB for their owner's next sign-in.
 */
export async function signOut(): Promise<void> {
  // Revokes the refresh tokens. Best effort: an already-expired session cannot
  // authenticate it, and must still be able to leave.
  await gql('mutation { logout { success } }').catch(() => undefined);
  const res = await fetch('/api/auth/session', { method: 'DELETE' });
  if (!res.ok) {
    throw new Error(`Sign-out failed: ${res.status}`);
  }
  endClientSession();
  // Here too, for sign-outs on pages without a `SyncProvider` to do it.
  clearRecentIssues();
  // Loaded on demand: the sign-in pages share this module and need no Dexie.
  const [{ db }, { clearCachedData }] = await Promise.all([
    import('@/lib/db'),
    import('@/lib/db-collections'),
  ]);
  // A cache that will not clear is still stamped with its owner, so the next
  // user's bootstrap refuses it (`SyncManager.claimCache`).
  await clearCachedData(db).catch(() => undefined);
}
