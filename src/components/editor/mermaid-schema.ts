import type { CommandProps } from '@tiptap/core';
import { mergeAttributes, Node } from '@tiptap/core';

/**
 * DOM spec for a mermaid node. A leaf (atom) node must not contain a content
 * hole (`0`) — ProseMirror throws `RangeError: Content hole not allowed in a
 * leaf node spec` the first time the document is serialised, which is on every
 * edit via `getHTML()`.
 */
export function mermaidRenderSpec(
  code: string,
  htmlAttributes: Record<string, unknown> = {},
): ['div', Record<string, unknown>] {
  return ['div', mergeAttributes(htmlAttributes, { 'data-code': code, 'data-type': 'mermaid' })];
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    mermaid: {
      /** Insert an empty Mermaid diagram block. */
      setMermaid: () => ReturnType;
    };
  }
}

/** Without its view, so that the Yjs server can render it too. */
export const MermaidSchema = Node.create({
  addAttributes() {
    return {
      code: {
        default: '',
        // The source lives in `data-code` only. Without these TipTap's default
        // also emitted a bare `code="…"` (every diagram stored twice) and on
        // parse preferred that copy over `data-code`.
        parseHTML: el => el.getAttribute('data-code') ?? '',
        renderHTML: attrs => ({ 'data-code': attrs.code as string }),
      },
    };
  },

  addCommands() {
    return {
      setMermaid:
        () =>
        ({ commands }: CommandProps) =>
          commands.insertContent({
            attrs: { code: '' },
            type: this.name,
          }),
    };
  },

  atom: true,
  defining: true,
  group: 'block',
  marks: '',
  name: 'mermaid',

  // The diagram source lives in `data-code`: an atom has no content to carry it,
  // so without this the source was dropped on every save/reload.
  parseHTML() {
    return [{ tag: 'div[data-type="mermaid"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return mermaidRenderSpec(node.attrs.code as string, HTMLAttributes);
  },
});
