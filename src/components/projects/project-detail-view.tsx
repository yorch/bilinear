'use client';

import { Archive, ArrowLeft, CircleDot, MoreHorizontal, Target, Trash2 } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { ProjectBurnupSection } from '@/components/analytics/project-burnup-section';
import { ProgressSparkline } from '@/components/projects/progress-sparkline';
import { ProjectDocumentsSection } from '@/components/projects/project-documents-section';
import { ProjectMilestonesSection } from '@/components/projects/project-milestones-section';
import { ProjectPropertiesPanel } from '@/components/projects/project-properties-panel';
import { ProjectUpdatesSection } from '@/components/projects/project-updates-section';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { LoadError } from '@/components/shared/load-error';
import { IssueStateDot, IssueTrailing } from '@/components/shared/planning-issue-parts';
import { SectionCard } from '@/components/shared/section-card';
import { SectionHeader } from '@/components/shared/section-header';
import { SyncErrorState } from '@/components/shared/sync-error-state';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { ProgressBar } from '@/components/ui/progress-bar';
import { SimpleSelect } from '@/components/ui/select';
import { POPOVER_ITEM_CLASS, SelectPopover } from '@/components/ui/select-popover';
import { DetailPanelSkeleton } from '@/components/ui/skeleton';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useOrgRole } from '@/hooks/use-org-role';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import { gqlMutate, gqlQuery } from '@/lib/graphql';
import { PROJECT_PROGRESS_QUERY } from '@/lib/graphql-queries';
import { buildIssueHref } from '@/lib/issue-nav';
import { sortIssuesByState } from '@/lib/planning-utils';
import {
  PROJECT_HEALTH_LABEL_KEYS,
  PROJECT_HEALTH_OPTIONS,
  PROJECT_HEALTH_SELECTED_CLASSES,
  PROJECT_STATUS_CONFIG,
  PROJECT_STATUS_LABEL_KEYS,
} from '@/lib/project-constants';
import { toast } from '@/lib/toast';
import { cn, TOUCH_TARGET_SQUARE } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

/** Shared by the status and health selects — one operation, one selection set. */
const PROJECT_UPDATE_MUTATION = `mutation ($id: ID!, $input: ProjectUpdateInput!) {
  projectUpdate(id: $id, input: $input) { success }
}`;

const PROJECT_UNARCHIVE_MUTATION = `mutation ($id: ID!) { projectUnarchive(id: $id) { success } }`;
const PROJECT_ARCHIVE_MUTATION = `mutation ($id: ID!) { projectArchive(id: $id) { success } }`;
const PROJECT_DELETE_MUTATION = `mutation ($id: ID!) { projectDelete(id: $id) { success } }`;

interface ProjectDetailViewProps {
  /** Extra header actions rendered before the view's own menu (e.g. the favorite star). */
  actions?: ReactNode;
  projectSlugId: string;
  workspaceKey: string;
}

/** `progress` is a 0..1 fraction; `scope` is the live issue count. */
interface ServerProgress {
  progress: number;
  scope: number;
}

export const ProjectDetailView = observer(function ProjectDetailView({
  actions,
  projectSlugId,
  workspaceKey,
}: ProjectDetailViewProps) {
  const t = useTranslations();
  const router = useRouter();
  const { projectStore, issueStore, userStore, workflowStateStore, syncStore } = useStore();
  const { canWriteContent } = useOrgRole();
  const viewerId = userStore.currentUserId ?? '';
  const project = projectStore.findBySlugId(projectSlugId);
  const [pendingAction, setPendingAction] = useState<'archive' | 'delete' | null>(null);

  useDocumentTitle(project?.name);

  // The issue *list* below stays store-derived on purpose: it renders the
  // issues this client actually holds, and each row links to one. The progress
  // *percentage* must not be derived from it — see `projectProgress` below.
  // Not memoised: an in-place update (title, state, project) leaves `pool.size`
  // unchanged, and `observer` tracks these reads.
  const projectIssues = project
    ? sortIssuesByState(issueStore.findByProjectId(project.id), id =>
        workflowStateStore.findById(id),
      )
    : [];

  const projectId = project?.id;
  // Progress comes from the server. Dividing over `issueStore` divides over
  // whatever issues this client happens to hold, and a guest's pool is scoped
  // to issues they created or are assigned — so one owned issue in a 50-issue
  // project renders as 100%. `Project.progress`/`Project.scope` count
  // every issue the viewer may see, server-side.
  const {
    data: projectProgress,
    error: progressError,
    cause: progressCause,
    refetch: refetchProgress,
  } = useRetryableFetch<ServerProgress | null>(
    () =>
      projectId
        ? gqlQuery<ServerProgress | null>(PROJECT_PROGRESS_QUERY, { id: projectId }, 'project')
        : Promise.resolve(null),
    [projectId],
    null,
  );

  if (!project) {
    // An empty pool means "not loaded" or "failed to load" before it can mean
    // "no such project".
    if (syncStore.status === 'idle' || syncStore.status === 'bootstrapping') {
      return <DetailPanelSkeleton />;
    }
    if (syncStore.status === 'error') {
      return <SyncErrorState message={t('projects.failedToLoad')} />;
    }
    return (
      <EmptyState
        action={
          <Button asChild size="sm" variant="outline">
            <Link href={`/${workspaceKey}/projects`}>{t('projects.backToProjects')}</Link>
          </Button>
        }
        className="flex-1"
        title={t('projects.projectNotFound')}
      />
    );
  }

  const status = PROJECT_STATUS_CONFIG[project.statusType] ?? PROJECT_STATUS_CONFIG.planned;
  const projectsHref = `/${workspaceKey}/projects`;

  // Null until the server answers (and while retrying after a failure) — the
  // bar and the ratio render blank rather than defaulting to 0%, which is the
  // silently-wrong value this whole path exists to avoid. `completed` is
  // recovered from the server's own ratio: `progress` is completed/scope, so
  // rounding the product back out is exact for any realistic issue count.
  const progressStats = projectProgress
    ? {
        completed: Math.round(projectProgress.progress * projectProgress.scope),
        percent: Math.round(projectProgress.progress * 100),
        total: projectProgress.scope,
      }
    : null;

  const handleStatusChange = async (newStatus: string) => {
    try {
      // `gqlMutate` throws on a GraphQL-level failure, so a rejected write
      // reaches the catch instead of leaving the store-backed select to snap
      // back with no explanation.
      await gqlMutate(PROJECT_UPDATE_MUTATION, {
        id: project.id,
        input: { statusType: newStatus },
      });
    } catch {
      toast.error(t('projects.failedToUpdateStatus'));
    }
  };

  const handleHealthChange = async (newHealth: string) => {
    try {
      await gqlMutate(PROJECT_UPDATE_MUTATION, { id: project.id, input: { health: newHealth } });
    } catch {
      toast.error(t('projects.failedToUpdateHealth'));
    }
  };

  // Both leave the page: an archived project drops out of `projectStore.all`
  // and a deleted one out of the pool, so staying here would render "not
  // found" over the thing the user just acted on.
  const handleArchive = async () => {
    try {
      await gqlMutate(PROJECT_ARCHIVE_MUTATION, { id: project.id });
      // The row is already gone from the pool once the sync action lands, so
      // undo restores it server-side and the project reappears in the list.
      toast.undo(t('projects.projectArchived'), t('common.undo'), () => {
        gqlMutate(PROJECT_UNARCHIVE_MUTATION, { id: project.id }).catch(() =>
          toast.error(t('projects.failedToUnarchive')),
        );
      });
      router.push(projectsHref);
    } catch {
      toast.error(t('projects.failedToArchive'));
    }
  };

  const handleDelete = async () => {
    try {
      await gqlMutate(PROJECT_DELETE_MUTATION, { id: project.id });
      toast.success(t('projects.projectDeleted'));
      router.push(projectsHref);
    } catch {
      toast.error(t('projects.failedToDelete'));
    }
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <PageHeader
        actions={
          <>
            {actions}
            {canWriteContent && (
              <SelectPopover
                align="right"
                panelClassName="min-w-[160px] py-1"
                triggerChildren={<MoreHorizontal className="h-4 w-4" />}
                triggerClassName={cn(
                  'flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground-secondary',
                  TOUCH_TARGET_SQUARE,
                )}
                triggerTitle={t('projects.moreActions')}
              >
                {close => (
                  <>
                    <button
                      className={cn(POPOVER_ITEM_CLASS, 'text-foreground-secondary')}
                      onClick={() => {
                        close();
                        setPendingAction('archive');
                      }}
                      type="button"
                    >
                      <Archive className="h-3.5 w-3.5" />
                      {t('projects.archive')}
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
              </SelectPopover>
            )}
          </>
        }
        leading={
          <>
            <Link
              aria-label={t('projects.backToProjects')}
              className={cn(
                'flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground-secondary',
                TOUCH_TARGET_SQUARE,
              )}
              href={projectsHref}
            >
              <ArrowLeft className="h-4 w-4" />
            </Link>
            <span
              className="flex h-5 w-5 items-center justify-center rounded text-xs"
              style={{
                backgroundColor: `color-mix(in srgb, ${project.color} 15%, transparent)`,
                color: project.color,
              }}
            >
              {project.icon || <Target aria-hidden="true" className="h-3 w-3" />}
            </span>
          </>
        }
        title={project.name}
      />

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl px-6 py-6">
          <fieldset
            className="flex min-w-0 flex-wrap items-center gap-4 text-sm"
            disabled={!canWriteContent}
          >
            <div className="flex items-center gap-2">
              <CircleDot className={cn('h-4 w-4', status.color)} />
              <SimpleSelect
                onChange={handleStatusChange}
                options={Object.entries(PROJECT_STATUS_CONFIG).map(([value]) => ({
                  label: t(PROJECT_STATUS_LABEL_KEYS[value]),
                  value,
                }))}
                value={project.statusType}
                variant="ghost"
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">{t('projects.healthLabel')}</span>
              <fieldset aria-label={t('projects.healthLabel')} className="flex gap-1">
                {PROJECT_HEALTH_OPTIONS.map(h => (
                  <button
                    aria-pressed={project.health === h.value}
                    className={cn(
                      'rounded px-2 py-0.5 text-xs font-medium transition-colors',
                      project.health === h.value
                        ? PROJECT_HEALTH_SELECTED_CLASSES[h.value]
                        : 'bg-muted text-muted-foreground hover:bg-accent',
                    )}
                    key={h.value}
                    onClick={() => handleHealthChange(h.value)}
                    type="button"
                  >
                    {t(PROJECT_HEALTH_LABEL_KEYS[h.value])}
                  </button>
                ))}
              </fieldset>
            </div>
          </fieldset>
          <SectionCard className="mt-6" title={t('projects.progress')}>
            <div className="flex items-center justify-between">
              <span className="text-xs tabular-nums text-muted-foreground">
                {progressStats
                  ? t('projects.issuesCountRatio', {
                      completed: progressStats.completed,
                      progress: progressStats.percent,
                      total: progressStats.total,
                    })
                  : '—'}
              </span>
            </div>
            <ProgressBar className="mt-2 h-2" value={progressStats?.percent ?? 0} />
            {progressError && (
              <LoadError
                cause={progressCause}
                fallback={t('common.somethingWentWrong')}
                onRetry={() => refetchProgress()}
              />
            )}
            <div className="mt-3 flex items-center justify-between">
              <span className="text-xs text-muted-foreground">{t('projects.trend')}</span>
              <ProgressSparkline projectId={project.id} />
            </div>
          </SectionCard>
          <ProjectBurnupSection projectId={project.id} />
          <SectionCard className="mt-6" title={t('projects.properties')}>
            <ProjectPropertiesPanel project={project} />
          </SectionCard>
          <ProjectMilestonesSection projectId={project.id} />
          <ProjectDocumentsSection projectId={project.id} />
          <div className="mt-6">
            <SectionHeader title={t('projects.issuesCount', { count: projectIssues.length })} />
            <div className="mt-2 flex flex-col gap-0.5">
              {projectIssues.length === 0 ? (
                <EmptyState size="compact" title={t('projects.noIssuesAssigned')} />
              ) : (
                projectIssues.map(issue => (
                  <Link
                    className="flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors hover:bg-accent"
                    href={buildIssueHref(workspaceKey, issue.id, {
                      label: project.name,
                      path: `/${workspaceKey}/project/${project.slugId}`,
                    })}
                    key={issue.id}
                  >
                    <IssueStateDot stateId={issue.stateId} />
                    <span className="shrink-0 text-xs font-mono text-muted-foreground">
                      {issue.identifier}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-foreground">{issue.title}</span>
                    <IssueTrailing issue={issue} />
                  </Link>
                ))
              )}
            </div>
          </div>
          <ProjectUpdatesSection projectId={project.id} viewerId={viewerId} />
        </div>
      </div>
      <ConfirmDialog
        confirmLabel={pendingAction === 'archive' ? t('projects.archive') : t('common.delete')}
        message={
          pendingAction === 'archive'
            ? t('projects.archiveConfirm', { name: project.name })
            : t('projects.deleteConfirm', { name: project.name })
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
        title={pendingAction === 'archive' ? t('projects.archive') : t('common.delete')}
      />
    </div>
  );
});
