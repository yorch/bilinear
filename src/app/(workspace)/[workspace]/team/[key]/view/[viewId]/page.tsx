'use client';

import { Eye, MoreHorizontal, Plus } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { BoardControls } from '@/components/issues/board-controls';
import { BoardView } from '@/components/issues/board-view';
import { FilterBuilder } from '@/components/issues/filter-builder';
import { IssueListView, type ListGroupBy } from '@/components/issues/issue-list-view';
import { LazyIssueDetailPanel } from '@/components/issues/lazy-issue-detail-panel';
import { ALL_GROUP_OPTIONS, ListDisplayControls } from '@/components/issues/list-display-controls';
import { ViewToggle } from '@/components/issues/view-toggle';
import { FavoriteToggle } from '@/components/layouts/favorite-toggle';
import { type GanttItem, GanttView } from '@/components/roadmap/gantt-view';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { SyncErrorState } from '@/components/shared/sync-error-state';
import { Button } from '@/components/ui/button';
import { PageHeader, Toolbar } from '@/components/ui/page-header';
import { POPOVER_ITEM_CLASS, SelectPopover } from '@/components/ui/select-popover';
import { IssueListSkeleton } from '@/components/ui/skeleton';
import { createCustomView } from '@/components/views/create-custom-view';
import { SaveViewModal } from '@/components/views/save-view-modal';
import {
  coerceBoardGroupBy,
  coerceListGroupBy,
  coerceViewMode,
  type ListOrderBy,
  orderByToSort,
  sortToOrderBy,
} from '@/components/views/view-layout';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { buildFilterContext, useFilterLookups } from '@/hooks/use-filter-lookups';
import { useIssueListPage } from '@/hooks/use-issue-list-page';
import { useIssueUpdate } from '@/hooks/use-issue-update';
import { useIssuesBulkUpdate } from '@/hooks/use-issues-bulk-update';
import { useTranslations } from '@/hooks/use-translations';
import type { DBCustomView, DBIssue } from '@/lib/db';
import {
  applyFilters,
  applySorting,
  coerceFilterSet,
  coerceSortFields,
  createEmptyFilterSet,
  type FilterCondition,
  type FilterSet,
} from '@/lib/filter-engine';
import { gqlMutate } from '@/lib/graphql';
import { excludeTriageIssues, stateIdsOfType } from '@/lib/issue-list-visibility';
import { toIssueDetail, toIssueLabels, toIssueUsers } from '@/lib/issue-mappers';
import { buildIssueHref } from '@/lib/issue-nav';
import { compareManualOrder } from '@/lib/issue-order';
import { toast } from '@/lib/toast';
import { cn, getErrorMessage, TOUCH_TARGET_SQUARE } from '@/lib/utils';
import { canWriteToTeam } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';
import type { IssueDetail, IssueLabel, IssueUser } from '@/types/issues';

// ---------------------------------------------------------------------------
// GraphQL mutations
// ---------------------------------------------------------------------------

const CUSTOM_VIEW_UPDATE_MUTATION = `
  mutation CustomViewUpdate($id: ID!, $input: CustomViewUpdateInput!) {
    customViewUpdate(id: $id, input: $input) {
      success
      lastSyncId
      customView {
        id organizationId teamId creatorId name description icon color
        filters sort groupBy layout shared sortOrder createdAt updatedAt archivedAt
      }
    }
  }
`;

const CUSTOM_VIEW_DELETE_MUTATION = `
  mutation CustomViewDelete($id: ID!) {
    customViewDelete(id: $id) {
      success
      lastSyncId
    }
  }
`;

/** Whether a filter asks for one of `stateIds` by name ("Status is Triage"). */
function includesStatus(conditions: FilterCondition[], stateIds: ReadonlySet<string>): boolean {
  return conditions.some(
    c =>
      c.field === 'status' &&
      (c.operator === 'eq' || c.operator === 'in') &&
      [c.value].flat().some(id => typeof id === 'string' && stateIds.has(id)),
  );
}

type ViewMenuAction = 'edit' | 'updateFilters' | 'delete';

/**
 * Saved custom view: the issue list filtered by the view's stored FilterSet.
 * This is the target of the sidebar's per-team view links and view favorites.
 */
const CustomViewPage = observer(function CustomViewPage() {
  const {
    workspace,
    key: teamKey,
    viewId,
  } = useParams<{
    workspace: string;
    key: string;
    viewId: string;
  }>();
  const router = useRouter();
  const t = useTranslations();
  const {
    customFieldStore,
    customViewStore,
    issueStore,
    labelStore,
    syncStore,
    teamStore,
    uiStore,
    userStore,
    workflowStateStore,
  } = useStore();

  const team = teamStore.findByKey(teamKey);
  const teamId = team?.id ?? null;
  const view = customViewStore.findById(viewId);
  const teamPath = `/${workspace}/team/${teamKey}`;
  const viewPath = `${teamPath}/view/${viewId}`;

  useDocumentTitle(view?.name);

  const teamIssues = teamId ? issueStore.findByTeamId(teamId) : [];
  const states = teamId ? workflowStateStore.forIssues(teamId, teamIssues) : [];
  const lookups = useFilterLookups(teamId);
  const customFieldDefs = teamId ? customFieldStore.findDefinitionsByTeamId(teamId) : [];

  // The stored filters seed an editable filter bar; "Update filters" writes
  // the bar's current state back to the view.
  const [filterSet, setFilterSet] = useState<FilterSet>(() => coerceFilterSet(view?.filters));
  const [filterSeedId, setFilterSeedId] = useState<string | null>(view?.id ?? null);
  if (view && view.id !== filterSeedId) {
    setFilterSeedId(view.id);
    setFilterSet(coerceFilterSet(view.filters));
  }

  // List grouping / ordering. Seeded from the stored view; `orderOverride` is
  // null until the user picks an order, so a stored multi-field sort is
  // honoured untouched rather than being flattened through the picker.
  const [listGroupBy, setListGroupBy] = useState<ListGroupBy>(() =>
    coerceListGroupBy(view?.groupBy),
  );
  const [orderOverride, setOrderOverride] = useState<ListOrderBy | null>(null);
  const storedSort = coerceSortFields(view?.sort);
  const orderBy = orderOverride ?? sortToOrderBy(storedSort);
  const storedFilters = coerceFilterSet(view?.filters);

  const triageStateIds = stateIdsOfType(states, ['triage']);
  const hidesTriage =
    Boolean(team?.triageEnabled) && !includesStatus(filterSet.conditions, triageStateIds);
  const visibleStates = hidesTriage ? states.filter(s => s.type !== 'triage') : states;

  const allIssues: IssueDetail[] = (() => {
    if (!teamId) {
      return [];
    }
    // As the team list does: what is still in triage waits in the triage queue,
    // unless this view asks for a triage status by name. The base order is the
    // team's manual one, which a view with no stored sort is shown in.
    const positions = new Map(states.map(s => [s.id, s.position]));
    const position = (i: DBIssue) => positions.get(i.stateId) ?? 0;
    return excludeTriageIssues(teamIssues, hidesTriage, triageStateIds)
      .sort((a, b) => position(a) - position(b) || compareManualOrder(a, b))
      .map(i => toIssueDetail(i, labelStore));
  })();

  // Filter, then sort as the view stored it — `sort` used to be persisted and
  // never read, so every saved view came back in pool order.
  const issues = view
    ? applySorting(
        applyFilters(
          allIssues,
          filterSet,
          (issueId, definitionId) =>
            customFieldStore.findValue(issueId, definitionId)?.value ?? null,
          buildFilterContext(states),
        ),
        orderOverride === null ? storedSort : orderByToSort(orderOverride),
        new Map(states.map(s => [s.id, s.position])),
      )
    : [];

  const users: IssueUser[] = toIssueUsers(userStore.all);
  const labels: IssueLabel[] = toIssueLabels(labelStore.all);

  const handleUpdate = useIssueUpdate();
  const handleBulkUpdate = useIssuesBulkUpdate();

  const {
    boardGroupBy,
    closeDetail,
    deleteDialogProps,
    detailIssue,
    detailOpenProperty,
    handleArchive,
    handleArchiveMany,
    handleDeleteMany,
    handleOpen,
    openProperty,
    requestDelete,
    selectedId,
    setBoardGroupBy,
    setDetailOpenProperty,
    setOpenProperty,
    setSelectedId,
    setSwimlaneBy,
    setViewMode,
    swimlaneBy,
    viewMode,
  } = useIssueListPage({
    basePath: viewPath,
    buildHref: id =>
      buildIssueHref(workspace, id, { label: view?.name ?? team?.name ?? teamKey, path: viewPath }),
    initialBoardGroupBy: coerceBoardGroupBy(view?.groupBy),
    initialViewMode: coerceViewMode(view?.layout),
    issues,
  });

  // Honour the stored layout once the view row arrives (it may land after the
  // first render, when the hook's initial values were already taken). Keyed on
  // the view's stored layout/grouping (a different view remounts this page,
  // since App Router keys a dynamic segment by its param) — NOT the object, whose
  // identity changes on any remote update (a teammate's rename) and would wipe
  // the user's unsaved local grouping.
  const storedLayout = view?.layout ?? null;
  const storedGroupBy = view?.groupBy ?? null;
  const hasView = view !== undefined && view !== null;
  useEffect(() => {
    if (hasView) {
      setViewMode(coerceViewMode(storedLayout));
      setBoardGroupBy(coerceBoardGroupBy(storedGroupBy));
      setListGroupBy(coerceListGroupBy(storedGroupBy));
    }
  }, [hasView, storedLayout, storedGroupBy, setViewMode, setBoardGroupBy]);

  // Grouping and layout count as unsaved changes too: they are written back by
  // the same "Update view" action as the filters.
  const groupingModified =
    viewMode !== coerceViewMode(storedLayout) ||
    (viewMode === 'list' && listGroupBy !== coerceListGroupBy(storedGroupBy)) ||
    (viewMode === 'board' && boardGroupBy !== coerceBoardGroupBy(storedGroupBy));
  const isModified =
    JSON.stringify(filterSet) !== JSON.stringify(storedFilters) ||
    orderOverride !== null ||
    groupingModified;

  // The server lets only its creator change or delete a view. Everyone else can
  // still adjust it locally and keep the result as a view of their own.
  const isCreator = Boolean(view) && view?.creatorId === userStore.currentUser?.id;

  // ── View actions ────────────────────────────────────────────────────────────

  const [editing, setEditing] = useState(false);
  const [savingAsNew, setSavingAsNew] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const updateView = useCallback(
    async (input: Record<string, unknown>) => {
      const data = await gqlMutate(CUSTOM_VIEW_UPDATE_MUTATION, { id: viewId, input });
      const updated = (data as { customViewUpdate?: { customView?: DBCustomView | null } })
        .customViewUpdate?.customView;
      if (updated) {
        customViewStore.applySyncAction('U', updated.id, updated);
      }
    },
    [customViewStore, viewId],
  );

  const handleUpdateFilters = async () => {
    try {
      await updateView({
        filters: filterSet,
        groupBy:
          viewMode === 'board' ? boardGroupBy : viewMode === 'list' ? listGroupBy : undefined,
        layout: viewMode,
        ...(orderOverride === null ? {} : { sort: orderByToSort(orderOverride) }),
      });
      setOrderOverride(null);
      toast.success(t('customViews.filtersUpdated'));
    } catch (err) {
      toast.error(getErrorMessage(err, t('customViews.updateFailed')));
    }
  };

  const handleResetChanges = () => {
    setFilterSet(coerceFilterSet(view?.filters));
    setOrderOverride(null);
    setViewMode(coerceViewMode(view?.layout));
    setBoardGroupBy(coerceBoardGroupBy(view?.groupBy));
    setListGroupBy(coerceListGroupBy(view?.groupBy));
  };

  const handleDeleteView = async () => {
    setConfirmingDelete(false);
    try {
      await gqlMutate(CUSTOM_VIEW_DELETE_MUTATION, { id: viewId });
      customViewStore.applySyncAction('D', viewId, null);
      toast.success(t('customViews.deleted'));
      router.push(teamPath);
    } catch (err) {
      toast.error(getErrorMessage(err, t('customViews.deleteFailed')));
    }
  };

  const menuActions: Array<{ danger?: boolean; key: ViewMenuAction; label: string }> = [
    { key: 'edit', label: t('customViews.edit') },
    { key: 'updateFilters', label: t('customViews.updateFilters') },
    { danger: true, key: 'delete', label: t('customViews.delete') },
  ];

  const runMenuAction = (action: ViewMenuAction) => {
    if (action === 'edit') {
      setEditing(true);
    } else if (action === 'updateFilters') {
      void handleUpdateFilters();
    } else {
      setConfirmingDelete(true);
    }
  };

  const isLoading = syncStore.status === 'bootstrapping' || syncStore.status === 'idle';

  if (isLoading) {
    // A shaped skeleton rather than a centred "Loading…" string: it tells you
    // what is arriving and keeps the page from jumping when it does.
    return <IssueListSkeleton />;
  }

  if (syncStore.status === 'error' && (!view || !team)) {
    return <SyncErrorState message={t('issues.failedToLoad')} />;
  }

  if (!view || !team) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        {t('customViews.notFound')}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <PageHeader
        actions={
          <>
            {viewMode === 'list' && (
              <ListDisplayControls
                groupBy={listGroupBy}
                groupOptions={ALL_GROUP_OPTIONS}
                onGroupBy={setListGroupBy}
                onOrderBy={setOrderOverride}
                orderBy={orderBy}
              />
            )}
            {viewMode === 'board' && (
              <BoardControls
                groupBy={boardGroupBy}
                onGroupBy={setBoardGroupBy}
                onSwimlaneBy={setSwimlaneBy}
                swimlaneBy={swimlaneBy}
              />
            )}
            <ViewToggle mode={viewMode} onChange={setViewMode} />
            <FavoriteToggle entityId={view.id} entityType="CustomView" />
            {isCreator && (
              <SelectPopover
                align="right"
                panelClassName="w-48 py-1"
                panelDataTestId="view-menu"
                triggerChildren={<MoreHorizontal className="h-4 w-4" />}
                triggerClassName={cn(
                  'rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground',
                  TOUCH_TARGET_SQUARE,
                )}
                triggerTitle={t('customViews.viewMenu')}
              >
                {close => (
                  <>
                    {menuActions.map(action => (
                      <button
                        className={cn(
                          POPOVER_ITEM_CLASS,
                          action.danger && 'text-danger-subtle-foreground',
                        )}
                        key={action.key}
                        onClick={() => {
                          close();
                          runMenuAction(action.key);
                        }}
                        type="button"
                      >
                        {action.label}
                      </button>
                    ))}
                  </>
                )}
              </SelectPopover>
            )}
            {canWriteToTeam(team.id) && (
              <Button onClick={() => uiStore.openCreateIssueModal()} size="sm" type="button">
                <Plus className="h-3.5 w-3.5" />
                {t('issues.newIssue')}
              </Button>
            )}
          </>
        }
        count={issues.length}
        description={view.description ?? undefined}
        leading={<Eye className="h-4 w-4 shrink-0 text-muted-foreground" />}
        title={view.name}
      />

      {/* Filter bar — seeded from the view, saved back via "Update filters" */}
      <Toolbar className="justify-between">
        <FilterBuilder
          customFields={customFieldDefs}
          cycles={lookups.cycles}
          estimationType={team.issueEstimationType}
          filterSet={filterSet}
          labels={labels}
          onChange={setFilterSet}
          projects={lookups.projects}
          states={states}
          users={users}
        />
        {isModified && (
          <div className="flex items-center gap-2" data-testid="view-modified">
            <span className="text-xs text-muted-foreground">{t('customViews.unsavedChanges')}</span>
            <Button onClick={handleResetChanges} size="sm" type="button" variant="ghost">
              {t('customViews.resetChanges')}
            </Button>
            {isCreator ? (
              <Button onClick={() => void handleUpdateFilters()} size="sm" type="button">
                {t('common.save')}
              </Button>
            ) : (
              <Button onClick={() => setSavingAsNew(true)} size="sm" type="button">
                {t('customViews.saveAsNew')}
              </Button>
            )}
          </div>
        )}
      </Toolbar>

      {/* Filtered list / board / timeline */}
      <div className="flex-1 overflow-y-auto">
        {viewMode === 'list' ? (
          <IssueListView
            customFields={customFieldDefs}
            cycles={lookups.cycles}
            estimationType={team.issueEstimationType}
            getCustomFieldValue={(issueId, definitionId) =>
              customFieldStore.findValue(issueId, definitionId)?.value ?? null
            }
            groupBy={listGroupBy}
            hasActiveFilters={filterSet.conditions.length > 0}
            issues={issues}
            labels={labels}
            onArchive={handleArchive}
            onArchiveMany={handleArchiveMany}
            onBulkUpdate={handleBulkUpdate}
            onClearFilters={() => setFilterSet(createEmptyFilterSet())}
            onDelete={requestDelete}
            onDeleteMany={handleDeleteMany}
            onOpen={handleOpen}
            onPropertyClosed={() => setOpenProperty(null)}
            onSelect={setSelectedId}
            onUpdate={handleUpdate}
            openProperty={openProperty}
            projects={lookups.projects}
            selectedId={selectedId}
            states={visibleStates}
            teamId={teamId ?? undefined}
            users={users}
          />
        ) : viewMode === 'timeline' ? (
          <GanttView
            emptyMessage={t('issues.ganttEmptyMessage')}
            items={issues
              .filter(i => i.startDate ?? i.dueDate)
              .map<GanttItem>(i => ({
                endDate: i.dueDate ?? null,
                id: i.id,
                name: `${i.identifier} ${i.title}`,
                startDate: i.startDate ?? null,
                subtitle: states.find(s => s.id === i.stateId)?.name ?? undefined,
              }))}
            onChange={(id, startDate, endDate) => {
              handleUpdate(id, { dueDate: endDate, startDate });
            }}
          />
        ) : (
          <BoardView
            groupBy={boardGroupBy}
            hasActiveFilters={filterSet.conditions.length > 0}
            issues={issues}
            labels={labels}
            onBulkUpdate={handleBulkUpdate}
            onClearFilters={() => setFilterSet(createEmptyFilterSet())}
            onOpen={handleOpen}
            onSelect={setSelectedId}
            onUpdate={handleUpdate}
            selectedId={selectedId}
            states={visibleStates}
            swimlaneBy={swimlaneBy}
            users={users}
          />
        )}
      </div>

      {/* Detail panel (lazy-loaded) */}
      <LazyIssueDetailPanel
        issue={detailIssue}
        labels={labels}
        onClose={closeDetail}
        onPropertyClose={() => setDetailOpenProperty(null)}
        onUpdate={handleUpdate}
        openProperty={detailOpenProperty}
        states={states}
        users={users}
      />

      {/* Issue delete confirmation (context menu) */}
      <ConfirmDialog {...deleteDialogProps} />

      {/* Name, description and sharing. Filters and layout are saved from the
          filter bar, so unsaved changes there are left alone. */}
      <SaveViewModal
        editing={view}
        onClose={() => setEditing(false)}
        onSubmit={async ({ description, name, shared }) => {
          await updateView({ description: description ?? '', name, shared });
          toast.success(t('customViews.updated'));
        }}
        open={editing}
      />

      <SaveViewModal
        initialFilters={filterSet}
        initialGroupBy={
          viewMode === 'board' ? boardGroupBy : viewMode === 'list' ? listGroupBy : undefined
        }
        initialLayout={viewMode}
        initialSort={orderOverride === null ? storedSort : orderByToSort(orderOverride)}
        onClose={() => setSavingAsNew(false)}
        onSubmit={async input => {
          const createdId = await createCustomView(input, teamId);
          toast.success(t('issues.viewSaved'));
          if (createdId) {
            router.push(`${teamPath}/view/${createdId}`);
          }
        }}
        open={savingAsNew}
        teamId={teamId ?? undefined}
      />

      {/* Delete view confirmation */}
      <ConfirmDialog
        message={t('customViews.deleteConfirmBody', { name: view.name })}
        onCancel={() => setConfirmingDelete(false)}
        onConfirm={() => void handleDeleteView()}
        open={confirmingDelete}
        title={t('customViews.deleteConfirmTitle')}
      />
    </div>
  );
});

export default CustomViewPage;
