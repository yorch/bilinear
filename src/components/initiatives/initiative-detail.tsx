'use client';

import { ArrowLeft, Flag } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import Link from 'next/link';
import { InitiativeHealthBadge } from '@/components/initiatives/initiative-health-badge';
import {
  InitiativeProjects,
  useInitiativeProjects,
} from '@/components/initiatives/initiative-projects';
import { InitiativeUpdatesSection } from '@/components/initiatives/initiative-updates-section';
import { useInitiativeUpdate } from '@/components/initiatives/use-initiative-update';
import { useSeededField } from '@/components/initiatives/use-seeded-field';
import { AssigneeSelect } from '@/components/properties/assignee-select';
import { DueDatePicker } from '@/components/properties/due-date-picker';
import { SectionCard } from '@/components/shared/section-card';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { SimpleSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useOrgRole } from '@/hooks/use-org-role';
import { useTranslations } from '@/hooks/use-translations';
import { toIssueUsers } from '@/lib/issue-mappers';
import { cn, TOUCH_TARGET_SQUARE } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

const STATUSES = ['planned', 'active', 'completed', 'canceled'] as const;
const NO_PARENT = '';

/**
 * One initiative with every field editable in place: name, description, owner,
 * target date, parent and status. Each edit goes through `useInitiativeUpdate`
 * (optimistic, rolled back with a toast on refusal), so the page never claims a
 * change the server did not make. The parent picker only offers initiatives
 * that cannot form a cycle — the server refuses the rest.
 */
export const InitiativeDetail = observer(function InitiativeDetail({
  initiativeId,
  workspace,
}: {
  initiativeId: string;
  workspace: string;
}) {
  const t = useTranslations();
  const { initiativeStore, userStore } = useStore();
  const update = useInitiativeUpdate();
  const { canWriteContent } = useOrgRole();
  const initiative = initiativeStore.findById(initiativeId);
  const initiativeProjects = useInitiativeProjects(initiativeId);
  useDocumentTitle(initiative?.name);

  // Follows the stored value, but never overwrites a focused or dirty field.
  const nameField = useSeededField(initiative?.name ?? '');
  const descriptionField = useSeededField(initiative?.description ?? '');

  if (!initiative || initiative.archivedAt) {
    return (
      <EmptyState
        className="flex-1"
        icon={<Flag className="h-5 w-5" />}
        title={t('initiatives.detail.notFound')}
      />
    );
  }

  const rowClass = 'grid grid-cols-1 items-center gap-1 py-1.5 sm:grid-cols-3 sm:gap-2';
  const labelClass = 'text-xs text-muted-foreground';
  const owner = initiative.ownerId ? userStore.findById(initiative.ownerId) : null;
  const parentOptions = [
    { label: t('initiatives.detail.noParent'), value: NO_PARENT },
    ...initiativeStore
      .getParentCandidates(initiative.id)
      .map(i => ({ label: i.name, value: i.id })),
  ];

  const commitName = () => {
    if (!nameField.finish()) {
      return;
    }
    const next = nameField.value.trim();
    if (!next) {
      nameField.reset();
      return;
    }
    if (next !== initiative.name) {
      void update(initiative.id, { name: next });
    }
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <PageHeader
        leading={
          <Link
            aria-label={t('initiatives.detail.back')}
            className={cn(
              'flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground-secondary',
              TOUCH_TARGET_SQUARE,
            )}
            href={`/${workspace}/initiatives`}
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
        }
        title={initiative.name}
      />
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-6 py-6">
          {/* A disabled fieldset makes every editor inside it read-only. */}
          <fieldset className="min-w-0" disabled={!canWriteContent}>
            <Input
              aria-label={t('initiatives.page.namePlaceholder')}
              className="text-base font-semibold"
              onBlur={commitName}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.currentTarget.blur();
                } else if (e.key === 'Escape') {
                  nameField.reset();
                  e.currentTarget.blur();
                }
              }}
              {...nameField.inputProps}
            />
            <Textarea
              aria-label={t('initiatives.detail.description')}
              className="mt-3 min-h-24"
              onBlur={() => {
                if (
                  descriptionField.finish() &&
                  descriptionField.value !== (initiative.description ?? '')
                ) {
                  void update(initiative.id, { description: descriptionField.value });
                }
              }}
              placeholder={t('initiatives.detail.descriptionPlaceholder')}
              {...descriptionField.inputProps}
            />
            <SectionCard className="mt-6" title={t('initiatives.detail.properties')}>
              <div className={rowClass}>
                <span className={labelClass}>{t('initiatives.detail.status')}</span>
                <div className="sm:col-span-2">
                  <SimpleSelect
                    ariaLabel={t('initiatives.detail.status')}
                    onChange={status => void update(initiative.id, { status })}
                    options={STATUSES.map(s => ({ label: t(`initiatives.status.${s}`), value: s }))}
                    value={initiative.status}
                    variant="ghost"
                  />
                </div>
              </div>
              <div className={rowClass}>
                <span className={labelClass}>{t('initiatives.health.title')}</span>
                <div className="sm:col-span-2">
                  <InitiativeHealthBadge initiativeId={initiative.id} showReasons />
                </div>
              </div>
              <div className={rowClass}>
                <span className={labelClass}>{t('initiatives.detail.owner')}</span>
                <div className="sm:col-span-2 flex items-center gap-1">
                  <AssigneeSelect
                    onChange={ownerId => void update(initiative.id, { ownerId })}
                    users={toIssueUsers(userStore.all.filter(u => u.active))}
                    value={initiative.ownerId}
                  />
                  <span className="text-sm text-foreground-secondary">
                    {owner?.displayName ?? t('initiatives.detail.noOwner')}
                  </span>
                </div>
              </div>
              <div className={rowClass}>
                <span className={labelClass}>{t('initiatives.detail.targetDate')}</span>
                <div className="sm:col-span-2">
                  <DueDatePicker
                    label={t('properties.dueDate.setDate')}
                    onChange={targetDate => void update(initiative.id, { targetDate })}
                    value={initiative.targetDate}
                  />
                </div>
              </div>
              <div className={rowClass}>
                <span className={labelClass}>{t('initiatives.detail.parent')}</span>
                <div className="sm:col-span-2">
                  <SimpleSelect
                    ariaLabel={t('initiatives.detail.parent')}
                    onChange={parentId =>
                      void update(initiative.id, { parentId: parentId || null })
                    }
                    options={parentOptions}
                    value={initiative.parentId ?? NO_PARENT}
                    variant="ghost"
                  />
                </div>
              </div>
            </SectionCard>
          </fieldset>
          <div className="mt-6">
            <InitiativeProjects
              {...initiativeProjects}
              initiativeId={initiative.id}
              workspace={workspace}
            />
          </div>
          <div className="mt-6">
            <InitiativeUpdatesSection
              initiativeId={initiative.id}
              viewerId={userStore.currentUserId ?? ''}
            />
          </div>
        </div>
      </div>
    </div>
  );
});
