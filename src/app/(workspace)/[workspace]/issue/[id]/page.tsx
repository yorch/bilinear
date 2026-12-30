'use client';

import { ArrowLeft } from 'lucide-react';
import { computed } from 'mobx';
import { observer } from 'mobx-react-lite';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useMemo, useState } from 'react';
import { ArchivedIssueBanner } from '@/components/issues/archived-issue-banner';
import { IssueActionsMenu } from '@/components/issues/issue-actions-menu';
import { IssueDetailContent } from '@/components/issues/issue-detail-content';
import { SubscribeButton, useIssueSubscription } from '@/components/issues/issue-detail-panel';
import { WorkspaceNotFound } from '@/components/layouts/workspace-not-found';
import { InlineRetry } from '@/components/shared/inline-retry';
import { DetailPanelSkeleton } from '@/components/ui/skeleton';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useHotkeys } from '@/hooks/use-hotkeys';
import { useIssueRemoval } from '@/hooks/use-issue-removal';
import { useIssueShortcuts } from '@/hooks/use-issue-shortcuts';
import { useIssueUpdate } from '@/hooks/use-issue-update';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import { safePathUnder } from '@/lib/deep-link';
import { gqlMutate, isGqlErrorCode, isPermissionError } from '@/lib/graphql';
import { toIssueDetail, toIssueLabels, toIssueSyncRow, toIssueUsers } from '@/lib/issue-mappers';
import { getErrorMessage } from '@/lib/utils';
import { isOffTeam, isTeamRolePending } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';
import type { IssueDetail, IssueLabel, IssueUser, WorkflowState } from '@/types/issues';

/** What a cold-miss fetch returns: the issue row plus the team data the store may not have yet. */
interface FetchedIssue {
  issue: Record<string, unknown>;
  /** The URL segment this answers. */
  key: string;
  labels: IssueLabel[];
  team: {
    id: string;
    key: string;
    states: WorkflowState[];
    members: Array<{ user: IssueUser }>;
  };
}

const ISSUE_QUERY = `
  query Issue($id: ID!) {
    issue(id: $id) {
      id identifier number title description priority estimate stateId teamId organizationId
      assigneeId projectId cycleId parentId dueDate startDate snoozedUntilAt projectMilestoneId
      branchName sortOrder prioritySortOrder trashed createdAt updatedAt
      labels { id name color teamId }
      team {
        id key
        states { id name color type }
        members { user { id displayName initials avatarUrl avatarBackgroundColor } }
      }
    }
    labels {
      nodes { id name color teamId }
    }
  }
`;

const IssueDetailPage = observer(function IssueDetailPage() {
  const t = useTranslations();
  const { workspace, id: key } = useParams<{ workspace: string; id: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { issueStore, teamStore, workflowStateStore, labelStore, syncStore, userStore } =
    useStore();

  // `from`/`fromLabel` are set by list pages (my-issues, project, custom
  // views, etc.) when linking into this route, so close/breadcrumb can
  // return to the actual referrer instead of always falling back to the
  // issue's own team page. Validated to stay within this workspace.
  const fromPath = searchParams.get('from');
  const fromLabel = searchParams.get('fromLabel');
  const returnTo = fromLabel ? safePathUnder(fromPath, `/${workspace}`) : null;

  // The page renders from the shared `issueStore` — the same pool the list and
  // the overlay panel read — so a remote edit (WS SyncAction), a start date or a
  // parent link shows up here exactly as it does there. It used to hold a
  // one-shot GraphQL snapshot in `useState`, which never saw either.
  //
  // The URL carries the issue's id, or its identifier in links from emails and
  // ones people type (`/issue/ENG-5`). The lookup by identifier reads every
  // row, so it is computed apart: the page re-renders only if the answer changes.
  const idInStore = useMemo(
    () => computed(() => (issueStore.findById(key) ?? issueStore.findByIdentifier(key))?.id),
    [issueStore, key],
  ).get();

  // The server is only asked on a cold miss (a deep link before bootstrap has
  // filled the store). The fetched row is written into the store, after which
  // the page reads it from there like any other issue.
  const [fetched, setFetched] = useState<FetchedIssue | null>(null);
  // The server also knows identifiers the store has not been told about.
  const id = idInStore ?? (fetched?.key === key ? String(fetched.issue.id) : null);
  const storeIssue = id ? issueStore.findById(id) : null;

  const loadIssue = useCallback(async (): Promise<FetchedIssue | null> => {
    if (issueStore.findById(key) ?? issueStore.findByIdentifier(key)) {
      return null;
    }
    // `gqlMutate` rather than raw `gql`: a missing issue comes back as a
    // NOT_FOUND *error* alongside `data.issue === null`, so reading `data`
    // alone cannot tell "this issue does not exist" from "the request failed".
    // Both used to land on "Issue not found", which told someone whose network
    // had dropped that their issue was gone.
    const data = await gqlMutate(ISSUE_QUERY, { id: key });
    if (!data.issue) {
      return null;
    }
    const issue = data.issue as Record<string, unknown> & { team: FetchedIssue['team'] };
    const { team, ...row } = issue;
    return {
      issue: row,
      key,
      labels: (data.labels as { nodes: IssueLabel[] } | undefined)?.nodes ?? [],
      team,
    };
  }, [key, issueStore]);

  const {
    cause,
    error: loadFailed,
    loading,
    refetch: reloadIssue,
  } = useRetryableFetch<FetchedIssue | null>(loadIssue, [loadIssue], null, {
    onData: loaded => {
      if (!loaded) {
        return;
      }
      setFetched(loaded);
      const syncRow = toIssueSyncRow(loaded.issue);
      if (syncRow && !issueStore.findById(syncRow.id)) {
        issueStore.applySyncAction('U', syncRow.id, syncRow);
      }
    },
  });

  const team = storeIssue ? teamStore.findById(storeIssue.teamId) : null;
  const parentIssue = storeIssue?.parentId ? issueStore.findById(storeIssue.parentId) : null;

  const issue: IssueDetail | null = storeIssue ? toIssueDetail(storeIssue, labelStore) : null;

  // Prefer the stores for team data (live); fall back to what the cold-miss
  // fetch brought with it for a store that has not bootstrapped yet.
  const storeStates = storeIssue ? workflowStateStore.findByTeamId(storeIssue.teamId) : [];
  const states: WorkflowState[] =
    storeStates.length > 0 ? storeStates : (fetched?.team.states ?? []);
  const storeUsers = toIssueUsers(userStore.all);
  const users: IssueUser[] =
    storeUsers.length > 0 ? storeUsers : (fetched?.team.members.map(m => m.user) ?? []);
  const storeLabels = toIssueLabels(labelStore.all);
  const labels: IssueLabel[] = storeLabels.length > 0 ? storeLabels : (fetched?.labels ?? []);
  const teamKey = team?.key ?? fetched?.team.key ?? '';

  useDocumentTitle(issue ? `${issue.identifier} ${issue.title}` : null);

  // A NOT_FOUND is an answer, not a failure — it renders as "no such issue"
  // rather than as something worth retrying. An issue deleted remotely while
  // open leaves the store and lands here too, and so does one whose team just
  // turned private, which a guest is refused rather than told is missing.
  const notFound =
    !storeIssue &&
    !loading &&
    (!loadFailed || isGqlErrorCode(cause, 'NOT_FOUND') || isGqlErrorCode(cause, 'FORBIDDEN'));

  // The default (store-backed) updater: optimistic write, queue, rollback and
  // reconcile all land in the pool this page now reads.
  const handleUpdate = useIssueUpdate();

  const { subscribed, toggle: toggleSubscription } = useIssueSubscription(
    issue && !isOffTeam(issue.teamId) && !isTeamRolePending(issue.teamId) ? issue.id : undefined,
  );
  useHotkeys('shift+s', toggleSubscription, {}, [subscribed, issue?.id]);

  const handleClose = () => {
    if (returnTo) {
      router.push(returnTo);
    } else if (teamKey) {
      router.push(`/${workspace}/team/${teamKey}`);
    } else {
      router.push(`/${workspace}`);
    }
  };

  // The same single-key shortcuts the list pages bind against the selected
  // row (S/A/P/L/D/Shift+E/Shift+P/Q, Backspace), plus I and Cmd/Ctrl+. — here
  // the open issue is always the target.
  const { archive } = useIssueRemoval({ onRemoved: handleClose });
  const { closeProperty, openProperty } = useIssueShortcuts({
    identifier: issue?.identifier,
    issueId: issue?.id,
    onArchive: issue ? () => archive(issue.id) : undefined,
    onUpdate: handleUpdate,
  });

  // A guest may be synced an issue they may not ask for by id, so a refusal only
  // counts once the first sync is in.
  const syncPending = syncStore.status === 'idle' || syncStore.status === 'bootstrapping';
  if (!issue && (loading || (syncPending && isPermissionError(cause)))) {
    return <DetailPanelSkeleton />;
  }

  if (notFound) {
    return <WorkspaceNotFound title={t('issueDetail.issueNotFound')} />;
  }

  if (!issue) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <InlineRetry
          message={getErrorMessage(cause, t('common.somethingWentWrong'))}
          onRetry={() => void reloadIssue()}
        />
      </div>
    );
  }

  // A full page, not the overlay panel. This route used to mount
  // `IssueDetailPanel`, which is a fixed 480px right-hand sheet with its own
  // backdrop — so opening an issue URL directly showed the issue crammed into a
  // narrow column with two thirds of the window blank white. The panel is now
  // overlay-only; both surfaces share `IssueDetailContent`.
  const breadcrumbLabel = returnTo ? (fromLabel ?? '') : t('issueDetail.backToTeam');

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden" data-testid="issue-detail-page">
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            className="flex min-w-0 items-center gap-1 truncate text-xs text-muted-foreground hover:text-foreground"
            onClick={handleClose}
            type="button"
          >
            <ArrowLeft className="h-3 w-3 shrink-0" />
            <span className="truncate">{breadcrumbLabel}</span>
          </button>
          {team && (
            <>
              <span className="text-muted-foreground">/</span>
              <Link
                className="truncate text-xs text-muted-foreground hover:text-foreground"
                href={`/${workspace}/team/${team.key}`}
              >
                {team.name}
              </Link>
            </>
          )}
          {parentIssue && (
            <>
              <span className="text-muted-foreground">/</span>
              <Link
                className="shrink-0 font-mono text-xs text-muted-foreground hover:text-foreground"
                data-testid="issue-parent-link"
                href={`/${workspace}/issue/${parentIssue.id}`}
                title={parentIssue.title}
              >
                {parentIssue.identifier}
              </Link>
            </>
          )}
          <span className="text-muted-foreground">/</span>
          <span className="shrink-0 font-mono text-xs text-foreground-secondary">
            {issue.identifier}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <SubscribeButton onToggle={toggleSubscription} subscribed={subscribed} />
          <IssueActionsMenu
            issue={issue}
            labels={labels}
            onRemoved={handleClose}
            onUpdate={handleUpdate}
            states={states}
            users={users}
          />
        </div>
      </header>
      <ArchivedIssueBanner issueId={issue.id} />
      <div className="min-w-0 flex-1 overflow-y-auto">
        <IssueDetailContent
          issue={issue}
          // Following a link to another issue keeps this route mounted; drafts
          // and in-flight uploads must not carry over to it.
          key={issue.id}
          labels={labels}
          layout="page"
          onPropertyClose={closeProperty}
          onUpdate={handleUpdate}
          openProperty={openProperty}
          states={states}
          users={users}
        />
      </div>
    </div>
  );
});

export default IssueDetailPage;
