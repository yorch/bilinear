/**
 * Shared frontend types for the issue tracker UI.
 * These mirror the GraphQL types returned by the API — kept intentionally
 * narrow (only the fields the UI actually reads).
 */

export interface WorkflowState {
  archivedAt?: string | null;
  color: string;
  id: string;
  name: string;
  type: string;
}

export interface IssueUser {
  avatarBackgroundColor: string;
  avatarUrl?: string | null;
  displayName: string;
  id: string;
  initials: string;
}

export interface IssueLabel {
  color: string;
  id: string;
  name: string;
  /** Unset for a workspace-wide label; see `pickableLabels`. */
  teamId?: string | null;
}

export interface IssueBase {
  assigneeId?: string | null;
  cycleId?: string | null;
  dueDate?: string | null;
  id: string;
  identifier: string;
  labels: IssueLabel[];
  priority: number;
  startDate?: string | null;
  stateId: string;
  title: string;
}

export interface IssueDetail extends IssueBase {
  branchName?: string | null;
  createdAt: string;
  description?: string | null;
  estimate?: number | null;
  projectId?: string | null;
  projectMilestoneId?: string | null;
  snoozedUntilAt?: string | null;
  teamId: string;
  updatedAt: string;
}
