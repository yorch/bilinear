'use client';

import { Download } from 'lucide-react';
import { priorityLabelKey } from '@/components/properties/priority-icon';
import { useTranslations } from '@/hooks/use-translations';
import { downloadCsv, rowsToCsv } from '@/lib/csv-export';
import { csvSafeText } from '@/lib/csv-safe';
import { getCycleDisplayName } from '@/lib/cycle-utils';
import type { DBCustomFieldDefinition } from '@/lib/db';
import { toast } from '@/lib/toast';
import type { IssueLabel, IssueUser, WorkflowState } from '@/types/issues';

export interface CsvIssue {
  assigneeId?: string | null;
  createdAt?: string;
  creatorId?: string | null;
  cycleId?: string | null;
  dueDate?: string | null;
  estimate?: number | null;
  id: string;
  identifier: string;
  labels: IssueLabel[];
  priority: number;
  projectId?: string | null;
  stateId: string;
  title: string;
  updatedAt?: string;
}

/**
 * Titles, names and custom-field text are user-controlled, so any text cell can
 * carry a spreadsheet formula. Arrays are joined first because only the start of
 * the finished cell matters. Numbers and booleans pass through untouched.
 */
function toSafeCell(value: unknown): unknown {
  if (Array.isArray(value)) {
    return csvSafeText(value.join(', '));
  }
  return typeof value === 'string' ? csvSafeText(value) : value;
}

export function CsvExportButton({
  issues,
  states,
  users,
  projectsById,
  cyclesById,
  customFields,
  getCustomFieldValue,
  stem,
}: {
  issues: CsvIssue[];
  states: WorkflowState[];
  users: IssueUser[];
  /** Pre-indexed lookups so we don't build a Map per cell. */
  projectsById: Map<string, { name: string }>;
  cyclesById: Map<string, { name: string | null; number: number }>;
  customFields?: DBCustomFieldDefinition[];
  getCustomFieldValue?: (issueId: string, definitionId: string) => unknown;
  /** Filename stem — ".csv" and a UTC date stamp are appended. */
  stem: string;
}) {
  const t = useTranslations();
  const handleExport = () => {
    if (issues.length === 0) {
      toast.error(t('issues.nothingToExport'));
      return;
    }

    const statesById = new Map(states.map(s => [s.id, s]));
    const usersById = new Map(users.map(u => [u.id, u]));

    const baseHeaders = [
      t('issues.csvHeaderId'),
      t('issues.csvHeaderTitle'),
      t('issues.status'),
      t('issues.priority'),
      t('issues.assignee'),
      t('issues.labels'),
      t('issues.dueDate'),
      t('issues.estimate'),
      t('issues.cycle'),
      t('issues.project'),
      t('issues.csvHeaderCreated'),
      t('issues.csvHeaderUpdated'),
    ];
    const customHeaders = (customFields ?? []).map(d => d.name);
    const headers = [...baseHeaders, ...customHeaders];

    const rows: unknown[][] = issues.map(issue => {
      const state = statesById.get(issue.stateId);
      const assignee = issue.assigneeId ? usersById.get(issue.assigneeId) : null;
      const cycle = issue.cycleId ? cyclesById.get(issue.cycleId) : null;
      const project = issue.projectId ? projectsById.get(issue.projectId) : null;

      const base: unknown[] = [
        issue.identifier,
        issue.title,
        state?.name ?? '',
        t(priorityLabelKey(issue.priority)),
        assignee?.displayName ?? '',
        issue.labels.map(l => l.name),
        issue.dueDate ?? '',
        issue.estimate ?? '',
        cycle ? getCycleDisplayName(cycle, t) : '',
        project?.name ?? '',
        issue.createdAt ?? '',
        issue.updatedAt ?? '',
      ];

      const customCells = (customFields ?? []).map(def => {
        const raw = getCustomFieldValue?.(issue.id, def.id);
        if (raw === null || raw === undefined) {
          return '';
        }
        if (def.type === 'select') {
          return def.options?.find(o => o.value === raw)?.label ?? raw;
        }
        if (def.type === 'multi_select' && Array.isArray(raw)) {
          return raw.map(v => def.options?.find(o => o.value === v)?.label ?? v);
        }
        return raw;
      });

      return [...base, ...customCells];
    });

    downloadCsv(
      stem,
      rowsToCsv(
        headers.map(csvSafeText),
        rows.map(row => row.map(toSafeCell)),
      ),
    );
  };

  return (
    <button
      aria-label={t('issues.exportCsv')}
      className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground-secondary"
      onClick={handleExport}
      type="button"
    >
      <Download className="h-3.5 w-3.5" />
      {t('issues.exportCsv')}
    </button>
  );
}
