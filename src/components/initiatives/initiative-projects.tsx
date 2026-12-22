'use client';

import { observer } from 'mobx-react-lite';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ColorDot } from '@/components/ui/color-dot';
import { POPOVER_ITEM_CLASS } from '@/components/ui/select-popover';
import { useOrgRole } from '@/hooks/use-org-role';
import { useTranslations } from '@/hooks/use-translations';
import type { DBProject } from '@/lib/db';
import { gqlMutate, gqlQuery } from '@/lib/graphql';
import { toast } from '@/lib/toast';
import { cn, TOUCH_TARGET } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

const INITIATIVE_ADD_PROJECT_MUTATION = `
  mutation InitiativeAddProject($initiativeId: ID!, $projectId: ID!) {
    initiativeAddProject(initiativeId: $initiativeId, projectId: $projectId) {
      success
      lastSyncId
    }
  }
`;

const INITIATIVE_REMOVE_PROJECT_MUTATION = `
  mutation InitiativeRemoveProject($initiativeId: ID!, $projectId: ID!) {
    initiativeRemoveProject(initiativeId: $initiativeId, projectId: $projectId) {
      success
      lastSyncId
    }
  }
`;

const INITIATIVE_PROJECT_PROGRESS_QUERY = `
  query InitiativeProjectProgress($id: ID!) {
    initiative(id: $id) {
      id
      projects { id progress }
    }
  }
`;

/**
 * The initiative's projects this viewer holds, and their progress. Call from an
 * `observer()`.
 *
 * Progress comes from the server, which counts the issues the viewer can see.
 * This client's own issue pool can be smaller than that (a guest's is scoped,
 * and archived issues are not in it), so it is never used as the denominator.
 */
export function useInitiativeProjects(initiativeId: string) {
  const { initiativeStore, projectStore } = useStore();
  const [progressById, setProgressById] = useState<Record<string, number>>({});
  const projects = initiativeStore
    .getProjectIds(initiativeId)
    .map(id => projectStore.findById(id))
    .filter((p): p is DBProject => p !== null);
  const projectIdKey = projects.map(p => p.id).join(',');

  useEffect(() => {
    if (!projectIdKey) {
      return;
    }
    gqlQuery<{ projects: Array<{ id: string; progress: number }> } | null>(
      INITIATIVE_PROJECT_PROGRESS_QUERY,
      { id: initiativeId },
      'initiative',
    )
      .then(data => {
        setProgressById(Object.fromEntries((data?.projects ?? []).map(p => [p.id, p.progress])));
      })
      .catch(() => {
        // Leave the map empty: '—' rather than a wrong number.
        setProgressById({});
      });
  }, [projectIdKey, initiativeId]);

  return { progressById, projects };
}

/** Lists an initiative's projects, and links or unlinks them for people who may edit it. */
export const InitiativeProjects = observer(function InitiativeProjects({
  initiativeId,
  progressById,
  projects,
  workspace,
}: ReturnType<typeof useInitiativeProjects> & { initiativeId: string; workspace: string }) {
  const t = useTranslations();
  const { projectStore } = useStore();
  const { canWriteContent } = useOrgRole();
  const [adding, setAdding] = useState(false);
  const linked = new Set(projects.map(p => p.id));
  const candidates = projectStore.all.filter(p => !linked.has(p.id));

  const add = async (project: DBProject) => {
    try {
      await gqlMutate(INITIATIVE_ADD_PROJECT_MUTATION, { initiativeId, projectId: project.id });
      toast.success(t('initiatives.row.addedProject', { name: project.name }));
      setAdding(false);
    } catch {
      toast.error(t('initiatives.row.addProjectFailed'));
    }
  };

  const remove = async (project: DBProject) => {
    try {
      await gqlMutate(INITIATIVE_REMOVE_PROJECT_MUTATION, { initiativeId, projectId: project.id });
      toast.success(t('initiatives.row.removedProject', { name: project.name }));
    } catch {
      toast.error(t('initiatives.row.removeProjectFailed'));
    }
  };

  return (
    <div data-testid="initiative-projects">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs font-medium text-foreground-secondary">
          {t('initiatives.row.projects', { count: projects.length })}
        </span>
        {canWriteContent && (
          <Button onClick={() => setAdding(a => !a)} size="sm" type="button" variant="outline">
            {adding ? t('common.cancel') : t('initiatives.row.addProject')}
          </Button>
        )}
      </div>
      {adding && canWriteContent ? (
        <div className="mb-2 max-h-40 overflow-y-auto rounded border border-border">
          {candidates.length === 0 ? (
            <div className="px-3 py-2 text-xs text-muted-foreground">
              {t('initiatives.row.noProjectsToAdd')}
            </div>
          ) : (
            candidates.map(p => (
              <button
                className={POPOVER_ITEM_CLASS}
                key={p.id}
                onClick={() => void add(p)}
                type="button"
              >
                {p.name}
              </button>
            ))
          )}
        </div>
      ) : null}
      {projects.length === 0 ? (
        <div className="text-xs text-muted-foreground">{t('initiatives.row.noProjectsYet')}</div>
      ) : (
        <div className="space-y-1">
          {projects.map(p => (
            <div className="flex items-center gap-2 text-xs text-foreground-secondary" key={p.id}>
              <ColorDot color={p.color} size="sm" />
              <Link
                className="min-w-0 flex-1 truncate hover:text-foreground hover:underline"
                href={`/${workspace}/project/${p.slugId}`}
              >
                {p.name}
              </Link>
              <span className="text-muted-foreground">
                {progressById[p.id] === undefined
                  ? '—'
                  : `${Math.round(progressById[p.id] * 100)}%`}
              </span>
              {canWriteContent && (
                <button
                  aria-label={t('initiatives.row.removeProjectTitle', { name: p.name })}
                  className={cn(
                    'text-muted-foreground hover:text-danger-subtle-foreground',
                    TOUCH_TARGET,
                  )}
                  onClick={() => void remove(p)}
                  title={t('initiatives.row.removeProjectTitle', { name: p.name })}
                  type="button"
                >
                  ×
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});
