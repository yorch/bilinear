/**
 * The editor's HTML for a collaborative document, without a browser.
 *
 * The HTML column normally comes from a client's `editor.getHTML()`. A client
 * that is closed or crashes cannot send it any more, but the server still holds
 * the document, so it has to be able to write the same HTML itself.
 */

import { getSchema, mergeAttributes } from '@tiptap/core';
import { Color } from '@tiptap/extension-color';
import { Highlight } from '@tiptap/extension-highlight';
import { Image } from '@tiptap/extension-image';
import Mention from '@tiptap/extension-mention';
import { Table } from '@tiptap/extension-table';
import { TableCell } from '@tiptap/extension-table-cell';
import { TableHeader } from '@tiptap/extension-table-header';
import { TableRow } from '@tiptap/extension-table-row';
import { TaskItem } from '@tiptap/extension-task-item';
import { TaskList } from '@tiptap/extension-task-list';
import { TextStyle } from '@tiptap/extension-text-style';
import { DOMSerializer, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import StarterKit from '@tiptap/starter-kit';
import type * as Y from 'yjs';
import { Details, DetailsSummary } from '@/components/editor/details-node';
import { EmbedSchema } from '@/components/editor/embed-schema';
import { MermaidSchema } from '@/components/editor/mermaid-schema';
import { UnsupportedSchema } from '@/components/editor/unsupported-schema';

const mention = (name: string, char: string, className: string) =>
  Mention.extend({ name }).configure({
    HTMLAttributes: { class: className },
    renderHTML: ({ node, options }) => [
      'span',
      mergeAttributes({ 'data-type': name }, options.HTMLAttributes),
      `${char}${node.attrs.label ?? node.attrs.id}`,
    ],
    suggestion: { char },
  });

/**
 * What decides the HTML among the extensions in `tiptap-editor.tsx`, in the same
 * order and with the same options; `render-html.test.tsx` compares the two.
 */
const EXTENSIONS = [
  StarterKit.configure({
    link: { defaultProtocol: 'https', HTMLAttributes: { rel: 'noopener noreferrer' } },
  }),
  TaskList,
  TaskItem.configure({ nested: true }),
  Image.configure({ allowBase64: true, inline: true }),
  Table.configure({ resizable: true }),
  TableRow,
  TableCell,
  TableHeader,
  TextStyle,
  Color,
  Highlight.configure({ multicolor: true }),
  MermaidSchema,
  Details,
  DetailsSummary,
  EmbedSchema,
  UnsupportedSchema,
  mention('mention', '@', 'mention'),
  mention('issueMention', '#', 'issue-mention'),
  mention('projectMention', '~', 'project-mention'),
];

export const EDITOR_SCHEMA = getSchema(EXTENSIONS);

// ─── Yjs to ProseMirror ─────────────────────────────────────────────────────
// By shape, not `instanceof`, for the reason given at `fingerprintDoc`. Throws on
// anything the schema does not know, so that nothing is ever left out silently.

type YNode = Partial<Y.XmlText & Y.XmlElement>;

function toProseMirror(node: YNode): ProseMirrorNode[] {
  if (node.toDelta) {
    return node
      .toDelta()
      .map(({ attributes, insert }: { attributes?: Record<string, object>; insert: string }) =>
        EDITOR_SCHEMA.text(
          insert,
          // A mark that may overlap itself is stored as `name--hash`.
          Object.entries(attributes ?? {}).map(([name, attrs]) =>
            EDITOR_SCHEMA.mark(name.replace(/--.{8}$/, ''), attrs),
          ),
        ),
      );
  }
  return [EDITOR_SCHEMA.node(node.nodeName ?? '', node.getAttributes?.(), childrenOf(node))];
}

const childrenOf = (node: YNode) =>
  (node.toArray?.() ?? []).flatMap(child => toProseMirror(child as YNode));

// ─── ProseMirror to HTML ────────────────────────────────────────────────────
// The few DOM methods `DOMSerializer` calls, printing what a browser's
// `innerHTML` would.

const VOID_TAGS = new Set(['br', 'col', 'hr', 'img', 'input', 'wbr']);

const escapeHtml = (text: string) =>
  text
    // Postgres cannot store it.
    .replaceAll('\0', '')
    .replace(/&/g, '&amp;')
    .replace(/\u00a0/g, '&nbsp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/** The form in which browsers hand a `style` attribute back. */
function cssText(css: string): string {
  return css
    .split(';')
    .map(declaration => declaration.trim())
    .filter(Boolean)
    .map(declaration => {
      const colon = declaration.indexOf(':');
      const value = declaration
        .slice(colon + 1)
        .trim()
        .replace(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi, (_, hex: string) => {
          const full = hex.length === 3 ? hex.replace(/./g, '$&$&') : hex;
          const n = Number.parseInt(full, 16);
          return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`;
        });
      return `${declaration.slice(0, colon).trim()}: ${value};`;
    })
    .join(' ');
}

class HtmlElement {
  readonly nodeType = 1;
  private attributes = new Map<string, string>();
  private children: Array<HtmlElement | { text: string }> = [];

  constructor(private tag: string | null) {}

  readonly style = {
    set cssText(css: string) {
      this.owner.setAttribute('style', cssText(css));
    },
    owner: this as HtmlElement,
  };

  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value));
  }

  appendChild(child: HtmlElement | { text: string }) {
    this.children.push(child);
  }

  toString(): string {
    const inner = this.children
      .map(child => ('text' in child ? escapeHtml(child.text) : child.toString()))
      .join('');
    if (this.tag === null) {
      return inner;
    }
    const attributes = [...this.attributes]
      .map(([name, value]) => ` ${name}="${escapeHtml(value).replace(/"/g, '&quot;')}"`)
      .join('');
    return `<${this.tag}${attributes}>${VOID_TAGS.has(this.tag) ? '' : `${inner}</${this.tag}>`}`;
  }
}

const HTML_DOCUMENT = {
  createDocumentFragment: () => new HtmlElement(null),
  createElement: (tag: string) => new HtmlElement(tag),
  createTextNode: (text: string) => ({ text }),
} as unknown as Document;

/**
 * Throws when the document holds something this version of the schema does not
 * know, or is momentarily invalid.
 */
export function renderHtml(doc: Y.Doc): string {
  const nodes = childrenOf(doc.getXmlFragment('default') as YNode);
  if (nodes.length === 0) {
    return '';
  }
  const root = EDITOR_SCHEMA.topNodeType.createChecked(null, nodes);
  return String(
    DOMSerializer.fromSchema(EDITOR_SCHEMA).serializeFragment(root.content, {
      document: HTML_DOCUMENT,
    }),
  );
}

/**
 * `html` without the empty paragraphs at its end, which the editor adds by itself
 * as soon as it is used. They are no change worth saving.
 */
export function withoutTrailingBlanks(html: string | null | undefined): string {
  let end = html?.length ?? 0;
  while (html?.endsWith('<p></p>', end)) {
    end -= '<p></p>'.length;
  }
  return html?.slice(0, end) ?? '';
}
