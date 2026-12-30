'use client';

import { Check, Copy, CornerLeftUp, Pencil, X } from 'lucide-react';
import { computed } from 'mobx';
import { observer } from 'mobx-react-lite';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CustomFieldsEditor } from '@/components/custom-fields/custom-fields-editor';
import type { EditorChange } from '@/components/editor/tiptap-editor';
import { TipTapEditor } from '@/components/editor/tiptap-editor.lazy';
import { useUnsyncedBase } from '@/components/editor/use-unsynced-base';
import { useSeededField } from '@/components/initiatives/use-seeded-field';
import { useReadIssueNotifications } from '@/components/notifications/use-read-issue-notifications';
import { AssigneeSelect } from '@/components/properties/assignee-select';
import { CycleSelect } from '@/components/properties/cycle-select';
import { DueDatePicker } from '@/components/properties/due-date-picker';
import { EstimatePicker } from '@/components/properties/estimate-picker';
import { LabelSelect } from '@/components/properties/label-select';
import { MilestoneSelect } from '@/components/properties/milestone-select';
import { priorityLabelKey } from '@/components/properties/priority-icon';
import { PrioritySelect } from '@/components/properties/priority-select';
import { ProjectSelect } from '@/components/properties/project-select';
import { StatusSelect } from '@/components/properties/status-select';
import { TeamReadOnlyNotice } from '@/components/teams/team-read-only-notice';
import { Badge } from '@/components/ui/badge';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useFormatters } from '@/hooks/use-formatters';
import { useLeavePage } from '@/hooks/use-leave-page';
import { useOrgRole } from '@/hooks/use-org-role';
import { useTranslations } from '@/hooks/use-translations';
import { copyToClipboard } from '@/lib/clipboard';
import { collectDescendantIds } from '@/lib/issue-hierarchy';
import { buildIssueHref } from '@/lib/issue-nav';
import { getBranchName } from '@/lib/issue-utils';
import { pickableLabels } from '@/lib/labels';
import { MAX_RICH_TEXT_LENGTH } from '@/lib/rich-text-limit';
import { toast } from '@/lib/toast';
import { cn, TOUCH_TARGET } from '@/lib/utils';
import { isOffTeam, isTeamRolePending } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';
import type { IssueDetail, IssueLabel, IssueUser, WorkflowState } from '@/types/issues';
import { ActivityTimeline } from './activity-timeline';
import { AiInsights } from './ai-insights';
import { CommentThread } from './comment-thread';
import { FileAttachments } from './file-attachments';
import { IssuePicker } from './issue-picker';
import { IssueReactionBar } from './issue-reaction-bar';
import { IssueReminderChip } from './issue-reminder-chip';
import type { OpenProperty } from './issue-row';
import { PullRequestsSection } from './pull-requests-section';
import { RelationsSection } from './relations-section';
import { isIssueSnoozed } from './snooze-presets';
import { SubIssueList } from './sub-issue-list';

/**
 * Where the content is rendered.
 *
 * `page` — the `/issue/[id]` route: a centred column with the properties in a
 * right-hand rail, which is what a *destination* for an issue should look like.
 * `panel` — the overlay opened from a list: one narrow column, because 480px
 * cannot carry two.
 *
 * Both share this component. The route used to mount the overlay panel itself,
 * so navigating to an issue URL produced a 480px sheet floating over an empty
 * canvas with two thirds of the window blank.
 */
export type IssueDetailLayout = 'page' | 'panel';

export interface IssueDetailContentProps {
  issue: IssueDetail;
  labels: IssueLabel[];
  layout: IssueDetailLayout;
  /** Called when a popover opened through `openProperty` closes, so the next shortcut press re-opens it. */
  onPropertyClose?: () => void;
  onUpdate: (id: string, patch: Record<string, unknown>) => void;
  /** Property popover to open programmatically (full-page keyboard shortcuts). */
  openProperty?: OpenProperty;
  states: WorkflowState[];
  users: IssueUser[];
}

/** How long typing has to pause before a description the live document lacks is saved. */
const DESC_SAVE_IDLE_MS = 3_000;

type DiscussionTab = 'comments' | 'activity';

/**
 * Title, properties, description and every issue subsection, laid out for
 * either the full page or the overlay panel.
 */
export const IssueDetailContent = observer(function IssueDetailContent({
  issue,
  states,
  users,
  labels,
  layout,
  onPropertyClose,
  onUpdate,
  openProperty: requestedProperty = null,
}: IssueDetailContentProps) {
  const t = useTranslations();
  const { workspace } = useParams<{ workspace: string }>();
  const { formatDate } = useFormatters();
  const { userStore, teamStore, issueStore } = useStore();
  // A public team's issue, seen from outside the team. The server lets workspace
  // members read all of it and guests only what is synced to them, and refuses
  // both every write. Nothing is offered until it is known which of these it is.
  const readOnly = isOffTeam(issue.teamId) || isTeamRolePending(issue.teamId);
  const { isGuest } = useOrgRole();
  const openProperty = readOnly ? null : requestedProperty;
  useReadIssueNotifications(issue.id);
  const currentUserId = userStore.currentUser?.id;
  const currentUserName = userStore.currentUser?.displayName ?? t('issueDetail.defaultUserName');
  const mentionUsers = useMemo(() => users.map(u => ({ id: u.id, label: u.displayName })), [users]);
  // observer() tracks issueStore.all reads reactively; plain map is correct here.
  const mentionIssues = issueStore.all.map(i => ({ id: i.id, label: i.identifier, sub: i.title }));
  // Resolve estimation type from team so the correct scale displays
  const estimationType = teamStore.findById(issue.teamId)?.issueEstimationType ?? 'notUsed';

  const [editingTitle, setEditingTitle] = useState(false);
  // Saves only what was typed: an untouched field must not write its stale seed
  // back over a collaborator's rename.
  const titleField = useSeededField(issue.title);
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState('');
  // The user changed `descDraft` and it has not been saved.
  const descDirtyRef = useRef(false);
  const descBase = useUnsyncedBase();
  const lastDescSaveRef = useRef<ReturnType<typeof descBase.take>>(null);
  /** Saves the draft through the live document; unset when it has to be done here. */
  const saveLiveDescRef = useRef<EditorChange['saveNow']>(undefined);
  const descNeedsSaveRef = useRef(false);
  const descTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [branchCopied, setBranchCopied] = useState(false);
  const [tab, setTab] = useState<DiscussionTab>('comments');
  const titleRef = useRef<HTMLTextAreaElement>(null);

  // Tracks the previously-rendered issue id so the effect below can tell an
  // actual issue switch apart from an in-place field update on the same
  // issue (e.g. a collaborator's edit arriving over WS).
  const prevIssueIdRef = useRef<string | null>(null);

  // Reset the description draft when switching issues, and refresh it while the
  // user ISN'T editing when the same issue's description changes underneath us
  // (e.g. a collaborator's edit). The title follows `useSeededField`.
  // Two failure modes this balances:
  //  - Resetting on every render of the `issue` object (rebuilt on every
  //    pool change since callers pass a literal / observer() re-renders on
  //    any store change) would wipe in-progress typing on every unrelated
  //    property change — the original bug, fixed by keying off `issue.id`.
  //  - But keying ONLY off `issue.id` means a collaborator's incoming
  //    description change while the panel stays open on the same issue never
  //    refreshes the draft: clicking to edit later shows a stale value, and
  //    blurring can stomp the collaborator's change right back.
  // Switching issues (by id) always resets the drafts and collapses the
  // description editor, regardless of any in-flight edit for the issue
  // being left, so the collab provider remounts for the new document room.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed off the issue's id and description only
  useEffect(() => {
    const switchedIssue = prevIssueIdRef.current !== issue.id;
    prevIssueIdRef.current = issue.id;

    if (switchedIssue) {
      titleField.reset();
      setEditingTitle(false);
      // Collapse the description editor when switching issues so the collab
      // provider is remounted for the correct document room.
      setEditingDesc(false);
      descDirtyRef.current = false;
      lastDescSaveRef.current = null;
      descNeedsSaveRef.current = false;
      descBase.reset();
    }
    // An open but untouched editor may follow: it has nothing to lose.
    if (switchedIssue || !descDirtyRef.current) {
      setDescDraft(issue.description ?? '');
    }
  }, [issue.id, issue.description]);

  const assignee = users.find(u => u.id === issue.assigneeId);
  const isPage = layout === 'page';
  // `IssueDetail` is the narrow list-row shape; the fields only the detail view
  // shows (milestone, branch) come straight off the store row.
  const storeRow = issueStore.findById(issue.id);
  const snoozedUntilAt = storeRow?.snoozedUntilAt ?? null;
  const branchName = storeRow?.branchName ?? getBranchName(issue.identifier, issue.title);

  const copyBranchName = () => {
    void copyToClipboard(branchName).then(ok => {
      if (!ok) {
        toast.error(t('issueDetail.properties.copyFailed'));
        return;
      }
      setBranchCopied(true);
      setTimeout(() => setBranchCopied(false), 1500);
    });
  };

  const saveTitle = () => {
    const next = titleField.value.trim();
    if (titleField.finish() && next && next !== issue.title) {
      onUpdate(issue.id, { title: next });
    }
    setEditingTitle(false);
  };

  const commitDesc = () => {
    clearTimeout(descTimerRef.current);
    if (!descDirtyRef.current) {
      return;
    }
    descDirtyRef.current = false;
    const stored = issue.description ?? '';
    if (descDraft === stored) {
      return;
    }
    if (lastDescSaveRef.current?.base === stored) {
      // The previous save was refused and rolled back.
      lastDescSaveRef.current.undo();
    }
    // Only the server knows what else was stored, and does not overwrite it.
    // A text that is too long is sent from here, for its error message.
    if (
      !descNeedsSaveRef.current &&
      descDraft.length <= MAX_RICH_TEXT_LENGTH &&
      saveLiveDescRef.current?.()
    ) {
      return;
    }
    descNeedsSaveRef.current = false;
    const save = descBase.take(descDraft);
    lastDescSaveRef.current = save;
    onUpdate(issue.id, {
      description: descDraft || null,
      ...(save && { [save.onlyIfLate ? 'descriptionLateBase' : 'descriptionBase']: save.base }),
    });
  };
  const saveDesc = () => {
    commitDesc();
    descNeedsSaveRef.current = false;
    descBase.reset();
    lastDescSaveRef.current = null;
    setEditingDesc(false);
  };

  // Leaving the window (another tab, a native file chooser) keeps the editor
  // open, so it has to save here: the user may never come back to blur it.
  const commitDescRef = useRef(commitDesc);
  commitDescRef.current = commitDesc;
  // So does leaving without a blur, which an element that is removed never gets:
  // the browser's Back button, or another issue in the same panel. The commit has
  // to be the one of the issue being left, hence set after the cleanup has run.
  const leaveRef = useRef(commitDesc);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the issue is left
  useEffect(() => () => leaveRef.current(), [issue.id]);
  useEffect(() => {
    leaveRef.current = () => {
      commitDesc();
      if (editingTitle) {
        saveTitle();
      }
    };
  });
  useLeavePage(() => leaveRef.current());
  useEffect(() => {
    if (!editingDesc) {
      return;
    }
    const onWindowBlur = () => commitDescRef.current();
    window.addEventListener('blur', onWindowBlur);
    return () => window.removeEventListener('blur', onWindowBlur);
  }, [editingDesc]);

  const titleClass = cn(
    'break-words text-left font-semibold leading-snug tracking-tight text-foreground',
    isPage ? 'text-2xl' : 'text-xl',
  );
  const title = readOnly ? (
    <span className={cn(titleClass, 'block')}>{issue.title}</span>
  ) : editingTitle ? (
    <textarea
      aria-label={t('issueDetail.createModal.titlePlaceholder')}
      className={cn(
        'field-sizing-content block w-full resize-none break-words bg-transparent font-semibold leading-snug tracking-tight text-foreground outline-none',
        isPage ? 'text-2xl' : 'text-xl',
      )}
      onBlur={saveTitle}
      onChange={e => {
        e.target.value = e.target.value.replace(/\s*\n+\s*/g, ' ');
        titleField.inputProps.onChange(e);
      }}
      onFocus={titleField.inputProps.onFocus}
      onKeyDown={e => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          saveTitle();
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          titleField.reset();
          titleField.finish();
          setEditingTitle(false);
        }
      }}
      ref={titleRef}
      rows={1}
      value={titleField.value}
    />
  ) : (
    <button
      className={cn(titleClass, 'cursor-text')}
      onClick={() => {
        setEditingTitle(true);
        setTimeout(() => titleRef.current?.focus(), 20);
      }}
      type="button"
    >
      {issue.title}
    </button>
  );

  const snoozedBadge = isIssueSnoozed(snoozedUntilAt) ? (
    <div>
      <Badge
        data-testid="issue-snoozed-badge"
        title={t('issues.snooze.snoozedUntil', { date: formatDate(snoozedUntilAt ?? '') })}
        tone="muted"
      >
        {t('issues.snooze.snoozedBadge')}
      </Badge>
    </div>
  ) : null;

  const labelClass = cn('text-muted-foreground', isPage && 'max-lg:hidden');
  const closeOpened = onPropertyClose;

  const parentId = storeRow?.parentId ?? null;
  const parentIssue = parentId ? issueStore.findById(parentId) : null;
  // A parent can't be the issue itself or anything beneath it (a loop); the
  // server refuses those too.
  // A `computed`, not a memo on `pool.size`: re-parenting changes the answer
  // without changing the size, and typing in here must not re-walk the pool.
  const parentExcluded = useMemo(
    () => computed(() => collectDescendantIds(issueStore.pool.values(), issue.id)),
    [issue.id, issueStore],
  ).get();
  const parentField = (
    <div className="flex min-w-0 items-center gap-1">
      {parentIssue && (
        <Link
          className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-xs hover:bg-accent"
          href={buildIssueHref(workspace, parentIssue.id)}
          title={parentIssue.title}
        >
          <CornerLeftUp className="h-3 w-3 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-mono text-muted-foreground">{parentIssue.identifier}</span>
          <span className="max-w-[10rem] truncate text-foreground-secondary">
            {parentIssue.title}
          </span>
        </Link>
      )}
      {!readOnly && (
        <IssuePicker
          align="right"
          excludeId={issue.id}
          excludeIds={parentExcluded}
          onSelect={picked => onUpdate(issue.id, { parentId: picked.id })}
          triggerChildren={
            parentIssue ? (
              <Pencil className="h-3 w-3 text-muted-foreground" />
            ) : (
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <CornerLeftUp className="h-3 w-3" />
                {t('issueDetail.properties.setParent')}
              </span>
            )
          }
          triggerClassName={cn('rounded px-1 py-0.5 hover:bg-accent', TOUCH_TARGET)}
          triggerTitle={t(
            parentIssue
              ? 'issueDetail.properties.changeParent'
              : 'issueDetail.properties.setParent',
          )}
        />
      )}
      {parentIssue && !readOnly && (
        <button
          aria-label={t('issueDetail.properties.removeParent')}
          className={cn(
            'shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground',
            TOUCH_TARGET,
          )}
          onClick={() => onUpdate(issue.id, { parentId: null })}
          title={t('issueDetail.properties.removeParent')}
          type="button"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  );

  const properties = (
    <div
      className={cn(
        'grid grid-cols-[auto_1fr] items-center gap-x-4 text-sm',
        isPage ? 'gap-y-3' : 'gap-y-2',
        // Below lg the page's rail would push the description a full screen
        // down (ten label/value rows), so it collapses to a wrapped row of
        // compact chips: the pickers already render as icon+value triggers.
        isPage && 'max-lg:flex max-lg:flex-wrap max-lg:gap-x-1 max-lg:gap-y-1',
      )}
      data-testid="issue-properties"
    >
      {/* `disabled` reaches every picker's trigger; `contents` keeps them grid items. */}
      <fieldset className="contents" disabled={readOnly}>
        <span className={labelClass}>{t('issueDetail.properties.status')}</span>
        <StatusSelect
          forceOpen={openProperty === 'status'}
          onChange={stateId => onUpdate(issue.id, { stateId })}
          onClose={closeOpened}
          states={states}
          value={issue.stateId}
        />

        <span className={labelClass}>{t('issueDetail.properties.priority')}</span>
        <div className="flex min-w-0 items-center gap-1.5">
          <PrioritySelect
            forceOpen={openProperty === 'priority'}
            onChange={priority => onUpdate(issue.id, { priority })}
            onClose={closeOpened}
            value={issue.priority}
          />
          <span className="truncate text-xs text-muted-foreground">
            {t(priorityLabelKey(issue.priority))}
          </span>
        </div>

        <span className={labelClass}>{t('issueDetail.properties.assignee')}</span>
        <div className="flex min-w-0 items-center gap-1.5">
          <AssigneeSelect
            forceOpen={openProperty === 'assignee'}
            onChange={assigneeId => onUpdate(issue.id, { assigneeId })}
            onClose={closeOpened}
            users={users}
            value={issue.assigneeId}
          />
          <span className="truncate text-xs text-muted-foreground">
            {assignee?.displayName ?? t('issueDetail.properties.noAssignee')}
          </span>
        </div>

        <span className={labelClass}>{t('issueDetail.properties.labels')}</span>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <LabelSelect
            forceOpen={openProperty === 'label'}
            labels={pickableLabels(
              labels,
              [issue.teamId],
              issue.labels.map(l => l.id),
            )}
            onChange={labelIds => onUpdate(issue.id, { labelIds })}
            onClose={closeOpened}
            showNames
            teamId={issue.teamId}
            value={issue.labels.map(l => l.id)}
          />
        </div>

        <span className={labelClass}>{t('issueDetail.properties.project')}</span>
        <ProjectSelect
          forceOpen={openProperty === 'project'}
          label={isPage ? t('issueDetail.properties.project') : undefined}
          labelBelowLg={isPage}
          onChange={projectId =>
            // A milestone belongs to its project, so moving projects clears it.
            onUpdate(issue.id, { projectId, projectMilestoneId: null })
          }
          onClose={closeOpened}
          value={issue.projectId ?? null}
        />

        {/* Milestone — only meaningful once the issue is in a project */}
        {issue.projectId && (
          <>
            <span className={labelClass}>{t('issueDetail.properties.milestone')}</span>
            <MilestoneSelect
              onChange={projectMilestoneId => onUpdate(issue.id, { projectMilestoneId })}
              projectId={issue.projectId}
              value={storeRow?.projectMilestoneId ?? null}
            />
          </>
        )}

        <span className={labelClass}>{t('issueDetail.properties.cycle')}</span>
        <div className="flex min-w-0 items-center gap-1.5">
          <CycleSelect
            forceOpen={openProperty === 'cycle'}
            label={isPage ? t('issueDetail.properties.cycle') : undefined}
            labelBelowLg={isPage}
            onChange={cycleId => onUpdate(issue.id, { cycleId })}
            onClose={closeOpened}
            teamId={issue.teamId}
            value={issue.cycleId ?? null}
          />
        </div>

        <span className={labelClass}>{t('issueDetail.properties.parent')}</span>
        {parentField}

        <span className={labelClass}>{t('issueDetail.properties.startDate')}</span>
        <DueDatePicker
          iconBelowLg={isPage}
          kind="start"
          labelBelowLg={isPage ? t('issueDetail.properties.startDate') : undefined}
          max={issue.dueDate?.slice(0, 10)}
          onChange={startDate => onUpdate(issue.id, { startDate })}
          tone="neutral"
          value={issue.startDate}
        />

        <span className={labelClass}>{t('issueDetail.properties.dueDate')}</span>
        <div className="flex min-w-0 items-center gap-1.5">
          <DueDatePicker
            forceOpen={openProperty === 'dueDate'}
            iconBelowLg={isPage}
            labelBelowLg={isPage ? t('issueDetail.properties.dueDate') : undefined}
            min={issue.startDate?.slice(0, 10)}
            onChange={dueDate => onUpdate(issue.id, { dueDate })}
            onClose={closeOpened}
            stateType={states.find(st => st.id === issue.stateId)?.type}
            value={issue.dueDate}
          />
        </div>

        {/* Estimate — only shown when the team uses estimation */}
        {estimationType !== 'notUsed' && (
          <>
            <span className={labelClass}>{t('issueDetail.properties.estimate')}</span>
            <EstimatePicker
              estimationType={estimationType}
              forceOpen={openProperty === 'estimate'}
              iconBelowLg={isPage}
              labelBelowLg={isPage ? t('issueDetail.properties.estimate') : undefined}
              onChange={estimate => onUpdate(issue.id, { estimate })}
              onClose={closeOpened}
              value={issue.estimate}
            />
          </>
        )}
      </fieldset>

      {/* Branch name — derived until the server assigns one */}
      <span className={labelClass}>{t('issueDetail.properties.branch')}</span>
      <div className={cn('flex min-w-0 items-center gap-1', isPage && 'max-lg:hidden')}>
        <code
          className="min-w-0 truncate font-mono text-xs text-foreground-secondary"
          data-testid="issue-branch-name"
          title={branchName}
        >
          {branchName}
        </code>
        <button
          aria-label={t('issues.copyBranchName')}
          className={cn(
            'shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground',
            TOUCH_TARGET,
          )}
          onClick={copyBranchName}
          title={t('issues.copyBranchName')}
          type="button"
        >
          {branchCopied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
        </button>
      </div>
    </div>
  );

  const description = (
    <div>
      <p className="mb-1 text-xs font-medium text-muted-foreground">
        {t('issueDetail.description')}
      </p>
      {readOnly ? (
        isEmptyRichText(issue.description ?? '') ? (
          <p className="text-sm text-muted-foreground">{t('issueDetail.noDescription')}</p>
        ) : (
          <TipTapEditor
            className="text-sm"
            content={issue.description ?? ''}
            readOnly
            showToolbar={false}
          />
        )
      ) : editingDesc ? (
        <div className="rounded-md border border-brand bg-transparent p-2 transition-colors">
          <TipTapEditor
            ariaLabel={t('issueDetail.description')}
            autofocus="end"
            className="text-sm"
            collabDocId={`issue:${issue.id}`}
            collabUserName={currentUserName}
            content={descDraft}
            mentionIssues={mentionIssues}
            mentionUsers={mentionUsers}
            onBlur={saveDesc}
            onChange={(html, change) => {
              // Somebody else's edit is theirs to save, but belongs in mine.
              if (change.remote && !descDirtyRef.current) {
                return;
              }
              descDirtyRef.current = true;
              if (descBase.note(change, issue.description ?? '')) {
                descNeedsSaveRef.current = true;
              }
              saveLiveDescRef.current = change.synced ? change.saveNow : undefined;
              setDescDraft(html);
              // What the live document has, the server saves by itself.
              if (!change.synced) {
                clearTimeout(descTimerRef.current);
                descTimerRef.current = setTimeout(() => commitDescRef.current(), DESC_SAVE_IDLE_MS);
              }
            }}
            placeholder={t('issueDetail.descriptionPlaceholderFull')}
            readOnly={false}
            showToolbar={true}
            uploadIssueId={issue.id}
          />
        </div>
      ) : (
        // biome-ignore lint/a11y/noStaticElementInteractions: pointer shortcut for the button below, which keyboards and screen readers use
        // biome-ignore lint/a11y/useKeyWithClickEvents: same
        <div
          className="relative w-full cursor-text rounded-md p-2 text-left transition-colors hover:bg-accent/50"
          onClick={e => {
            // Links and checkboxes in the text keep their own meaning.
            if (!(e.target as HTMLElement).closest('a, label, input, summary')) {
              setEditingDesc(true);
            }
          }}
        >
          <button
            className="sr-only focus:not-sr-only focus:absolute focus:right-1 focus:top-1 focus:z-10 focus:rounded focus:border focus:border-border focus:bg-popover focus:px-2 focus:py-1 focus:text-xs"
            type="button"
          >
            {t('issueDetail.editDescription')}
          </button>
          {/* An issue with no description used to render a blank clickable box:
              the read-only editor does not run the Placeholder extension, so
              there was nothing to say the area was writable. */}
          {isEmptyRichText(descDraft) ? (
            <span className="text-sm text-muted-foreground">
              {t('issueDetail.descriptionPlaceholder')}
            </span>
          ) : (
            <TipTapEditor
              className="text-sm"
              content={descDraft}
              onTaskToggle={html =>
                onUpdate(issue.id, {
                  description: html,
                  descriptionBase: issue.description ?? '',
                })
              }
              readOnly={true}
              showToolbar={false}
            />
          )}
        </div>
      )}
    </div>
  );

  /**
   * Comments and Activity as tabs rather than two stacked sections.
   *
   * Activity was the last section of a long scroll, so it was effectively
   * invisible; and both carried their own hand-rolled heading, adding two more
   * header treatments to a screen that already had four.
   */
  const discussion = (
    <div>
      <div className="mb-3 flex items-center justify-between">
        <SegmentedControl
          onChange={setTab}
          options={[
            { label: t('issueDetail.comments.title'), value: 'comments' },
            { label: t('issueDetail.activity.title'), value: 'activity' },
          ]}
          value={tab}
        />
      </div>
      {tab === 'comments' ? (
        <CommentThread
          currentUserId={currentUserId}
          issueId={issue.id}
          mentionIssues={mentionIssues}
          mentionUsers={mentionUsers}
          readOnly={readOnly}
          teamId={issue.teamId}
        />
      ) : (
        <ActivityTimeline issueId={issue.id} refetchKey={storeRow?.updatedAt} />
      )}
    </div>
  );

  // A guest outside the team may not read these, so asking would only fail.
  const sections =
    isGuest && readOnly ? null : (
      <>
        <IssueReactionBar currentUserId={currentUserId} issueId={issue.id} readOnly={readOnly} />
        {!readOnly && <AiInsights issueId={issue.id} />}
        <SubIssueList parentIssueId={issue.id} readOnly={readOnly} />
        <RelationsSection issueId={issue.id} readOnly={readOnly} />
        <PullRequestsSection issueId={issue.id} />
        <FileAttachments issueId={issue.id} readOnly={readOnly} />
        {discussion}
      </>
    );

  const notice = (
    <TeamReadOnlyNotice className="rounded-md border border-border" teamId={issue.teamId} />
  );
  const customFields = (
    <fieldset className="contents" disabled={readOnly}>
      <CustomFieldsEditor issueId={issue.id} teamId={issue.teamId} />
    </fieldset>
  );

  if (isPage) {
    return (
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-8 lg:flex-row lg:gap-12">
        {/* Below lg the column dissolves (`contents`) so the title, then the
            property rail, then the body can be ordered as siblings: otherwise
            status/assignee/priority landed after the entire comment thread. */}
        <div className="contents lg:flex lg:min-w-0 lg:flex-1 lg:flex-col lg:gap-6">
          <div className="order-[-2] flex flex-col gap-6 lg:order-none">
            {notice}
            {/* The full page needs a document heading; the panel is a dialog. */}
            <h1 className="m-0 text-base font-normal">{title}</h1>
            {snoozedBadge}
            <IssueReminderChip issueId={issue.id} />
          </div>
          {description}
          {sections}
        </div>
        {/* Sticky so the properties stay reachable while reading a long
            description or comment thread — the panel had to scroll them away. */}
        <aside className="order-[-1] w-full shrink-0 lg:sticky lg:top-8 lg:order-none lg:w-72 lg:self-start">
          <div className="flex flex-col gap-6">
            {properties}
            {customFields}
          </div>
        </aside>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 p-5">
      {notice}
      {title}
      {snoozedBadge}
      <IssueReminderChip issueId={issue.id} />
      {properties}
      {customFields}
      {description}
      {sections}
    </div>
  );
});

/**
 * Whether a TipTap HTML value carries no visible content.
 *
 * TipTap serialises an empty document as `<p></p>`, so `!html` alone reports a
 * description as present when it is not.
 */
function isEmptyRichText(html: string): boolean {
  return html.replace(/<[^>]*>/g, '').trim() === '';
}
