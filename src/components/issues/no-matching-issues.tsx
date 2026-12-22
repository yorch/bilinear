'use client';

import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { useTranslations } from '@/hooks/use-translations';

/** Empty list/board while filters are on: "no match", with a way out, not "no issues". */
export function NoMatchingIssues({
  icon,
  onClearFilters,
}: {
  icon: ReactNode;
  onClearFilters?: () => void;
}) {
  const t = useTranslations();
  return (
    <EmptyState
      action={
        onClearFilters ? (
          <Button onClick={onClearFilters} size="sm" type="button" variant="outline">
            {t('issues.clearFilters')}
          </Button>
        ) : undefined
      }
      className="flex-1"
      description={t('issues.noIssuesMatchFiltersDescription')}
      icon={icon}
      testId="empty-state"
      title={t('issues.noIssuesMatchFilters')}
    />
  );
}
