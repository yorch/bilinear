import type { CreateIssueInput } from '@/components/issues/create-issue-modal';
import { toast } from '@/lib/toast';
import { getErrorMessage } from '@/lib/utils';

/** Everything the create modal needs to offer an issue again. */
export type IssueDraft = CreateIssueInput & { teamId: string };

const TITLE_PREVIEW_LENGTH = 60;

/**
 * Read a draft out of an `issueCreate` input, or null if it is not one. The
 * queue may have folded later edits into it, so a null means "cleared".
 */
export function toIssueDraft(input: unknown): IssueDraft | null {
  const raw = (input ?? {}) as Partial<Record<keyof IssueDraft, unknown>>;
  if (typeof raw.teamId !== 'string' || typeof raw.title !== 'string') {
    return null;
  }
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  return {
    assigneeId: text(raw.assigneeId),
    cycleId: text(raw.cycleId),
    description: text(raw.description),
    dueDate: text(raw.dueDate),
    estimate: typeof raw.estimate === 'number' ? raw.estimate : undefined,
    labelIds: Array.isArray(raw.labelIds) ? (raw.labelIds as string[]) : [],
    parentId: text(raw.parentId),
    priority: typeof raw.priority === 'number' ? raw.priority : 0,
    projectId: text(raw.projectId),
    stateId: text(raw.stateId),
    teamId: raw.teamId,
    title: raw.title,
  };
}

/**
 * The server refused a new issue. Say which one and why, and offer to reopen it
 * with everything the user had entered.
 */
export function reportRejectedCreate(
  err: Error,
  draft: IssueDraft,
  t: (key: string, params?: Record<string, string | number>) => string,
  reopen: (draft: IssueDraft) => void,
): void {
  const title =
    draft.title.length > TITLE_PREVIEW_LENGTH
      ? `${draft.title.slice(0, TITLE_PREVIEW_LENGTH)}…`
      : draft.title;
  toast.error(
    t('issues.createFailedNamed', {
      reason: getErrorMessage(err, t('issues.createFailed')),
      title,
    }),
    { label: t('issues.editAndRetry'), onClick: () => reopen(draft) },
  );
}
