'use client';

import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';
import { useTranslations } from '@/hooks/use-translations';
import { afterHydration } from '@/lib/after-hydration';
import {
  beginClientSession,
  type ClientSession,
  getClientSession,
  onSessionLoss,
} from '@/lib/client-session';
import { clearCommentDrafts } from '@/lib/comment-drafts';
import { reportRejectedCreate, toIssueDraft } from '@/lib/issue-draft';
import { describeIssueWriteError } from '@/lib/issue-write-error';
import { createClientLogger } from '@/lib/logger';
import { clearRecentIssues } from '@/lib/recent-issues';
import { SyncManager } from '@/lib/sync-manager';
import { toast } from '@/lib/toast';
import { TransactionQueue } from '@/lib/transaction-queue';
import { WsClient } from '@/lib/ws-client';
import { useStore } from './store-provider';

const log = createClientLogger('SyncProvider');

/**
 * Bootstraps data and maintains the WebSocket sync connection.
 * Must be rendered inside StoreProvider.
 *
 * `session` is the identity the server rendered the page for. Taking it from
 * there rather than from a request means cached data can be shown when the API
 * is unreachable, and is never shown to anyone but its owner. Null when the page
 * itself is about to redirect to sign-in.
 */
export const SyncProvider = observer(function SyncProvider({
  children,
  session,
}: {
  children: React.ReactNode;
  session: ClientSession | null;
}) {
  const store = useStore();
  const t = useTranslations();
  // Read here (not inside the effect) so retryBootstrap() — which bumps
  // this counter — is what makes the effect below re-run.
  const { retryNonce } = store.syncStore;
  // Primitives, so a re-rendered layout does not restart the sync engine.
  const orgId = session?.orgId;
  const userId = session?.userId;

  // Fallback surface for permanent mutation failures whose enqueue site has
  // no onError (including transactions rehydrated after a reload, whose
  // callbacks never survive). Without this they fail silently.
  useEffect(() => {
    TransactionQueue.setDefaultErrorHandler((err, variables) => {
      const draft = toIssueDraft(variables.input);
      if (draft && variables.id === undefined) {
        reportRejectedCreate(err, draft, t, d => store.uiStore.openCreateIssueModal(d));
        return;
      }
      const issue = store.issueStore.findById(String(variables.id));
      toast.error(
        issue
          ? describeIssueWriteError(
              err,
              issue.identifier,
              (variables.input ?? {}) as Record<string, unknown>,
              t,
            )
          : err.message || t('sync.changeFailed'),
      );
    });
    return () => {
      TransactionQueue.setDefaultErrorHandler(null);
    };
  }, [store, t]);

  useEffect(() => {
    // retryNonce isn't read below — bumping it via retryBootstrap() is what
    // re-runs this effect from scratch (must be referenced here; Biome
    // strips unused effect deps).
    void retryNonce;

    if (!orgId || !userId) {
      return;
    }
    const current: ClientSession = { orgId, userId };

    const previous = getClientSession();
    if (previous && (previous.orgId !== orgId || previous.userId !== userId)) {
      // The stores outlive a client-side navigation; the last session's rows
      // must not.
      store.clearSession();
    }
    beginClientSession(current);
    // Scopes queued writes to this user and workspace; see TransactionQueue.
    TransactionQueue.setActiveSession(current);
    const syncManager = new SyncManager(store, new WsClient());
    const offLoss = onSessionLoss(loss => {
      syncManager.stop();
      if (loss === 'expired') {
        // Same user, signing in again: keep their unsent writes.
        TransactionQueue.pause();
        return;
      }
      TransactionQueue.clearActiveSession();
      clearCommentDrafts();
      clearRecentIssues();
      store.clearSession();
    });

    const cancelStart = afterHydration(() => {
      // Lets `userStore.currentUser` consumers (mention defaults, "is mine?"
      // checks, owner-only UI) resolve. Pages render from it, so it waits too.
      store.userStore.setCurrentUserId(userId);
      syncManager
        .start(current)
        // Replay writes persisted by an earlier page. After the first sync, so
        // that reconciliation has the latest server state: an already-accepted
        // mutation becomes a no-op retry or surfaces a permanent error.
        .then(() => TransactionQueue.hydrate(current))
        .catch(err => {
          log.error('Init error', err);
          store.syncStore.setStatus('error');
        });
    });

    return () => {
      cancelStart();
      offLoss();
      syncManager.stop();
    };
  }, [store, retryNonce, orgId, userId]);

  return <>{children}</>;
});
