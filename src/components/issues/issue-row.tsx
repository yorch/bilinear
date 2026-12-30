'use client';

import { AssigneeSelect } from '@/components/properties/assignee-select';
import { CycleSelect } from '@/components/properties/cycle-select';
import { DueDatePicker } from '@/components/properties/due-date-picker';
import { EstimatePicker } from '@/components/properties/estimate-picker';
import { LabelSelect } from '@/components/properties/label-select';
import { PrioritySelect } from '@/components/properties/priority-select';
import { StatusSelect } from '@/components/properties/status-select';
import { Badge } from '@/components/ui/badge';
import { useFormatters } from '@/hooks/use-formatters';
import { usePending } from '@/hooks/use-pending-ids';
import { useTranslations } from '@/hooks/use-translations';
import type { ColumnKey } from '@/hooks/use-visible-columns';
import {
  formatNumberValue,
  isDefaultNumberFormat,
  readNumberFormat,
} from '@/lib/custom-field-format';
import type { DBCustomFieldDefinition } from '@/lib/db';
import { pickableLabels } from '@/lib/labels';
import { cn, TOUCH_TARGET_SQUARE } from '@/lib/utils';
import type { IssueLabel, IssueUser, WorkflowState } from '@/types/issues';
import { isIssueSnoozed } from './snooze-presets';

/** React wants an onChange on a controlled checkbox; the work is in onClick. */
const NOOP = () => {};

export interface IssueRowData {
  assigneeId?: string | null;
  createdAt?: string;
  cycleId?: string | null;
  dueDate?: string | null;
  estimate?: number | null;
  id: string;
  identifier: string;
  labels: IssueLabel[];
  priority: number;
  projectId?: string | null;
  snoozedUntilAt?: string | null;
  /** Manual position; see `compareManualOrder`. */
  sortOrder?: number;
  stateId: string;
  /** Owning team; lets a multi-team list tell whether a selection shares one. */
  teamId?: string;
  title: string;
}

/** Which property popover to open programmatically (e.g., via keyboard shortcut). */
export type OpenProperty =
  | 'status'
  | 'assignee'
  | 'priority'
  | 'label'
  | 'dueDate'
  | 'project'
  | 'cycle'
  | 'estimate'
  | null;

interface IssueRowProps {
  allLabels: IssueLabel[];
  /** Whether this row is checked in bulk-selection mode. */
  checked?: boolean;
  /** Active custom-field definitions; only those whose column is visible render. */
  customFields?: DBCustomFieldDefinition[];
  /**
   * The issue's cycle, when the list knows it. Lets the narrow cycle column
   * show a short "C2" with the full name as its tooltip.
   */
  cycle?: { label: string; number?: number };
  estimationType?: string;
  /** Look up a custom-field value for this issue. */
  getCustomFieldValue?: (definitionId: string) => unknown;
  /**
   * Column visibility. When omitted the row renders every built-in column
   * (legacy behaviour) and no custom-field columns.
   */
  isColumnVisible?: (key: ColumnKey) => boolean;
  issue: IssueRowData;
  onCheck?: (shiftKey: boolean) => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  onOpen: () => void;
  /** Called when the forced-open property popover closes. */
  onPropertyClosed?: () => void;
  onSelect: () => void;
  onUpdate: (id: string, patch: Record<string, unknown>) => void;
  /** Open a specific property popover immediately (keyboard shortcut support). */
  openProperty?: OpenProperty;
  selected: boolean;
  states: WorkflowState[];
  style?: React.CSSProperties;
  teamId?: string;
  /**
   * One page-specific cell rendered after status, with its own reserved track.
   *
   * Exists so the backlog can keep its staleness indicator while using this row
   * instead of the fork it used to maintain. A slot rather than a `variant`
   * because the row's whole point is that the built-in columns line up
   * everywhere; a caller adding a cell must not be able to disturb them.
   */
  trailing?: React.ReactNode;
  users: IssueUser[];
}

/**
 * Single-line read-only rendering of a custom-field value for the list row.
 *
 * Returns an empty string, not an em-dash, for an unset value. A column of
 * em-dashes is a column of noise: the reader scans these cells for the ones
 * that *have* a value, and every placeholder glyph competes with those.
 */
function renderCustomFieldValue(
  def: DBCustomFieldDefinition,
  value: unknown,
  locale?: string,
): string {
  if (value === null || value === undefined || value === '') {
    return '';
  }
  switch (def.type) {
    case 'checkbox':
      return value === true ? '✓' : '';
    case 'select': {
      const opt = def.options?.find(o => o.value === value);
      return opt?.label ?? String(value);
    }
    case 'multi_select': {
      if (!Array.isArray(value)) {
        return '';
      }
      return value.map(v => def.options?.find(o => o.value === v)?.label ?? String(v)).join(', ');
    }
    case 'number': {
      if (typeof value !== 'number') {
        return '';
      }
      const format = readNumberFormat(def.options);
      // A field with no format keeps the raw number, exactly as before.
      return isDefaultNumberFormat(format)
        ? String(value)
        : formatNumberValue(value, format, locale);
    }
    default:
      return String(value);
  }
}

export function IssueRow({
  issue,
  states,
  users,
  allLabels,
  teamId,
  estimationType,
  selected,
  checked,
  onSelect,
  onCheck,
  onOpen,
  onUpdate,
  onContextMenu,
  openProperty,
  onPropertyClosed,
  isColumnVisible,
  customFields,
  cycle,
  getCustomFieldValue,
  style,
  trailing,
}: IssueRowProps) {
  const t = useTranslations();
  const { formatDate, intlLocale } = useFormatters();
  const pending = usePending(issue.id);
  const isBulkMode = onCheck !== undefined;
  // If no visibility function is provided, every built-in column renders
  // (callers that haven't adopted the column picker keep their current UX).
  const visible = (key: Parameters<NonNullable<typeof isColumnVisible>>[0]) =>
    isColumnVisible ? isColumnVisible(key) : true;

  const showCycle = Boolean(teamId) && visible('cycle');
  const showEstimate =
    Boolean(estimationType) && estimationType !== 'notUsed' && visible('estimate');
  const visibleCustomFields =
    customFields?.filter(def => isColumnVisible?.(`custom:${def.id}`)) ?? [];

  /**
   * One shared column template for every row.
   *
   * This used to be an inline flex row, which left the right-hand properties
   * ragged: the label cell is variable-width (0–3 chips), so due date,
   * assignee, cycle, estimate and status all started at a different x on
   * every row. The pending-write dot made it worse — it was rendered
   * conditionally *mid-row*, so an in-flight write shifted that row's title
   * sideways relative to its neighbours.
   *
   * Fixed track widths fix both: every row is its own grid with an identical
   * template (the inputs are all list-level, not per-row), so the columns line
   * up down the page and the pending dot occupies a reserved slot whether or
   * not it is showing.
   */
  const desktopColumns = [
    '0.875rem', // selection checkbox
    '1rem', // priority
    '3.75rem', // identifier
    '0.375rem', // pending-write dot (reserved, so it never shifts the title)
    'minmax(0, 1fr)', // title
    visible('labels') ? 'minmax(6rem, 9rem)' : null, // names, not just dots
    visible('dueDate') ? '4.25rem' : null,
    visible('assignee') ? '1.5rem' : null,
    showCycle ? '4.75rem' : null,
    showEstimate ? '2rem' : null,
    ...visibleCustomFields.map(() => '5.5rem'),
    '7rem', // status
    trailing ? '2rem' : null, // page-specific trailing cell
  ]
    .filter(Boolean)
    .join(' ');

  /**
   * Below `lg` (phones, and tablets where the sidebar eats the width) the row cannot afford the property columns: with them the fixed
   * tracks summed to more than a phone's width and the `1fr` title track
   * collapsed to 0px, so a list showed identifiers and icons but no titles.
   * On a phone the row keeps only checkbox, priority, identifier, title and an
   * icon-only status (the rest are `max-lg:hidden` below, so they take no
   * track), and the property chips live in the detail panel. The tracks are
   * touch-target sized so the 44px priority/status triggers no longer spill
   * over their neighbours. Applied with `!` because the desktop template is an
   * inline style, which would otherwise win.
   */
  const mobileColumns = [
    '2.75rem', // selection checkbox (44px touch target)
    '2.75rem', // priority (44px touch target)
    '3.25rem', // identifier
    'minmax(0, 1fr)', // title
    '2.75rem', // status, icon-only
    trailing ? '2rem' : null,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    // biome-ignore lint/a11y/useSemanticElements: a CSS-grid row of controls cannot be a <fieldset>; `group` + label is the equivalent.
    <div
      // The j/k cursor row: `aria-current` is the valid way to mark "the current
      // item in a set" on a plain element (`aria-selected` needs a row/option
      // role, which this container of interactive cells cannot take).
      aria-current={selected ? 'true' : undefined}
      // Names the cluster of controls so a screen reader announces which issue
      // it has entered, instead of a bare run of unlabelled buttons.
      aria-label={`${issue.identifier} ${issue.title}`}
      className={cn(
        'group grid h-9 select-none items-center gap-2 border-b border-border px-4 py-0 transition-colors hover:bg-accent max-lg:gap-1 max-lg:px-3',
        'max-lg:[grid-template-columns:var(--row-cols-mobile)]!',
        // Grid items default to min-width:auto, which would let a wide label
        // set or a long custom-field value blow past its track and re-ragged
        // the columns this template exists to align.
        '[&>*]:min-w-0',
        // Unset property cells (PropertyPlaceholder) are invisible until the
        // row is hovered or something inside it takes focus. The cells still
        // occupy their track, so nothing shifts — but a list of six issues no
        // longer shows twenty faint icons for properties nobody has set.
        // Owned here rather than by a prop on each picker so the pickers stay
        // identical on a form, where the placeholder must always show.
        '[&_[data-prop-empty]]:opacity-0 hover:[&_[data-prop-empty]]:opacity-100 focus-within:[&_[data-prop-empty]]:opacity-100',
        // Touch has no hover, so the affordance would never appear.
        'max-md:[&_[data-prop-empty]]:opacity-100',
        selected && 'bg-brand-subtle',
      )}
      data-issue-id={issue.id}
      data-selected={selected ? 'true' : undefined}
      data-testid="issue-row"
      onContextMenu={onContextMenu}
      role="group"
      style={{
        gridTemplateColumns: desktopColumns,
        ['--row-cols-mobile' as string]: mobileColumns,
        ...style,
      }}
    >
      {/* Checkbox */}
      {/* A 44px hit area below `md` around the 14px box; the wrapper takes the
          click so a tap that misses the box still toggles. */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: presentational hit-area wrapper; the checkbox inside is the real control and keyboard target */}
      <span
        className={cn('flex items-center justify-center', TOUCH_TARGET_SQUARE)}
        data-testid="issue-row-check-area"
        onClick={e => {
          if (isBulkMode) {
            onCheck(e.shiftKey);
          } else {
            onSelect();
          }
        }}
        role="presentation"
      >
        <input
          aria-label={t('issues.selectIssue', { identifier: issue.identifier })}
          checked={isBulkMode ? (checked ?? false) : selected}
          className={cn(
            'h-3.5 w-3.5 accent-brand focus:opacity-100',
            isBulkMode && checked
              ? 'opacity-100'
              : 'opacity-0 group-hover:opacity-100 max-md:opacity-100',
          )}
          // Toggling happens in `onClick`, not `onChange`.
          //
          // This read `(e.nativeEvent as MouseEvent).shiftKey` inside `onChange`.
          // A checkbox's change event is a plain `Event` with no `shiftKey`
          // property at all, so the expression was `undefined` forever and
          // shift-range selection had never once worked anywhere in the app; the
          // `as MouseEvent` cast is what kept the type-checker quiet about it.
          // `click` is the event that actually carries the modifier — for pointer
          // activation and for Space on a focused checkbox alike — and using it
          // directly avoids depending on the relative order of React's change and
          // click handlers, which is not something a caller should have to reason
          // about.
          onChange={NOOP}
          onClick={e => {
            e.stopPropagation();
            if (isBulkMode) {
              onCheck(e.shiftKey);
            } else {
              onSelect();
            }
          }}
          type="checkbox"
        />
      </span>

      {/* Priority */}
      <PrioritySelect
        forceOpen={openProperty === 'priority'}
        onChange={priority => onUpdate(issue.id, { priority })}
        onClose={onPropertyClosed}
        value={issue.priority}
      />

      {/* Identifier */}
      <span className="truncate font-mono text-xs tabular-nums text-muted-foreground">
        {issue.identifier}
      </span>

      {/* Pending-write indicator — an unconfirmed optimistic write is in
          flight. The slot is always present so showing it can't nudge the
          title; only the dot inside is conditional. */}
      <span className="flex items-center justify-center max-lg:hidden">
        {pending && (
          <span
            aria-label={t('issues.syncingRow')}
            className="h-1.5 w-1.5 animate-pulse rounded-full bg-brand"
            role="status"
            title={t('issues.syncingRow')}
          />
        )}
      </span>

      {/* Title — clicking anywhere in this area opens the issue */}
      <span className="flex min-w-0 items-center gap-1.5">
        <button
          className="min-w-0 cursor-pointer truncate text-left text-sm text-foreground"
          data-testid="issue-row-title"
          onClick={onOpen}
          type="button"
        >
          {issue.title}
        </button>
        {isIssueSnoozed(issue.snoozedUntilAt) && (
          <Badge
            className="shrink-0"
            data-testid="issue-snoozed-badge"
            title={t('issues.snooze.snoozedUntil', {
              date: formatDate(issue.snoozedUntilAt ?? ''),
            })}
            tone="muted"
          >
            {t('issues.snooze.snoozedBadge')}
          </Badge>
        )}
      </span>

      {/* Labels */}
      {visible('labels') && (
        // Names, not just colour dots (colour alone can't tell two labels
        // apart); the trigger clips at the track, and its title lists them all.
        // Only the FIRST label's name fits the track without truncating to
        // "Fea…", so the rest collapse to a "+N" chip whose tooltip lists them.
        // Here and below, `[aria-haspopup]` keeps the cell's trimming to the
        // trigger: the open panel sits inside the cell and has buttons too.
        <div className="flex min-w-0 items-center gap-1 max-lg:hidden" data-property-cell="label">
          <div className="min-w-0 [&_[aria-haspopup]>span:not(:first-child)]:hidden [&_[aria-haspopup]]:max-w-full [&_[aria-haspopup]]:flex-nowrap [&_[aria-haspopup]]:overflow-hidden [&_[aria-haspopup]]:whitespace-nowrap">
            <LabelSelect
              forceOpen={openProperty === 'label'}
              labels={pickableLabels(
                allLabels,
                [issue.teamId ?? teamId],
                issue.labels.map(l => l.id),
              )}
              onChange={labelIds => onUpdate(issue.id, { labelIds })}
              onClose={onPropertyClosed}
              showNames
              value={issue.labels.map(l => l.id)}
            />
          </div>
          {issue.labels.length > 1 && (
            <span
              className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground"
              data-testid="issue-row-label-more"
              title={issue.labels.map(l => l.name).join(', ')}
            >
              +{issue.labels.length - 1}
            </span>
          )}
        </div>
      )}

      {/* Due date */}
      {visible('dueDate') && (
        <div className="max-lg:hidden" data-property-cell="dueDate">
          <DueDatePicker
            forceOpen={openProperty === 'dueDate'}
            onChange={dueDate => onUpdate(issue.id, { dueDate })}
            onClose={onPropertyClosed}
            stateType={states.find(st => st.id === issue.stateId)?.type}
            value={issue.dueDate}
          />
        </div>
      )}

      {/* Assignee */}
      {visible('assignee') && (
        <div className="max-lg:hidden" data-property-cell="assignee">
          <AssigneeSelect
            forceOpen={openProperty === 'assignee'}
            onChange={assigneeId => onUpdate(issue.id, { assigneeId })}
            onClose={onPropertyClosed}
            users={users}
            value={issue.assigneeId}
          />
        </div>
      )}

      {/* Cycle */}
      {showCycle && teamId && (
        // The trigger is content-sized, so a long cycle name ran out of its
        // 4.75rem track and painted over the Status cell. Cap the trigger at
        // the track and let its label shrink/truncate.
        <div
          className={cn(
            '[&_[aria-haspopup]>span]:min-w-0 [&_[aria-haspopup]]:max-w-full max-lg:hidden',
            // A number-only chip ("C2") instead of a name clipped to "Sprin…":
            // the name stays on the button for assistive tech and as the tooltip.
            cycle?.number !== undefined && 'relative [&_[aria-haspopup]>span]:sr-only',
          )}
          data-property-cell="cycle"
          title={cycle?.label}
        >
          <CycleSelect
            forceOpen={openProperty === 'cycle'}
            onChange={cycleId => onUpdate(issue.id, { cycleId })}
            onClose={onPropertyClosed}
            teamId={teamId}
            value={issue.cycleId ?? null}
          />
          {cycle?.number !== undefined && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-5 flex items-center font-mono text-xs tabular-nums text-foreground-secondary"
              data-testid="issue-row-cycle-short"
            >
              C{cycle.number}
            </span>
          )}
        </div>
      )}

      {/* Estimate — only when team has estimation enabled */}
      {showEstimate && estimationType && (
        <div className="max-lg:hidden" data-property-cell="estimate">
          <EstimatePicker
            estimationType={estimationType}
            forceOpen={openProperty === 'estimate'}
            onChange={estimate => onUpdate(issue.id, { estimate })}
            onClose={onPropertyClosed}
            value={issue.estimate}
          />
        </div>
      )}

      {/* Custom field columns (read-only cells — edit via detail panel).
          Driven by the same filtered list the grid template is built from, so
          the cells and the tracks can't drift apart. */}
      {visibleCustomFields.map(def => (
        <span
          className="truncate text-xs text-muted-foreground max-lg:hidden"
          key={def.id}
          title={def.name}
        >
          {renderCustomFieldValue(def, getCustomFieldValue?.(def.id), intlLocale)}
        </span>
      ))}

      {/* Status */}
      <div className="max-lg:[&_[aria-haspopup]_span.text-muted-foreground]:sr-only">
        <StatusSelect
          forceOpen={openProperty === 'status'}
          onChange={stateId => onUpdate(issue.id, { stateId })}
          onClose={onPropertyClosed}
          states={states}
          value={issue.stateId}
        />
      </div>

      {trailing && <div className="flex justify-end">{trailing}</div>}
    </div>
  );
}
