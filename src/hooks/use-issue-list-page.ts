'use client';

import { runInAction } from 'mobx';
import { useCallback, useMemo, useState } from 'react';
import type { BoardGroupBy, BoardSwimlaneBy } from '@/components/issues/board-view';
import type { OpenProperty } from '@/components/issues/issue-row';
import type { ViewMode } from '@/components/issues/view-toggle';
import { stepVisualOrder } from '@/components/issues/visual-order';
import { useHotkeys } from '@/hooks/use-hotkeys';
import { ISSUE_DELETE_MUTATION, useIssueRemoval } from '@/hooks/use-issue-removal';
import { useTranslations } from '@/hooks/use-translations';
import { ISSUE_ARCHIVE_MUTATION } from '@/lib/graphql-queries';
import { toIssueDetail } from '@/lib/issue-mappers';
import { toast } from '@/lib/toast';
import { TransactionQueue } from '@/lib/transaction-queue';
import { getErrorMessage } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';
import type { IssueDetail } from '@/types/issues';

interface UseIssueListPageOptions {
  /** Route to replace on Escape / detail-panel close (no query params). */
  basePath: string;
  /** Build the href to push when opening an issue's detail panel. */
  buildHref: (id: string) => string;
  /** Board grouping to start with (a saved view's stored `groupBy`). */
  initialBoardGroupBy?: BoardGroupBy;
  /** Swimlane grouping to start with (a persisted display preference). */
  initialSwimlaneBy?: BoardSwimlaneBy;
  /** View mode to start with (a saved view's stored `layout`). */
  initialViewMode?: ViewMode;
  /**
   * Currently visible/filtered issues, used for j/k navigation bounds. A
   * function receives the live view mode, for pages whose visible set depends on
   * the layout (the list-only "Completed issues" option); the resolved array is
   * returned as `issues`.
   */
  issues: IssueDetail[] | ((viewMode: ViewMode) => IssueDetail[]);
  /** Extra side effect to run when an issue is opened (e.g. recent-items tracking). */
  onOpen?: (id: string) => void;
}

/** Row cells that `IssueRow` hides below the `lg` breakpoint. */
const ROW_HIDDEN_BELOW_LG: ReadonlySet<string> = new Set([
  'assignee',
  'cycle',
  'dueDate',
  'estimate',
  'label',
]);

/** Whether the row for `issueId` has a visible cell to anchor `property`'s picker to. */
function rowCanShow(issueId: string, property: NonNullable<OpenProperty>): boolean {
  if (property === 'project') {
    return false;
  }
  if (!ROW_HIDDEN_BELOW_LG.has(property)) {
    return true;
  }
  if (!isLargeViewport()) {
    return false;
  }
  const row = document.querySelector(
    `[data-testid="issue-row"][data-issue-id="${CSS.escape(issueId)}"]`,
  );
  return row === null || row.querySelector(`[data-property-cell="${property}"]`) !== null;
}

function isLargeViewport(): boolean {
  return (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function' ||
    window.matchMedia('(min-width: 1024px)').matches
  );
}

/**
 * Point the address bar at the open issue without leaving the list.
 *
 * `router.replace` was used here, which is a real navigation: now that
 * `/issue/[id]` renders a full page rather than the same overlay panel the list
 * shows, replacing the URL unmounted the list and every list interaction ended
 * up on the standalone page. That was invisible before only because the route
 * and the overlay rendered identical markup.
 *
 * The URL still has to change — the whole point is that an open issue is
 * copyable, and reloading it lands on the full page. `history.replaceState` is
 * what does that without asking the router to render anything; Next integrates
 * with the native History API, so back/forward keep working.
 */
function syncUrl(href: string): void {
  if (typeof window !== 'undefined') {
    window.history.replaceState(null, '', href);
  }
}

/**
 * Shared selection/detail-panel/view-mode state, keyboard shortcuts and the
 * archive / delete actions for an issue list page (team issues, backlog, my
 * issues, saved views). Archive is optimistic with an Undo toast; delete is
 * irreversible, so `requestDelete` stages a confirmation and the page renders
 * `<ConfirmDialog {...deleteDialogProps} />` to complete it.
 */
export function useIssueListPage({
  issues: issuesOrFor,
  basePath,
  buildHref,
  initialBoardGroupBy,
  initialSwimlaneBy,
  initialViewMode,
  onOpen,
}: UseIssueListPageOptions) {
  const t = useTranslations();

  const { issueStore, labelStore, teamStore } = useStore();
  const txQueue = useMemo(() => new TransactionQueue(), []);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailIssueId, setDetailIssueId] = useState<string | null>(null);
  const [openProperty, setOpenProperty] = useState<OpenProperty>(null);
  const [viewMode, setViewMode] = useState<ViewMode>(initialViewMode ?? 'list');
  const [boardGroupBy, setBoardGroupBy] = useState<BoardGroupBy>(initialBoardGroupBy ?? 'status');
  const [swimlaneBy, setSwimlaneBy] = useState<BoardSwimlaneBy>(initialSwimlaneBy ?? 'none');
  const issues = typeof issuesOrFor === 'function' ? issuesOrFor(viewMode) : issuesOrFor;

  const hasSelection = selectedId !== null;

  const detailIssue: IssueDetail | null = (() => {
    if (!detailIssueId) {
      return null;
    }
    const raw = issueStore.findById(detailIssueId);
    if (!raw) {
      return null;
    }
    return toIssueDetail(raw, labelStore);
  })();

  // The panel covers the list, so row shortcuts (cursor, archive) stop while it is
  // up: they would act on a row that can be another issue entirely. The property
  // keys keep working and target the issue in the panel.
  const listActive = detailIssue === null;
  const [detailOpenProperty, setDetailOpenProperty] = useState<OpenProperty>(null);

  const closeDetail = useCallback(() => {
    setDetailIssueId(null);
    setDetailOpenProperty(null);
    syncUrl(basePath);
  }, [basePath]);

  const handleOpen = useCallback(
    (id: string, property: OpenProperty = null) => {
      setDetailIssueId(id);
      setDetailOpenProperty(property);
      syncUrl(buildHref(id));
      onOpen?.(id);
    },
    [buildHref, onOpen],
  );

  // ── Archive / delete ───────────────────────────────────────────────────────

  const handleRemoved = useCallback((id: string) => {
    setSelectedId(prev => (prev === id ? null : prev));
  }, []);
  const handleDeleted = useCallback((id: string) => {
    setSelectedId(prev => (prev === id ? null : prev));
    setDetailIssueId(prev => (prev === id ? null : prev));
  }, []);
  const {
    archive: handleArchive,
    deleteDialogProps,
    requestDelete,
    unarchive: handleUnarchive,
  } = useIssueRemoval({ onDeleted: handleDeleted, onRemoved: handleRemoved });

  /** Archive several issues with ONE undo toast instead of one per row. */
  const handleArchiveMany = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) {
        return;
      }
      const archivedAt = new Date().toISOString();
      for (const id of ids) {
        issueStore.optimisticUpdate(id, { archivedAt });
      }
      const undoToastId = toast.undo(
        t('issues.archivedManyToast', { count: ids.length }),
        t('common.undo'),
        () => {
          for (const id of ids) {
            handleUnarchive(id);
          }
        },
      );
      for (const id of ids) {
        txQueue.enqueue(
          ISSUE_ARCHIVE_MUTATION,
          { id },
          {
            onError: err => {
              toast.dismiss(undoToastId);
              toast.error(getErrorMessage(err, t('issues.archiveFailed')));
              issueStore.optimisticUpdate(id, { archivedAt: null });
            },
          },
        );
      }
      setSelectedId(prev => (prev && ids.includes(prev) ? null : prev));
    },
    [issueStore, txQueue, t, handleUnarchive],
  );

  /**
   * Delete several issues after the bulk bar's own confirmation. Optimistic:
   * rows leave the pool at once and come back (with one error toast) if the
   * server refuses that issue. One summary toast, not one per row.
   */
  const handleDeleteMany = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) {
        return;
      }
      for (const id of ids) {
        const snapshot = issueStore.findById(id);
        runInAction(() => {
          issueStore.pool.delete(id);
        });
        txQueue.enqueue(
          ISSUE_DELETE_MUTATION,
          { id },
          {
            onError: err => {
              toast.error(getErrorMessage(err, t('issues.deleteFailed')));
              if (snapshot) {
                issueStore.applySyncAction('I', id, snapshot);
              }
            },
          },
        );
        handleDeleted(id);
      }
      toast.success(t('issues.deletedManyToast', { count: ids.length }));
    },
    [issueStore, txQueue, t, handleDeleted],
  );

  // ── Keyboard shortcuts ─────────────────────────────────────────────────────

  // J / K — navigate list
  useHotkeys(
    'j',
    () =>
      setSelectedId(
        stepVisualOrder(
          selectedId,
          1,
          issues.map(i => i.id),
        ),
      ),
    { enabled: listActive },
    [selectedId, issues],
  );
  useHotkeys(
    'k',
    () =>
      setSelectedId(
        stepVisualOrder(
          selectedId,
          -1,
          issues.map(i => i.id),
        ),
      ),
    { enabled: listActive },
    [selectedId, issues],
  );

  // Enter — open detail
  useHotkeys(
    'enter',
    () => {
      if (selectedId) {
        handleOpen(selectedId);
      }
    },
    { enabled: listActive },
    [selectedId, handleOpen],
  );

  // Escape — clear selection / close detail
  useHotkeys('escape', () => (detailIssueId ? closeDetail() : setSelectedId(null)), {}, [
    detailIssueId,
    closeDetail,
  ]);

  // Issue context shortcuts — only active when an issue is selected or open.
  //
  // The picker opens on the row when the row draws that cell. Otherwise (no
  // project cell exists, the column is hidden, the board has no cells, or the
  // viewport is below `lg`, where the cell is `display:none`) a forced popover
  // would show nothing, so the detail panel opens with that picker instead.
  const openPropertyOrDetail = (property: NonNullable<OpenProperty>) => {
    if (property === 'estimate') {
      const target = issueStore.findById(detailIssue?.id ?? selectedId ?? '');
      const scale = target && teamStore.findById(target.teamId)?.issueEstimationType;
      if (!scale || scale === 'notUsed') {
        return;
      }
    }
    if (detailIssue) {
      setDetailOpenProperty(property);
    } else if (selectedId && (viewMode !== 'list' || !rowCanShow(selectedId, property))) {
      handleOpen(selectedId, property);
    } else {
      setOpenProperty(property);
    }
  };
  const propertyKeys = { enabled: hasSelection || !listActive };
  useHotkeys('s', () => openPropertyOrDetail('status'), propertyKeys);
  useHotkeys('a', () => openPropertyOrDetail('assignee'), propertyKeys);
  useHotkeys('p', () => openPropertyOrDetail('priority'), propertyKeys);
  useHotkeys('l', () => openPropertyOrDetail('label'), propertyKeys);
  useHotkeys('d', () => openPropertyOrDetail('dueDate'), propertyKeys);
  useHotkeys('shift+e', () => openPropertyOrDetail('estimate'), propertyKeys);
  // Shift+P / Q — project and cycle pickers.
  useHotkeys('shift+p', () => openPropertyOrDetail('project'), propertyKeys);
  useHotkeys('q', () => openPropertyOrDetail('cycle'), propertyKeys);

  // Backspace / Delete — archive the selected issue (undoable via toast)
  useHotkeys(
    ['backspace', 'delete'],
    () => {
      if (selectedId) {
        handleArchive(selectedId);
      }
    },
    { enabled: hasSelection && listActive },
    [selectedId, handleArchive, hasSelection],
  );

  // Alt+1 — list view, Alt+2 — board view, Alt+3 — timeline view
  useHotkeys('alt+1', () => setViewMode('list'), {}, []);
  useHotkeys('alt+2', () => setViewMode('board'), {}, []);
  useHotkeys('alt+3', () => setViewMode('timeline'), {}, []);

  return {
    boardGroupBy,
    closeDetail,
    deleteDialogProps,
    detailIssue,
    detailIssueId,
    detailOpenProperty,
    handleArchive,
    handleArchiveMany,
    handleDeleteMany,
    handleOpen,
    hasSelection,
    issues,
    openProperty,
    requestDelete,
    selectedId,
    setBoardGroupBy,
    setDetailIssueId,
    setDetailOpenProperty,
    setOpenProperty,
    setSelectedId,
    setSwimlaneBy,
    setViewMode,
    swimlaneBy,
    viewMode,
  };
}
