'use client';

import { Users } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useParams, usePathname } from 'next/navigation';
import { useState } from 'react';
import { CreateIssueModal } from '@/components/issues/create-issue-modal';
import { Button } from '@/components/ui/button';
import { ModalDialog, ModalHeader } from '@/components/ui/modal-dialog';
import { useIssueCreate } from '@/hooks/use-issue-create';
import { useOrgRole } from '@/hooks/use-org-role';
import { useTranslations } from '@/hooks/use-translations';
import { defaultIssueStateId } from '@/lib/issue-default-state';
import { toIssueLabels, toIssueUsers } from '@/lib/issue-mappers';
import { canWriteToTeam } from '@/lib/viewer-team-roles';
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
  const { uiStore, teamStore, workflowStateStore, userStore, labelStore } = useStore();
  const t = useTranslations();
  // `teamCreate` is owner/admin-only.
  const { canManageOrg } = useOrgRole();
  const params = useParams<{ workspace?: string; key?: string }>();
  const pathname = usePathname();

  // Only teams the server accepts a new issue in: the viewer can also see public
  // teams they are not on, and teams they are a guest of.
  // Deterministic fallback off team routes: alphabetical, not pool order.
  const sortedTeams = teamStore.all
    .filter(team => canWriteToTeam(team.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const routeTeam = sortedTeams.find(team => team.key === params.key) ?? null;
  const defaultTeam = routeTeam ?? sortedTeams[0] ?? null;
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

  if (!team) {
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
              ? t('issueDetail.createModal.noWritableTeamsDescription')
              : canManageOrg
                ? t('issueDetail.createModal.noTeamsDescription')
                : t('layout.workspacePage.askAdmin')}
          </p>
        </div>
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
      labels={toIssueLabels(labelStore.all.filter(l => !l.teamId || l.teamId === team.id))}
      onClose={() => uiStore.closeCreateIssueModal()}
      onSubmit={handleCreate}
      onTeamChange={setSelectedTeamId}
      open
      states={states}
      teamId={team.id}
      teams={sortedTeams}
      users={toIssueUsers(userStore.all)}
    />
  );
});
