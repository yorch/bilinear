'use client';

import { observer } from 'mobx-react-lite';
import { JoinTeamButton } from '@/components/teams/join-team-button';
import { useOrgRole } from '@/hooks/use-org-role';
import { useTranslations } from '@/hooks/use-translations';
import { cn } from '@/lib/utils';
import { isOffTeam } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';

/**
 * Says that the viewer is only reading this team, and lets them join it when
 * they may. Renders nothing for people on the team, or while that is unknown.
 */
export const TeamReadOnlyNotice = observer(function TeamReadOnlyNotice({
  className,
  teamId,
}: {
  className?: string;
  teamId: string | undefined;
}) {
  const t = useTranslations();
  const { teamStore } = useStore();
  const { isGuest } = useOrgRole();
  const team = teamId ? teamStore.findById(teamId) : null;
  if (!team || !isOffTeam(team.id)) {
    return null;
  }
  const canJoin = !team.private && !isGuest;
  return (
    <div
      className={cn(
        'flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border bg-muted/50 px-4 py-2',
        className,
      )}
      data-testid="team-read-only-notice"
      role="note"
    >
      <p className="min-w-0 text-sm text-foreground-secondary">
        {t(canJoin ? 'teams.readOnlyNotice' : 'teams.readOnlyGuestNotice', { team: team.name })}
      </p>
      {canJoin && <JoinTeamButton team={team} />}
    </div>
  );
});
