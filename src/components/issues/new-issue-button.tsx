'use client';

import { Plus } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { Button } from '@/components/ui/button';
import { useTranslations } from '@/hooks/use-translations';
import { canWriteToTeam } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';

/** "New issue" for an empty list or board; nothing for someone who may not create one. */
export const NewIssueButton = observer(function NewIssueButton({ teamId }: { teamId?: string }) {
  const t = useTranslations();
  const { teamStore, uiStore } = useStore();
  const mayCreate = teamId
    ? canWriteToTeam(teamId)
    : teamStore.all.some(team => canWriteToTeam(team.id));
  return mayCreate ? (
    <Button onClick={() => uiStore.openCreateIssueModal()} size="sm" type="button">
      <Plus className="h-3.5 w-3.5" />
      {t('issues.newIssue')}
    </Button>
  ) : null;
});
