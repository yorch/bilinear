import { Extension } from '@tiptap/core';
import type { Editor } from '@tiptap/react';
import Suggestion from '@tiptap/suggestion';
import { SlashCommandList } from './slash-command-list';
import { createSuggestionRender } from './suggestion-popup';

export type Translate = (key: string) => string;

export interface SlashCommandItem {
  command: (editor: Editor, t: Translate) => void;
  icon: string;
  id: string;
  /** Segment under `editor.slashMenu` holding the item's `title` and `description`. */
  labelKey: string;
}

export function slashItemTitle(item: SlashCommandItem, t: Translate): string {
  return t(`editor.slashMenu.${item.labelKey}.title`);
}

export function slashItemDescription(item: SlashCommandItem, t: Translate): string {
  return t(`editor.slashMenu.${item.labelKey}.description`);
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    command: editor => editor.chain().focus().toggleHeading({ level: 1 }).run(),
    icon: 'H1',
    id: 'heading1',
    labelKey: 'heading1',
  },
  {
    command: editor => editor.chain().focus().toggleHeading({ level: 2 }).run(),
    icon: 'H2',
    id: 'heading2',
    labelKey: 'heading2',
  },
  {
    command: editor => editor.chain().focus().toggleHeading({ level: 3 }).run(),
    icon: 'H3',
    id: 'heading3',
    labelKey: 'heading3',
  },
  {
    command: editor => editor.chain().focus().toggleBulletList().run(),
    icon: '•',
    id: 'bullet-list',
    labelKey: 'bulletList',
  },
  {
    command: editor => editor.chain().focus().toggleOrderedList().run(),
    icon: '1.',
    id: 'numbered-list',
    labelKey: 'numberedList',
  },
  {
    command: editor => editor.chain().focus().toggleTaskList().run(),
    icon: '☐',
    id: 'task-list',
    labelKey: 'taskList',
  },
  {
    command: editor => editor.chain().focus().toggleCodeBlock().run(),
    icon: '</>',
    id: 'code-block',
    labelKey: 'codeBlock',
  },
  {
    command: editor => editor.chain().focus().toggleBlockquote().run(),
    icon: '❝',
    id: 'blockquote',
    labelKey: 'blockquote',
  },
  {
    command: editor =>
      editor.chain().focus().insertTable({ cols: 3, rows: 3, withHeaderRow: true }).run(),
    icon: '⊞',
    id: 'table',
    labelKey: 'table',
  },
  {
    command: editor => editor.chain().focus().setHorizontalRule().run(),
    icon: '—',
    id: 'divider',
    labelKey: 'divider',
  },
  {
    command: (editor, t) => editor.chain().focus().setDetails(t('editor.detailsSummary')).run(),
    icon: '▶',
    id: 'toggle',
    labelKey: 'toggle',
  },
  {
    command: editor => editor.chain().focus().insertEmbed({ url: '' }).run(),
    icon: '▷',
    id: 'embed',
    labelKey: 'embed',
  },
  {
    command: editor => editor.chain().focus().setMermaid().run(),
    icon: '⬡',
    id: 'diagram',
    labelKey: 'diagram',
  },
];

/**
 * Items whose title or description contains `query`, in the language the menu
 * shows them in.
 */
export function filterSlashCommands(query: string, t: Translate): SlashCommandItem[] {
  const q = query.toLowerCase();
  return SLASH_COMMANDS.filter(
    item =>
      slashItemTitle(item, t).toLowerCase().includes(q) ||
      slashItemDescription(item, t).toLowerCase().includes(q),
  );
}

interface SlashCommandsOptions {
  /** Read at call time: extensions outlive a language switch. */
  translate: Translate;
}

export const SlashCommands = Extension.create<SlashCommandsOptions>({
  addOptions() {
    return { translate: key => key };
  },

  addProseMirrorPlugins() {
    const { translate } = this.options;
    return [
      Suggestion<SlashCommandItem>({
        char: '/',
        command: ({ editor, range, props }) => {
          editor.chain().focus().deleteRange(range).run();
          props.command(editor as Editor, translate);
        },
        editor: this.editor,
        items: ({ query }) => filterSlashCommands(query, translate),
        // Sizes match SlashCommandList's CSS (w-64 / max-h-72).
        render: createSuggestionRender(SlashCommandList, { height: 288, width: 256 }),
      }),
    ];
  },
  name: 'slashCommands',
});
