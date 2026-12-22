'use client';

import {
  Archive,
  BarChart2,
  BookOpen,
  ChevronRight,
  Eye,
  FileText,
  Flag,
  Inbox,
  Keyboard,
  Layers,
  LogOut,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Star,
  Target,
  User,
  Users,
  X,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useRef, useState } from 'react';
import { AccentToggle } from '@/components/accent-toggle';
import { getDocumentIdFromPath, isTeamDocsActive } from '@/components/documents/doc-route';
import { LanguageToggle } from '@/components/language-toggle';
import { ConnectionStatus, useShowConnectionStatus } from '@/components/layouts/connection-status';
import { RailTooltip } from '@/components/layouts/rail-tooltip';
import { WorkspaceSwitcher } from '@/components/layouts/workspace-switcher';
import { InlineRetry } from '@/components/shared/inline-retry';
import { ThemeToggle } from '@/components/theme-toggle';
import { Badge } from '@/components/ui/badge';
import { POPOVER_ITEM_CLASS, SelectPopover } from '@/components/ui/select-popover';
import { LoadingRegion, RowsSkeleton, Skeleton } from '@/components/ui/skeleton';
import { UserAvatar } from '@/components/ui/user-avatar';
import { useAuth } from '@/hooks/use-auth';
import { useModKey } from '@/hooks/use-mod-key';
import { useOrgRole } from '@/hooks/use-org-role';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import { useVisibilityRefresh } from '@/hooks/use-visibility-refresh';
import { gql, gqlQuery } from '@/lib/graphql';
import { FAVORITE_DELETE_MUTATION, FAVORITES_QUERY } from '@/lib/graphql-queries';
import { isPathWithin } from '@/lib/issue-nav';
import { toast } from '@/lib/toast';
import { cn, TOUCH_ROW, TOUCH_ROW_SQUARE, TOUCH_TARGET, TOUCH_TARGET_SQUARE } from '@/lib/utils';
import { canWriteToTeam, isViewerTeamGuest } from '@/lib/viewer-team-roles';
import { useAppName } from '@/providers/branding-provider';
import { useStore } from '@/providers/store-provider';
import { useMobileDrawer } from './use-mobile-drawer';

interface FavoriteMeta {
  createdAt: string;
  entity:
    | { __typename: 'Issue'; id: string; identifier: string; title: string; teamId: string }
    | {
        __typename: 'Project';
        id: string;
        name: string;
        icon?: string | null;
        color?: string | null;
        slugId: string;
      }
    | { __typename: 'Initiative'; id: string; name: string; color?: string | null }
    | { __typename: 'CustomView'; id: string; name: string; customViewTeamId: string | null }
    | {
        __typename: 'Cycle';
        id: string;
        number: number;
        cycleName: string | null;
        teamId: string;
      }
    | { __typename: 'Document'; id: string; title: string; documentTeamId: string | null }
    | { __typename: 'Team'; id: string; name: string; key: string; icon?: string | null }
    | null;
  entityId: string;
  entityType: string;
  id: string;
  organizationId: string;
  sortOrder: number;
  userId: string;
}

function favoriteIcon(entityType: string) {
  switch (entityType) {
    case 'Issue':
      return <Layers className="h-3 w-3" />;
    case 'Project':
      return <Target className="h-3 w-3" />;
    case 'Initiative':
      return <Flag className="h-3 w-3" />;
    case 'CustomView':
      return <Eye className="h-3 w-3" />;
    case 'Cycle':
      return <RefreshCw className="h-3 w-3" />;
    case 'Document':
      return <BookOpen className="h-3 w-3" />;
    case 'Team':
      return <Users className="h-3 w-3" />;
    default:
      return <Star className="h-3 w-3" />;
  }
}

type Translate = ReturnType<typeof useTranslations>;

function favoriteLabel(fav: FavoriteMeta, t: Translate): string {
  const e = fav.entity;
  if (!e) {
    return '';
  }
  switch (e.__typename) {
    case 'Issue':
      return `${e.identifier} ${e.title}`;
    case 'Document':
      return e.title;
    // Cycles are frequently unnamed — fall back to the numbered label the rest
    // of the cycle UI uses.
    case 'Cycle':
      return e.cycleName || t('cycles.defaultName', { number: e.number });
    default:
      return e.name;
  }
}

function favoriteHref(
  fav: FavoriteMeta,
  base: string,
  findTeamById: (id: string | null) => { key: string } | null | undefined,
): string {
  const e = fav.entity;
  if (!e) {
    return '#';
  }
  switch (e.__typename) {
    case 'Issue':
      return `${base}/issue/${e.id}`;
    case 'Project':
      return `${base}/project/${e.slugId}`;
    case 'Initiative':
      return `${base}/initiatives/${e.id}`;
    // A workspace-scoped custom view has no team, and there is no team-less view
    // route — fall through to '#' the same way an unresolvable team does.
    case 'CustomView': {
      const key = findTeamById(e.customViewTeamId)?.key;
      return key ? `${base}/team/${key}/view/${e.id}` : '#';
    }
    case 'Cycle': {
      const key = findTeamById(e.teamId)?.key;
      return key ? `${base}/team/${key}/cycles/${e.id}` : '#';
    }
    case 'Document':
      return `${base}/docs/${e.id}`;
    case 'Team':
      return `${base}/team/${e.key}`;
    default:
      return '#';
  }
}

// ─── Favorites section ────────────────────────────────────────────────────────

const SidebarFavoritesSection = observer(function SidebarFavoritesSection({
  base,
  collapsed,
  onNavigate,
  pathname,
}: {
  base: string;
  collapsed: boolean;
  onNavigate?: () => void;
  pathname: string;
}) {
  const { favoriteStore, teamStore } = useStore();
  const t = useTranslations();
  // Derive a stable string from the MobX store that changes on any insert,
  // delete, or sortOrder update so the sidebar re-fetches full entity data.
  const favStoreKey = favoriteStore.all.map(f => `${f.id}:${f.sortOrder}`).join(',');

  // A failed read must not unmount the entire Favorites section — exactly the
  // handling that hid a real query bug for a long time.
  const {
    data: favorites,
    error: loadError,
    refetch: fetchFavorites,
    setData: setFavorites,
  } = useRetryableFetch<FavoriteMeta[]>(
    async () => {
      const list = await gqlQuery<FavoriteMeta[] | null>(FAVORITES_QUERY, {}, 'favorites');
      // The bootstrap never streams favourites, so this authoritative read is
      // what lets the header star and context menu know what is favourited.
      favoriteStore.replaceAll(
        (list ?? []).map(
          ({ createdAt, entityId, entityType, id, organizationId, sortOrder, userId }) => ({
            createdAt,
            entityId,
            entityType,
            id,
            organizationId,
            sortOrder,
            userId,
          }),
        ),
      );
      return (list ?? []).filter(f => f.entity !== null).sort((a, b) => a.sortOrder - b.sortOrder);
    },
    [favStoreKey],
    [],
  );
  useVisibilityRefresh(
    store => store.favoriteStore.all.map(f => f.entityId),
    lost => {
      setFavorites(prev => prev.filter(f => !lost.has(f.entityId)));
      void fetchFavorites({ background: true, silent: true });
    },
  );

  async function removeFavorite(id: string) {
    try {
      const res = await gql(FAVORITE_DELETE_MUTATION, { id });
      if (res.errors?.length) {
        toast.error(t('nav.failedToRemoveFavorite'));
      } else {
        setFavorites(prev => prev.filter(f => f.id !== id));
      }
    } catch {
      toast.error(t('nav.failedToRemoveFavorite'));
    }
  }

  if (favorites.length === 0 && !loadError) {
    return null;
  }

  // Collapsed rail: icon-only, with the full label in a tooltip.
  if (collapsed) {
    if (favorites.length === 0) {
      return null;
    }
    return (
      <ul className="mt-2 flex flex-col gap-0.5 border-t border-border px-1.5 pt-2">
        {favorites.map(fav => {
          const href = favoriteHref(fav, base, id => (id ? teamStore.findById(id) : null));
          const label = favoriteLabel(fav, t);
          return (
            <li key={fav.id}>
              <RailTooltip label={label}>
                <Link
                  aria-label={label}
                  className={cn(
                    'flex items-center justify-center rounded-md py-1.5 transition-colors',
                    TOUCH_ROW,
                    pathname === href
                      ? 'bg-brand-subtle text-foreground'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                  href={href}
                  onClick={onNavigate}
                >
                  {favoriteIcon(fav.entityType)}
                </Link>
              </RailTooltip>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div className="mt-4 px-1.5">
      <div className="mb-1 flex items-center px-2">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t('nav.favorites')}
        </span>
      </div>
      {loadError && (
        <InlineRetry
          className="flex-wrap px-2 py-1"
          message={t('common.somethingWentWrong')}
          onRetry={fetchFavorites}
        />
      )}
      <ul className="flex flex-col gap-0.5">
        {favorites.map(fav => {
          const href = favoriteHref(fav, base, id => (id ? teamStore.findById(id) : null));
          const label = favoriteLabel(fav, t);
          const isActive = pathname === href;
          return (
            <li className="group flex items-center" key={fav.id}>
              <Link
                className={cn(
                  'flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors',
                  TOUCH_ROW,
                  isActive
                    ? 'bg-brand-subtle text-foreground'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
                href={href}
                onClick={onNavigate}
                title={label}
              >
                <span className="shrink-0 text-muted-foreground">
                  {favoriteIcon(fav.entityType)}
                </span>
                <span className="truncate text-xs">{label}</span>
              </Link>
              <button
                aria-label={t('nav.removeNamedFromFavorites', { name: label })}
                className={cn(
                  // Visible on hover, on keyboard focus, and always on touch. It
                  // used to be `hidden` until hover, which removed it from the
                  // tab order and from every touch screen.
                  'mr-1 flex shrink-0 items-center justify-center rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 max-md:opacity-100 pointer-coarse:opacity-100',
                  TOUCH_TARGET,
                )}
                onClick={() => void removeFavorite(fav.id)}
                title={t('nav.removeFromFavorites')}
                type="button"
              >
                <X className="h-3 w-3" />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
});

// ─── Teams section ────────────────────────────────────────────────────────────

/** One row under an expanded team. Was copy-pasted five times inline. */
function TeamSubLink({
  active,
  href,
  icon,
  label,
  onNavigate,
}: {
  active: boolean;
  href: string;
  icon: React.ReactNode;
  label: string;
  onNavigate?: () => void;
}) {
  return (
    <Link
      className={cn(
        'flex items-center gap-2 rounded-md py-1 pl-8 pr-2 text-xs transition-colors',
        TOUCH_ROW,
        active
          ? 'bg-brand-subtle text-foreground'
          : 'text-muted-foreground hover:bg-accent hover:text-foreground',
      )}
      href={href}
      onClick={onNavigate}
      title={label}
    >
      {icon}
      <span className="truncate">{label}</span>
    </Link>
  );
}

const SidebarTeamsSection = observer(function SidebarTeamsSection({
  base,
  collapsed,
  onNavigate,
  pathname,
}: {
  base: string;
  collapsed: boolean;
  onNavigate?: () => void;
  pathname: string;
}) {
  const { customViewStore, documentStore, issueStore, syncStore, teamStore, uiStore } = useStore();
  const t = useTranslations();
  // `teamCreate` is owner/admin-only.
  const { canManageOrg } = useOrgRole();
  // Until the first bootstrap lands the team pool is empty for everyone, so
  // "New team" would tell a user who has teams that they have none.
  const bootstrapping = syncStore.status === 'idle' || syncStore.status === 'bootstrapping';

  // Computed in render, not memoized: a rename, re-parent or archive replaces a
  // pool entry without changing the pool's size. `teamStore.all` is already a
  // MobX computed, so the observer re-renders on every one of those.
  const allTeams = teamStore.all;
  const childTeamsByParent = allTeams.reduce<Record<string, typeof allTeams>>((acc, t) => {
    if (t.parentId) {
      if (!acc[t.parentId]) {
        acc[t.parentId] = [];
      }
      acc[t.parentId].push(t);
    }
    return acc;
  }, {});
  const teams = allTeams
    .filter(t => !t.parentId)
    .flatMap(t => [t, ...(childTeamsByParent[t.id] ?? [])]);

  /**
   * Which teams show their sub-links.
   *
   * Every team used to render all five (backlog, cycles, analytics, docs, plus
   * each saved view) permanently — 25+ nav rows before favourites at four
   * teams, which buried the global nav above it. Only the team you are
   * actually in is expanded now; the rest collapse to a single row.
   */
  // On an issue page (`/issue/[id]`) the route carries no team key, so the open
  // team is the issue's own rather than the first in the list.
  const issueRouteMatch = pathname.match(/\/issue\/([^/?#]+)/);
  const issueTeamId = issueRouteMatch ? issueStore.findById(issueRouteMatch[1])?.teamId : undefined;
  const activeTeamKey =
    teams.find(team => isPathWithin(pathname, `${base}/team/${team.key}`))?.key ??
    (issueTeamId ? teams.find(team => team.id === issueTeamId)?.key : undefined);
  const [manuallyToggled, setManuallyToggled] = useState<Record<string, boolean>>({});

  // Exactly one team is open by default: the one the route is in, or — on a
  // non-team route like the workspace root, my-issues or inbox — the first
  // team, so the sub-nav is never entirely absent and the sub-routes stay
  // reachable without a click to discover them.
  const defaultExpandedKey = activeTeamKey ?? teams[0]?.key;

  // The default team is expanded unless the user explicitly collapsed it; any
  // other team stays closed unless they explicitly opened it. Keeping the
  // override keyed by team (rather than tracking an open set) means navigating
  // to a new team expands it without fighting a previous manual choice.
  const isExpanded = (key: string) => manuallyToggled[key] ?? key === defaultExpandedKey;

  return (
    <>
      {/* Expanded teams list */}
      {!collapsed && (
        <div className="mt-4 px-1.5">
          <div className="mb-1 flex items-center justify-between px-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t('nav.teams')}
            </span>
            {canManageOrg && (
              <button
                aria-label={t('nav.newTeam')}
                className={cn(
                  'flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
                  TOUCH_TARGET_SQUARE,
                )}
                onClick={() => uiStore.openCreateTeamModal()}
                title={t('nav.newTeam')}
                type="button"
              >
                <Plus className="h-3 w-3" />
              </button>
            )}
          </div>
          {bootstrapping && teams.length === 0 ? (
            <RowsSkeleton className="px-2 py-1" count={3} />
          ) : (
            <ul className="flex flex-col gap-0.5">
              {teams.length === 0 && canManageOrg ? (
                <li>
                  <button
                    className={cn(
                      'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground',
                      TOUCH_ROW,
                    )}
                    onClick={() => uiStore.openCreateTeamModal()}
                    type="button"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t('nav.createTeam')}
                  </button>
                </li>
              ) : (
                teams.map(team => {
                  const isChild = !!team.parentId;
                  const href = `${base}/team/${team.key}`;
                  const cyclesHref = `${href}/cycles`;
                  const backlogHref = `${href}/backlog`;
                  const docsHref = `${href}/docs`;
                  const triageHref = `${href}/triage`;
                  const viewHrefPrefix = `${href}/view/`;
                  const analyticsHref = `${href}/analytics`;
                  const isActive =
                    isPathWithin(pathname, href) &&
                    !pathname.startsWith(cyclesHref) &&
                    !pathname.startsWith(backlogHref) &&
                    !pathname.startsWith(docsHref) &&
                    !pathname.startsWith(triageHref) &&
                    !pathname.startsWith(analyticsHref) &&
                    !pathname.startsWith(viewHrefPrefix);
                  const isCyclesActive = pathname.startsWith(cyclesHref);
                  const isBacklogActive = pathname.startsWith(backlogHref);
                  const isDocsActive = isTeamDocsActive({
                    docsHref,
                    docTeamId: documentStore.findById(getDocumentIdFromPath(pathname) ?? '')
                      ?.teamId,
                    pathname,
                    teamId: team.id,
                  });
                  const isTriageActive = pathname.startsWith(triageHref);
                  const isAnalyticsActive = pathname.startsWith(analyticsHref);
                  const expanded = isExpanded(team.key);
                  return (
                    <li className={cn('flex flex-col gap-0.5', isChild && 'ml-3')} key={team.id}>
                      <div className="flex items-center gap-0.5">
                        <button
                          aria-expanded={expanded}
                          aria-label={t(expanded ? 'nav.collapseTeam' : 'nav.expandTeam', {
                            team: team.displayName || team.name,
                          })}
                          className={cn(
                            'flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
                            TOUCH_ROW_SQUARE,
                          )}
                          onClick={() =>
                            setManuallyToggled(prev => ({ ...prev, [team.key]: !expanded }))
                          }
                          type="button"
                        >
                          <ChevronRight
                            className={cn('h-3 w-3 transition-transform', expanded && 'rotate-90')}
                          />
                        </button>
                        <Link
                          className={cn(
                            'flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors',
                            TOUCH_ROW,
                            isActive
                              ? 'bg-brand-subtle text-foreground'
                              : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                          )}
                          href={href}
                          onClick={onNavigate}
                          title={team.displayName || team.name}
                        >
                          <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                            {team.icon ? (
                              <span className="text-xs">{team.icon}</span>
                            ) : (
                              <Users className={cn(isChild ? 'h-3 w-3' : 'h-3.5 w-3.5')} />
                            )}
                          </span>
                          <span className={cn('truncate', isChild && 'text-xs')}>
                            {team.displayName || team.name}
                          </span>
                          {/* The team key is what people actually type in search
                            and read in identifiers, so it earns its place. */}
                          <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                            {team.key}
                          </span>
                        </Link>
                      </div>
                      {expanded && (
                        <>
                          {/* Triage first, and only for teams that have it on.
                            The route existed with no link to it anywhere in the
                            app: a team could turn triage on in settings and
                            then have no way to reach the queue. */}
                          {team.triageEnabled && (
                            <TeamSubLink
                              active={isTriageActive}
                              href={triageHref}
                              icon={<Inbox className="h-3 w-3" />}
                              label={t('nav.triage')}
                              onNavigate={onNavigate}
                            />
                          )}
                          <TeamSubLink
                            active={isBacklogActive}
                            href={backlogHref}
                            icon={<Archive className="h-3 w-3" />}
                            label={t('nav.backlog')}
                            onNavigate={onNavigate}
                          />
                          <TeamSubLink
                            active={isCyclesActive}
                            href={cyclesHref}
                            icon={<RefreshCw className="h-3 w-3" />}
                            label={t('nav.cycles')}
                            onNavigate={onNavigate}
                          />
                          {/* The server refuses team analytics to guests. */}
                          {!isViewerTeamGuest(team.id) && (
                            <TeamSubLink
                              active={isAnalyticsActive}
                              href={analyticsHref}
                              icon={<BarChart2 className="h-3 w-3" />}
                              label={t('nav.analytics')}
                              onNavigate={onNavigate}
                            />
                          )}
                          <TeamSubLink
                            active={isDocsActive}
                            href={docsHref}
                            icon={<FileText className="h-3 w-3" />}
                            label={t('nav.docs')}
                            onNavigate={onNavigate}
                          />
                          {customViewStore.getByTeamId(team.id).map(view => (
                            <TeamSubLink
                              active={pathname === `${href}/view/${view.id}`}
                              href={`${href}/view/${view.id}`}
                              icon={<Eye className="h-3 w-3" />}
                              key={view.id}
                              label={view.name}
                              onNavigate={onNavigate}
                            />
                          ))}
                        </>
                      )}
                    </li>
                  );
                })
              )}
            </ul>
          )}
        </div>
      )}

      {/* Collapsed: team icon strip */}
      {collapsed && teams.length > 0 && (
        <ul className="mt-2 flex flex-col gap-0.5 px-1.5">
          {teams.map(team => {
            const href = `${base}/team/${team.key}`;
            const isActive = pathname.startsWith(href);
            return (
              <li key={team.id}>
                <RailTooltip label={team.displayName || team.name}>
                  <Link
                    aria-label={team.displayName || team.name}
                    className={cn(
                      'flex items-center justify-center rounded-md py-1.5 text-sm transition-colors',
                      TOUCH_ROW,
                      isActive
                        ? 'bg-brand-subtle text-foreground'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                    )}
                    href={href}
                    onClick={onNavigate}
                  >
                    {/* Teams without an icon used to share one generic glyph,
                        so two or more were indistinguishable. The key is what
                        people type and read in identifiers. */}
                    {team.icon ? (
                      <span className="text-xs">{team.icon}</span>
                    ) : (
                      <span className="font-mono text-[10px] font-medium tabular-nums">
                        {team.key.slice(0, 3)}
                      </span>
                    )}
                  </Link>
                </RailTooltip>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
});

// ─── Sidebar ──────────────────────────────────────────────────────────────────

interface SidebarProps {
  collapsed?: boolean;
  /** Whether the off-canvas mobile drawer is open (ignored at md+, which is always visible). */
  mobileOpen?: boolean;
  /** Close the mobile drawer (X button, backdrop click, or navigating). */
  onMobileClose?: () => void;
  onToggle?: () => void;
  workspaceKey?: string;
}

export const Sidebar = observer(function Sidebar({
  collapsed = false,
  onToggle,
  mobileOpen = false,
  onMobileClose,
  workspaceKey,
}: SidebarProps) {
  const { notificationStore, syncStore, teamStore, uiStore } = useStore();
  const { isGuest } = useOrgRole();
  const pathname = usePathname();
  const t = useTranslations();
  const appName = useAppName();
  const modKey = useModKey();
  const toggleLabel = t(collapsed ? 'nav.expandSidebar' : 'nav.collapseSidebar', {
    shortcut: modKey === '⌘' ? '⌘B' : 'Ctrl+B',
  });
  const base = workspaceKey ? `/${workspaceKey}` : '';
  // The mobile drawer always shows full content — the desktop collapse
  // preference (a persistent-rail concept) doesn't apply to a transient overlay.
  const effectiveCollapsed = collapsed && !mobileOpen;
  const unreadCount = notificationStore.unreadCount;
  const bootstrapping = syncStore.status === 'idle' || syncStore.status === 'bootstrapping';
  // `null` renders a skeleton in the switcher: before the bootstrap lands the
  // name is unknown, and the raw URL key ("demo") is not it.
  const workspaceLabel =
    syncStore.organizationName ?? (bootstrapping ? null : (workspaceKey ?? appName));

  // A member without a team is told in the dialog how to join one; a guest can
  // only wait to be added.
  const canCreateIssue = !isGuest || teamStore.all.some(team => canWriteToTeam(team.id));

  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useMobileDrawer(mobileOpen, onMobileClose, closeButtonRef);

  const globalNavItems = [
    {
      count: 0,
      href: `${base}/my-issues`,
      icon: <User className="h-4 w-4" />,
      label: t('nav.myIssues'),
      shortcut: 'G I',
    },
    {
      count: unreadCount,
      href: `${base}/inbox`,
      icon: <Inbox className="h-4 w-4" />,
      label: t('nav.inbox'),
      shortcut: 'G N',
    },
    {
      count: 0,
      href: `${base}/projects`,
      icon: <Target className="h-4 w-4" />,
      label: t('nav.projects'),
    },
    // Initiatives shipped as a reachable-by-URL-only page: the route rendered
    // fine but nothing in the app linked to it, so the feature was invisible.
    {
      count: 0,
      href: `${base}/initiatives`,
      icon: <Flag className="h-4 w-4" />,
      label: t('nav.initiatives'),
    },
    {
      count: 0,
      href: `${base}/docs`,
      icon: <FileText className="h-4 w-4" />,
      label: t('nav.docs'),
    },
    {
      count: 0,
      href: `${base}/analytics`,
      icon: <BarChart2 className="h-4 w-4" />,
      label: t('nav.analytics'),
    },
  ];

  return (
    <aside
      aria-label={t('nav.sidebar')}
      className={cn(
        'fixed inset-y-0 left-0 z-40 flex h-full w-64 flex-shrink-0 flex-col border-r border-border bg-background transition-transform duration-200',
        // Closed: `invisible` after the slide-out finishes (visibility is in the
        // transition list only here, so opening flips it to visible at once —
        // the focus call below needs a visible target).
        mobileOpen
          ? 'translate-x-0'
          : '-translate-x-full max-md:invisible max-md:transition-[transform,visibility]',
        'md:relative md:z-auto md:translate-none md:transition-[width]',
        collapsed ? 'md:w-12' : 'md:w-60',
      )}
      data-collapsed={collapsed ? 'true' : 'false'}
      data-mobile-open={mobileOpen ? 'true' : 'false'}
    >
      {/* Workspace header. Collapsed, the 48px rail stacks the toggle over the
          workspace tile instead of squeezing both into one row. */}
      <div
        className={cn(
          'flex h-12 items-center gap-2 border-b border-border px-2',
          collapsed && 'md:h-auto md:flex-col md:justify-center md:px-0 md:py-2',
        )}
      >
        <button
          aria-label={toggleLabel}
          className={cn(
            'hidden h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground md:flex',
            'pointer-coarse:h-11 pointer-coarse:w-11',
          )}
          onClick={onToggle}
          title={toggleLabel}
          type="button"
        >
          <PanelLeft className="h-4 w-4" />
        </button>
        <WorkspaceSwitcher collapsed={effectiveCollapsed} fallbackLabel={workspaceLabel} />
        <button
          aria-label={t('nav.closeMenu')}
          className={cn(
            'ml-auto flex shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground md:hidden',
            TOUCH_TARGET_SQUARE,
          )}
          onClick={onMobileClose}
          ref={closeButtonRef}
          title={t('nav.closeMenu')}
          type="button"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Navigation */}
      <nav aria-label={t('nav.primary')} className="flex-1 overflow-y-auto py-2">
        {/* Search. The command palette was reachable only by ⌘K, which nobody
            discovers without being told; a search-shaped affordance is how
            every comparable product exposes it. Opens the same palette. The
            compose button beside it is the visible way to create an issue. */}
        <div className="flex items-center gap-1 px-1.5 pb-2">
          <RailTooltipIf label={t('common.search')} when={effectiveCollapsed}>
            <button
              aria-keyshortcuts="Meta+K Control+K"
              aria-label={effectiveCollapsed ? t('common.search') : undefined}
              className={cn(
                'flex min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-surface-sunken px-2 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
                TOUCH_ROW,
                effectiveCollapsed &&
                  'w-full justify-center border-transparent bg-transparent px-0',
              )}
              onClick={() => uiStore.openCommandPalette()}
              title={effectiveCollapsed ? undefined : t('common.search')}
              type="button"
            >
              <Search className="h-4 w-4 shrink-0" />
              {!effectiveCollapsed && (
                <>
                  <span className="truncate">{t('nav.searchHint')}</span>
                  <kbd className="ml-auto shrink-0 rounded border border-border px-1 font-sans text-[10px] text-muted-foreground">
                    {modKey === '⌘' ? '⌘K' : 'Ctrl K'}
                  </kbd>
                </>
              )}
            </button>
          </RailTooltipIf>
          {!effectiveCollapsed && canCreateIssue && (
            <button
              aria-keyshortcuts="C"
              aria-label={t('issues.newIssue')}
              className={cn(
                'flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
                TOUCH_ROW_SQUARE,
              )}
              onClick={() => uiStore.openCreateIssueModal()}
              title={`${t('issues.newIssue')} (C)`}
              type="button"
            >
              <Plus className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Global nav */}
        <ul className="flex flex-col gap-0.5 px-1.5">
          {globalNavItems.map(item => {
            const hasCount = item.count > 0;
            const countLabel = t('nav.unreadCount', { count: item.count });
            return (
              <li key={item.href}>
                <RailTooltipIf
                  label={hasCount ? `${item.label} · ${countLabel}` : item.label}
                  when={effectiveCollapsed}
                >
                  <Link
                    aria-label={effectiveCollapsed ? item.label : undefined}
                    className={cn(
                      'relative flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors',
                      TOUCH_ROW,
                      effectiveCollapsed && 'justify-center px-0',
                      pathname === item.href
                        ? 'bg-brand-subtle text-foreground'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                    )}
                    href={item.href}
                    onClick={onMobileClose}
                    title={
                      effectiveCollapsed
                        ? undefined
                        : item.shortcut
                          ? `${item.label} (${item.shortcut})`
                          : item.label
                    }
                  >
                    {item.icon}
                    {!effectiveCollapsed && <span className="truncate">{item.label}</span>}
                    {hasCount &&
                      (effectiveCollapsed ? (
                        // A bare dot on the rail: there is no room for a number.
                        <span
                          aria-hidden="true"
                          className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-brand"
                        />
                      ) : (
                        <Badge
                          className="ml-auto shrink-0 font-mono tabular-nums"
                          tone="brand"
                          variant="pill"
                        >
                          {item.count}
                        </Badge>
                      ))}
                    {hasCount && <span className="sr-only">{countLabel}</span>}
                  </Link>
                </RailTooltipIf>
              </li>
            );
          })}
        </ul>

        <SidebarFavoritesSection
          base={base}
          collapsed={effectiveCollapsed}
          onNavigate={onMobileClose}
          pathname={pathname}
        />
        <SidebarTeamsSection
          base={base}
          collapsed={effectiveCollapsed}
          onNavigate={onMobileClose}
          pathname={pathname}
        />
      </nav>

      {/* Footer */}
      <SidebarFooter
        base={base}
        collapsed={effectiveCollapsed}
        onNavigate={onMobileClose}
        pathname={pathname}
      />
    </aside>
  );
});

/** Wraps children in a rail tooltip only while the rail is collapsed. */
function RailTooltipIf({
  children,
  label,
  when,
}: {
  children: React.ReactNode;
  label: string;
  when: boolean;
}) {
  return when ? <RailTooltip label={label}>{children}</RailTooltip> : children;
}

// ─── Footer ───────────────────────────────────────────────────────────────────

/**
 * One account menu, not a control dump.
 *
 * The footer used to render, inline in a 240px rail: a connection pill, a
 * Settings link, a cycling accent swatch, an EN|ES toggle, a three-way theme
 * toggle, the user's name and a Sign out button — across two rows that
 * collided, with the Settings label truncated to a single clipped letter. None
 * of those are navigation; they are preferences, and preferences belong behind
 * a menu. The rail now shows the viewer and nothing else.
 */
const SidebarFooter = observer(function SidebarFooter({
  base,
  collapsed,
  onNavigate,
  pathname,
}: {
  base: string;
  collapsed: boolean;
  onNavigate?: () => void;
  pathname: string;
}) {
  const { loading: authLoading, logout, user } = useAuth();
  const { uiStore, userStore } = useStore();
  const showConnection = useShowConnectionStatus();
  const t = useTranslations();
  const settingsActive = pathname.startsWith(`${base}/settings`);
  // `useAuth().user` carries only id/email/displayName; the avatar fields live
  // on the synced user record, so the menu reads both.
  const profile = userStore.currentUser;

  // Decorative: the visible name beside it is the accessible name. Without
  // `aria-hidden` the trigger read as "E2E2E Tester" (initials then name).
  const avatar = (
    <span aria-hidden="true" className="inline-flex shrink-0">
      {profile ? (
        <UserAvatar
          size="sm"
          user={{
            avatarBackgroundColor: profile.avatarBgColor,
            avatarUrl: profile.avatarUrl ?? null,
            displayName: profile.displayName,
            initials: profile.initials,
          }}
        />
      ) : (
        <User className="h-4 w-4" />
      )}
    </span>
  );

  return (
    <div className="border-t border-border p-1.5">
      <SelectPopover
        align="left"
        className="w-full"
        panelClassName="w-56 p-1"
        triggerChildren={
          <>
            {avatar}
            {!collapsed && (
              <>
                {authLoading ? (
                  <LoadingRegion className="min-w-0 flex-1">
                    <Skeleton className="h-4 w-24" />
                  </LoadingRegion>
                ) : (
                  <span className="min-w-0 flex-1 truncate text-left text-sm text-foreground-secondary">
                    {user?.displayName ?? t('nav.userMenu')}
                  </span>
                )}
                {/* An offline app queues edits silently; the signal belongs
                    on the always-visible rail, not only inside this menu. */}
                <ConnectionStatus />
                <ChevronRight className="h-3.5 w-3.5 shrink-0 -rotate-90 text-muted-foreground" />
              </>
            )}
            {collapsed && <ConnectionStatus compact />}
          </>
        }
        triggerClassName={cn(
          'w-full gap-2 px-2 py-1.5',
          collapsed && 'justify-center px-0',
          TOUCH_TARGET,
          'pointer-coarse:min-h-11',
        )}
        triggerTitle={user?.email ?? t('nav.userMenu')}
      >
        {close => (
          <>
            {user && (
              <div className="border-b border-border px-2 pb-2 pt-1">
                <p className="truncate text-sm font-medium text-foreground">{user.displayName}</p>
                <p className="truncate text-xs text-muted-foreground">{user.email}</p>
              </div>
            )}

            <Link
              className={cn(
                POPOVER_ITEM_CLASS,
                'rounded',
                settingsActive && 'bg-muted text-foreground',
              )}
              href={`${base}/settings`}
              onClick={() => {
                close();
                onNavigate?.();
              }}
            >
              <Settings className="h-4 w-4 shrink-0" />
              {t('nav.workspaceSettings')}
            </Link>

            <button
              className={cn(POPOVER_ITEM_CLASS, 'rounded')}
              onClick={() => {
                close();
                uiStore.openShortcutHelp();
              }}
              type="button"
            >
              <Keyboard className="h-4 w-4 shrink-0" />
              {t('nav.keyboardShortcuts')}
              <kbd className="ml-auto rounded border border-border bg-surface-sunken px-1 font-mono text-[10px]">
                ?
              </kbd>
            </button>

            <div className="my-1 border-t border-border" />

            {/* Preference rows: label on the left, the existing toggle on the
                right. The toggles are unchanged — only their home moved. */}
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-sm">
              <span className="text-muted-foreground">{t('nav.appearance')}</span>
              <ThemeToggle />
            </div>
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-sm">
              <span className="text-muted-foreground">{t('nav.accent')}</span>
              <AccentToggle />
            </div>
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-sm">
              <span className="text-muted-foreground">{t('nav.language')}</span>
              <LanguageToggle />
            </div>

            <div className="my-1 border-t border-border" />

            {/* Also shown in the menu while disconnected; the slot (and its
                divider) only exists then, so a healthy connection leaves no
                double rule between Language and Sign out. */}
            {showConnection && (
              <>
                <div className="px-2 py-1">
                  <ConnectionStatus />
                </div>
                <div className="my-1 border-t border-border" />
              </>
            )}

            <button
              className={cn(POPOVER_ITEM_CLASS, 'rounded text-danger-subtle-foreground')}
              onClick={() => void logout()}
              type="button"
            >
              <LogOut className="h-4 w-4 shrink-0" />
              {t('common.signOut')}
            </button>
          </>
        )}
      </SelectPopover>
    </div>
  );
});
