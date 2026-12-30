'use client';

import { CharacterCount } from '@tiptap/extension-character-count';
import { CodeBlockLowlight } from '@tiptap/extension-code-block-lowlight';
import { Collaboration } from '@tiptap/extension-collaboration';
import { CollaborationCaret } from '@tiptap/extension-collaboration-caret';
import { Color } from '@tiptap/extension-color';
import { Highlight } from '@tiptap/extension-highlight';
import { HorizontalRule } from '@tiptap/extension-horizontal-rule';
import { Image } from '@tiptap/extension-image';
import Mention from '@tiptap/extension-mention';
import { Placeholder } from '@tiptap/extension-placeholder';
import { Table } from '@tiptap/extension-table';
import { TableCell } from '@tiptap/extension-table-cell';
import { TableHeader } from '@tiptap/extension-table-header';
import { TableRow } from '@tiptap/extension-table-row';
import { TaskItem } from '@tiptap/extension-task-item';
import { TaskList } from '@tiptap/extension-task-list';
import { TextStyle } from '@tiptap/extension-text-style';
import { type EditorState, Selection, TextSelection } from '@tiptap/pm/state';
import {
  type Content,
  createDocument,
  type Editor,
  EditorContent,
  getHTMLFromFragment,
  useEditor,
} from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
// `common` ships the ~35 most popular grammars (js/ts/py/go/rust/sql/etc)
// rather than `all` (~190 grammars, multi-MB). Covers realistic code-block
// usage in an issue tracker and trims the editor bundle significantly.
import { common, createLowlight } from 'lowlight';
import { type FocusEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { PromptDialog } from '@/components/shared/prompt-dialog';
import { useTranslations } from '@/hooks/use-translations';
import { DEFAULT_YJS_PORT } from '@/lib/collab';
import { MAX_RICH_TEXT_LENGTH } from '@/lib/rich-text-limit';
import { type MergedBlock, mergeBlocks } from '@/lib/rich-text-merge';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { resolveBrowserWsUrl } from '@/lib/ws-url';
import { useCollabConfig } from '@/providers/collab-provider';
import { CollabConnection, type CollabRoom } from './collab-connection';
import { Details, DetailsSummary } from './details-node';
import { EditorToolbar } from './editor-toolbar';
import { EmbedNode } from './embed-node';
import { normalizeLinkHref } from './link-href';
import { blockMarkdownToHtml } from './markdown-paste';
import { type MentionItem, MentionList } from './mention-list';
import { MermaidNode } from './mermaid-node';
import {
  BlockHistory,
  blocksOf,
  followedBlocks,
  holdsUnknown,
  mapCaret,
  mergeTyping,
  occupiedBlocks,
  roomDocument,
  writeMerged,
} from './room-merge';
import { SlashCommands } from './slash-commands';
import { createSuggestionRender } from './suggestion-popup';
import { TaskShortcut } from './task-shortcut';
import { UnsupportedNode } from './unsupported-node';
import { withoutForeign } from './unsupported-schema';
import './tiptap-editor.css';

const lowlight = createLowlight(common);

// Build-time fallbacks. These used to be the ONLY way to configure collab,
// which meant a deployment running a prebuilt image could not enable it at
// all — `next build` inlines NEXT_PUBLIC_* values. The live config now comes
// from `useCollabConfig()` (server-resolved per request, see
// src/lib/collab.ts); these are consulted only when it is unset, so
// build-from-source setups keep working exactly as before.
const BUILD_TIME_COLLAB_ENABLED = process.env.NEXT_PUBLIC_COLLAB_ENABLED === 'true';
const BUILD_TIME_YJS_SERVER_URL = process.env.NEXT_PUBLIC_YJS_SERVER_URL;

/** How this client's caret looks to others; travels over Yjs awareness. */
interface CaretUser {
  color: string;
  /** The colour is light enough that the name on it needs dark ink. */
  ink?: 'dark';
  name: string;
}

// `--cursor-n` in globals.css. Varied per session, not remembered.
const CURSOR_COLOR_COUNT = 10;
const DARK_INK_CURSORS = new Set([5, 6, 7, 8, 10]);

function pickCaretColor(): Omit<CaretUser, 'name'> {
  const n = 1 + Math.floor(Math.random() * CURSOR_COLOR_COUNT);
  return {
    // The caret plugins only accept a literal hex value, so not `var(…)`.
    color: getComputedStyle(document.documentElement).getPropertyValue(`--cursor-${n}`).trim(),
    ink: DARK_INK_CURSORS.has(n) ? 'dark' : undefined,
  };
}

/** Caret + name chip for a remote collaborator (styled in tiptap-editor.css). */
function renderCollabCaret(user: { color?: string; ink?: string; name?: string }): HTMLElement {
  const caret = document.createElement('span');
  caret.classList.add('collaboration-carets__caret');
  caret.style.borderColor = user.color ?? '';
  const label = document.createElement('div');
  label.classList.add('collaboration-carets__label');
  label.style.backgroundColor = user.color ?? '';
  if (user.ink === 'dark') {
    label.dataset.ink = 'dark';
  }
  label.textContent = user.name ?? '';
  caret.append(document.createTextNode('\u2060'), label, document.createTextNode('\u2060'));
  return caret;
}

// Matches the server allow-list in /api/upload (PDFs and SVGs are accepted by
// the endpoint but only raster/vector image formats make sense to embed via
// paste/drop, so we filter client-side too).
const PASTE_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
]);

interface UploadContext {
  documentId?: string;
  issueId?: string;
  projectId?: string;
}

// Module-level paste helpers cannot call useTranslations; the component keeps
// this in sync with the active locale.
const IMAGE_TOO_LARGE_MESSAGE = { current: 'Image is too large' };
const IMAGE_UPLOAD_FAILED_MESSAGE = { current: 'Image upload failed' };

/** Whether the text can still be saved with `more` characters in it. */
const hasRoomFor = (editor: Editor, more: number) =>
  editor.getHTML().length + more <= MAX_RICH_TEXT_LENGTH;

/** The file's name without its extension, as the inserted picture's alt text. */
export function imageAltFromName(name: string): string {
  return name
    .replace(/\.[^.]*$/, '')
    .replace(/[\p{Cc}<>"]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

/**
 * `/api/uploads/[...path]` only serves files that belong to an issue, project or
 * document the caller may see. Without such a parent (the text is not saved yet), or
 * if the upload fails, a small enough image becomes part of the text as a data URL.
 */
async function insertPastedImage(
  file: File,
  editorRef: React.RefObject<Editor | null>,
  ctx: UploadContext,
) {
  if (!PASTE_IMAGE_TYPES.has(file.type) || !editorRef.current) {
    return;
  }

  const alt = imageAltFromName(file.name);
  let uploadFailed = false;
  if (ctx.issueId || ctx.projectId || ctx.documentId) {
    const fd = new FormData();
    fd.append('file', file);
    for (const [name, id] of Object.entries(ctx)) {
      if (id) {
        fd.append(name, id);
      }
    }
    try {
      const res = await fetch('/api/upload', { body: fd, method: 'POST' });
      if (res.ok) {
        const json = (await res.json()) as { url?: string };
        if (json.url) {
          editorRef.current?.chain().focus().setImage({ alt, src: json.url }).run();
          return;
        }
      } else if (
        ((await res.json().catch(() => null)) as { code?: string } | null)?.code ===
        'CONTENT_MISMATCH'
      ) {
        // Not a picture, so embedding it would only show a broken one.
        toast.error(IMAGE_UPLOAD_FAILED_MESSAGE.current);
        return;
      }
      uploadFailed = true;
    } catch {
      // fall through to inline fallback
      uploadFailed = true;
    }
  }

  const refuse = () =>
    // Say why: "too large" is only true of the inline fallback, and when an
    // upload was attempted the real cause is that it failed.
    toast.error(
      uploadFailed ? IMAGE_UPLOAD_FAILED_MESSAGE.current : IMAGE_TOO_LARGE_MESSAGE.current,
    );
  if (file.size > MAX_RICH_TEXT_LENGTH) {
    refuse();
    return;
  }
  const reader = new FileReader();
  reader.onload = e => {
    const src = e.target?.result as string;
    const editor = editorRef.current;
    if (!src || !editor || editor.isDestroyed) {
      return;
    }
    // `<img src="">` and a paragraph around it.
    if (!hasRoomFor(editor, src.length + alt.length + 40)) {
      refuse();
      return;
    }
    editor.chain().focus().setImage({ alt, src }).run();
  };
  reader.readAsDataURL(file);
}

/** Pasted HTML, without what the text cannot take. */
function fitPastedHtml(html: string, editor: Editor | null): string {
  const clean = withoutForeign(html);
  if (!editor || !/<img[^>]+src=["']?data:/i.test(clean) || hasRoomFor(editor, clean.length)) {
    return clean;
  }
  const { body } = new DOMParser().parseFromString(clean, 'text/html');
  for (const image of body.querySelectorAll('img[src^="data:" i]')) {
    image.remove();
  }
  toast.error(IMAGE_TOO_LARGE_MESSAGE.current);
  return body.innerHTML;
}

function uploadImagesFromList(
  files: FileList | null | undefined,
  editorRef: React.RefObject<Editor | null>,
  ctx: UploadContext,
): boolean {
  if (!files || files.length === 0) {
    return false;
  }
  const images = Array.from(files).filter(f => f.type.startsWith('image/'));
  if (images.length === 0) {
    return false;
  }
  for (const file of images) {
    insertPastedImage(file, editorRef, ctx);
  }
  return true;
}

export interface EditorChange {
  /**
   * The text the editor was last given from outside; a new object each time.
   * Only without a live document.
   */
  loaded?: { html: string };
  /**
   * Somebody else's edit, or the text arriving from the live document. Refresh a
   * change that is still waiting to be saved, but there is nothing new to save.
   */
  remote: boolean;
  /**
   * For a text of the live document: has the server save it now, next to whatever
   * else was stored meanwhile. False if it cannot; then the caller has to save.
   */
  saveNow?: () => boolean;
  /**
   * Whether the live document has it too. If not, the text may rest on an
   * outdated copy: save it with the text it started from (`descriptionBase`,
   * `contentBase`) so that the server merges instead of overwriting.
   */
  synced: boolean;
}

export interface TipTapEditorProps {
  /** Accessible name of the text field. */
  ariaLabel?: string;
  /** `'end'` puts the caret after existing content. */
  autofocus?: boolean | 'end';
  className?: string;
  /**
   * When set (format: "issue:<uuid>" or "document:<uuid>") and collaboration
   * is enabled, activates real-time multi-cursor editing via Hocuspocus + YJS
   * (PATTERNS.md §51).
   * The caller must also provide `collabUserName` for the presence cursor.
   */
  collabDocId?: string;
  /** Display name shown in the collaborative cursor label. */
  collabUserName?: string;
  content?: string;
  /** Issues available for #mentions (identifier + title search). */
  mentionIssues?: MentionItem[];
  /** Projects available for ~mentions (name search). */
  mentionProjects?: MentionItem[];
  /** Users available for @mentions */
  mentionUsers?: MentionItem[];
  /**
   * Focus left the editor for somewhere else on the page. Not called while it
   * moves between the editor's own parts (toolbar, link dialog, embed/diagram
   * inputs), nor when the whole window loses focus (a native file chooser).
   */
  onBlur?: () => void;
  /** Not called while the text is read-only, nor for the initial content. */
  onChange?: (html: string, change: EditorChange) => void;
  /** Ctrl/Cmd+Enter. */
  onSubmit?: () => void;
  /**
   * Lets checklist boxes be ticked although the text is `readOnly`; gets the
   * whole text with that box changed.
   */
  onTaskToggle?: (html: string) => void;
  placeholder?: string;
  readOnly?: boolean;
  showToolbar?: boolean;
  /** The same for a document. */
  uploadDocumentId?: string;
  /**
   * Parent issue id for pasted/dropped image uploads. Required for the
   * `/api/upload` path to attach the new File to a parent the caller can
   * see; without it pastes fall back to base64 inline.
   */
  uploadIssueId?: string;
  /** Parent project id for pasted/dropped image uploads. See `uploadIssueId`. */
  uploadProjectId?: string;
}

/** What distinguishes one mention flavour from another. */
interface MentionKind {
  /** Trigger character; also the prefix rendered in the node's label. */
  char: string;
  /** CSS class on the rendered node (styled in tiptap-editor.css). */
  className: string;
  /**
   * Extension name override so several flavours coexist in one editor. Omitted
   * for the user mention so its node type stays the stock `mention`.
   */
  name?: string;
}

const USER_MENTION: MentionKind = { char: '@', className: 'mention' };
const ISSUE_MENTION: MentionKind = { char: '#', className: 'issue-mention', name: 'issueMention' };
const PROJECT_MENTION: MentionKind = {
  char: '~',
  className: 'project-mention',
  name: 'projectMention',
};

/**
 * Build a Mention extension with a React-rendered floating dropdown.
 *
 * Accepts a **ref** instead of a plain array so the `items` callback always
 * reads the latest list — TipTap extensions are created once and cannot be
 * hot-reloaded when props change. One builder for users (`@`), issues (`#`)
 * and projects (`~`).
 *
 * The node type is registered even when the caller offers no items
 * (`suggest: false`): a schema without it parses a stored mention to plain
 * text, so merely rendering loses the chip and saving drops its `data-id`.
 */
function buildMentionExtension(
  kind: MentionKind,
  itemsRef: React.RefObject<MentionItem[]>,
  suggest: boolean,
) {
  const Base = kind.name ? Mention.extend({ name: kind.name }) : Mention;
  return Base.configure({
    HTMLAttributes: { class: kind.className },
    renderLabel: ({ node }) => `${kind.char}${node.attrs.label ?? node.attrs.id}`,
    suggestion: {
      allow: () => suggest,
      char: kind.char,
      items: ({ query }: { query: string }) => {
        const q = query.toLowerCase();
        return (itemsRef.current ?? [])
          .filter(i => i.label.toLowerCase().includes(q) || (i.sub ?? '').toLowerCase().includes(q))
          .slice(0, 8);
      },
      // Sizes match MentionList's CSS (w-48 / max-h-48).
      render: createSuggestionRender(MentionList, { height: 192, width: 192 }),
    },
  });
}

/** The document with the checklist item around `pos` flipped, as HTML. */
function withTaskToggled(state: EditorState, pos: number): string | null {
  const $pos = state.doc.resolve(pos);
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name === 'taskItem') {
      const { doc } = state.tr.setNodeMarkup($pos.before(depth), undefined, {
        ...node.attrs,
        checked: !node.attrs.checked,
      });
      return getHTMLFromFragment(doc.content, state.schema);
    }
  }
  return null;
}

/** Focus left `wrapper`, and the window is still the one in use. */
function hasLeft(event: FocusEvent<HTMLElement>): boolean {
  const wrapper = event.currentTarget;
  // `activeElement` stays put when the *window* loses focus, which is what
  // opening a native file chooser does; for a real blur it is `<body>`.
  return (
    !wrapper.contains(event.relatedTarget) &&
    !(document.activeElement && wrapper.contains(document.activeElement))
  );
}

/** Replaces the text, and leaves the caret at the letter it was at. */
function followContent(editor: Editor, content: string): void {
  const { doc, selection } = editor.state;
  editor.commands.setContent(content, { emitUpdate: false });
  if (!editor.isFocused) {
    return;
  }
  const next = editor.state.doc;
  const blocks = followedBlocks(doc, next);
  editor.view.dispatch(
    editor.state.tr
      .setSelection(
        TextSelection.between(
          next.resolve(mapCaret(doc, next, blocks, selection.anchor)),
          next.resolve(mapCaret(doc, next, blocks, selection.head)),
        ),
      )
      .setMeta('addToHistory', false),
  );
}

interface EditorSurfaceProps extends Omit<TipTapEditorProps, 'content'> {
  caretUser?: CaretUser;
  content: Content;
  /** Text that must not be edited; looks like an editor all the same. */
  locked?: boolean;
  onEditor?: (editor: Editor) => void;
  /** Every change of the document, before `onChange`. */
  onTransaction?: (editor: Editor, remote: boolean) => void;
  /** Edits this room's document; `content` must then be left out. */
  room?: CollabRoom;
}

/** One editor instance: the text, its toolbar and its dialogs. */
function EditorSurface({
  ariaLabel,
  autofocus = false,
  caretUser,
  className,
  content,
  locked = false,
  mentionIssues,
  mentionProjects,
  mentionUsers,
  onBlur,
  onChange,
  onEditor,
  onSubmit,
  onTaskToggle,
  onTransaction,
  placeholder: placeholderProp,
  readOnly = false,
  room,
  showToolbar = false,
  uploadDocumentId,
  uploadIssueId,
  uploadProjectId,
}: EditorSurfaceProps) {
  const t = useTranslations();
  const tRef = useRef(t);
  tRef.current = t;
  const placeholder = placeholderProp ?? t('editor.placeholder');
  IMAGE_TOO_LARGE_MESSAGE.current = t('editor.imageTooLarge');
  IMAGE_UPLOAD_FAILED_MESSAGE.current = t('editor.imageUploadFailed');
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onTransactionRef = useRef(onTransaction);
  onTransactionRef.current = onTransaction;
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const onTaskToggleRef = useRef(onTaskToggle);
  onTaskToggleRef.current = onTaskToggle;
  const editable = !(readOnly || locked);
  /** For `EditorChange.loaded`. */
  const loadedRef = useRef<{ html: string } | undefined>(undefined);
  if (!(loadedRef.current || room) && typeof content === 'string') {
    loadedRef.current = { html: content };
  }
  const [tooLong, setTooLong] = useState(false);
  /** Edited since then. */
  const touchedRef = useRef(false);

  // Capture the latest upload context in a ref so the paste/drop handlers
  // (created once at editor mount) always see fresh ids.
  const uploadCtxRef = useRef<UploadContext>({});
  uploadCtxRef.current = {
    documentId: uploadDocumentId,
    issueId: uploadIssueId,
    projectId: uploadProjectId,
  };

  const imageInputRef = useRef<HTMLInputElement>(null);
  // Editor ref so the paste/drop handlers (captured at editor creation) can
  // reach the live editor instance from inside an async upload callback.
  const editorRef = useRef<Editor | null>(null);

  // Keep refs to the latest mention arrays so suggestion callbacks always see
  // fresh data even though TipTap extensions cannot be hot-reloaded.
  const mentionUsersRef = useRef<MentionItem[]>(mentionUsers ?? []);
  useEffect(() => {
    mentionUsersRef.current = mentionUsers ?? [];
  }, [mentionUsers]);

  const mentionIssuesRef = useRef<MentionItem[]>(mentionIssues ?? []);
  useEffect(() => {
    mentionIssuesRef.current = mentionIssues ?? [];
  }, [mentionIssues]);

  const mentionProjectsRef = useRef<MentionItem[]>(mentionProjects ?? []);
  useEffect(() => {
    mentionProjectsRef.current = mentionProjects ?? [];
  }, [mentionProjects]);

  // Extensions are built once — TipTap does not support hot-reloading them.
  // Mutable state (mentionUsers) is accessed via mentionUsersRef at call time.
  // biome-ignore lint/correctness/useExhaustiveDependencies: extensions must be stable after editor creation
  const extensions = useMemo(
    () => [
      StarterKit.configure({
        codeBlock: false,
        horizontalRule: false,
        // StarterKit 3 bundles Link and Underline. Configure Link here rather
        // than adding `@tiptap/extension-link` a second time — that duplicate
        // registration logged `[tiptap warn]: Duplicate extension names found:
        // ['link', 'underline']` on every editor mount.
        link: {
          defaultProtocol: 'https',
          HTMLAttributes: { rel: 'noopener noreferrer' },
          openOnClick: false,
        },
        // Disable StarterKit's UndoRedo when Collaboration is active — Yjs
        // provides its own undo/redo stack via the yUndoPlugin.
        undoRedo: room ? false : undefined,
      }),
      Placeholder.configure({ placeholder }),
      TaskList,
      TaskShortcut,
      TaskItem.configure({
        nested: true,
        // Handled from the DOM event below, which knows the item's position.
        onReadOnlyChecked: onTaskToggle ? () => true : undefined,
      }),
      Image.configure({ allowBase64: true, inline: true }),
      Table.configure({ resizable: true }),
      TableRow,
      TableCell,
      TableHeader,
      CodeBlockLowlight.configure({ lowlight }),
      TextStyle,
      Color,
      Highlight.configure({ multicolor: true }),
      HorizontalRule,
      CharacterCount,
      SlashCommands.configure({ translate: key => tRef.current(key) }),
      MermaidNode,
      Details,
      DetailsSummary,
      EmbedNode,
      UnsupportedNode,
      buildMentionExtension(USER_MENTION, mentionUsersRef, mentionUsers != null),
      buildMentionExtension(ISSUE_MENTION, mentionIssuesRef, mentionIssues != null),
      buildMentionExtension(PROJECT_MENTION, mentionProjectsRef, mentionProjects != null),
      // Replaces StarterKit's history, disabled above.
      ...(room
        ? [
            Collaboration.configure({ document: room.doc }),
            CollaborationCaret.configure({
              provider: room.provider,
              render: renderCollabCaret,
              user: caretUser,
            }),
          ]
        : []),
    ],
    [],
  );

  const editor = useEditor({
    autofocus,
    content: room ? undefined : content,
    editable,
    editorProps: {
      attributes: {
        // A name is a must for a text field; the placeholder is the closest
        // thing to one a caller without a label has.
        ...(ariaLabel || !readOnly ? { 'aria-label': ariaLabel ?? placeholder } : {}),
        class: cn(
          'max-w-none focus:outline-none',
          // A read-only render (a posted comment, a description preview) is as
          // tall as its content; the editing floor left ~60px dead under a
          // one-line comment.
          readOnly ? 'cursor-default' : 'min-h-[80px] cursor-text',
        ),
      },
      handleDOMEvents: {
        change: (view, event) => {
          const item = (event.target as HTMLElement).closest('li');
          if (!onTaskToggleRef.current || view.editable || !item) {
            return false;
          }
          const html = withTaskToggled(view.state, view.posAtDOM(item, 0));
          if (html) {
            onTaskToggleRef.current(html);
          }
          return false;
        },
      },
      handleDrop: (_view, event) => {
        const files = (event as DragEvent).dataTransfer?.files;
        return uploadImagesFromList(files, editorRef, uploadCtxRef.current);
      },
      handleKeyDown: (_view, event) => {
        if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || !onSubmitRef.current) {
          return false;
        }
        onSubmitRef.current();
        return true;
      },
      handlePaste: (view, event) => {
        const data = (event as ClipboardEvent).clipboardData;
        const items = data?.items;
        if (!items) {
          return false;
        }
        const files: File[] = [];
        for (const item of Array.from(items)) {
          if (item.kind === 'file' && item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (file) {
              files.push(file);
            }
          }
        }
        if (files.length === 0) {
          // `pasteHTML` comes back through here with an event that has no data.
          if (
            !data ||
            data.types.includes('text/html') ||
            view.state.selection.$from.parent.type.spec.code
          ) {
            return false;
          }
          const html = blockMarkdownToHtml(data.getData('text/plain'));
          // As a paste, so that the rules for bold, links and so on run on it.
          return html ? view.pasteHTML(html) : false;
        }
        event.preventDefault();
        for (const file of files) {
          insertPastedImage(file, editorRef, uploadCtxRef.current);
        }
        return true;
      },
      transformPastedHTML: html => fitPastedHtml(html, editorRef.current),
    },
    extensions,
    // Safe although Next renders on the server: `tiptap-editor.lazy.tsx` keeps
    // this component out of it. Without it every mount flashes empty.
    immediatelyRender: true,
    onUpdate: ({ editor: ed, transaction }) => {
      const sync = transaction.getMeta(ySyncPluginKey) as
        | { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean }
        | undefined;
      // Undo in a live document arrives as a change from Yjs, but is this user's.
      const remote = !!sync?.isChangeOrigin && !sync.isUndoRedoOperation;
      onTransactionRef.current?.(ed, remote);
      // An unchanged root transaction is the editor tidying up after itself
      // (a trailing paragraph on focus), not an edit.
      if (ed.isEditable && transaction.docChanged) {
        touchedRef.current = true;
        const html = ed.getHTML();
        setTooLong(html.length > MAX_RICH_TEXT_LENGTH);
        onChangeRef.current?.(html, {
          loaded: loadedRef.current,
          remote,
          synced: !!room,
        });
      }
    },
  });

  // TipTap destroys an editor that has not mounted within a millisecond of being
  // created, which a slow first render reaches, and makes another in its own
  // effect. These effects then run once with the destroyed one: it has no schema,
  // and touching it throws. They run again with the replacement.
  const onEditorRef = useRef(onEditor);
  onEditorRef.current = onEditor;
  useEffect(() => {
    editorRef.current = editor;
    if (editor && !editor.isDestroyed) {
      onEditorRef.current?.(editor);
    }
  }, [editor]);

  useEffect(() => {
    if (editor && !editor.isDestroyed && editor.isEditable !== editable) {
      editor.setEditable(editable, false);
    }
  }, [editor, editable]);

  // Follow `content` when it changes from outside, but not under the caret of
  // someone who has typed: there it is usually the echo of an older save. Emptied
  // is always meant (a comment was posted).
  useEffect(() => {
    if (!editor || editor.isDestroyed || room || typeof content !== 'string') {
      return;
    }
    if (editor.getHTML() !== content && (!(editor.isFocused && touchedRef.current) || !content)) {
      followContent(editor, content);
      loadedRef.current = { html: content };
      touchedRef.current = false;
    }
  }, [editor, content, room]);

  /**
   * The link dialog's target — the href to pre-fill. The *range* is deliberately
   * not captured here.
   *
   * A native `window.prompt` blocked the main thread, so the obvious worry when
   * replacing it with a dialog is that the selection moves underneath you. It
   * doesn't, and re-implementing the mapping is worse than trusting ProseMirror:
   * `Transaction.selection` maps itself through `tr.mapping` on every step
   * (prosemirror-state), the `selection` state field is just `apply: tr =>
   * tr.selection`, and TipTap's `focus()` with no argument resolves to
   * `editor.state.selection`. So a remote collaborator typing above the
   * highlighted text while the dialog is open already shifts the stored
   * selection correctly — and under Yjs it does so via relative positions, which
   * survive concurrent edits more faithfully than mapped integers.
   *
   * `showModal()` makes the editor inert, so the only thing that can move the
   * document meanwhile is a remote peer, and `ToolbarButton`'s
   * `onMouseDown preventDefault` is what stops the toolbar click itself from
   * collapsing the selection.
   */
  const [linkTarget, setLinkTarget] = useState<{ href: string } | null>(null);

  const openLinkDialog = useCallback(() => {
    if (!editor) {
      return;
    }
    setLinkTarget({ href: editor.getAttributes('link').href ?? '' });
  }, [editor]);

  const applyLink = useCallback(
    (url: string) => {
      setLinkTarget(null);
      if (!editor) {
        return;
      }
      const chain = editor.chain().focus().extendMarkRange('link');
      // Cancelling closes without touching the document, as returning null from
      // the prompt did. An empty field clears the link — and so does a
      // whitespace-only one, which the prompt would have stored verbatim as a
      // blank href; trimming here is a deliberate improvement on that, not
      // parity.
      const trimmed = url.trim();
      (trimmed === ''
        ? chain.unsetLink()
        : chain.setLink({ href: normalizeLinkHref(trimmed) })
      ).run();
    },
    [editor],
  );

  if (!editor) {
    return null;
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: only observes focus leaving; the interactive element is the contenteditable inside
    <div
      className={cn('tiptap-wrapper relative', className)}
      onBlur={e => {
        if (hasLeft(e)) {
          onBlur?.();
        }
      }}
    >
      {showToolbar && !readOnly && (
        <>
          <div inert={locked}>
            <EditorToolbar
              editor={editor}
              onImage={() => imageInputRef.current?.click()}
              onLink={openLinkDialog}
            />
          </div>
          <input
            accept={[...PASTE_IMAGE_TYPES].join()}
            aria-hidden="true"
            className="hidden"
            onChange={e => {
              const file = e.target.files?.[0];
              if (file) {
                insertPastedImage(file, editorRef, uploadCtxRef.current);
              }
              // Reset so same file can be selected again
              e.target.value = '';
            }}
            ref={imageInputRef}
            tabIndex={-1}
            type="file"
          />
        </>
      )}

      <EditorContent editor={editor} />
      {tooLong && !readOnly && (
        <p className="mt-1 text-xs text-danger-subtle-foreground" role="alert">
          {t('editor.tooLong')}
        </p>
      )}

      <PromptDialog
        initialValue={linkTarget?.href ?? ''}
        label={t('editor.linkPrompt')}
        onCancel={() => setLinkTarget(null)}
        onSubmit={applyLink}
        open={linkTarget !== null}
        title={t('editor.toolbar.link')}
      />
    </div>
  );
}

/** For how long after opening a text it counts as typed in the room itself. */
const JUST_OPENED_MS = 30_000;

interface CollabView {
  /** For the plain editor. */
  content: Content;
  /** One per editor instance. */
  key: number;
  /**
   * `joining`: the stored text, usable from the start so that no key is lost.
   * `alone`: the same once it is known that the room cannot be reached. `live`: the
   * room's document. `outdated`: not editable, because that would delete what this
   * version does not know.
   */
  mode: 'alone' | 'joining' | 'live' | 'outdated';
  room?: CollabRoom;
}

/**
 * Collaborative editing that never puts the text at risk.
 *
 * What the user sees before the room has answered is the stored text in a plain
 * editor, never the still empty shared document. It can be used at once, and
 * whatever was written in it is merged into the room when that answers, be it in a
 * moment or after an outage.
 */
function CollabEditor({
  autofocus = false,
  collabDocId = '',
  collabUserName,
  content = '',
  onBlur,
  onChange,
  url,
  ...rest
}: TipTapEditorProps & { url: string }) {
  const t = useTranslations();
  const name = collabUserName ?? t('issueDetail.defaultUserName');
  const [caret] = useState(pickCaretColor);
  const [view, setView] = useState<CollabView>({
    content,
    key: 0,
    mode: 'joining',
  });
  const [connected, setConnected] = useState(false);
  const connectedRef = useRef(false);
  const modeRef = useRef(view.mode);
  const editorRef = useRef<Editor | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  /** The text this editor's edits started from. */
  const baseRef = useRef<string[] | null>(null);
  /** The `content` that is shown. */
  const loadedRef = useRef(content);
  const editedRef = useRef(false);
  /** Typed in the room's document while it was cut off, so saved on its own. */
  const cutOffEditsRef = useRef(false);
  const historyRef = useRef(new BlockHistory());
  /** The document at the last `onSaving`. */
  const savingRef = useRef<string[] | null>(null);
  /** For the editor that takes over. */
  const caretRef = useRef<{ anchor: number; head: number } | 'end' | null>(
    autofocus ? 'end' : null,
  );
  const openedAtRef = useRef(Date.now());
  const connectionRef = useRef<CollabConnection | null>(null);
  const saveNow = useCallback(() => connectionRef.current?.saveNow() ?? false, []);

  const placeCaret = useCallback((editor: Editor) => {
    const place = caretRef.current;
    if (place === null) {
      return;
    }
    caretRef.current = null;
    const { doc, tr } = editor.state;
    const at = (pos: number) => doc.resolve(Math.min(pos, doc.content.size));
    editor.view.dispatch(
      tr.setSelection(
        place === 'end'
          ? Selection.atEnd(doc)
          : TextSelection.between(at(place.anchor), at(place.head)),
      ),
    );
    editor.view.focus();
  }, []);

  /**
   * Puts another editor in the place of `editor`, with the caret where it was. All
   * of it before the next key arrives: that would be lost, or land elsewhere.
   */
  const swap = useCallback(
    (editor: Editor, next: Omit<CollabView, 'key'>, map: (pos: number) => number) => {
      const { anchor, head } = editor.state.selection;
      if (editor.isFocused) {
        caretRef.current = { anchor: map(anchor), head: map(head) };
      }
      modeRef.current = next.mode;
      flushSync(() => setView(prev => ({ ...next, key: prev.key + 1 })));
    },
    [],
  );

  const enterRoom = useCallback(
    (room: CollabRoom, html: string | null): boolean => {
      const editor = editorRef.current;
      // Replacing the editor would cut an IME composition short.
      if (!editor || editor.isDestroyed || editor.view.composing) {
        return false;
      }
      const { schema } = editor;
      const { doc: mine, selection } = editor.state;
      const stored = html === null ? roomDocument(room, schema) : createDocument(html, schema);
      const theirs = blocksOf(stored);
      const isEdited = editedRef.current;
      let next = stored;
      let blocks: MergedBlock[];
      if (isEdited) {
        blocks = mergeBlocks(baseRef.current ?? [], blocksOf(mine), theirs, {
          ...historyRef.current.mergeOptions(),
          caret: editor.isFocused ? selection.$head.index(0) : undefined,
          mergeText:
            Date.now() - openedAtRef.current < JUST_OPENED_MS ? mergeTyping(schema) : undefined,
          occupied: occupiedBlocks(room),
        });
        next = createDocument(
          { content: blocks.map(({ block }) => JSON.parse(block)), type: 'doc' },
          schema,
        );
      } else {
        blocks = followedBlocks(mine, stored);
      }
      if (html || isEdited) {
        writeMerged(room, stored, next, blocks);
      }
      // What is only in the room so far may be lost with it. If it then is not in the
      // stored text, that does not mean that somebody removed it.
      const inRoom = new Set(theirs);
      baseRef.current =
        html === null ? (baseRef.current ?? []).filter(block => inRoom.has(block)) : theirs;
      swap(editor, { content: '', mode: 'live', room }, pos => mapCaret(mine, next, blocks, pos));
      if (isEdited) {
        onChangeRef.current?.(getHTMLFromFragment(next.content, schema), {
          remote: false,
          saveNow,
          synced: true,
        });
      }
      return true;
    },
    [saveNow, swap],
  );

  const goAlone = useCallback(() => {
    if (modeRef.current !== 'joining') {
      return;
    }
    modeRef.current = 'alone';
    // The same instance.
    setView(prev => ({ ...prev, mode: 'alone' }));
  }, []);

  const reconnected = useCallback(() => {
    const editor = editorRef.current;
    if (!cutOffEditsRef.current || modeRef.current !== 'live' || !editor || editor.isDestroyed) {
      return;
    }
    // The room has joined both sides now. What was saved meanwhile was merged
    // block by block, which is coarser, so the room's text has to replace it.
    cutOffEditsRef.current = false;
    onChangeRef.current?.(editor.getHTML(), { remote: false, saveNow, synced: true });
  }, [saveNow]);

  const leaveRoom = useCallback(() => {
    cutOffEditsRef.current = false;
    const editor = editorRef.current;
    if (!editor || editor.isDestroyed) {
      return;
    }
    // The room may have lost any of it.
    editedRef.current = true;
    swap(editor, { content: editor.getJSON(), mode: 'alone' }, pos => pos);
  }, [swap]);

  useEffect(() => {
    const connection = new CollabConnection({
      hasText: () => editedRef.current,
      isUnknown: types => {
        const { current: editor } = editorRef;
        return !!editor && !editor.isDestroyed && holdsUnknown(types, editor.schema);
      },
      name: collabDocId,
      onConnected: (value, unsent) => {
        connectedRef.current = value;
        cutOffEditsRef.current ||= !!unsent;
        setConnected(value);
        if (value) {
          reconnected();
        }
      },
      onLost: leaveRoom,
      onOutdated: () => {
        const editor = editorRef.current;
        if (editor && !editor.isDestroyed) {
          swap(editor, { content: editor.getJSON(), mode: 'outdated' }, pos => pos);
        }
      },
      onReady: enterRoom,
      onSaved: () => {
        baseRef.current = savingRef.current ?? baseRef.current;
        savingRef.current = null;
      },
      onSaving: complete => {
        const editor = editorRef.current;
        savingRef.current =
          complete && editor && !editor.isDestroyed ? blocksOf(editor.state.doc) : null;
      },
      onUnreachable: goAlone,
      url,
    });
    connectionRef.current = connection;
    connection.start();
    return () => connection.stop();
  }, [collabDocId, enterRoom, goAlone, leaveRoom, reconnected, swap, url]);

  // The stored text changed while it is shown untouched.
  useEffect(() => {
    const editor = editorRef.current;
    if (modeRef.current === 'live' || editedRef.current || content === loadedRef.current) {
      return;
    }
    loadedRef.current = content;
    if (editor && !editor.isDestroyed) {
      followContent(editor, content);
      baseRef.current = blocksOf(editor.state.doc);
    }
  }, [content]);

  useEffect(() => {
    if (view.room) {
      view.room.provider.setAwarenessField('user', { ...caret, name });
    }
  }, [caret, name, view.room]);

  const locked = view.mode === 'outdated';
  const detached = view.mode === 'alone' || (view.mode === 'live' && !connected);
  const notice = useDelayed(view.mode === 'joining' ? 'joining' : detached ? 'alone' : null, 1_500);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: only observes focus leaving; the interactive element is the contenteditable inside
    <div
      onBlur={e => {
        if (hasLeft(e)) {
          onBlur?.();
        }
      }}
    >
      <EditorSurface
        {...rest}
        autofocus={false}
        caretUser={{ ...caret, name }}
        content={view.content}
        key={view.key}
        locked={locked}
        onChange={(html, change) => {
          if (!(view.mode === 'live' || change.remote)) {
            editedRef.current = true;
          }
          if (view.mode === 'live' && !change.remote && !connectedRef.current) {
            cutOffEditsRef.current = true;
          }
          const isSynced = view.mode === 'live' && connectedRef.current;
          onChangeRef.current?.(html, {
            remote: change.remote,
            saveNow: isSynced ? saveNow : undefined,
            synced: isSynced,
          });
        }}
        onEditor={editor => {
          editorRef.current = editor;
          baseRef.current ??= blocksOf(editor.state.doc);
          historyRef.current.note(editor.state.doc, false);
          placeCaret(editor);
        }}
        onTransaction={(editor, remote) => historyRef.current.note(editor.state.doc, !remote)}
        room={view.room}
      />
      {view.mode === 'outdated' && (
        <p className="mt-1 text-xs text-danger-subtle-foreground" role="alert">
          {t('editor.collab.outdated')}
        </p>
      )}
      {notice && (
        <p className="mt-1 text-xs text-muted-foreground" role="status">
          {t(notice === 'joining' ? 'editor.collab.joining' : 'editor.collab.alone')}
        </p>
      )}
    </div>
  );
}

/** `value`, once it has been the same for `ms`; `null` at once. */
function useDelayed<T>(value: T | null, ms: number): T | null {
  const [settled, setSettled] = useState<T | null>(null);
  useEffect(() => {
    if (value === null) {
      setSettled(null);
      return;
    }
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return value === null ? null : settled;
}

export function TipTapEditor(props: TipTapEditorProps) {
  const collabConfig = useCollabConfig();
  // A read-only view shows the saved text and needs no live session.
  if (
    !(collabConfig.enabled || BUILD_TIME_COLLAB_ENABLED) ||
    !props.collabDocId ||
    props.readOnly
  ) {
    return <EditorSurface {...props} content={props.content ?? ''} />;
  }
  return (
    <CollabEditor
      {...props}
      // One document, one session: nothing of it may leak into the next.
      key={props.collabDocId}
      // Resolved through the same helper as the sync socket, so a path like
      // `/collab` becomes a same-origin `wss://` URL behind a TLS proxy. The
      // document name is NOT part of this URL — Hocuspocus sends it in-band
      // (verified against @hocuspocus/provider) — so a proxy routing this
      // path must NOT strip the prefix for the name to survive.
      url={resolveBrowserWsUrl(
        collabConfig.serverUrl ?? BUILD_TIME_YJS_SERVER_URL,
        DEFAULT_YJS_PORT,
      )}
    />
  );
}
