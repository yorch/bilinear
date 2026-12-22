'use client';

import { observer } from 'mobx-react-lite';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { InsightsExplorer } from '@/components/analytics/insights-explorer';
import { StatCard } from '@/components/analytics/stat-card';
import { barPercent, maxCompletedCount } from '@/components/analytics/velocity-utils';
import { LoadError } from '@/components/shared/load-error';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useRetryOnRoleChange } from '@/hooks/use-retry-on-role-change';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import { formatAvgCycleDays } from '@/lib/format-cycle-days';
import { gqlQuery } from '@/lib/graphql';
import { cn } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TeamStats {
  avgCycleTimeDays: number;
  completedCount: number;
  completionRate: number;
  openCount: number;
  teamId: string;
  teamName: string;
  totalCount: number;
}

interface WorkspaceOverview {
  teams: TeamStats[];
  totalCompleted: number;
  totalIssues: number;
  totalOpen: number;
}

// ---------------------------------------------------------------------------
// GraphQL
// ---------------------------------------------------------------------------

const WORKSPACE_OVERVIEW_QUERY = `
  query WorkspaceOverview {
    analyticsWorkspaceOverview {
      totalIssues
      totalOpen
      totalCompleted
      teams {
        teamId
        teamName
        totalCount
        openCount
        completedCount
        completionRate
        avgCycleTimeDays
      }
    }
  }
`;

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

function ProgressBar({ pct, color }: { pct: number; color: string }) {
  return (
    <div className="h-1.5 w-full rounded-full bg-muted">
      <div
        className="h-1.5 rounded-full transition-all"
        style={{ backgroundColor: color, width: `${Math.min(pct, 100)}%` }}
      />
    </div>
  );
}

function TeamLabel({
  className,
  href,
  name,
}: {
  className: string;
  href: string | null;
  name: string;
}) {
  if (!href) {
    return (
      <span className={className} title={name}>
        {name}
      </span>
    );
  }
  return (
    <Link
      className={cn(className, 'hover:text-brand-subtle-foreground hover:underline')}
      href={href}
      title={name}
    >
      {name}
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const WorkspaceAnalyticsPage = observer(function WorkspaceAnalyticsPage() {
  const t = useTranslations();
  const { workspace } = useParams<{ workspace: string }>();
  const { teamStore } = useStore();
  useDocumentTitle(t('analytics.workspace.title'));
  // gqlQuery throws on a GraphQL-level error, which is what makes the
  // InlineRetry branch below reachable — the previous hand-rolled effect
  // rendered a failed load as a dead-end message with no way to try again.
  const { cause, data, loading, error, refetch } = useRetryableFetch<WorkspaceOverview | null>(
    () => gqlQuery<WorkspaceOverview>(WORKSPACE_OVERVIEW_QUERY, {}, 'analyticsWorkspaceOverview'),
    [],
    null,
  );
  useRetryOnRoleChange(cause, refetch);

  // Rows link to the team's issue list when the team is in the local store
  // (a team the viewer can't see has no row to open).
  const teamHref = (teamId: string): string | null => {
    const key = teamStore.findById(teamId)?.key;
    return key ? `/${workspace}/team/${key}` : null;
  };

  const maxCompleted = data ? maxCompletedCount(data.teams) : 0;

  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      {/* Header */}
      <PageHeader
        description={t('analytics.workspace.subtitle')}
        title={t('analytics.workspace.title')}
      />

      <div className="flex-1 overflow-y-auto px-6 py-5">
        {loading && (
          // Shaped like the page (stat tiles, then the teams table) rather
          // than a bare stack of grey bars.
          <LoadingRegion>
            <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[0, 1, 2, 3].map(i => (
                <Skeleton className="h-[88px]" key={i} />
              ))}
            </div>
            <Skeleton className="h-64" />
          </LoadingRegion>
        )}

        {error && (
          // The overview is admin-only. A member's refusal is an answer, not a
          // failure — say so instead of offering a Retry that can never work.
          // Insights below stays usable: it counts only what the viewer can see.
          <LoadError
            cause={cause}
            fallback={t('analytics.workspace.failedToLoad')}
            forbiddenMessage={t('analytics.workspace.adminOnly')}
            onRetry={() => refetch()}
          />
        )}

        {data && (
          <>
            {/* Org-level stat cards */}
            <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <StatCard label={t('analytics.workspace.totalIssues')} value={data.totalIssues} />
              <StatCard label={t('analytics.workspace.openIssues')} value={data.totalOpen} />
              <StatCard
                label={t('analytics.workspace.completed')}
                sub={t('analytics.workspace.completionRateSub', {
                  pct:
                    data.totalIssues > 0
                      ? Math.round((data.totalCompleted / data.totalIssues) * 100)
                      : 0,
                })}
                value={data.totalCompleted}
              />
              <StatCard label={t('analytics.workspace.activeTeams')} value={data.teams.length} />
            </div>

            {/* Per-team table */}
            <div className="rounded-lg border border-border bg-card">
              <div className="border-b border-border px-5 py-3">
                <h2 className="text-sm font-semibold text-foreground">
                  {t('analytics.workspace.teams')}
                </h2>
              </div>

              {data.teams.length === 0 ? (
                <EmptyState
                  className="m-4"
                  size="compact"
                  title={t('analytics.workspace.noTeamsFound')}
                />
              ) : (
                <div className="overflow-x-auto">
                  <div className="min-w-[30rem] divide-y divide-border">
                    {/* Table header */}
                    <div className="grid grid-cols-12 gap-2 px-5 py-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                      <span className="col-span-3">{t('analytics.workspace.team')}</span>
                      <span className="col-span-2 text-right">
                        {t('analytics.workspace.total')}
                      </span>
                      <span className="col-span-2 text-right">{t('analytics.workspace.open')}</span>
                      <span className="col-span-2 text-right">
                        {t('analytics.workspace.completedCol')}
                      </span>
                      <span className="col-span-2 text-right">
                        {t('analytics.workspace.avgCycle')}
                      </span>
                      <span className="col-span-1" />
                    </div>

                    {data.teams.map(team => (
                      <div
                        className="grid grid-cols-12 items-center gap-2 px-5 py-3"
                        key={team.teamId}
                      >
                        <TeamLabel
                          className="col-span-3 truncate text-sm font-medium text-foreground"
                          href={teamHref(team.teamId)}
                          name={team.teamName}
                        />
                        <span className="col-span-2 text-right text-sm text-muted-foreground">
                          {team.totalCount}
                        </span>
                        <span className="col-span-2 text-right text-sm text-muted-foreground">
                          {team.openCount}
                        </span>
                        <span
                          className={cn(
                            'col-span-2 text-right text-sm font-medium',
                            team.completionRate >= 70
                              ? 'text-success-subtle-foreground'
                              : team.completionRate >= 40
                                ? 'text-warning-subtle-foreground'
                                : 'text-muted-foreground',
                          )}
                        >
                          {team.completedCount}
                          <span className="ml-1 text-xs font-normal text-muted-foreground">
                            ({Math.round(team.completionRate)}%)
                          </span>
                        </span>
                        <span className="col-span-2 text-right text-sm text-muted-foreground">
                          {formatAvgCycleDays(team.avgCycleTimeDays)}
                        </span>
                        <div className="col-span-1" />

                        {/* Completion bar */}
                        <div className="col-span-12 -mt-1">
                          <ProgressBar
                            color={
                              team.completionRate >= 70
                                ? 'var(--chart-actual)'
                                : team.completionRate >= 40
                                  ? 'var(--chart-warning)'
                                  : 'var(--chart-grid)'
                            }
                            pct={team.completionRate}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Velocity comparison bar chart. Rendered only when some team has
                actually completed something: a chart of full-width empty tracks
                each labelled "0" reads as broken data, not as no data. */}
            {data.teams.length > 0 && maxCompleted > 0 && (
              <div className="mt-5 rounded-lg border border-border bg-card p-5">
                <h2 className="mb-4 text-sm font-semibold text-foreground">
                  {t('analytics.workspace.issuesCompletedByTeam')}
                </h2>
                <div className="flex flex-col gap-2">
                  {data.teams.map(team => {
                    const pct = barPercent(team.completedCount, maxCompleted);
                    return (
                      <div className="flex items-center gap-2" key={team.teamId}>
                        <TeamLabel
                          className="w-32 shrink-0 truncate text-xs text-muted-foreground"
                          href={teamHref(team.teamId)}
                          name={team.teamName}
                        />
                        <div className="h-5 flex-1 rounded bg-muted">
                          <div
                            className="h-5 rounded transition-all"
                            style={{
                              backgroundColor: 'var(--chart-primary)',
                              width: `${pct}%`,
                            }}
                          />
                        </div>
                        <span className="w-10 shrink-0 text-right text-xs font-medium tabular-nums text-muted-foreground">
                          {team.completedCount}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}

        <InsightsExplorer />
      </div>
    </div>
  );
});

export default WorkspaceAnalyticsPage;
