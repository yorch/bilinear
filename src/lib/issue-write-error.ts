import { getErrorMessage } from '@/lib/utils';

/** Editable issue field → the label it carries in the UI. */
const FIELD_LABEL_KEYS: Record<string, string> = {
  assigneeId: 'issueDetail.properties.assignee',
  cycleId: 'issueDetail.properties.cycle',
  description: 'issueDetail.description',
  dueDate: 'issueDetail.properties.dueDate',
  estimate: 'issueDetail.properties.estimate',
  labelIds: 'issueDetail.properties.labels',
  parentId: 'issueDetail.properties.parent',
  priority: 'issueDetail.properties.priority',
  projectId: 'issueDetail.properties.project',
  projectMilestoneId: 'issueDetail.properties.milestone',
  startDate: 'issueDetail.properties.startDate',
  stateId: 'issueDetail.properties.status',
};

/**
 * "ENG-5: Status was not saved. <reason>". A queued write can be refused long
 * after it was made, several at a time, so the message has to name both the
 * issue and the change.
 */
export function describeIssueWriteError(
  err: Error,
  identifier: string | undefined,
  patch: Record<string, unknown>,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const reason = getErrorMessage(err, t('issues.updateFailed'));
  if (!identifier) {
    return reason;
  }
  const labelKey = Object.keys(patch)
    .map(field => FIELD_LABEL_KEYS[field])
    .find(key => key !== undefined);
  return labelKey
    ? t('issues.fieldNotSaved', { field: t(labelKey), identifier, reason })
    : t('issues.changeNotSaved', { identifier, reason });
}
