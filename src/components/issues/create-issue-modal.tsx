'use client';

import { Users } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { TipTapEditor } from '@/components/editor/tiptap-editor.lazy';
import { AssigneeSelect } from '@/components/properties/assignee-select';
import { CycleSelect } from '@/components/properties/cycle-select';
import { DueDatePicker } from '@/components/properties/due-date-picker';
import { EstimatePicker } from '@/components/properties/estimate-picker';
import { LabelSelect } from '@/components/properties/label-select';
import { PrioritySelect } from '@/components/properties/priority-select';
import { ProjectSelect } from '@/components/properties/project-select';
import { StatusSelect } from '@/components/properties/status-select';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { Button } from '@/components/ui/button';
import { ModalDialog } from '@/components/ui/modal-dialog';
import { SelectPopover } from '@/components/ui/select-popover';
import { Switch } from '@/components/ui/switch';
import { useTranslations } from '@/hooks/use-translations';
import { gqlQuery, isGqlErrorCode } from '@/lib/graphql';
import { toast } from '@/lib/toast';
import { cn, getErrorMessage } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';
import type { IssueLabel, IssueUser, WorkflowState } from '@/types/issues';
import { TemplateSelector } from './template-selector';

export interface CreateIssueTeamOption {
  icon?: string | null;
  id: string;
  key: string;
  name: string;
}

const CREATE_MORE_STORAGE_KEY = 'bilinear:create-issue:create-more';

function loadCreateMore(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  return window.localStorage.getItem(CREATE_MORE_STORAGE_KEY) === '1';
}

interface FormState {
  assigneeId: string | null;
  cycleId: string | null;
  description: string;
  dueDate: string | null;
  estimate: number | null;
  labelIds: string[];
  /** Only ever set by a draft; the modal has no control for it. */
  parentId: string | null;
  priority: number;
  projectId: string | null;
  stateId: string;
  title: string;
}

function initialForm(
  defaultStateId?: string,
  firstStateId?: string,
  draft?: CreateIssueInput | null,
): FormState {
  return {
    assigneeId: draft?.assigneeId ?? null,
    cycleId: draft?.cycleId ?? null,
    description: draft?.description ?? '',
    dueDate: draft?.dueDate ?? null,
    estimate: draft?.estimate ?? null,
    labelIds: draft?.labelIds ?? [],
    parentId: draft?.parentId ?? null,
    priority: draft?.priority ?? 0,
    projectId: draft?.projectId ?? null,
    stateId: draft?.stateId ?? defaultStateId ?? firstStateId ?? '',
    title: draft?.title ?? '',
  };
}

export interface CreateIssueInput {
  assigneeId?: string;
  cycleId?: string;
  description?: string;
  dueDate?: string | null;
  estimate?: number;
  labelIds: string[];
  /** Set when creating a sub-issue of an existing issue. */
  parentId?: string;
  priority: number;
  projectId?: string;
  stateId?: string;
  title: string;
}

interface CreateIssueModalProps {
  defaultStateId?: string;
  /** Start from these values instead of an empty form (and its default template). */
  draft?: CreateIssueInput | null;
  labels: IssueLabel[];
  /** A sentence above the title, for something to know before typing. */
  notice?: string;
  onClose: () => void;
  onSubmit: (input: CreateIssueInput) => Promise<void>;
  /** Called when the user switches teams via the in-modal picker (only rendered when `teams` has 2+ entries). */
  onTeamChange?: (teamId: string) => void;
  open: boolean;
  states: WorkflowState[];
  teamId?: string;
  /** All teams the picker can switch between. Omit (or a single-team list) to hide the picker. */
  teams?: CreateIssueTeamOption[];
  users: IssueUser[];
}

export const CreateIssueModal = observer(function CreateIssueModal({
  open,
  onClose,
  onSubmit,
  states,
  users,
  labels,
  defaultStateId,
  draft,
  notice,
  teamId,
  teams,
  onTeamChange,
}: CreateIssueModalProps) {
  const t = useTranslations();
  const { issueTemplateStore, labelStore, teamStore } = useStore();
  // Estimation is a per-team setting; the picker only appears when it is on.
  const estimationType =
    (teamId ? teamStore.findById(teamId) : null)?.issueEstimationType ?? 'notUsed';
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const createMoreId = useId();
  const [form, setForm] = useState<FormState>(() =>
    initialForm(defaultStateId, states[0]?.id, draft),
  );
  const mentionUsers = useMemo(() => users.map(u => ({ id: u.id, label: u.displayName })), [users]);
  const [submitting, setSubmitting] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [aiAvailable, setAiAvailable] = useState(false);
  const [suggestingTitle, setSuggestingTitle] = useState(false);
  const [createMore, setCreateMore] = useState(loadCreateMore);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  // Synchronous re-entry guard. The disabled prop on the submit button
  // races React's state-update commit, so a fast double click (notably
  // under Firefox + Playwright) can dispatch two handleSubmit runs before
  // setSubmitting(true) ever lands and create the issue twice.
  const submittingRef = useRef(false);
  // Tracks the previous (open, teamId) pair so the reset effect below can
  // tell "just opened" apart from "team switched while already open".
  const prevOpenTeamRef = useRef<{ open: boolean; teamId: string | undefined }>({
    open: false,
    teamId,
  });

  const patchForm = useCallback(
    (patch: Partial<FormState>) => setForm(prev => ({ ...prev, ...patch })),
    [],
  );

  const applyTemplate = useCallback(
    (data: object) => {
      const d = data as Record<string, unknown>;
      const patch: Partial<FormState> = {};
      if (typeof d.assigneeId === 'string') {
        patch.assigneeId = d.assigneeId;
      }
      if (typeof d.description === 'string') {
        patch.description = d.description;
      }
      if (Array.isArray(d.labelIds)) {
        patch.labelIds = d.labelIds as string[];
      }
      if (typeof d.priority === 'number') {
        patch.priority = d.priority;
      }
      if (typeof d.stateId === 'string') {
        patch.stateId = d.stateId;
      }
      if (typeof d.title === 'string') {
        patch.title = d.title;
      }
      patchForm(patch);
    },
    [patchForm],
  );

  // Reset form state when the modal opens, and reset just the team-bound picks
  // when the team changes via the in-modal picker while already open. Keyed on (open, teamId) rather than the MobX-derived
  // states/defaultStateId props directly — those get fresh array/value
  // identities on every unrelated re-render, and including them in the dep
  // array would wipe in-progress typing (`disabled={!title.trim()}` then
  // stays true), producing flaky e2e behaviour under Firefox + Playwright.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only re-run on open/team transitions
  useEffect(() => {
    const prev = prevOpenTeamRef.current;
    prevOpenTeamRef.current = { open, teamId };
    if (!open) {
      return;
    }

    if (!prev.open) {
      // Freshly opened — full reset.
      setForm(initialForm(defaultStateId, states[0]?.id, draft));
      setTemplateOpen(false);

      // Probe AI availability once per open so the "Suggest" affordance only
      // shows when the workspace has AI enabled and a key is configured.
      gqlQuery<boolean | null>('query AiAvailable { aiAvailable }', {}, 'aiAvailable')
        .then(available => setAiAvailable(Boolean(available)))
        .catch(() => setAiAvailable(false));

      const template = teamId && !draft ? issueTemplateStore.getDefaultForTeam(teamId) : null;
      if (template) {
        applyTemplate(template.templateData);
      }
      return;
    }

    if (prev.teamId !== teamId) {
      // Already open, team switched via the picker. Status, cycle, estimate scale
      // and team labels belong to the old team: the server refuses the create if
      // they come along, after the modal has already closed on the draft.
      setForm(prev => ({
        ...prev,
        cycleId: null,
        estimate: null,
        labelIds: prev.labelIds.filter(id => {
          const labelTeamId = labelStore.findById(id)?.teamId;
          return !labelTeamId || labelTeamId === teamId;
        }),
        stateId: defaultStateId ?? states[0]?.id ?? '',
      }));
    }
  }, [open, teamId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Alt+C — open template selector. `code`, because Option+C types "ç" on macOS.
      if (e.altKey && e.code === 'KeyC') {
        e.preventDefault();
        setTemplateOpen(true);
      }
    };
    if (open) {
      window.addEventListener('keydown', onKey);
    }
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const handleSuggestTitle = async () => {
    // Strip TipTap HTML to plain text for a cleaner prompt.
    const text = form.description
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) {
      toast.error(t('issueDetail.createModal.addDescriptionFirst'));
      return;
    }
    setSuggestingTitle(true);
    try {
      // gqlQuery throws on a GraphQL-level rejection (rate limit, AI disabled,
      // provider error); plain gql() resolved with `errors` set and left the
      // button silently doing nothing.
      const suggestion = await gqlQuery<{ title?: string } | null>(
        'mutation AiSuggestIssueTitle($description: String!) { aiSuggestIssueTitle(description: $description) { title } }',
        { description: text },
        'aiSuggestIssueTitle',
      );
      if (suggestion?.title) {
        patchForm({ title: suggestion.title });
      }
    } catch (err) {
      toast.error(
        isGqlErrorCode(err, 'RATELIMITED')
          ? t('issueDetail.ai.limitReached')
          : getErrorMessage(err, t('issueDetail.createModal.couldNotSuggestTitle')),
      );
    } finally {
      setSuggestingTitle(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.title.trim() || submittingRef.current) {
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    try {
      await onSubmit({
        assigneeId: form.assigneeId ?? undefined,
        cycleId: form.cycleId ?? undefined,
        description: form.description.trim() || undefined,
        dueDate: form.dueDate,
        estimate: form.estimate ?? undefined,
        labelIds: form.labelIds,
        parentId: form.parentId ?? undefined,
        priority: form.priority,
        projectId: form.projectId ?? undefined,
        stateId: form.stateId || undefined,
        title: form.title.trim(),
      });
      if (createMore) {
        setForm(initialForm(defaultStateId, states[0]?.id));
        setTemplateOpen(false);
        titleRef.current?.focus();
      } else {
        onClose();
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  // Bare-minimum text content, stripped of TipTap's HTML wrapper — an empty
  // editor still emits '<p></p>', which would otherwise read as dirty.
  const descriptionText = form.description.replace(/<[^>]+>/g, '').trim();
  const isDirty =
    form.title.trim() !== '' ||
    descriptionText !== '' ||
    form.assigneeId !== null ||
    form.dueDate !== null ||
    form.labelIds.length > 0 ||
    form.priority !== 0 ||
    form.projectId !== null ||
    form.cycleId !== null ||
    form.estimate !== null;

  const requestClose = () => {
    if (isDirty) {
      setConfirmingDiscard(true);
    } else {
      onClose();
    }
  };

  const handleCreateMoreChange = (checked: boolean) => {
    setCreateMore(checked);
    window.localStorage.setItem(CREATE_MORE_STORAGE_KEY, checked ? '1' : '0');
  };

  return (
    <ModalDialog
      aria-label={t('issueDetail.createModal.createIssue')}
      maxWidth="lg"
      onClose={requestClose}
      open={open}
    >
      <form
        className="flex flex-col"
        onKeyDownCapture={e => {
          // Mod+Enter submits from any field. Captured so it runs before the
          // editor's own Mod-Enter (hard break) binding can swallow it.
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            e.stopPropagation();
            e.currentTarget.requestSubmit();
            return;
          }
          // Escape from the description editor goes through the same discard
          // guard as Cancel. The editor consumes Escape itself (preventDefault
          // in the bubble phase), so this has to be captured, and it steps
          // aside while a mention / slash menu or a property popover is open,
          // so that Escape closes that surface first.
          if (e.key === 'Escape' && !e.defaultPrevented) {
            const editor = (e.target as HTMLElement).closest('.ProseMirror');
            if (
              editor?.querySelector('.suggestion') ||
              e.currentTarget.querySelector('[aria-haspopup][aria-expanded="true"]')
            ) {
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            requestClose();
          }
        }}
        onSubmit={handleSubmit}
      >
        {notice && (
          <p
            className="mx-5 mt-5 rounded-md bg-warning-subtle px-3 py-2 text-xs text-warning-subtle-foreground"
            role="note"
          >
            {notice}
          </p>
        )}

        {/* Title */}
        <div className="flex items-center gap-2 px-5 pt-5">
          {/* A textarea that grows with its content, so a long title wraps
              instead of scrolling its own start out of view. It is still a
              single logical line: Enter submits and pasted newlines collapse. */}
          <textarea
            aria-label={t('issueDetail.createModal.titlePlaceholder')}
            className="field-sizing-content max-h-40 w-full resize-none bg-transparent text-lg font-medium text-foreground placeholder:text-muted-foreground outline-none"
            data-autofocus
            onChange={e => patchForm({ title: e.target.value.replace(/\s*\n+\s*/g, ' ') })}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={t('issueDetail.createModal.titlePlaceholder')}
            ref={titleRef}
            required
            rows={1}
            value={form.title}
          />
          {aiAvailable && (
            <button
              className={cn(
                'shrink-0 rounded-md border border-border px-2 py-1 text-xs font-medium',
                'text-brand hover:bg-brand-subtle disabled:opacity-50',
                'border-border dark:text-brand dark:hover:bg-brand-subtle',
              )}
              disabled={suggestingTitle}
              onClick={handleSuggestTitle}
              title={t('issueDetail.createModal.suggestTitleFromDescription')}
              type="button"
            >
              {suggestingTitle ? '…' : `✨ ${t('issueDetail.createModal.suggest')}`}
            </button>
          )}
        </div>

        {/* Description */}
        <div className="px-5 pt-2">
          <TipTapEditor
            className="text-sm text-foreground"
            content={form.description}
            mentionUsers={mentionUsers}
            onChange={html => patchForm({ description: html })}
            placeholder={t('issueDetail.createModal.descriptionPlaceholder')}
          />
        </div>

        {/* Properties toolbar */}
        <div className="flex flex-wrap items-center gap-1 border-t border-border px-4 py-3">
          {teams && teams.length > 1 && onTeamChange && (
            <SelectPopover
              panelClassName="w-56 py-1"
              triggerChildren={
                <>
                  <Users className="h-3.5 w-3.5" />
                  {teams.find(team => team.id === teamId)?.key ?? teams[0]?.key}
                </>
              }
              triggerClassName="gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
              triggerTitle={t('issueDetail.createModal.team')}
            >
              {close => (
                <>
                  {teams.map(team => (
                    <button
                      className={cn(
                        'flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-accent',
                        team.id === teamId && 'font-medium text-primary',
                      )}
                      key={team.id}
                      onClick={() => {
                        onTeamChange(team.id);
                        close();
                      }}
                      type="button"
                    >
                      {team.icon ? (
                        <span className="text-xs">{team.icon}</span>
                      ) : (
                        <Users className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate">{team.name}</span>
                    </button>
                  ))}
                </>
              )}
            </SelectPopover>
          )}
          {teams && teams.length === 1 && (
            <span
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground"
              title={t('issueDetail.createModal.team')}
            >
              <Users className="h-3.5 w-3.5" />
              {teams[0]?.key}
            </span>
          )}
          <StatusSelect
            onChange={v => patchForm({ stateId: v })}
            states={states}
            value={form.stateId}
          />
          <PrioritySelect
            label={t('issues.priority')}
            onChange={v => patchForm({ priority: v })}
            value={form.priority}
          />
          <AssigneeSelect
            label={t('issues.assignee')}
            onChange={v => patchForm({ assigneeId: v })}
            users={users}
            value={form.assigneeId}
          />
          <LabelSelect
            label={t('issues.labels')}
            labels={labels}
            onChange={v => patchForm({ labelIds: v })}
            showNames
            value={form.labelIds}
          />
          <DueDatePicker
            label={t('issues.dueDate')}
            onChange={v => patchForm({ dueDate: v })}
            value={form.dueDate}
          />
          <ProjectSelect
            label={t('issues.project')}
            onChange={v => patchForm({ projectId: v })}
            value={form.projectId}
          />
          {teamId && (
            <CycleSelect
              label={t('issues.cycle')}
              onChange={v => patchForm({ cycleId: v })}
              teamId={teamId}
              value={form.cycleId}
            />
          )}
          {estimationType !== 'notUsed' && (
            <EstimatePicker
              estimationType={estimationType}
              label={t('issues.estimate')}
              onChange={v => patchForm({ estimate: v })}
              value={form.estimate}
            />
          )}
          {teamId && (
            <TemplateSelector
              forceOpen={templateOpen}
              onClose={() => setTemplateOpen(false)}
              onSelect={applyTemplate}
              teamId={teamId}
            />
          )}
        </div>

        {/* Actions */}
        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3">
          <label
            className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground"
            htmlFor={createMoreId}
          >
            <Switch
              aria-label={t('issueDetail.createModal.createMore')}
              checked={createMore}
              id={createMoreId}
              onCheckedChange={handleCreateMoreChange}
            />
            {t('issueDetail.createModal.createMore')}
          </label>
          <div className="flex items-center gap-2">
            <Button onClick={requestClose} size="sm" type="button" variant="ghost">
              {t('common.cancel')}
            </Button>
            <Button disabled={!form.title.trim() || submitting} size="sm" type="submit">
              {submitting
                ? t('issueDetail.createModal.creating')
                : t('issueDetail.createModal.createIssue')}
            </Button>
          </div>
        </div>
      </form>
      <ConfirmDialog
        confirmLabel={t('issueDetail.createModal.discard')}
        message={t('issueDetail.createModal.discardConfirmBody')}
        onCancel={() => setConfirmingDiscard(false)}
        onConfirm={() => {
          setConfirmingDiscard(false);
          onClose();
        }}
        open={confirmingDiscard}
        title={t('issueDetail.createModal.discardConfirmTitle')}
      />
    </ModalDialog>
  );
});
