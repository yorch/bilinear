'use client';

import { Trash2, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useMemo, useRef, useState } from 'react';
import { IssueLink } from '@/components/issues/issue-link';
import { IssuePicker } from '@/components/issues/issue-picker';
import { InlineRetry } from '@/components/shared/inline-retry';
import { SectionAddButton, SectionHeader } from '@/components/shared/section-header';
import { SimpleSelect } from '@/components/ui/select';
import { useOutsideClick } from '@/hooks/use-outside-click';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import type { DBIssue } from '@/lib/db';
import { gqlQuery } from '@/lib/graphql';
import { toast } from '@/lib/toast';
import { TransactionQueue } from '@/lib/transaction-queue';
import { cn, TOUCH_TARGET } from '@/lib/utils';
import {
  type IssueRelation,
  normalizeRelations,
  RELATION_VIEW_ORDER,
  type RelationType,
  type RelationViewType,
} from './relation-utils';

// ─── GraphQL documents ────────────────────────────────────────────────────────

const GET_ISSUE_RELATIONS = `
  query GetIssueRelations($issueId: ID!) {
    issueRelations(issueId: $issueId) {
      id
      type
      issueId
      relatedIssueId
      createdAt
      issue { id identifier title }
      relatedIssue { id identifier title }
    }
  }
`;

const CREATE_ISSUE_RELATION = `
  mutation CreateIssueRelation($input: IssueRelationCreateInput!) {
    issueRelationCreate(input: $input) {
      success
      lastSyncId
      issueRelation { id type issueId relatedIssueId }
    }
  }
`;

const DELETE_ISSUE_RELATION = `
  mutation DeleteIssueRelation($id: ID!) {
    issueRelationDelete(id: $id) {
      success
      lastSyncId
    }
  }
`;

// ─── Types ────────────────────────────────────────────────────────────────────

const RELATION_TYPES = ['blocks', 'blocked_by', 'related', 'duplicate'] as const;

function getRelationTypeLabels(
  t: ReturnType<typeof useTranslations>,
): Record<RelationViewType, string> {
  return {
    blocked_by: t('issueDetail.relations.blockedBy'),
    blocks: t('issueDetail.relations.blocks'),
    duplicate: t('issueDetail.relations.duplicateOf'),
    duplicated_by: t('issueDetail.relations.duplicatedBy'),
    related: t('issueDetail.relations.relatedTo'),
  };
}

interface RelationsSectionProps {
  issueId: string;
  readOnly?: boolean;
}

// ─── Main component ───────────────────────────────────────────────────────────

export const RelationsSection = observer(function RelationsSection({
  issueId,
  readOnly = false,
}: RelationsSectionProps) {
  const t = useTranslations();
  const RELATION_TYPE_LABELS = useMemo(() => getRelationTypeLabels(t), [t]);
  const [showAddForm, setShowAddForm] = useState(false);

  const tq = useMemo(() => new TransactionQueue(), []);

  // A failed read must not silently leave `relations` at [], rendering an issue
  // with real blockers as having none.
  const {
    data: relations,
    error: loadError,
    loading,
    refetch: fetchRelations,
    setData: setRelations,
  } = useRetryableFetch<IssueRelation[]>(
    async () => {
      try {
        const data = await gqlQuery<IssueRelation[]>(
          GET_ISSUE_RELATIONS,
          { issueId },
          'issueRelations',
        );
        return data ?? [];
      } catch (err) {
        toast.error(t('issueDetail.relations.failedToLoad'));
        throw err;
      }
    },
    [issueId, t],
    [],
  );

  const handleDelete = async (relationId: string) => {
    const prev = relations;
    // Optimistic removal
    setRelations(r => r.filter(rel => rel.id !== relationId));
    try {
      await new Promise<void>((resolve, reject) => {
        tq.enqueue(
          DELETE_ISSUE_RELATION,
          { id: relationId },
          { onError: reject, onSuccess: () => resolve() },
        );
      });
    } catch {
      toast.error(t('issueDetail.relations.failedToDelete'));
      setRelations(prev);
    }
  };

  const handleCreate = async (type: RelationType, relatedIssueId: string) => {
    try {
      await new Promise<void>((resolve, reject) => {
        tq.enqueue(
          CREATE_ISSUE_RELATION,
          { input: { issueId, relatedIssueId, type } },
          { onError: reject, onSuccess: () => resolve() },
        );
      });
    } catch {
      toast.error(t('issueDetail.relations.failedToCreate'));
      return;
    }
    setShowAddForm(false);
    // Refresh relations from server to get full issue objects. Reported
    // separately from the create above — a failed refresh must not read as
    // "the relation wasn't created", nor leave the list silently stale.
    await fetchRelations({ silent: true });
  };

  // Re-expressed relative to this issue, with each mirrored row pair collapsed.
  const entries = useMemo(() => normalizeRelations(relations, issueId), [relations, issueId]);
  const grouped = useMemo(() => {
    const map = new Map<RelationViewType, typeof entries>();
    for (const entry of entries) {
      const list = map.get(entry.type);
      if (list) {
        list.push(entry);
      } else {
        map.set(entry.type, [entry]);
      }
    }
    return map;
  }, [entries]);

  return (
    <div>
      <SectionHeader
        action={
          !readOnly &&
          !showAddForm && (
            <SectionAddButton
              label={t('issueDetail.relations.addRelation')}
              onClick={() => setShowAddForm(true)}
            />
          )
        }
        count={entries.length}
        title={t('issueDetail.relations.title')}
      />

      {loading && (
        <p className="mt-2 text-xs text-muted-foreground italic">{t('common.loading')}</p>
      )}

      {!loading && loadError && (
        <InlineRetry
          className="py-2"
          message={t('issueDetail.relations.failedToLoad')}
          onRetry={fetchRelations}
        />
      )}

      {!loading && !loadError && entries.length === 0 && !showAddForm && (
        <p className="mt-2 text-xs text-muted-foreground italic">
          {t('issueDetail.relations.empty')}
        </p>
      )}

      {!loading && (
        <div className="mt-2 space-y-3">
          {RELATION_VIEW_ORDER.map(type => {
            const items = grouped.get(type);
            if (!items?.length) {
              return null;
            }
            return (
              <div key={type}>
                <p className="mb-1 text-xs font-medium text-muted-foreground">
                  {RELATION_TYPE_LABELS[type]}
                </p>
                <ul className="space-y-0.5">
                  {items.map(rel => {
                    const other = rel.other;
                    return (
                      <li
                        className="group flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent"
                        key={`${rel.otherId}-${rel.type}`}
                      >
                        {other ? (
                          <IssueLink
                            identifier={other.identifier}
                            issueId={other.id}
                            title={other.title}
                          />
                        ) : (
                          <span className="flex-1 truncate text-muted-foreground">
                            {t('issueDetail.relations.unknownIssue')}
                          </span>
                        )}
                        {!readOnly && (
                          <button
                            aria-label={t('issueDetail.relations.removeRelation')}
                            className={cn(
                              'flex items-center rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:text-danger-subtle-foreground focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100 max-md:opacity-100',
                              TOUCH_TARGET,
                            )}
                            onClick={() => handleDelete(rel.id)}
                            type="button"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
      )}

      {showAddForm && (
        <AddRelationForm
          issueId={issueId}
          onClose={() => setShowAddForm(false)}
          onSubmit={handleCreate}
        />
      )}
    </div>
  );
});

// ─── Add relation form ────────────────────────────────────────────────────────

interface AddRelationFormProps {
  issueId: string;
  onClose: () => void;
  onSubmit: (type: RelationType, relatedIssueId: string) => Promise<void>;
}

function AddRelationForm({ onSubmit, onClose, issueId }: AddRelationFormProps) {
  const t = useTranslations();
  const RELATION_TYPE_LABELS = useMemo(() => getRelationTypeLabels(t), [t]);
  const [type, setType] = useState<RelationType>('related');
  const [submitting, setSubmitting] = useState(false);
  const formRef = useRef<HTMLDivElement>(null);

  // The form, not the picker, decides what "outside" is: the relation type sits
  // beside the open picker, and choosing it must not dismiss the form.
  useOutsideClick(formRef, onClose);

  const handlePick = async (issue: DBIssue) => {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit(type, issue.id);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape anywhere in the form dismisses it; the controls inside are the interactive elements
    <div
      className="mt-2 flex items-center gap-2 rounded-md border border-border p-3"
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      ref={formRef}
    >
      <SimpleSelect
        ariaLabel={t('issueDetail.relations.typeLabel')}
        className="w-36 shrink-0"
        onChange={value => setType(value as RelationType)}
        options={RELATION_TYPES.map(value => ({ label: RELATION_TYPE_LABELS[value], value }))}
        value={type}
      />

      {/* Opens on mount so "Add relation" goes straight to search, and again
          (via `key`) once a type is chosen. */}
      <IssuePicker
        disabled={submitting}
        excludeId={issueId}
        forceOpen
        key={type}
        onSelect={handlePick}
        triggerChildren={
          submitting ? t('issueDetail.relations.adding') : t('issueDetail.relations.pickIssue')
        }
        triggerClassName="flex-1 justify-start rounded border border-border bg-transparent px-2 py-1 text-xs text-muted-foreground hover:bg-transparent"
      />

      <button
        aria-label={t('common.cancel')}
        className={cn(
          'rounded p-1 text-muted-foreground hover:text-foreground-secondary',
          TOUCH_TARGET,
        )}
        onClick={onClose}
        type="button"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
