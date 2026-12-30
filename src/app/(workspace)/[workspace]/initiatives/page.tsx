'use client';

import { Archive, ExternalLink, Flag, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { InitiativeArchivedView } from '@/components/initiatives/initiative-archived-view';
import {
  InitiativeHealthBadge,
  InitiativeHealthProvider,
} from '@/components/initiatives/initiative-health-badge';
import {
  INITIATIVE_UNARCHIVE_MUTATION,
  INITIATIVE_UPDATE_MUTATION,
} from '@/components/initiatives/initiative-mutations';
import {
  InitiativeProjects,
  useInitiativeProjects,
} from '@/components/initiatives/initiative-projects';
import { InitiativeUpdatesSection } from '@/components/initiatives/initiative-updates-section';
import { FavoriteToggle } from '@/components/layouts/favorite-toggle';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { PromptDialog } from '@/components/shared/prompt-dialog';
import { SyncErrorState } from '@/components/shared/sync-error-state';
import { TabSwitcher, tabPanelProps } from '@/components/shared/tab-switcher';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { PageHeader, Toolbar } from '@/components/ui/page-header';
import { POPOVER_ITEM_CLASS, SelectPopover } from '@/components/ui/select-popover';
import { PageSkeleton } from '@/components/ui/skeleton';
import { UserAvatar } from '@/components/ui/user-avatar';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useFormatters } from '@/hooks/use-formatters';
import { useOrgRole } from '@/hooks/use-org-role';
import { useTranslations } from '@/hooks/use-translations';
import type { DBInitiative } from '@/lib/db';
import { gql, gqlMutate } from '@/lib/graphql';
import { toIssueUsers } from '@/lib/issue-mappers';
import { formatDateOnly } from '@/lib/project-dates';
import { toast } from '@/lib/toast';
import { cn, TOUCH_TARGET_SQUARE } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

/**
 * Initiatives — top-level strategic groupings of projects toward a
 * multi-quarter goal. Progress rolls up from linked projects.
 */

const INITIATIVE_CREATE_MUTATION = `
  mutation InitiativeCreate($input: InitiativeCreateInput!) {
    initiativeCreate(input: $input) {
      success
      lastSyncId
      initiative {
        id
        name
        status
        progress
        targetDate
      }
    }
  }
`;

const INITIATIVE_ARCHIVE_MUTATION = `
  mutation InitiativeArchive($id: ID!) { initiativeArchive(id: $id) { success lastSyncId } }
`;

const INITIATIVE_DELETE_MUTATION = `
  mutation InitiativeDelete($id: ID!) { initiativeDelete(id: $id) { success lastSyncId } }
`;

const STATUS_ORDER = ['active', 'planned', 'completed', 'canceled'];

function useStatusLabels() {
  const t = useTranslations();
  return {
    active: t('initiatives.status.active'),
    canceled: t('initiatives.status.canceled'),
    completed: t('initiatives.status.completed'),
    planned: t('initiatives.status.planned'),
  } as Record<string, string>;
}

const InitiativeRow = observer(function InitiativeRow({
  depth = 0,
  initiative,
}: {
  depth?: number;
  initiative: DBInitiative;
}) {
  const t = useTranslations();
  const STATUS_LABELS = useStatusLabels();
  const { initiativeStore, userStore } = useStore();
  const { canWriteContent } = useOrgRole();
  const { workspace } = useParams<{ workspace: string }>();
  const router = useRouter();
  const { intlLocale } = useFormatters();
  const viewerId = userStore.currentUser?.id ?? '';
  const [expanded, setExpanded] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [pendingAction, setPendingAction] = useState<'archive' | 'delete' | null>(null);
  const { progressById, projects } = useInitiativeProjects(initiative.id);
  const children = initiativeStore.getChildren(initiative.id);
  // The mean of what the viewer can see. The stored `initiative.progress` is a
  // cache that is stale until the next recompute.
  const knownProgress = projects
    .map(p => progressById[p.id])
    .filter((v): v is number => v !== undefined);
  const rolledUp =
    knownProgress.length === projects.length && knownProgress.length > 0
      ? knownProgress.reduce((a, b) => a + b, 0) / knownProgress.length
      : initiative.progress;
  const owner = initiative.ownerId ? userStore.findById(initiative.ownerId) : null;
  const target = formatDateOnly(initiative.targetDate, intlLocale);

  // Archive is optimistic: `initiativeStore.all` filters on `archivedAt`, so
  // patching it drops the row at once and the sync action confirms or, on
  // failure, the patch is reverted. Delete waits for the server — a removed
  // row that comes back is more confusing than a short delay.
  const handleArchive = async () => {
    initiativeStore.optimisticUpdate(initiative.id, { archivedAt: new Date().toISOString() });
    try {
      await gqlMutate(INITIATIVE_ARCHIVE_MUTATION, { id: initiative.id });
      toast.undo(t('initiatives.row.archived'), t('common.undo'), () => void handleUnarchive());
    } catch {
      initiativeStore.optimisticUpdate(initiative.id, { archivedAt: null });
      toast.error(t('initiatives.row.archiveFailed'));
    }
  };

  // Optimistic like archive: the pressed state moves at once, and a refusal
  // (or a dropped request) puts the previous status back with a toast rather
  // than leaving the UI claiming a change the server never made.
  const handleStatusChange = async (status: string) => {
    if (status === initiative.status) {
      return;
    }
    const previous = initiative.status;
    initiativeStore.optimisticUpdate(initiative.id, { status });
    try {
      await gqlMutate(INITIATIVE_UPDATE_MUTATION, { id: initiative.id, input: { status } });
    } catch {
      initiativeStore.optimisticUpdate(initiative.id, { status: previous });
      toast.error(t('initiatives.row.statusUpdateFailed'));
    }
  };

  const handleUnarchive = async () => {
    initiativeStore.optimisticUpdate(initiative.id, { archivedAt: null });
    try {
      await gqlMutate(INITIATIVE_UNARCHIVE_MUTATION, { id: initiative.id });
    } catch {
      initiativeStore.optimisticUpdate(initiative.id, {
        archivedAt: new Date().toISOString(),
      });
      toast.error(t('initiatives.row.unarchiveFailed'));
    }
  };

  const handleRename = async (raw: string) => {
    setRenaming(false);
    const name = raw.trim();
    if (!name || name === initiative.name) {
      return;
    }
    const previous = initiative.name;
    initiativeStore.optimisticUpdate(initiative.id, { name });
    try {
      await gqlMutate(INITIATIVE_UPDATE_MUTATION, { id: initiative.id, input: { name } });
    } catch {
      initiativeStore.optimisticUpdate(initiative.id, { name: previous });
      toast.error(t('initiatives.row.renameFailed'));
    }
  };

  const handleDelete = async () => {
    try {
      await gqlMutate(INITIATIVE_DELETE_MUTATION, { id: initiative.id });
      toast.success(t('initiatives.row.deleted'));
    } catch {
      toast.error(t('initiatives.row.deleteFailed'));
    }
  };

  const indentPx = depth * 20;
  return (
    <div className="border-b border-border" data-testid="initiative-row">
      <div
        className="flex w-full items-center gap-3 px-4 py-3 hover:bg-accent/50"
        style={{ paddingLeft: `${16 + indentPx}px` }}
      >
        <button
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-3 text-left"
          onClick={() => setExpanded(e => !e)}
          type="button"
        >
          {children.length > 0 && (
            <span
              className={cn(
                'text-muted-foreground text-xs shrink-0 transition-transform',
                expanded && 'rotate-90',
              )}
            >
              ▶
            </span>
          )}
          <span
            className="inline-block h-3 w-3 shrink-0 rounded"
            style={{ backgroundColor: initiative.color }}
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-foreground">
              {initiative.name}
            </span>
            {initiative.description ? (
              <span className="block truncate text-xs text-muted-foreground">
                {initiative.description}
              </span>
            ) : null}
          </span>
          {/* No status badge: the group header above the row already says it. */}
          <InitiativeHealthBadge className="shrink-0" compact initiativeId={initiative.id} />
          <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
            {t('initiatives.row.projectCount', { count: projects.length })}
          </span>
          <span className="w-9 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
            {Math.round(rolledUp * 100)}%
          </span>
          <span className="hidden w-24 shrink-0 whitespace-nowrap text-xs text-muted-foreground sm:inline">
            {target}
          </span>
          <span className="flex w-5 shrink-0 justify-end" title={owner?.displayName}>
            {owner && <UserAvatar size="sm" user={toIssueUsers([owner])[0]} />}
          </span>
        </button>
        <FavoriteToggle className="h-7 w-7" entityId={initiative.id} entityType="Initiative" />
        <SelectPopover
          align="right"
          panelClassName="min-w-[160px] py-1"
          triggerChildren={<MoreHorizontal className="h-4 w-4" />}
          triggerClassName={cn(
            'flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground-secondary',
            TOUCH_TARGET_SQUARE,
          )}
          triggerTitle={t('initiatives.row.moreActions')}
        >
          {close => (
            <>
              <button
                className={cn(POPOVER_ITEM_CLASS, 'text-foreground-secondary')}
                onClick={() => {
                  close();
                  router.push(`/${workspace}/initiatives/${initiative.id}`);
                }}
                type="button"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {t('initiatives.row.open')}
              </button>
              {canWriteContent && (
                <>
                  <button
                    className={cn(POPOVER_ITEM_CLASS, 'text-foreground-secondary')}
                    onClick={() => {
                      close();
                      setRenaming(true);
                    }}
                    type="button"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                    {t('initiatives.row.rename')}
                  </button>
                  <button
                    className={cn(POPOVER_ITEM_CLASS, 'text-foreground-secondary')}
                    onClick={() => {
                      close();
                      setPendingAction('archive');
                    }}
                    type="button"
                  >
                    <Archive className="h-3.5 w-3.5" />
                    {t('initiatives.row.archive')}
                  </button>
                  <button
                    className={cn(POPOVER_ITEM_CLASS, 'text-danger-subtle-foreground')}
                    onClick={() => {
                      close();
                      setPendingAction('delete');
                    }}
                    type="button"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {t('common.delete')}
                  </button>
                </>
              )}
            </>
          )}
        </SelectPopover>
      </div>
      <PromptDialog
        initialValue={initiative.name}
        label={t('initiatives.page.namePlaceholder')}
        onCancel={() => setRenaming(false)}
        onSubmit={value => void handleRename(value)}
        open={renaming}
        title={t('initiatives.row.rename')}
      />
      <ConfirmDialog
        confirmLabel={
          pendingAction === 'archive' ? t('initiatives.row.archive') : t('common.delete')
        }
        message={
          pendingAction === 'archive'
            ? t('initiatives.row.archiveConfirm', { name: initiative.name })
            : t('initiatives.row.deleteConfirm', { name: initiative.name })
        }
        onCancel={() => setPendingAction(null)}
        onConfirm={() => {
          const action = pendingAction;
          setPendingAction(null);
          if (action === 'archive') {
            void handleArchive();
          } else if (action === 'delete') {
            void handleDelete();
          }
        }}
        open={pendingAction !== null}
        title={pendingAction === 'archive' ? t('initiatives.row.archive') : t('common.delete')}
      />
      {expanded ? (
        <div className="px-12 pb-3">
          <InitiativeProjects
            initiativeId={initiative.id}
            progressById={progressById}
            projects={projects}
            workspace={workspace}
          />
          {canWriteContent && (
            <div className="mt-3 flex gap-1">
              {STATUS_ORDER.map(s => (
                <button
                  aria-pressed={initiative.status === s}
                  className={cn(
                    'rounded border border-border px-2 py-0.5 text-xs',
                    initiative.status === s
                      ? 'border-brand bg-brand-subtle text-brand-subtle-foreground'
                      : 'border-border',
                  )}
                  key={s}
                  onClick={() => void handleStatusChange(s)}
                  type="button"
                >
                  {STATUS_LABELS[s]}
                </button>
              ))}
            </div>
          )}
          <InitiativeUpdatesSection initiativeId={initiative.id} viewerId={viewerId} />
        </div>
      ) : null}
      {/* Sub-initiatives — rendered regardless of expansion so the tree is always visible */}
      {children.map(child => (
        <InitiativeRow depth={depth + 1} initiative={child} key={child.id} />
      ))}
    </div>
  );
});

const InitiativesPage = observer(function InitiativesPage() {
  const t = useTranslations();
  useDocumentTitle(t('initiatives.page.title'));
  const STATUS_LABELS = useStatusLabels();
  const { initiativeStore, syncStore } = useStore();
  const { canWriteContent } = useOrgRole();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [view, setView] = useState<'active' | 'archived'>('active');

  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (creating) {
      inputRef.current?.focus();
    }
  }, [creating]);

  // Only top-level (root) initiatives — children render recursively inside InitiativeRow.
  const rootInitiatives = initiativeStore.roots;
  const grouped = STATUS_ORDER.map(status => ({
    items: rootInitiatives.filter(i => i.status === status),
    status,
  })).filter(g => g.items.length > 0);

  const handleCreate = async () => {
    if (!name.trim() || submitting) {
      return;
    }
    setSubmitting(true);
    try {
      const res = await gql(INITIATIVE_CREATE_MUTATION, { input: { name: name.trim() } });
      if (res.errors?.length) {
        toast.error(t('initiatives.page.createFailed'));
      } else {
        toast.success(t('initiatives.page.createdSuccess'));
        setName('');
        setCreating(false);
      }
    } catch {
      toast.error(t('initiatives.page.createFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const isLoading = syncStore.status === 'bootstrapping' || syncStore.status === 'idle';

  if (isLoading) {
    return <PageSkeleton />;
  }

  if (syncStore.status === 'error') {
    return <SyncErrorState message={t('initiatives.page.failedToLoad')} />;
  }

  return (
    <InitiativeHealthProvider>
      <div className="flex flex-1 flex-col overflow-hidden">
        <PageHeader
          actions={
            canWriteContent && (
              <Button
                onClick={() => setCreating(c => !c)}
                size="sm"
                type="button"
                variant={creating ? 'outline' : 'default'}
              >
                {creating ? (
                  t('common.cancel')
                ) : (
                  <>
                    <Plus className="h-3.5 w-3.5" />
                    {t('initiatives.page.newInitiative')}
                  </>
                )}
              </Button>
            )
          }
          count={rootInitiatives.length}
          title={t('initiatives.page.title')}
        />

        <Toolbar>
          <TabSwitcher
            ariaLabel={t('initiatives.page.views.label')}
            idPrefix="initiatives-view"
            onChange={setView}
            options={[
              { label: t('initiatives.page.views.active'), value: 'active' },
              { label: t('initiatives.page.views.archived'), value: 'archived' },
            ]}
            value={view}
          />
        </Toolbar>

        {creating && canWriteContent && view === 'active' ? (
          <Toolbar>
            <form
              className="flex flex-1 items-center gap-2"
              onSubmit={e => {
                e.preventDefault();
                void handleCreate();
              }}
            >
              <Input
                aria-label={t('initiatives.page.namePlaceholder')}
                className="flex-1"
                onChange={e => setName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Escape') {
                    setCreating(false);
                    setName('');
                  }
                }}
                placeholder={t('initiatives.page.namePlaceholder')}
                ref={inputRef}
                value={name}
              />
              <Button disabled={submitting} size="sm" type="submit">
                {t('common.create')}
              </Button>
            </form>
          </Toolbar>
        ) : null}

        <div {...tabPanelProps('initiatives-view', view)} className="flex-1 overflow-y-auto">
          {view === 'archived' ? (
            <InitiativeArchivedView />
          ) : grouped.length === 0 ? (
            <EmptyState
              action={
                canWriteContent && (
                  <Button onClick={() => setCreating(true)} size="sm" type="button">
                    <Plus className="h-3.5 w-3.5" />
                    {t('initiatives.page.newInitiative')}
                  </Button>
                )
              }
              description={t('initiatives.page.emptyDescription')}
              icon={<Flag className="h-5 w-5" />}
              testId="empty-state"
              title={t('initiatives.page.emptyTitle')}
            />
          ) : (
            grouped.map(({ status, items }) => (
              <div key={status}>
                <div className="border-b border-border bg-card px-4 py-1.5">
                  <span className="text-xs font-medium text-foreground-secondary">
                    {STATUS_LABELS[status]}
                  </span>
                  <span className="ml-2 text-xs text-muted-foreground">{items.length}</span>
                </div>
                {items.map(initiative => (
                  <InitiativeRow initiative={initiative} key={initiative.id} />
                ))}
              </div>
            ))
          )}
        </div>
      </div>
    </InitiativeHealthProvider>
  );
});

export default InitiativesPage;
