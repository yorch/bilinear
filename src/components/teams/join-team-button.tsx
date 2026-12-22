'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { useTranslations } from '@/hooks/use-translations';
import { gqlMutate } from '@/lib/graphql';
import { TEAM_JOIN_MUTATION } from '@/lib/graphql-queries';
import { toast } from '@/lib/toast';
import { getErrorMessage } from '@/lib/utils';
import { loadViewerTeamRoles } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';

/** Adds the viewer to a public team. The server refuses guests and private teams. */
export function JoinTeamButton({
  onJoined,
  team,
}: {
  onJoined?: () => void;
  team: { id: string; name: string };
}) {
  const t = useTranslations();
  const { teamStore } = useStore();
  const [joining, setJoining] = useState(false);

  async function join() {
    setJoining(true);
    try {
      await gqlMutate(TEAM_JOIN_MUTATION, { teamId: team.id });
      // Not left to the sync stream: the controls should appear on this click.
      await loadViewerTeamRoles(teamStore.all.map(row => row.id));
      toast.success(t('teams.joined', { team: team.name }));
      onJoined?.();
    } catch (err) {
      toast.error(getErrorMessage(err, t('teams.joinFailed')));
    } finally {
      setJoining(false);
    }
  }

  return (
    <Button
      aria-label={`${t('teams.joinTeam')}: ${team.name}`}
      disabled={joining}
      onClick={() => void join()}
      size="sm"
      type="button"
    >
      {joining ? t('teams.joining') : t('teams.joinTeam')}
    </Button>
  );
}
