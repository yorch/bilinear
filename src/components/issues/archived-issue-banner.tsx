'use client';

import { Archive } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { Button } from '@/components/ui/button';
import { useIssueRemoval } from '@/hooks/use-issue-removal';
import { useTranslations } from '@/hooks/use-translations';
import { isOffTeam, isTeamRolePending } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';

/** Says an open issue is archived, and offers the way back. Renders nothing otherwise. */
export const ArchivedIssueBanner = observer(function ArchivedIssueBanner({
  issueId,
}: {
  issueId: string;
}) {
  const t = useTranslations();
  const { issueStore } = useStore();
  const { unarchive } = useIssueRemoval();
  const issue = issueStore.findById(issueId);
  if (!issue?.archivedAt) {
    return null;
  }
  return (
    <div
      className="flex items-center gap-2 border-b border-border bg-muted px-4 py-2 text-xs text-muted-foreground"
      role="status"
    >
      <Archive aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 flex-1">{t('issues.archivedNotice')}</span>
      {!isOffTeam(issue.teamId) && !isTeamRolePending(issue.teamId) && (
        <Button onClick={() => unarchive(issueId)} size="sm" type="button" variant="outline">
          {t('issues.unarchive')}
        </Button>
      )}
    </div>
  );
});
