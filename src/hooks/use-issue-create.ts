'use client';

import { useParams, useRouter } from 'next/navigation';
import { useCallback, useMemo } from 'react';
import type { CreateIssueInput } from '@/components/issues/create-issue-modal';
import { useTranslations } from '@/hooks/use-translations';
import type { DBIssue, DBTeam, DBWorkflowState } from '@/lib/db';
import { ISSUE_CREATE_MUTATION } from '@/lib/graphql-queries';
import { unsavedIdentifier } from '@/lib/identifiers';
import { defaultIssueStateId } from '@/lib/issue-default-state';
import { reportRejectedCreate, toIssueDraft } from '@/lib/issue-draft';
import { toast } from '@/lib/toast';
import { TransactionQueue } from '@/lib/transaction-queue';
import { useStore } from '@/providers/store-provider';

/**
 * Optimistic issue creation shared by the team page and the globally-mounted
 * create modal: insert the row immediately (offline support), enqueue the
 * mutation, then fill in what the server decided, or drop the row and offer the
 * text back when it is refused.
 */
export function useIssueCreate(
  team: DBTeam | null | undefined,
  states: DBWorkflowState[],
): (input: CreateIssueInput) => Promise<void> {
  const { issueStore, uiStore } = useStore();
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

      // The row carries its final id from the start, so edits and sub-issues made
      // before the server has answered are queued against a row it will have. It
      // also makes the create idempotent: the queue is at-least-once (a row is
      // only unpersisted after the response, so a reload while the request is in
      // flight replays it), and the server returns the existing issue for a
      // repeated id instead of numbering a second one.
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const effectiveStateId = input.stateId ?? defaultIssueStateId(team, states) ?? '';
      issueStore.applySyncAction('I', id, {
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
        id,
        identifier: unsavedIdentifier(team.key),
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

      txQueue.enqueue(
        ISSUE_CREATE_MUTATION,
        {
          input: {
            ...input,
            id,
            stateId: effectiveStateId || undefined,
            teamId: team.id,
          },
        },
        {
          onError: (err, variables) => {
            issueStore.applySyncAction('D', id, null);
            const draft = toIssueDraft(variables.input);
            if (draft) {
              reportRejectedCreate(err, draft, t, d => uiStore.openCreateIssueModal(d));
            }
          },
          onSuccess: data => {
            const created = (data as { issueCreate?: { issue?: DBIssue } })?.issueCreate?.issue;
            if (created) {
              issueStore.applySyncAction('I', created.id, created);
            }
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
    [team, states, issueStore, uiStore, txQueue, t, router, workspace],
  );
}
