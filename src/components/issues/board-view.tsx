'use client';

import {
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ChevronDown, ChevronRight, Columns3, GripVertical } from 'lucide-react';
import { useEffect, useState } from 'react';
import { LabelDot } from '@/components/properties/label-select';
import { PriorityIcon, priorityLabelKey } from '@/components/properties/priority-icon';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ColorDot } from '@/components/ui/color-dot';
import { EmptyState } from '@/components/ui/empty-state';
import { UserAvatar } from '@/components/ui/user-avatar';
import { useClearOnEscape } from '@/hooks/use-clear-on-escape';
import { useFormatters } from '@/hooks/use-formatters';
import { usePending } from '@/hooks/use-pending-ids';
import { useTranslations } from '@/hooks/use-translations';
import type { DBWorkflowState } from '@/lib/db';
import { compareManualOrder, planReorder } from '@/lib/issue-order';
import { getDueDateColor } from '@/lib/issue-utils';
import { cn } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';
import type { IssueLabel, IssueUser } from '@/types/issues';
import type { IssueRowData } from './issue-row';
import { NoMatchingIssues } from './no-matching-issues';

// ─── Types ──────────────────────────────────────────────────────────────────

export type BoardGroupBy = 'status' | 'assignee' | 'priority';
export type BoardSwimlaneBy = 'assignee' | 'priority' | 'none';

interface BoardViewProps {
  groupBy: BoardGroupBy;
  /** True when a filter is narrowing the board: empty is then "no match", not "no issues". */
  hasActiveFilters?: boolean;
  issues: IssueRowData[];
  labels: IssueLabel[];
  /** Lets a reorder among tied cards go out as one mutation instead of one per card. */
  onBulkUpdate?: (ids: string[], patch: Record<string, unknown>) => void;
  onClearFilters?: () => void;
  onOpen: (id: string) => void;
  onSelect: (id: string) => void;
  onUpdate: (id: string, patch: Record<string, unknown>) => void;
  selectedId: string | null;
  states: DBWorkflowState[];
  swimlaneBy?: BoardSwimlaneBy;
  users: IssueUser[];
}

interface Column {
  color?: string;
  id: string;
  issues: IssueRowData[];
  label: string;
}

/** One horizontal band of columns. The flat board is a single lane with no id. */
interface Lane {
  columns: Column[];
  id: string | null;
  issueCount: number;
  label: string;
}

/** Every lane repeats the same columns, so a drop target is only unique with its lane. */
function dropIdOf(laneId: string | null, columnId: string): string {
  return `column:${laneId ?? ''}:${columnId}`;
}

// ─── Card component ─────────────────────────────────────────────────────────

interface BoardCardProps {
  isDragging?: boolean;
  issue: IssueRowData;
  multiSelected: boolean;
  selected: boolean;
  users: IssueUser[];
}

function BoardCardInner({ issue, users, selected, multiSelected, isDragging }: BoardCardProps) {
  const t = useTranslations();
  const { formatDueDate } = useFormatters();
  const pending = usePending(issue.id);
  const { workflowStateStore } = useStore();
  const assignee = issue.assigneeId ? users.find(u => u.id === issue.assigneeId) : null;
  const stateType = workflowStateStore.findById(issue.stateId)?.type;

  return (
    <div
      className={cn(
        'w-full rounded-lg border border-border bg-card p-3 text-left shadow-e1 transition-shadow hover:shadow-e2',
        selected
          ? 'border-brand ring-1 ring-brand'
          : multiSelected
            ? 'border-brand ring-2 ring-brand'
            : 'border-border',
        // The accent is allowed to appear here because something is actually
        // in motion; a card at rest stays neutral.
        isDragging && 'rotate-2 shadow-e3 ring-1 ring-brand',
      )}
    >
      {/* Issue identifier & priority */}
      <div className="mb-1.5 flex items-center gap-1.5">
        <PriorityIcon className="h-3.5 w-3.5" priority={issue.priority} />
        <span className="text-xs text-muted-foreground">{issue.identifier}</span>
        {pending && (
          <span
            aria-label={t('issues.syncingRow')}
            className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-brand"
            role="status"
            title={t('issues.syncingRow')}
          />
        )}
      </div>

      {/* Title */}
      <p className="mb-2 line-clamp-2 text-sm font-medium text-foreground">{issue.title}</p>

      {/* Footer: labels + assignee */}
      <div className="flex items-center justify-between">
        {/* Named chips, not bare colour dots: colour alone can't tell two labels apart. */}
        <div className="flex min-w-0 flex-wrap gap-1">
          {issue.labels.slice(0, 2).map(label => (
            <Badge className="max-w-28 gap-1" key={label.id} tone="outline" variant="pill">
              <LabelDot color={label.color} />
              <span className="truncate">{label.name}</span>
            </Badge>
          ))}
          {issue.labels.length > 2 && (
            <Badge
              title={issue.labels
                .slice(2)
                .map(l => l.name)
                .join(', ')}
              tone="muted"
              variant="pill"
            >
              +{issue.labels.length - 2}
            </Badge>
          )}
        </div>

        {assignee && <UserAvatar size="sm" user={assignee} />}
      </div>

      {/* Due date */}
      {issue.dueDate && (
        <div className={cn('mt-1.5 text-xs', getDueDateColor(issue.dueDate, stateType))}>
          {formatDueDate(issue.dueDate)}
        </div>
      )}
    </div>
  );
}

// ─── Sortable card (drag handle) ────────────────────────────────────────────

interface SortableCardProps extends Omit<BoardCardProps, 'isDragging'> {
  columnIssueIds: string[];
  onMultiSelect: (e: React.MouseEvent, issueId: string, columnIssueIds: string[]) => void;
  onOpen: () => void;
  onSelect: () => void;
}

function SortableCard({
  issue,
  users,
  selected,
  multiSelected,
  onSelect,
  onOpen,
  onMultiSelect,
  columnIssueIds,
}: SortableCardProps) {
  const t = useTranslations();
  const {
    attributes,
    isDragging,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
  } = useSortable({ id: issue.id });

  const style = {
    opacity: isDragging ? 0.4 : 1,
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const handleClick = (e: React.MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) {
      e.preventDefault();
      onMultiSelect(e, issue.id, columnIssueIds);
    } else {
      // Same model as the list: one click selects and opens the issue.
      onSelect();
      onOpen();
    }
  };

  return (
    // The whole card drags by mouse or touch. From the keyboard only the grip
    // starts a drag: it is the sensor's activator node, so Enter on the open
    // button opens the issue instead of picking the card up.
    <div className="group/card" ref={setNodeRef} style={style} {...listeners}>
      <BoardCardInner
        isDragging={isDragging}
        issue={issue}
        multiSelected={multiSelected}
        selected={selected}
        users={users}
      />
      {/* Covers the card: one control opens it, and the content stays plain text. */}
      <button
        aria-label={t('issues.openIssueNamed', {
          identifier: issue.identifier,
          title: issue.title,
        })}
        className="absolute inset-0 cursor-pointer rounded-lg bg-transparent"
        onClick={handleClick}
        type="button"
      />
      <button
        {...attributes}
        aria-label={t('issues.moveIssue', { identifier: issue.identifier })}
        className="absolute top-1.5 right-1.5 cursor-grab rounded p-0.5 text-muted-foreground opacity-0 focus-visible:opacity-100 group-hover/card:opacity-100"
        ref={setActivatorNodeRef}
        type="button"
      >
        <GripVertical className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

// ─── Column component ───────────────────────────────────────────────────────

function BoardColumn({
  column,
  dropId,
  users,
  selectedId,
  selectedIds,
  onSelect,
  onOpen,
  onMultiSelect,
}: {
  column: Column;
  dropId: string;
  users: IssueUser[];
  selectedId: string | null;
  selectedIds: Set<string>;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onMultiSelect: (e: React.MouseEvent, issueId: string, columnIssueIds: string[]) => void;
}) {
  const t = useTranslations();
  const { setNodeRef } = useDroppable({ id: dropId });
  const columnIssueIds = column.issues.map(i => i.id);

  return (
    <div className="flex w-[85vw] max-w-72 flex-shrink-0 flex-col sm:w-72">
      {/* Column header */}
      <div className="mb-2 flex items-center gap-2 px-1">
        {column.color && <ColorDot color={column.color} />}
        <span className="text-sm font-medium text-foreground-secondary">{column.label}</span>
        <span className="text-xs text-muted-foreground">{column.issues.length}</span>
      </div>

      {/* Cards — column is a droppable area so empty columns accept drops */}
      <div
        className="flex flex-1 flex-col gap-2 overflow-y-auto rounded-lg bg-muted p-2"
        ref={setNodeRef}
      >
        <SortableContext items={columnIssueIds} strategy={verticalListSortingStrategy}>
          {column.issues.map(issue => (
            <div className="relative" key={issue.id}>
              <SortableCard
                columnIssueIds={columnIssueIds}
                issue={issue}
                multiSelected={selectedIds.has(issue.id)}
                onMultiSelect={onMultiSelect}
                onOpen={() => onOpen(issue.id)}
                onSelect={() => onSelect(issue.id)}
                selected={issue.id === selectedId}
                users={users}
              />
            </div>
          ))}
        </SortableContext>

        {column.issues.length === 0 && <EmptyState size="compact" title={t('issues.noIssues')} />}
      </div>
    </div>
  );
}

// ─── Swimlane component ──────────────────────────────────────────────────────

interface BoardSwimlaneProps {
  lane: Lane;
  onMultiSelect: (e: React.MouseEvent, issueId: string, columnIssueIds: string[]) => void;
  onOpen: (id: string) => void;
  onSelect: (id: string) => void;
  selectedId: string | null;
  selectedIds: Set<string>;
  users: IssueUser[];
}

function BoardSwimlane({
  lane,
  users,
  selectedId,
  selectedIds,
  onSelect,
  onOpen,
  onMultiSelect,
}: BoardSwimlaneProps) {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <div className="mb-4">
      {/* Swimlane header */}
      <button
        className="mb-2 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent"
        onClick={() => setCollapsed(c => !c)}
        type="button"
      >
        {collapsed ? (
          <ChevronRight className="h-4 w-4 text-muted-foreground" />
        ) : (
          <ChevronDown className="h-4 w-4 text-muted-foreground" />
        )}
        <span className="text-sm font-semibold text-foreground-secondary">{lane.label}</span>
        <span className="text-xs text-muted-foreground">({lane.issueCount})</span>
      </button>

      {!collapsed && (
        <div className="flex gap-4 overflow-x-auto pb-4 pl-6">
          {lane.columns.map(col => (
            <BoardColumn
              column={col}
              dropId={dropIdOf(lane.id, col.id)}
              key={col.id}
              onMultiSelect={onMultiSelect}
              onOpen={onOpen}
              onSelect={onSelect}
              selectedId={selectedId}
              selectedIds={selectedIds}
              users={users}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Helper: build column definitions (without issues) ──────────────────────

function buildColumnDefs(
  groupBy: BoardGroupBy,
  states: DBWorkflowState[],
  users: IssueUser[],
  unassignedLabel: string,
  priorityLabel: (p: number) => string,
): Omit<Column, 'issues'>[] {
  switch (groupBy) {
    case 'status':
      return states
        .filter(s => !s.archivedAt)
        .sort((a, b) => a.position - b.position)
        .map(state => ({
          color: state.color,
          id: state.id,
          label: state.name,
        }));

    case 'assignee': {
      const cols: Omit<Column, 'issues'>[] = [{ id: 'unassigned', label: unassignedLabel }];
      for (const user of users) {
        cols.push({ id: user.id, label: user.displayName });
      }
      return cols;
    }

    case 'priority':
      return [1, 2, 3, 4, 0].map(p => ({
        id: `priority-${p}`,
        label: priorityLabel(p),
      }));

    default:
      return [];
  }
}

function assignIssuesToColumns(
  colDefs: Omit<Column, 'issues'>[],
  issues: IssueRowData[],
  groupBy: BoardGroupBy,
): Column[] {
  return colDefs.map(def => {
    let colIssues: IssueRowData[];

    if (groupBy === 'status') {
      colIssues = issues.filter(i => i.stateId === def.id).sort(compareManualOrder);
    } else if (groupBy === 'assignee') {
      colIssues =
        def.id === 'unassigned'
          ? issues.filter(i => !i.assigneeId)
          : issues.filter(i => i.assigneeId === def.id);
    } else {
      const p = parseInt(def.id.replace('priority-', ''), 10);
      colIssues = issues.filter(i => i.priority === p);
    }

    return { ...def, issues: colIssues };
  });
}

/** The change that moves an issue under `targetId` of a column or lane grouped by `by`; {} if already there. */
function groupPatch(
  issue: IssueRowData,
  by: BoardGroupBy,
  targetId: string,
): Record<string, unknown> {
  if (by === 'status') {
    return issue.stateId === targetId ? {} : { stateId: targetId };
  }
  if (by === 'assignee') {
    const assigneeId = targetId === 'unassigned' ? null : targetId;
    return (issue.assigneeId ?? null) === assigneeId ? {} : { assigneeId };
  }
  const priority = parseInt(targetId.replace('priority-', ''), 10);
  return issue.priority === priority ? {} : { priority };
}

// ─── Main Board View ────────────────────────────────────────────────────────

export function BoardView({
  hasActiveFilters,
  issues,
  states,
  users,
  groupBy,
  swimlaneBy,
  selectedId,
  onSelect,
  onOpen,
  onBulkUpdate,
  onClearFilters,
  onUpdate,
}: BoardViewProps) {
  const t = useTranslations();
  const [activeId, setActiveId] = useState<string | null>(null);
  // Multi-select state (internal to the board, separate from parent selectedId)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // Track the last-clicked issue id per column for shift-click range select
  const [lastClickedId, setLastClickedId] = useState<string | null>(null);

  const clearSelection = () => {
    setSelectedIds(new Set());
    setLastClickedId(null);
  };

  // A card that was filtered out, archived or deleted must leave the selection,
  // or the next multi-card drag would change issues nobody can see.
  const presentIds = new Set(issues.map(i => i.id));
  const presentKey = [...presentIds].sort().join(',');
  // biome-ignore lint/correctness/useExhaustiveDependencies: presentKey is the change signal for presentIds
  useEffect(() => {
    setSelectedIds(prev => {
      const kept = [...prev].filter(id => presentIds.has(id));
      return kept.length === prev.size ? prev : new Set(kept);
    });
  }, [presentKey]);

  useClearOnEscape(selectedIds.size > 0 && activeId === null, clearSelection);

  const mouseSensor = useSensor(MouseSensor, {
    activationConstraint: { distance: 8 },
  });
  const touchSensor = useSensor(TouchSensor, {
    activationConstraint: { delay: 200, tolerance: 5 },
  });
  const keyboardSensor = useSensor(KeyboardSensor, {
    coordinateGetter: sortableKeyboardCoordinates,
  });
  const sensors = useSensors(mouseSensor, touchSensor, keyboardSensor);

  // Build column definitions
  const colDefs = buildColumnDefs(groupBy, states, users, t('issues.unassigned'), p =>
    t(priorityLabelKey(p)),
  );

  // Determine if swimlanes should be active
  const useSwimlanes = swimlaneBy != null && swimlaneBy !== 'none' && swimlaneBy !== groupBy;

  const lanes: Lane[] = useSwimlanes
    ? buildColumnDefs(swimlaneBy, states, users, t('issues.unassigned'), p =>
        t(priorityLabelKey(p)),
      )
        .map(def => ({
          def,
          laneIssues: issues.filter(
            i => Object.keys(groupPatch(i, swimlaneBy, def.id)).length === 0,
          ),
        }))
        .filter(({ laneIssues }) => laneIssues.length > 0)
        .map(({ def, laneIssues }) => ({
          columns: assignIssuesToColumns(colDefs, laneIssues, groupBy),
          id: def.id,
          issueCount: laneIssues.length,
          label: def.label,
        }))
    : [
        {
          columns: assignIssuesToColumns(colDefs, issues, groupBy),
          id: null,
          issueCount: issues.length,
          label: '',
        },
      ];

  // ── Multi-select handlers ────────────────────────────────────────────────

  const handleMultiSelect = (e: React.MouseEvent, issueId: string, columnIssueIds: string[]) => {
    if (e.shiftKey && lastClickedId) {
      // Range select within the column
      const start = columnIssueIds.indexOf(lastClickedId);
      const end = columnIssueIds.indexOf(issueId);
      if (start >= 0 && end >= 0) {
        const [from, to] = start < end ? [start, end] : [end, start];
        const rangeIds = columnIssueIds.slice(from, to + 1);
        setSelectedIds(prev => {
          const next = new Set(prev);
          for (const id of rangeIds) {
            next.add(id);
          }
          return next;
        });
      }
    } else {
      // Cmd/Ctrl+Click — toggle
      setSelectedIds(prev => {
        const next = new Set(prev);
        if (next.has(issueId)) {
          next.delete(issueId);
        } else {
          next.add(issueId);
        }
        return next;
      });
    }
    setLastClickedId(issueId);
  };

  // ── DnD handlers ─────────────────────────────────────────────────────────

  const handleDragStart = (event: DragStartEvent) => {
    setActiveId(String(event.active.id));
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    setActiveId(null);

    if (!over) {
      return;
    }

    const draggedId = String(active.id);
    const overId = String(over.id);

    // Find the lane and column the card landed in: dropped on the column itself
    // or on one of its cards.
    const target = lanes
      .flatMap(lane => lane.columns.map(column => ({ column, laneId: lane.id })))
      .find(
        ({ column, laneId }) =>
          dropIdOf(laneId, column.id) === overId || column.issues.some(i => i.id === overId),
      );
    if (!target) {
      return;
    }

    const buildPatch = (issueId: string): Record<string, unknown> => {
      const issue = issues.find(i => i.id === issueId);
      if (!issue) {
        return {};
      }
      return {
        ...groupPatch(issue, groupBy, target.column.id),
        ...(useSwimlanes && target.laneId !== null
          ? groupPatch(issue, swimlaneBy, target.laneId)
          : {}),
      };
    };

    if (selectedIds.has(draggedId) && selectedIds.size > 1) {
      for (const id of selectedIds) {
        const patch = buildPatch(id);
        if (Object.keys(patch).length > 0) {
          onUpdate(id, patch);
        }
      }
      clearSelection();
      return;
    }

    const patch = buildPatch(draggedId);
    // Manual order is what status columns are drawn in; other groupings keep the
    // caller's order, so a position there would be written and never shown.
    if (groupBy === 'status') {
      const overCard = target.column.issues.some(i => i.id === overId) ? overId : null;
      for (const { ids, sortOrder } of planReorder(target.column.issues, draggedId, overCard)) {
        if (ids.length === 1 && ids[0] === draggedId) {
          patch.sortOrder = sortOrder;
        } else if (onBulkUpdate) {
          onBulkUpdate(ids, { sortOrder });
        } else {
          for (const id of ids) {
            onUpdate(id, { sortOrder });
          }
        }
      }
    }
    if (Object.keys(patch).length > 0) {
      onUpdate(draggedId, patch);
    }
  };

  const activeIssue = activeId ? issues.find(i => i.id === activeId) : null;
  const isDraggingMultiple = activeId != null && selectedIds.has(activeId) && selectedIds.size > 1;

  if (issues.length === 0) {
    if (hasActiveFilters) {
      return (
        <NoMatchingIssues icon={<Columns3 className="h-5 w-5" />} onClearFilters={onClearFilters} />
      );
    }
    return (
      <EmptyState
        className="flex-1"
        description={t('issues.noIssuesDescription')}
        icon={<Columns3 className="h-5 w-5" />}
        testId="empty-state"
        title={t('issues.noIssues')}
      />
    );
  }

  return (
    <DndContext onDragEnd={handleDragEnd} onDragStart={handleDragStart} sensors={sensors}>
      {selectedIds.size > 0 && (
        <div className="flex items-center gap-2 px-4 pt-3">
          <span className="text-xs text-muted-foreground" role="status">
            {t('issues.selectedCount', { count: selectedIds.size })}
          </span>
          <Button onClick={clearSelection} size="sm" type="button" variant="ghost">
            {t('issues.clearSelection')}
          </Button>
        </div>
      )}
      {useSwimlanes ? (
        <div className="p-4">
          {lanes.map(lane => (
            <BoardSwimlane
              key={lane.id}
              lane={lane}
              onMultiSelect={handleMultiSelect}
              onOpen={onOpen}
              onSelect={onSelect}
              selectedId={selectedId}
              selectedIds={selectedIds}
              users={users}
            />
          ))}
        </div>
      ) : (
        <div className="flex gap-4 overflow-x-auto p-4">
          {lanes[0]?.columns.map(column => (
            <BoardColumn
              column={column}
              dropId={dropIdOf(null, column.id)}
              key={column.id}
              onMultiSelect={handleMultiSelect}
              onOpen={onOpen}
              onSelect={onSelect}
              selectedId={selectedId}
              selectedIds={selectedIds}
              users={users}
            />
          ))}
        </div>
      )}

      <DragOverlay>
        {activeIssue &&
          (isDraggingMultiple ? (
            <div className="flex items-center gap-2 rounded-lg border border-brand bg-card px-4 py-3 shadow-e3">
              <span className="text-sm font-medium text-brand-subtle-foreground">
                {t('issues.draggingCount', { count: selectedIds.size })}
              </span>
            </div>
          ) : (
            <BoardCardInner
              isDragging
              issue={activeIssue}
              multiSelected={false}
              selected={false}
              users={users}
            />
          ))}
      </DragOverlay>
    </DndContext>
  );
}
