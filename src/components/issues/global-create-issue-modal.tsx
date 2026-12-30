'use client';

import { Users } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useParams, usePathname } from 'next/navigation';
import { useState } from 'react';
import { CreateIssueModal } from '@/components/issues/create-issue-modal';
import { JoinTeamButton } from '@/components/teams/join-team-button';
import { Button } from '@/components/ui/button';
import { ModalDialog, ModalHeader } from '@/components/ui/modal-dialog';
import { useIssueCreate } from '@/hooks/use-issue-create';
import { useOrgRole } from '@/hooks/use-org-role';
import { useTranslations } from '@/hooks/use-translations';
import { defaultIssueStateId } from '@/lib/issue-default-state';
import { toIssueLabels, toIssueUsers } from '@/lib/issue-mappers';
import { pickableLabels } from '@/lib/labels';
import { canWriteToTeam, isOffTeam, isTeamRolePending } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';

/**
 * Workspace-wide create-issue modal driven by `uiStore.createIssueModalOpen`
 * (opened by the global `C` shortcut, the command palette's Create Issue
 * action, and the team page's New-issue button). Defaults to the team from
 * the current route when on a team page (otherwise the alphabetically first
 * team), but the in-modal team picker lets the user switch before creating.
 */
export const GlobalCreateIssueModal = observer(function GlobalCreateIssueModal() {
  const { uiStore } = useStore();

  // Gate before any store-collection reads: while closed this observer
  // tracks only the open flag, so user/label/state churn doesn't re-render
  // an invisible subtree on every page.
  if (!uiStore.createIssueModalOpen) {
    return null;
  }
  return <GlobalCreateIssueModalInner />;
});

const GlobalCreateIssueModalInner = observer(function GlobalCreateIssueModalInner() {
  const {
    cycleStore,
    issueStore,
    labelStore,
    projectStore,
    teamStore,
    uiStore,
    userStore,
    workflowStateStore,
  } = useStore();
  const t = useTranslations();
  // `teamCreate` is owner/admin-only.
  const { canManageOrg, isGuest } = useOrgRole();
  const params = useParams<{ workspace?: string; key?: string }>();
  const pathname = usePathname();

  // Only teams the server accepts a new issue in: the viewer can also see public
  // teams they are not on, and teams they are a guest of.
  // Deterministic fallback off team routes: alphabetical, not pool order.
  const sortedTeams = teamStore.all
    .filter(team => canWriteToTeam(team.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const routeTeam = sortedTeams.find(team => team.key === params.key) ?? null;
  // Kept for as long as the modal is open: closing clears it in the store.
  const [draft] = useState(() => uiStore.createIssueDraft);
  const draftTeam = sortedTeams.find(option => option.id === draft?.teamId);
  const defaultTeam = draftTeam ?? routeTeam ?? sortedTeams[0] ?? null;
  // On the page of a team the viewer cannot write to, the issue ends up somewhere
  // other than where they are looking.
  const blockedTeam =
    !routeTeam && !draftTeam && params.key ? teamStore.findByKey(params.key) : null;
  const hasTeams = teamStore.all.length > 0;

  // Mirrors GlobalCreateIssueModal's remount-per-open gating (§above), so a
  // plain useState initializer is enough — no reset effect needed between opens.
  const [selectedTeamId, setSelectedTeamId] = useState(defaultTeam?.id);
  const team = sortedTeams.find(option => option.id === selectedTeamId) ?? defaultTeam;

  const states = team ? workflowStateStore.findByTeamId(team.id) : [];
  // When the modal is opened from the triage page, default the new issue to
  // the triage state so it surfaces in the queue the user is looking at.
  // Otherwise default to the team's own default status, never triage: that
  // queue is for work arriving from outside the team.
  // The triage default is snapshotted at open and only applies while the
  // selected team is still the route team — switching teams in the modal
  // falls back to that team's default so we don't create a triage issue for the wrong team.
  const routeTeamId = routeTeam?.id;
  const onTriagePage = useState(() => pathname?.includes(`/team/${params.key}/triage`) ?? false)[0];
  const useTriageDefault = onTriagePage && team?.id === routeTeamId;
  const defaultStateId = useTriageDefault
    ? (states.find(s => s.type === 'triage')?.id ?? states[0]?.id)
    : defaultIssueStateId(team, states);

  const handleCreate = useIssueCreate(team, states);
  const labels = toIssueLabels(pickableLabels(labelStore.all, [team?.id]));
  const users = toIssueUsers(userStore.all);

  // Not known yet which teams take a new issue: neither the form nor "no teams".
  if (!team && teamStore.all.some(option => isTeamRolePending(option.id))) {
    return null;
  }

  if (!team) {
    const joinable = isGuest
      ? []
      : teamStore.all
          .filter(option => !option.private && isOffTeam(option.id))
          .sort((a, b) => a.name.localeCompare(b.name));
    const title = hasTeams
      ? t('issueDetail.createModal.noWritableTeamsTitle')
      : t('issueDetail.createModal.noTeamsTitle');
    return (
      <ModalDialog aria-label={title} onClose={() => uiStore.closeCreateIssueModal()} open>
        <ModalHeader title={title} />
        <div className="flex items-start gap-3 px-5 py-4">
          <Users className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">
            {hasTeams
              ? joinable.length > 0
                ? t('issueDetail.createModal.joinTeamDescription')
                : t('issueDetail.createModal.noWritableTeamsDescription')
              : canManageOrg
                ? t('issueDetail.createModal.noTeamsDescription')
                : t('layout.workspacePage.askAdmin')}
          </p>
        </div>
        {joinable.length > 0 && (
          <ul className="flex max-h-60 flex-col gap-2 overflow-y-auto px-5 pb-4">
            {joinable.map(option => (
              <li className="flex items-center justify-between gap-3" key={option.id}>
                <span className="min-w-0 truncate text-sm text-foreground">{option.name}</span>
                <JoinTeamButton team={option} />
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
          <Button
            onClick={() => uiStore.closeCreateIssueModal()}
            size="sm"
            type="button"
            variant="ghost"
          >
            {t('common.cancel')}
          </Button>
          {canManageOrg && (
            <Button
              onClick={() => {
                uiStore.closeCreateIssueModal();
                uiStore.openCreateTeamModal();
              }}
              size="sm"
              type="button"
            >
              {t('teams.newTeam')}
            </Button>
          )}
        </div>
      </ModalDialog>
    );
  }

  return (
    <CreateIssueModal
      defaultStateId={defaultStateId}
      draft={
        draft && {
          ...draft,
          // Whatever was deleted meanwhile has no picker entry, so it could be
          // neither seen nor removed, and would get the issue refused again.
          assigneeId: users.some(u => u.id === draft.assigneeId) ? draft.assigneeId : undefined,
          cycleId:
            draftTeam && draft.cycleId && cycleStore.findById(draft.cycleId)
              ? draft.cycleId
              : undefined,
          labelIds: draft.labelIds.filter(id => labels.some(l => l.id === id)),
          // Refused because its parent was: it can still stand on its own.
          parentId:
            draft.parentId && issueStore.findById(draft.parentId) ? draft.parentId : undefined,
          projectId:
            draft.projectId && projectStore.findById(draft.projectId) ? draft.projectId : undefined,
          // A status deleted meanwhile, or one of a team the viewer has left.
          stateId: states.some(state => state.id === draft.stateId) ? draft.stateId : undefined,
        }
      }
      labels={labels}
      notice={
        blockedTeam
          ? t('issueDetail.createModal.notInTeam', { blocked: blockedTeam.name, team: team.name })
          : undefined
      }
      onClose={() => uiStore.closeCreateIssueModal()}
      onSubmit={handleCreate}
      onTeamChange={setSelectedTeamId}
      open
      states={states}
      teamId={team.id}
      teams={sortedTeams}
      users={users}
    />
  );
});
