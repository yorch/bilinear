'use client';

import { Check, RefreshCw } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useRef, useState } from 'react';
import { SCALE_OPTIONS } from '@/components/properties/estimate-picker';
import { POPOVER_ITEM_CLASS } from '@/components/ui/select-popover';
import { useFormatters } from '@/hooks/use-formatters';
import { useIssueCreate } from '@/hooks/use-issue-create';
import { useTranslations } from '@/hooks/use-translations';
import { cyclesForPicker, formatCycleRange, getCycleDisplayName } from '@/lib/cycle-utils';
import type { DBIssue } from '@/lib/db';
import { collectDescendantIds } from '@/lib/issue-hierarchy';
import { cn } from '@/lib/utils';
import { canWriteToTeam } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';
import { getDueDatePresets } from '../properties/due-date-presets';
import { mostRecentIssues } from './issue-picker';

/** What every context-menu panel needs: the patch writer and a way to dismiss. */
interface PanelProps {
  issue: DBIssue;
  onClose: () => void;
  onUpdate: (patch: Record<string, unknown>) => void;
}

/**
 * A submenu row that shows which value the issue has: a check mark, and
 * `aria-checked` for a screen reader. `multiple` for values that toggle (labels).
 */
export function MenuChoice({
  checked,
  children,
  multiple,
  onClick,
}: {
  checked: boolean;
  children: ReactNode;
  multiple?: boolean;
  onClick: () => void;
}) {
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: both roles it can take support aria-checked
    <button
      aria-checked={checked}
      className={cn(POPOVER_ITEM_CLASS, checked && 'bg-accent/50')}
      onClick={onClick}
      role={multiple ? 'menuitemcheckbox' : 'menuitemradio'}
      type="button"
    >
      {children}
      {checked && <Check aria-hidden="true" className="ml-auto h-3.5 w-3.5 shrink-0" />}
    </button>
  );
}

export const ProjectPanel = observer(function ProjectPanel({
  issue,
  onClose,
  onUpdate,
}: PanelProps) {
  const t = useTranslations();
  const { projectStore } = useStore();
  return (
    <>
      {issue.projectId && (
        <button
          className={POPOVER_ITEM_CLASS}
          onClick={() => {
            // A milestone belongs to its project, so leaving a project clears it.
            onUpdate({ projectId: null, projectMilestoneId: null });
            onClose();
          }}
          role="menuitem"
          type="button"
        >
          {t('properties.project.removeFromProject')}
        </button>
      )}
      {projectStore.all.map(p => (
        <MenuChoice
          checked={p.id === issue.projectId}
          key={p.id}
          onClick={() => {
            onUpdate({ projectId: p.id, projectMilestoneId: null });
            onClose();
          }}
        >
          <span className="truncate">{p.name}</span>
        </MenuChoice>
      ))}
    </>
  );
});

export const CyclePanel = observer(function CyclePanel({ issue, onClose, onUpdate }: PanelProps) {
  const t = useTranslations();
  const { formatDate } = useFormatters();
  const { cycleStore } = useStore();
  const cycles = cyclesForPicker(cycleStore.findByTeamId(issue.teamId));
  return (
    <>
      {issue.cycleId && (
        <button
          className={POPOVER_ITEM_CLASS}
          onClick={() => {
            onUpdate({ cycleId: null });
            onClose();
          }}
          role="menuitem"
          type="button"
        >
          {t('properties.cycle.removeFromCycle')}
        </button>
      )}
      {cycles.map(c => (
        <MenuChoice
          checked={c.id === issue.cycleId}
          key={c.id}
          onClick={() => {
            onUpdate({ cycleId: c.id });
            onClose();
          }}
        >
          <RefreshCw className="h-3 w-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-left">{getCycleDisplayName(c, t)}</span>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {formatCycleRange(c, formatDate)}
          </span>
        </MenuChoice>
      ))}
    </>
  );
});

const PRESET_LABEL: Record<ReturnType<typeof getDueDatePresets>[number]['key'], string> = {
  endOfWeek: 'properties.dueDate.endOfWeek',
  nextWeek: 'properties.dueDate.nextWeek',
  today: 'properties.dueDate.today',
  tomorrow: 'properties.dueDate.tomorrow',
};

/**
 * Date input inside the menu. A day picked in the browser's calendar commits at
 * once; a typed date commits on Enter or when focus leaves, because typing a
 * year passes through valid dates (0002, 0020, …) on the way.
 */
export function MenuDateField({
  initialValue = '',
  label,
  onCommit,
}: {
  initialValue?: string;
  label: string;
  onCommit: (value: string) => void;
}) {
  const typing = useRef(false);
  const commit = (value: string) => {
    if (value && value !== initialValue) {
      onCommit(value);
    }
  };
  return (
    <label className="flex flex-col gap-1 px-3 py-1.5 text-xs text-muted-foreground">
      {label}
      <input
        aria-label={label}
        className="rounded border border-input bg-background px-2 py-1 text-sm text-foreground"
        defaultValue={initialValue}
        onBlur={e => commit(e.currentTarget.value)}
        onChange={e => {
          if (!typing.current) {
            commit(e.currentTarget.value);
          }
        }}
        onKeyDown={e => {
          typing.current = true;
          if (e.key === 'Enter') {
            e.preventDefault();
            // Blur commits; committing here as well would run it twice.
            e.currentTarget.blur();
          }
        }}
        onPointerDown={() => {
          typing.current = false;
        }}
        type="date"
      />
    </label>
  );
}

export function DueDatePanel({ issue, onClose, onUpdate }: PanelProps) {
  const t = useTranslations();
  const { formatDueDate } = useFormatters();
  return (
    <>
      {getDueDatePresets().map(preset => (
        <MenuChoice
          checked={issue.dueDate?.slice(0, 10) === preset.date}
          key={preset.key}
          onClick={() => {
            onUpdate({ dueDate: preset.date });
            onClose();
          }}
        >
          <span className="flex-1 text-left">{t(PRESET_LABEL[preset.key])}</span>
          <span className="font-mono text-xs text-muted-foreground">
            {formatDueDate(preset.date)}
          </span>
        </MenuChoice>
      ))}
      <MenuDateField
        initialValue={issue.dueDate?.slice(0, 10)}
        label={t('properties.dueDate.orPickDate')}
        onCommit={dueDate => {
          onUpdate({ dueDate });
          onClose();
        }}
      />
      {issue.dueDate && (
        <button
          className={POPOVER_ITEM_CLASS}
          onClick={() => {
            onUpdate({ dueDate: null });
            onClose();
          }}
          role="menuitem"
          type="button"
        >
          {t('properties.dueDate.clearDate')}
        </button>
      )}
    </>
  );
}

export const EstimatePanel = observer(function EstimatePanel({
  issue,
  onClose,
  onUpdate,
}: PanelProps) {
  const t = useTranslations();
  const { teamStore } = useStore();
  const estimationType = teamStore.findById(issue.teamId)?.issueEstimationType ?? 'notUsed';
  const scale = SCALE_OPTIONS[estimationType] ?? [];
  return (
    <>
      <MenuChoice
        checked={issue.estimate == null}
        onClick={() => {
          onUpdate({ estimate: null });
          onClose();
        }}
      >
        {t('properties.estimate.noEstimate')}
      </MenuChoice>
      {scale.map(opt => (
        <MenuChoice
          checked={issue.estimate === opt.value}
          key={opt.value}
          onClick={() => {
            onUpdate({ estimate: opt.value });
            onClose();
          }}
        >
          {opt.label}
        </MenuChoice>
      ))}
    </>
  );
});

/** Teams the issue can move to: every other team the viewer may write to. */
export const TeamPanel = observer(function TeamPanel({ issue, onClose, onUpdate }: PanelProps) {
  const { teamStore } = useStore();
  const teams = teamStore.all
    .filter(team => team.id !== issue.teamId && canWriteToTeam(team.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      {teams.map(team => (
        <button
          className={POPOVER_ITEM_CLASS}
          key={team.id}
          onClick={() => {
            onUpdate({ teamId: team.id });
            onClose();
          }}
          role="menuitem"
          type="button"
        >
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{team.key}</span>
          <span className="truncate">{team.name}</span>
        </button>
      ))}
    </>
  );
});

interface IssueSearchPanelProps {
  excludeIds?: ReadonlySet<string>;
  onClose: () => void;
  onSelect: (picked: DBIssue) => void;
}

/** Inline search-and-pick list for the "Set parent…" / "Mark as duplicate…" panels. */
export const IssueSearchPanel = observer(function IssueSearchPanel({
  excludeIds,
  onClose,
  onSelect,
}: IssueSearchPanelProps) {
  const t = useTranslations();
  const { issueStore } = useStore();
  const [query, setQuery] = useState('');
  const results = query.trim()
    ? issueStore
        .search(query, 50)
        .filter(i => !excludeIds?.has(i.id))
        .slice(0, 20)
    : mostRecentIssues(issueStore.all, excludeIds);
  return (
    <>
      <div className="px-2 pb-1">
        <input
          aria-label={t('issues.pickerSearchPlaceholder')}
          className="w-full rounded border border-input bg-background px-2 py-1 text-sm text-foreground placeholder:text-muted-foreground"
          data-autofocus
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            // The menu's roving-focus handler owns the arrows; typing is ours.
            e.stopPropagation();
            if (e.key === 'Escape') {
              onClose();
            }
          }}
          placeholder={t('issues.pickerSearchPlaceholder')}
          value={query}
        />
      </div>
      {results.length === 0 ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">{t('issues.pickerNoIssuesFound')}</p>
      ) : (
        results.map(issue => (
          <button
            className={POPOVER_ITEM_CLASS}
            key={issue.id}
            onClick={() => {
              onSelect(issue);
              onClose();
            }}
            role="menuitem"
            type="button"
          >
            <span className="shrink-0 font-mono text-xs text-muted-foreground">
              {issue.identifier}
            </span>
            <span className="min-w-0 flex-1 truncate text-left">{issue.title}</span>
          </button>
        ))
      )}
    </>
  );
});

/** Descendants-and-self of `issueId`: the set a parent picker must hide. */
export function useParentExclusions(issueId: string): ReadonlySet<string> {
  const { issueStore } = useStore();
  // Not memoized: re-parenting changes the answer without changing the pool's size.
  const ids = collectDescendantIds(issueStore.pool.values(), issueId);
  ids.add(issueId);
  return ids;
}

/** Title box that creates a sub-issue inheriting the parent's project and cycle. */
export const SubIssuePanel = observer(function SubIssuePanel({
  issue,
  onClose,
}: Pick<PanelProps, 'issue' | 'onClose'>) {
  const t = useTranslations();
  const { teamStore, workflowStateStore } = useStore();
  const create = useIssueCreate(
    teamStore.findById(issue.teamId),
    workflowStateStore.findByTeamId(issue.teamId),
  );
  const [title, setTitle] = useState('');
  return (
    <form
      className="px-2 pb-1"
      onSubmit={e => {
        e.preventDefault();
        if (!title.trim()) {
          return;
        }
        void create({
          cycleId: issue.cycleId ?? undefined,
          labelIds: [],
          parentId: issue.id,
          priority: 0,
          projectId: issue.projectId ?? undefined,
          title: title.trim(),
        });
        onClose();
      }}
    >
      <input
        aria-label={t('issueDetail.subIssues.titlePlaceholder')}
        className="w-full rounded border border-input bg-background px-2 py-1 text-sm text-foreground placeholder:text-muted-foreground"
        data-autofocus
        onChange={e => setTitle(e.target.value)}
        onKeyDown={e => {
          e.stopPropagation();
          if (e.key === 'Escape') {
            onClose();
          }
        }}
        placeholder={t('issueDetail.subIssues.titlePlaceholder')}
        value={title}
      />
    </form>
  );
});
