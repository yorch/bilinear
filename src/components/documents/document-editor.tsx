'use client';

import { Archive, ArrowLeft, ChevronRight, MoreHorizontal, Trash2, Undo2 } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DOCUMENT_ARCHIVE_MUTATION,
  DOCUMENT_DELETE_MUTATION,
  DOCUMENT_UNARCHIVE_MUTATION,
  DOCUMENT_UPDATE_MUTATION,
} from '@/components/documents/document-mutations';
import { createSaveQueue, type SaveStatus } from '@/components/documents/document-save-queue';
import type { MentionItem } from '@/components/editor/mention-list';
import type { EditorChange } from '@/components/editor/tiptap-editor';
import { TipTapEditor } from '@/components/editor/tiptap-editor.lazy';
import { useUnsyncedBase } from '@/components/editor/use-unsynced-base';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { POPOVER_ITEM_CLASS, SelectPopover } from '@/components/ui/select-popover';
import { useLeavePage } from '@/hooks/use-leave-page';
import { useOrgRole } from '@/hooks/use-org-role';
import { useTranslations } from '@/hooks/use-translations';
import { gqlMutate } from '@/lib/graphql';
import { toast } from '@/lib/toast';
import { TransactionQueue } from '@/lib/transaction-queue';
import { cn, TOUCH_TARGET_SQUARE } from '@/lib/utils';
import { canWriteToTeam, isTeamRolePending } from '@/lib/viewer-team-roles';
import { useStore } from '@/providers/store-provider';

interface DocumentEditorProps {
  documentId: string;
}

export const DocumentEditor = observer(function DocumentEditor({
  documentId,
}: DocumentEditorProps) {
  const { documentStore, projectStore, teamStore, userStore } = useStore();
  const { isGuest } = useOrgRole();
  const t = useTranslations();
  const router = useRouter();
  const { workspace } = useParams<{ workspace: string }>();
  const txQueue = useMemo(() => new TransactionQueue(), []);
  const [pendingAction, setPendingAction] = useState<'archive' | 'delete' | null>(null);

  const mentionUsers: MentionItem[] = userStore.all.map(u => ({ id: u.id, label: u.displayName }));

  const currentUserName = userStore.currentUser?.displayName ?? t('documents.defaultUserName');

  const doc = documentStore.findById(documentId);

  // Controlled local title — initialised from store, updated on remote sync.
  const [localTitle, setLocalTitle] = useState(doc?.title ?? '');
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [restoring, setRestoring] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);

  const contentBase = useUnsyncedBase();

  // One queue, two independent debounced fields. Flushed (not dropped) on
  // unmount so leaving the page inside the debounce window keeps the edit.
  const saveQueue = useMemo(
    () =>
      createSaveQueue({
        onStatus: setSaveStatus,
        send: (field, value, callbacks) => {
          const save = field === 'content' ? contentBase.take(value) : null;
          const prior = documentStore.findById(documentId)?.content;
          if (field === 'content') {
            // What the next edit starts from, also before the echo is here.
            documentStore.optimisticUpdate(documentId, { content: value });
          }
          txQueue.enqueue(
            DOCUMENT_UPDATE_MUTATION,
            {
              id: documentId,
              input: {
                [field]: value,
                ...(save && !save.onlyIfLate && { contentBase: save.base }),
              },
            },
            {
              ...callbacks,
              onError: () => {
                save?.undo();
                if (field === 'content' && documentStore.findById(documentId)?.content === value) {
                  documentStore.optimisticUpdate(documentId, { content: prior });
                }
                callbacks.onError();
              },
            },
            save?.onlyIfLate ? { lateInput: { contentBase: save.base } } : undefined,
          );
        },
      }),
    [contentBase, documentId, documentStore, txQueue],
  );

  useEffect(
    () => () => {
      saveQueue.flush();
      contentBase.reset();
    },
    [contentBase, saveQueue],
  );

  useLeavePage(() => saveQueue.flush());

  // Sync title from the store when a remote update arrives — but never over a
  // local edit that is still waiting to be saved OR sent and unacknowledged, or
  // the echo of an earlier save would overwrite what the user has typed since.
  useEffect(() => {
    if (doc?.title !== undefined && !saveQueue.isDirty('title')) {
      setLocalTitle(doc.title);
    }
  }, [doc?.title, saveQueue]);

  // A freshly created document is "Untitled": put the caret in the title with
  // the placeholder text selected so the user can type straight away.
  const autoFocusedRef = useRef(false);
  const isFresh = !!doc && !doc.content && doc.title === t('documents.untitled');
  useEffect(() => {
    if (isFresh && !autoFocusedRef.current && titleRef.current) {
      autoFocusedRef.current = true;
      titleRef.current.focus();
      titleRef.current.select();
    }
  }, [isFresh]);

  // Auto-grow the title textarea (long titles wrap instead of clipping).
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the text changes
  useEffect(() => {
    const el = titleRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [localTitle]);

  // An editor without a live document follows the stored text whenever it is not
  // focused, so it must not get to see one that lacks edits still on their way.
  const shownContentRef = useRef(doc?.content);
  if (!saveQueue.isDirty('content')) {
    shownContentRef.current = doc?.content;
  }

  const handleContentChange = useCallback(
    (html: string, change: EditorChange) => {
      // Somebody else's edit is theirs to save, but belongs in a save of mine.
      if (change.remote && !saveQueue.hasPending('content')) {
        return;
      }
      const stored = documentStore.findById(documentId)?.content ?? '';
      if (contentBase.note(change, stored) || saveQueue.hasPending('content')) {
        saveQueue.schedule('content', html);
      }
    },
    [contentBase, documentId, documentStore, saveQueue],
  );

  const handleTitleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      // Titles are single-line; strip any pasted newlines.
      const title = e.target.value.replace(/\n/g, ' ');
      setLocalTitle(title);
      saveQueue.schedule('title', title);
    },
    [saveQueue],
  );

  if (!doc) {
    return (
      <EmptyState
        action={
          <Button asChild size="sm" variant="outline">
            <Link href={`/${workspace}/docs`}>{t('documents.backToDocs')}</Link>
          </Button>
        }
        className="flex-1"
        title={t('documents.documentNotFound')}
      />
    );
  }

  // Where "back" goes: the owning team's docs list when there is one, else the
  // workspace-wide docs list. Both archive and delete land here too — the store drops the
  // row either way and staying would render "not found" over it.
  const team = doc.teamId ? teamStore.findById(doc.teamId) : null;
  const docsHref = team ? `/${workspace}/team/${team.key}/docs` : `/${workspace}/docs`;

  const isArchived = !!doc.archivedAt;
  const canWrite = !doc.teamId || canWriteToTeam(doc.teamId);
  const readOnly = isArchived || !canWrite;
  // Delete is creator-only on the server.
  const canDelete =
    canWrite && !!userStore.currentUser && doc.creatorId === userStore.currentUser.id;
  // The server refuses a guest archiving or restoring someone else's document.
  const canArchive = canWrite && (canDelete || !isGuest);

  const restore = async () => {
    const { archivedAt } = doc;
    setRestoring(true);
    documentStore.optimisticUpdate(documentId, { archivedAt: null });
    try {
      await gqlMutate(DOCUMENT_UNARCHIVE_MUTATION, { id: documentId });
    } catch {
      documentStore.optimisticUpdate(documentId, { archivedAt });
      toast.error(t('documents.restoreFailed'));
    } finally {
      setRestoring(false);
    }
  };

  const runAction = async (action: 'archive' | 'delete') => {
    // Archiving keeps the document, so pending edits are sent with it. Pending
    // edits are only dropped once a delete has actually succeeded.
    if (action === 'archive') {
      saveQueue.flush();
    }
    try {
      await gqlMutate(action === 'archive' ? DOCUMENT_ARCHIVE_MUTATION : DOCUMENT_DELETE_MUTATION, {
        id: documentId,
      });
      if (action === 'delete') {
        saveQueue.cancel();
      }
      toast.success(
        action === 'archive' ? t('documents.documentArchived') : t('documents.documentDeleted'),
      );
      router.push(docsHref);
    } catch {
      toast.error(
        action === 'archive' ? t('documents.archiveFailed') : t('documents.deleteFailed'),
      );
    }
  };

  // Nested pages show their trail (Docs › Parent › Child). Each ancestor links to
  // itself, and a project document names its project first.
  const ancestors = documentStore.getAncestors(documentId);
  const project = doc.projectId ? projectStore.findById(doc.projectId) : null;

  const crumbClass = 'truncate text-xs text-muted-foreground hover:text-foreground';

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <PageHeader
        actions={
          <div className="flex items-center gap-2">
            <span
              aria-live="polite"
              className="text-xs text-muted-foreground"
              data-testid="document-save-status"
            >
              {saveStatus === 'saving' && t('documents.saving')}
              {saveStatus === 'saved' && t('documents.saved')}
              {saveStatus === 'error' && (
                <button
                  className="text-danger-subtle-foreground underline"
                  onClick={() => saveQueue.retry()}
                  type="button"
                >
                  {t('documents.saveFailed')}
                </button>
              )}
            </span>
            {(isArchived ? canDelete : canArchive) && (
              <SelectPopover
                align="right"
                panelClassName="min-w-[160px] py-1"
                triggerChildren={<MoreHorizontal className="h-4 w-4" />}
                triggerClassName={cn(
                  'flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground-secondary',
                  TOUCH_TARGET_SQUARE,
                )}
                triggerTitle={t('documents.moreActions')}
              >
                {close => (
                  <>
                    {!isArchived && canArchive && (
                      <button
                        className={cn(POPOVER_ITEM_CLASS, 'text-foreground-secondary')}
                        onClick={() => {
                          close();
                          setPendingAction('archive');
                        }}
                        type="button"
                      >
                        <Archive className="h-3.5 w-3.5" />
                        {t('documents.archive')}
                      </button>
                    )}
                    {canDelete && (
                      <button
                        className={cn(POPOVER_ITEM_CLASS, 'text-danger-subtle-foreground')}
                        onClick={() => {
                          close();
                          setPendingAction('delete');
                        }}
                        type="button"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        {t('common.delete')}
                      </button>
                    )}
                  </>
                )}
              </SelectPopover>
            )}
          </div>
        }
        leading={
          <Link
            aria-label={t('documents.backToDocs')}
            className={cn(
              'flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground-secondary',
              TOUCH_TARGET_SQUARE,
            )}
            href={docsHref}
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
        }
        title={
          <nav aria-label={t('documents.breadcrumb')} className="flex min-w-0 items-center gap-1">
            {/* Below sm only the document title stays: the back arrow already
                leads to Docs, and the full trail pushed the actions onto
                their own row. */}
            {team && (
              <>
                <Link
                  className={cn(crumbClass, 'max-sm:hidden')}
                  href={`/${workspace}/team/${team.key}`}
                >
                  {team.name}
                </Link>
                <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground max-sm:hidden" />
              </>
            )}
            {project && (
              <>
                <Link
                  className={cn(crumbClass, 'max-sm:hidden')}
                  href={`/${workspace}/project/${project.slugId}`}
                >
                  {project.name}
                </Link>
                <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground max-sm:hidden" />
              </>
            )}
            <Link className={cn(crumbClass, 'max-sm:hidden')} href={docsHref}>
              {t('nav.docs')}
            </Link>
            <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground max-sm:hidden" />
            {ancestors.map(ancestor => (
              <span className="contents" key={ancestor.id}>
                <Link
                  className={cn(crumbClass, 'max-sm:hidden')}
                  href={`/${workspace}/docs/${ancestor.id}`}
                >
                  {ancestor.title || t('documents.untitled')}
                </Link>
                <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground max-sm:hidden" />
              </span>
            ))}
            <span aria-current="page" className="truncate">
              {localTitle || t('documents.untitled')}
            </span>
          </nav>
        }
      />
      {isArchived && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-warning-subtle px-4 py-2 text-sm text-warning-subtle-foreground md:px-8"
          role="status"
        >
          <span>{t('documents.archivedNotice')}</span>
          {canArchive && (
            <Button disabled={restoring} onClick={() => void restore()} size="sm" variant="outline">
              <Undo2 className="h-3.5 w-3.5" />
              {t('common.restore')}
            </Button>
          )}
        </div>
      )}
      {!canWrite && !(doc.teamId && isTeamRolePending(doc.teamId)) && (
        <p
          className="border-b border-border bg-muted/50 px-4 py-2 text-sm text-foreground-secondary md:px-8"
          role="note"
        >
          {team ? t('documents.viewOnly', { team: team.name }) : t('documents.viewOnlyNoTeam')}
        </p>
      )}
      <div className="flex-1 overflow-y-auto" ref={bodyRef}>
        <div className="mx-auto w-full max-w-3xl px-4 py-4 md:px-8">
          <textarea
            aria-label={t('documents.titleLabel')}
            className="w-full resize-none overflow-hidden border-b border-border bg-transparent pb-3 text-2xl font-bold leading-tight text-foreground outline-none placeholder:text-muted-foreground"
            onChange={handleTitleChange}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                bodyRef.current?.querySelector<HTMLElement>('.ProseMirror')?.focus();
              }
            }}
            placeholder={t('documents.untitled')}
            readOnly={readOnly}
            ref={titleRef}
            rows={1}
            value={localTitle}
          />
          <div className="pt-4">
            <TipTapEditor
              ariaLabel={t('documents.bodyLabel')}
              collabDocId={`document:${documentId}`}
              collabUserName={currentUserName}
              content={shownContentRef.current ?? ''}
              mentionUsers={mentionUsers}
              onChange={handleContentChange}
              placeholder={t('documents.startWriting')}
              readOnly={readOnly}
              showToolbar
              uploadDocumentId={documentId}
            />
          </div>
        </div>
      </div>
      <ConfirmDialog
        confirmLabel={pendingAction === 'archive' ? t('documents.archive') : t('common.delete')}
        message={
          pendingAction === 'archive'
            ? t('documents.archiveConfirm', { title: doc.title || t('documents.untitled') })
            : t('documents.deleteConfirm', { title: doc.title || t('documents.untitled') })
        }
        onCancel={() => setPendingAction(null)}
        onConfirm={() => {
          const action = pendingAction;
          setPendingAction(null);
          if (action) {
            void runAction(action);
          }
        }}
        open={pendingAction !== null}
        title={pendingAction === 'archive' ? t('documents.archive') : t('common.delete')}
      />
    </div>
  );
});
