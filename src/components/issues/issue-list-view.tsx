'use client';

import { ListChecks } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { PriorityIcon, priorityLabelKey } from '@/components/properties/priority-icon';
import { EmptyState } from '@/components/ui/empty-state';
import { UserAvatar } from '@/components/ui/user-avatar';
import { useClearOnEscape } from '@/hooks/use-clear-on-escape';
import { useHotkeys } from '@/hooks/use-hotkeys';
import { useTranslations } from '@/hooks/use-translations';
import type { ColumnKey } from '@/hooks/use-visible-columns';
import type { DBCustomFieldDefinition } from '@/lib/db';
import { cn } from '@/lib/utils';
import type { IssueLabel, IssueUser, WorkflowState } from '@/types/issues';
import { BulkActionBar } from './bulk-action-bar';
import { GroupSection } from './group-section';
import { IssueContextMenu } from './issue-context-menu';
import type { IssueRowData, OpenProperty } from './issue-row';
import { IssueRow } from './issue-row';
import { NewIssueButton } from './new-issue-button';
import { NoMatchingIssues } from './no-matching-issues';
import { drawnIdsOf, getVisualOrder, setVisualOrder } from './visual-order';

/** How the list is sectioned. `none` renders one flat, headerless list. */
export type ListGroupBy =
  | 'status'
  | 'assignee'
  | 'priority'
  | 'project'
  | 'cycle'
  | 'label'
  | 'none';

interface IssueListViewProps {
  customFields?: DBCustomFieldDefinition[];
  /** Cycle names for `groupBy='cycle'`. */
  cycles?: { id: string; label: string; number?: number }[];
  /** The team's estimation scale; supplying it adds an Estimate action to the bulk bar. */
  estimationType?: string;
  getCustomFieldValue?: (issueId: string, definitionId: string) => unknown;
  /** Section the list by this property (default: status). */
  groupBy?: ListGroupBy;
  /** True when a filter is narrowing the list: an empty result is then "no match", not "no issues". */
  hasActiveFilters?: boolean;
  isColumnVisible?: (key: ColumnKey) => boolean;
  issues: IssueRowData[];
  labels: IssueLabel[];
  onArchive?: (id: string) => void;
  /** Bulk archive for the checked set; falls back to `onArchive` per id. */
  onArchiveMany?: (ids: string[]) => void;
  onBulkUpdate?: (ids: string[], patch: Record<string, unknown>) => void;
  onClearFilters?: () => void;
  onDelete?: (id: string) => void;
  /** Bulk delete for the checked set (the bar confirms first). Without it the bar offers no Delete. */
  onDeleteMany?: (ids: string[]) => void;
  onOpen: (id: string) => void;
  onPropertyClosed?: () => void;
  onSelect: (id: string) => void;
  onUpdate: (id: string, patch: Record<string, unknown>) => void;
  /** Which property popover to force-open on the selected issue (keyboard shortcut). */
  openProperty?: OpenProperty;
  /** Project names for `groupBy='project'`. */
  projects?: { id: string; name: string }[];
  selectedId: string | null;
  states: WorkflowState[];
  teamId?: string;
  users: IssueUser[];
}

interface Group {
  color: string;
  issues: IssueRowData[];
  key: string;
  leading?: React.ReactNode;
  name: string;
}

interface ContextMenuState {
  identifier: string;
  issueId: string;
  title: string;
  x: number;
  y: number;
}

export function IssueListView({
  cycles,
  projects,
  estimationType,
  groupBy = 'status',
  hasActiveFilters,
  onClearFilters,
  issues,
  states,
  users,
  labels,
  teamId,
  selectedId,
  onSelect,
  onOpen,
  onUpdate,
  onArchive,
  onArchiveMany,
  onDelete,
  onDeleteMany,
  onBulkUpdate,
  openProperty,
  onPropertyClosed,
  isColumnVisible,
  customFields,
  getCustomFieldValue,
}: IssueListViewProps) {
  const t = useTranslations();
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const lastCheckedIdRef = useRef<string | null>(null);

  // Forget checked rows that left the list. Only those: a teammate's edit, a new
  // issue or a re-sort must not throw away a selection in progress.
  const presentIds = new Set(issues.map(i => i.id));
  const presentKey = [...presentIds].sort().join(',');
  // biome-ignore lint/correctness/useExhaustiveDependencies: presentKey is the change signal for presentIds
  useEffect(() => {
    setCheckedIds(prev => {
      const kept = [...prev].filter(id => presentIds.has(id));
      return kept.length === prev.size ? prev : new Set(kept);
    });
    if (lastCheckedIdRef.current && !presentIds.has(lastCheckedIdRef.current)) {
      lastCheckedIdRef.current = null;
    }
  }, [presentKey]);

  // The Cycle action needs one team's cycle list. A page scoped to a team
  // supplies it; a multi-team page (My Issues) only qualifies while every
  // checked issue shares a team.
  const checkedTeamIds = new Set<string | undefined>();
  if (!teamId) {
    for (const issue of issues) {
      if (checkedIds.has(issue.id)) {
        checkedTeamIds.add(issue.teamId);
      }
    }
  }
  const sharedTeamId = teamId ?? (checkedTeamIds.size === 1 ? [...checkedTeamIds][0] : undefined);
  const mixedTeams = !teamId && checkedTeamIds.size > 1;
  // "Remove label" must offer what the selection carries, whatever its scope.
  const checkedLabelIds = issues
    .filter(issue => checkedIds.has(issue.id))
    .flatMap(issue => issue.labels.map(l => l.id));

  const groups = buildGroups(issues, groupBy, { cycles, projects, states, t, users });
  const drawnIds = drawnIdsOf(groups, collapsedGroups, groupBy === 'none');

  // Rows inside a collapsed group are not on screen, so "all" leaves them out.
  const selectAll = () => setCheckedIds(new Set(drawnIds));

  useHotkeys(['meta+a', 'ctrl+a'], selectAll, {
    enabled: Boolean(onBulkUpdate),
    skipUnderOverlay: true,
  });

  // X — check/uncheck the row under the cursor (the j/k selection).
  useHotkeys(
    'x',
    () => {
      if (selectedId) {
        handleCheck(selectedId, false);
      }
    },
    { enabled: Boolean(onBulkUpdate) && selectedId !== null, skipUnderOverlay: true },
    [selectedId, issues, onBulkUpdate],
  );

  // Escape — drop the checked set before the page's own Escape sees it.
  useClearOnEscape(checkedIds.size > 0 && ctxMenu === null, () => setCheckedIds(new Set()));

  // Shift+F10 / the Menu key — open the context menu for the cursor row,
  // anchored to the row, for keyboard users who have no right-click.
  useHotkeys(
    ['shift+f10', 'contextmenu'],
    () => {
      const issue = issues.find(i => i.id === selectedId);
      if (!issue) {
        return;
      }
      const rowEl = document.querySelector<HTMLElement>(
        `[data-testid="issue-row"][data-issue-id="${CSS.escape(issue.id)}"]`,
      );
      const rect = rowEl?.getBoundingClientRect();
      setCtxMenu({
        identifier: issue.identifier,
        issueId: issue.id,
        title: issue.title,
        x: (rect?.left ?? 0) + 48,
        y: (rect?.bottom ?? 0) - 4,
      });
    },
    { enabled: selectedId !== null, skipUnderOverlay: true },
    [selectedId, issues],
  );

  function visualIds(): string[] {
    const published = getVisualOrder();
    return published ?? issues.map(i => i.id);
  }

  function handleCheck(issueId: string, shiftKey: boolean) {
    if (!onBulkUpdate) {
      return;
    }
    // Index into the order rows are DRAWN in (grouped), not the `issues` array:
    // under any non-status grouping the two differ and a range would sweep up
    // rows from other groups.
    const order = visualIds();
    const currentIndex = order.indexOf(issueId);
    // `anchor` is read BEFORE setCheckedIds, not inside the updater.
    //
    // A `setState(prev => …)` updater does not run synchronously — React defers it
    // to the next render, by which point the `lastCheckedIndexRef.current =
    // currentIndex` line below has already executed. Reading the ref inside the
    // updater therefore always saw `currentIndex`, so `lo === hi` and a
    // shift-click extended the selection by exactly one row: itself. Together with
    // the modifier never arriving at all (see IssueRow), that is both halves of
    // why shift-range selection has never worked in this app.
    const anchor = lastCheckedIdRef.current ? order.indexOf(lastCheckedIdRef.current) : -1;
    setCheckedIds(prev => {
      const next = new Set(prev);
      if (shiftKey && anchor >= 0) {
        const lo = Math.min(anchor, currentIndex);
        const hi = Math.max(anchor, currentIndex);
        const willCheck = !prev.has(issueId);
        for (let idx = lo; idx <= hi; idx++) {
          const id = order[idx];
          if (id) {
            if (willCheck) {
              next.add(id);
            } else {
              next.delete(id);
            }
          }
        }
      } else if (next.has(issueId)) {
        next.delete(issueId);
      } else {
        next.add(issueId);
      }
      return next;
    });
    lastCheckedIdRef.current = issueId;
  }

  const drawnKey = drawnIds.join(',');
  // biome-ignore lint/correctness/useExhaustiveDependencies: drawnKey is the change signal for drawnIds
  useEffect(() => {
    setVisualOrder(drawnIds);
    return () => setVisualOrder(null);
  }, [drawnKey]);

  const cursorIssue = selectedId ? issues.find(i => i.id === selectedId) : undefined;
  const cursorPosition = selectedId ? drawnIds.indexOf(selectedId) + 1 : 0;

  if (issues.length === 0) {
    if (hasActiveFilters) {
      return (
        <NoMatchingIssues
          icon={<ListChecks className="h-5 w-5" />}
          onClearFilters={onClearFilters}
        />
      );
    }
    return (
      <EmptyState
        action={<NewIssueButton teamId={teamId} />}
        className="flex-1"
        description={
          <span className="pointer-coarse:hidden">
            {t('issues.noIssuesFoundPrefix')}{' '}
            <kbd className="mx-0.5 rounded border border-border bg-surface-sunken px-1 font-mono text-[11px]">
              C
            </kbd>{' '}
            {t('issues.noIssuesFoundSuffix')}
          </span>
        }
        icon={<ListChecks className="h-5 w-5" />}
        testId="empty-state"
        title={t('issues.noIssues')}
      />
    );
  }

  return (
    // `pb-24` while rows are checked: the fixed bulk bar would otherwise cover
    // the last rows with nothing to scroll them clear of it (ISS-10).
    // Phone: the bar is full-width and wraps up to `max-h-[40vh]`, so pad by that.
    <div
      className={cn('flex flex-col', checkedIds.size > 0 && 'pb-24 max-md:pb-[40vh]')}
      data-testid="issue-list-view"
    >
      {/* j/k moves a visual cursor only; announce it, or a screen-reader user
          hears nothing when the highlighted row changes. */}
      <span aria-atomic="true" aria-live="polite" className="sr-only" role="status">
        {cursorIssue
          ? t('issues.cursorAnnouncement', {
              identifier: cursorIssue.identifier,
              position: cursorPosition,
              title: cursorIssue.title,
              total: drawnIds.length,
            })
          : ''}
      </span>
      {groups.map(({ color, key, leading, name, issues: groupIssues }) => (
        <GroupSection
          collapsed={collapsedGroups.has(key)}
          color={color}
          count={groupIssues.length}
          getKey={item => (item as IssueRowData).id}
          hideHeader={groupBy === 'none'}
          items={groupIssues}
          key={key}
          leading={leading}
          name={name}
          onCollapsedChange={c =>
            setCollapsedGroups(prev => {
              const next = new Set(prev);
              if (c) {
                next.add(key);
              } else {
                next.delete(key);
              }
              return next;
            })
          }
          renderItem={(item, _idx) => {
            const issue = item as IssueRowData;
            return (
              <IssueRow
                allLabels={labels}
                checked={checkedIds.has(issue.id)}
                customFields={customFields}
                cycle={issue.cycleId ? cycles?.find(c => c.id === issue.cycleId) : undefined}
                estimationType={estimationType}
                getCustomFieldValue={
                  getCustomFieldValue ? defId => getCustomFieldValue(issue.id, defId) : undefined
                }
                isColumnVisible={isColumnVisible}
                issue={issue}
                key={issue.id}
                onCheck={
                  onBulkUpdate
                    ? shiftKey => {
                        handleCheck(issue.id, shiftKey);
                        onSelect(issue.id);
                      }
                    : undefined
                }
                onContextMenu={e => {
                  e.preventDefault();
                  setCtxMenu({
                    identifier: issue.identifier,
                    issueId: issue.id,
                    title: issue.title,
                    x: e.clientX,
                    y: e.clientY,
                  });
                }}
                onOpen={() => onOpen(issue.id)}
                onPropertyClosed={onPropertyClosed}
                onSelect={() => onSelect(issue.id)}
                onUpdate={onUpdate}
                openProperty={issue.id === selectedId ? openProperty : null}
                selected={issue.id === selectedId}
                states={states}
                teamId={teamId}
                users={users}
              />
            );
          }}
        />
      ))}

      {ctxMenu &&
        (() => {
          const ctxIssue = issues.find(i => i.id === ctxMenu.issueId);
          return (
            <IssueContextMenu
              currentAssigneeId={ctxIssue?.assigneeId}
              currentLabelIds={ctxIssue?.labels.map(l => l.id)}
              currentPriority={ctxIssue?.priority}
              currentStateId={ctxIssue?.stateId}
              identifier={ctxMenu.identifier}
              issueId={ctxMenu.issueId}
              labels={labels}
              onArchive={onArchive ? () => onArchive(ctxMenu.issueId) : undefined}
              onClose={() => setCtxMenu(null)}
              onDelete={onDelete ? () => onDelete(ctxMenu.issueId) : undefined}
              onOpen={() => onOpen(ctxMenu.issueId)}
              onUpdate={patch => onUpdate(ctxMenu.issueId, patch)}
              states={states}
              title={ctxMenu.title}
              users={users}
              x={ctxMenu.x}
              y={ctxMenu.y}
            />
          );
        })()}

      {onBulkUpdate && checkedIds.size > 0 && (
        <BulkActionBar
          appliedLabelIds={checkedLabelIds}
          count={checkedIds.size}
          estimationType={estimationType}
          labels={labels}
          mixedTeams={mixedTeams}
          onArchive={
            onArchiveMany || onArchive
              ? () => {
                  const ids = [...checkedIds];
                  if (onArchiveMany) {
                    onArchiveMany(ids);
                  } else {
                    for (const id of ids) {
                      onArchive?.(id);
                    }
                  }
                  setCheckedIds(new Set());
                }
              : undefined
          }
          onClear={() => setCheckedIds(new Set())}
          onDelete={
            onDeleteMany
              ? () => {
                  onDeleteMany([...checkedIds]);
                  setCheckedIds(new Set());
                }
              : undefined
          }
          onSelectAll={selectAll}
          onUpdate={patch => {
            onBulkUpdate([...checkedIds], patch);
            setCheckedIds(new Set());
          }}
          states={states}
          teamId={sharedTeamId}
          totalCount={drawnIds.length}
          users={users}
        />
      )}
    </div>
  );
}

/**
 * Partition the (already ordered) issues into the sections the list renders.
 * Order within a section is the caller's order; only the sections are ordered
 * here (workflow position, assignee name, priority urgency).
 */
function buildGroups(
  issues: IssueRowData[],
  groupBy: ListGroupBy,
  ctx: {
    cycles?: { id: string; label: string }[];
    projects?: { id: string; name: string }[];
    states: WorkflowState[];
    t: (key: string) => string;
    users: IssueUser[];
  },
): Group[] {
  const { cycles, projects, states, t, users } = ctx;
  const mutedColor = 'var(--muted-foreground)';

  if (groupBy === 'none') {
    return [{ color: mutedColor, issues, key: '__all__', name: t('issues.issuesGroupName') }];
  }

  if (groupBy === 'assignee') {
    const named = [...users]
      .sort((a, b) => a.displayName.localeCompare(b.displayName))
      .map<Group>(u => ({
        color: mutedColor,
        issues: issues.filter(i => i.assigneeId === u.id),
        key: u.id,
        leading: <UserAvatar user={u} />,
        name: u.displayName,
      }));
    const known = new Set(users.map(u => u.id));
    const unassigned: Group = {
      color: mutedColor,
      issues: issues.filter(i => !i.assigneeId || !known.has(i.assigneeId)),
      key: '__unassigned__',
      name: t('issues.unassigned'),
    };
    return [...named, unassigned].filter(g => g.issues.length > 0);
  }

  if (groupBy === 'project' || groupBy === 'cycle') {
    const field = groupBy === 'project' ? 'projectId' : 'cycleId';
    const named = (
      groupBy === 'project'
        ? (projects ?? []).map(p => ({ id: p.id, name: p.name }))
        : (cycles ?? []).map(c => ({ id: c.id, name: c.label }))
    ).map<Group>(entity => ({
      color: mutedColor,
      issues: issues.filter(i => i[field] === entity.id),
      key: `${groupBy}-${entity.id}`,
      name: entity.name,
    }));
    const known = new Set(named.map(g => g.key));
    const none: Group = {
      color: mutedColor,
      // Also catches an id whose entity is archived or not loaded, so no row vanishes.
      issues: issues.filter(i => !i[field] || !known.has(`${groupBy}-${i[field]}`)),
      key: `__no-${groupBy}__`,
      name: t(groupBy === 'project' ? 'issues.noProject' : 'issues.noCycle'),
    };
    return [...named, none].filter(g => g.issues.length > 0);
  }

  if (groupBy === 'label') {
    // An issue sits under its FIRST label only. Repeating a multi-label issue
    // under every label would draw the same id several times, which breaks the
    // shift-range selection order and double-counts the header totals.
    const byLabel = new Map<string, Group>();
    const unlabelled: IssueRowData[] = [];
    for (const issue of issues) {
      const first = issue.labels[0];
      if (!first) {
        unlabelled.push(issue);
        continue;
      }
      const group = byLabel.get(first.id) ?? {
        color: first.color,
        issues: [],
        key: `label-${first.id}`,
        name: first.name,
      };
      group.issues.push(issue);
      byLabel.set(first.id, group);
    }
    const named = [...byLabel.values()].sort((a, b) => a.name.localeCompare(b.name));
    return [
      ...named,
      ...(unlabelled.length > 0
        ? [
            {
              color: mutedColor,
              issues: unlabelled,
              key: '__no-label__',
              name: t('issues.noLabel'),
            },
          ]
        : []),
    ];
  }

  if (groupBy === 'priority') {
    // Urgent first, "No priority" last — numeric order would put 0 on top.
    return [1, 2, 3, 4, 0]
      .map<Group>(p => ({
        color: mutedColor,
        issues: issues.filter(i => i.priority === p),
        key: `priority-${p}`,
        leading: <PriorityIcon className="h-3.5 w-3.5" priority={p} />,
        name: t(priorityLabelKey(p)),
      }))
      .filter(g => g.issues.length > 0);
  }

  const stateIds = new Set(states.map(s => s.id));
  const groups = states
    .map<Group>(state => ({
      color: state.color,
      issues: issues.filter(i => i.stateId === state.id),
      key: state.id,
      name: state.name,
    }))
    .filter(g => g.issues.length > 0);

  // Issues whose stateId doesn't match any loaded state (e.g. a stale cache) get
  // their own section, so no row vanishes.
  const orphaned = issues.filter(i => !stateIds.has(i.stateId));
  if (orphaned.length > 0) {
    groups.push({
      color: mutedColor,
      issues: orphaned,
      key: '__ungrouped__',
      name: t('issues.issuesGroupName'),
    });
  }
  return groups;
}
