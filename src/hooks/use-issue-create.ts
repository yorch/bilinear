'use client';

import { runInAction } from 'mobx';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useMemo } from 'react';
import type { CreateIssueInput } from '@/components/issues/create-issue-modal';
import { useTranslations } from '@/hooks/use-translations';
import type { DBIssue, DBTeam, DBWorkflowState } from '@/lib/db';
import { ISSUE_CREATE_MUTATION } from '@/lib/graphql-queries';
import { defaultIssueStateId } from '@/lib/issue-default-state';
import { toast } from '@/lib/toast';
import { TransactionQueue } from '@/lib/transaction-queue';
import { getErrorMessage } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

/**
 * Optimistic issue creation shared by the team page and the globally-mounted
 * create modal: insert a temp row immediately (offline support), enqueue the
 * mutation, then swap in the server row — or drop the temp row — on settle.
 */
export function useIssueCreate(
  team: DBTeam | null | undefined,
  states: DBWorkflowState[],
): (input: CreateIssueInput) => Promise<void> {
  const { issueStore } = useStore();
  const t = useTranslations();
  const router = useRouter();
  const params = useParams<{ workspace?: string }>();
  const workspace = params?.workspace;
  const txQueue = useMemo(() => new TransactionQueue(), []);

  return useCallback(
    async (input: CreateIssueInput) => {
      if (!team) {
        return;
      }

      const tempId = `temp-${crypto.randomUUID()}`;
      const now = new Date().toISOString();
      const effectiveStateId = input.stateId ?? defaultIssueStateId(team, states) ?? '';
      issueStore.applySyncAction('I', tempId, {
        archivedAt: null,
        assigneeId: input.assigneeId ?? null,
        branchName: null,
        canceledAt: null,
        completedAt: null,
        createdAt: now,
        creatorId: null,
        cycleId: input.cycleId ?? null,
        description: input.description ?? null,
        dueDate: input.dueDate ?? null,
        estimate: input.estimate ?? null,
        id: tempId,
        identifier: `${team.key}-…`,
        labelIds: input.labelIds,
        number: 0,
        organizationId: team.organizationId,
        parentId: input.parentId ?? null,
        priority: input.priority,
        prioritySortOrder: 0,
        projectId: input.projectId ?? null,
        sortOrder: 0,
        startedAt: null,
        stateId: effectiveStateId,
        teamId: team.id,
        title: input.title,
        trashed: false,
        updatedAt: now,
      } as DBIssue);

      // Client-generated id makes the create idempotent: the queue is
      // at-least-once (a row is only unpersisted after the response, so a
      // reload while the request is in flight replays it), and the server
      // returns the existing issue for a repeated id instead of numbering a
      // second one.
      txQueue.enqueue(
        ISSUE_CREATE_MUTATION,
        {
          input: {
            ...input,
            id: crypto.randomUUID(),
            stateId: effectiveStateId || undefined,
            teamId: team.id,
          },
        },
        {
          onError: err => {
            console.error('[useIssueCreate] issueCreate failed:', err);
            toast.error(getErrorMessage(err, t('issues.createFailed')));
            runInAction(() => {
              issueStore.pool.delete(tempId);
            });
          },
          onSuccess: data => {
            const created = (data as { issueCreate?: { issue?: DBIssue } })?.issueCreate?.issue;
            runInAction(() => {
              issueStore.pool.delete(tempId);
              if (created) {
                issueStore.applySyncAction('I', created.id, created);
              }
            });
            // The identifier only exists once the server has numbered the issue,
            // so the confirmation toast (with an Open action) is raised here
            // rather than by the caller, which resolves optimistically.
            if (created?.identifier) {
              toast.success(
                t('issueDetail.createModal.issueCreatedNamed', { identifier: created.identifier }),
                workspace
                  ? {
                      label: t('issueDetail.createModal.openIssue'),
                      onClick: () => router.push(`/${workspace}/issue/${created.id}`),
                    }
                  : undefined,
              );
            }
          },
        },
      );
    },
    [team, states, issueStore, txQueue, t, router, workspace],
  );
}
