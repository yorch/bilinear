'use client';

import { useCallback, useMemo } from 'react';
import { useIssueWriteGuard } from '@/hooks/use-issue-write-guard';
import { useTranslations } from '@/hooks/use-translations';
import type { DBIssue } from '@/lib/db';
import { ISSUE_UPDATE_MUTATION } from '@/lib/graphql-queries';
import { toIssueSyncRow } from '@/lib/issue-mappers';
import { describeIssueWriteError } from '@/lib/issue-write-error';
import { createClientLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { TransactionQueue } from '@/lib/transaction-queue';
import { useStore } from '@/providers/store-provider';

const log = createClientLogger('use-issue-update');

/**
 * A team move silently removes labels scoped to the old team. The server names
 * them in `issueUpdate.droppedLabelNames`; tell the user which ones went.
 * Informational only (no Undo: the labels don't exist in the new team).
 */
export function droppedLabelNamesOf(data: unknown): string[] {
  return (
    (data as { issueUpdate?: { droppedLabelNames?: string[] | null } } | null)?.issueUpdate
      ?.droppedLabelNames ?? []
  );
}

export function notifyDroppedLabels(
  data: unknown,
  t: (key: string, params?: Record<string, string | number>) => string,
): void {
  const names = droppedLabelNamesOf(data);
  if (names.length > 0) {
    toast.info(t('issues.labelsDroppedOnMove', { count: names.length, labels: names.join(', ') }));
  }
}

/**
 * Injectable override for where optimistic issue state lives, so callers that
 * don't render from the shared `issueStore` can still get the offline-queue/
 * rollback/reconcile machinery below instead of hand-rolling their own copy.
 * All three are optional and default to the `issueStore`-backed behavior this
 * hook has always had — every existing `useIssueUpdate()` call site (team
 * page, my-issues, backlog, custom views, command palette) passes no
 * argument at all, so they're byte-for-byte unaffected by this type existing.
 *
 * Only the standalone issue route (`issue/[id]/page.tsx`) supplies overrides
 * today: it renders from a local `useState` copy of the issue (it can show
 * an issue the store hasn't hydrated yet), not the store, so the default
 * `issueStore.optimisticUpdate`/`applySyncAction` calls would silently write
 * to state the page doesn't read from.
 */
export interface IssueUpdateAdapter {
  /** Apply a patch — or, on rollback, a prior snapshot — optimistically. */
  apply: (id: string, patch: unknown) => void;
  /** Reconcile local state with the authoritative row the mutation returned. */
  reconcile: (id: string, updated: Record<string, unknown>) => void;
  /** Snapshot the pre-update value for `id`, used to roll back on mutation failure. `undefined`/`null` skips rollback (nothing to restore). */
  snapshot: (id: string) => unknown;
}

/**
 * The server stamps `completedAt`/`canceledAt` when an issue enters a closed
 * state and clears them on reopen. Mirror that in the optimistic patch so
 * views keyed on the timestamp (the "Completed: past week" filter) don't hide
 * an issue the moment it is marked Done, until the server echo arrives.
 * Applied to the forward patch only — never to the rollback snapshot.
 */
export function withCloseTimestamps(
  patch: Record<string, unknown>,
  targetStateType: string | undefined,
  now: Date = new Date(),
): Record<string, unknown> {
  if (!('stateId' in patch) || !targetStateType) {
    return patch;
  }
  const stamp = now.toISOString();
  return {
    ...patch,
    canceledAt: targetStateType === 'canceled' ? stamp : null,
    completedAt: targetStateType === 'completed' ? stamp : null,
  };
}

/**
 * The part of a pre-write snapshot that undoes `applied`. Restoring the whole
 * row would also revert whatever arrived since the write was queued, including
 * the identifier of an issue the server numbered in the meantime.
 */
export function priorValues(prior: unknown, applied: object): Record<string, unknown> {
  const before = prior as Record<string, unknown>;
  return Object.fromEntries(Object.keys(applied).map(key => [key, before[key]]));
}

/**
 * Optimistic issue field update shared by the issue surfaces (team page,
 * my-issues, backlog, custom views, command palette, and — via `overrides` —
 * the standalone issue route): apply the patch immediately, enqueue the
 * mutation, roll back + toast on failure, and reconcile with the server row
 * on success.
 */
export function useIssueUpdate(
  overrides?: Partial<IssueUpdateAdapter>,
): (id: string, patch: Record<string, unknown>) => void {
  const { issueStore, workflowStateStore } = useStore();
  const t = useTranslations();
  const mayWrite = useIssueWriteGuard();
  const txQueue = useMemo(() => new TransactionQueue(), []);

  const defaultSnapshot = useCallback((id: string) => issueStore.findById(id), [issueStore]);
  const defaultApply = useCallback(
    (id: string, patch: unknown) => {
      issueStore.optimisticUpdate(id, patch as Partial<DBIssue>);
    },
    [issueStore],
  );
  const defaultReconcile = useCallback(
    (id: string, updated: Record<string, unknown>) => {
      // Validated rather than asserted. `reconcile` is typed on
      // `Record<string, unknown>` because its two implementors reconcile into
      // different shapes (this MobX store, and the standalone issue route's local
      // `useState` copy), so the payload arrives unnarrowed — and the store's
      // apply is a whole-object replace, which would blank the row on a malformed
      // response. Skipping the local reconcile is safe: the authoritative row
      // still arrives over the SyncAction stream.
      const row = toIssueSyncRow(updated);
      if (!row) {
        log.warn('Discarded an unrecognizable issue row from IssueUpdate', undefined, { id });
        return;
      }
      issueStore.applySyncAction('U', id, row);
    },
    [issueStore],
  );

  const snapshot = overrides?.snapshot ?? defaultSnapshot;
  const apply = overrides?.apply ?? defaultApply;
  const reconcile = overrides?.reconcile ?? defaultReconcile;

  return useCallback(
    (id: string, patch: Record<string, unknown>) => {
      if (!mayWrite([id])) {
        return;
      }
      const prior = snapshot(id);
      // These tell the server what to merge against; they are not columns.
      const { descriptionLateBase, ...input } = patch;
      const { descriptionBase: _, ...columns } = input;
      const applied = withCloseTimestamps(
        columns,
        workflowStateStore.findById(String(patch.stateId))?.type,
      );
      apply(id, applied);

      txQueue.enqueue(
        ISSUE_UPDATE_MUTATION,
        { id, input },
        {
          onError: err => {
            const { identifier } = (snapshot(id) ?? prior ?? {}) as Partial<DBIssue>;
            toast.error(describeIssueWriteError(err, identifier, patch, t));
            if (prior) {
              apply(id, priorValues(prior, applied));
            }
          },
          onSuccess: data => {
            notifyDroppedLabels(data, t);
            const updated = (data as { issueUpdate?: { issue?: Record<string, unknown> } })
              ?.issueUpdate?.issue;
            if (updated) {
              reconcile(id, updated);
            }
          },
        },
        typeof descriptionLateBase === 'string'
          ? { lateInput: { descriptionBase: descriptionLateBase } }
          : undefined,
      );
    },
    [apply, mayWrite, snapshot, reconcile, txQueue, t, workflowStateStore],
  );
}
