import type { CommandProps } from '@tiptap/core';
import { mergeAttributes, Node } from '@tiptap/core';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    embed: {
      /** Insert an embed block for `url`. */
      insertEmbed: (options: { url: string }) => ReturnType;
    };
  }
}

/** Without its view, so that the Yjs server can render it too. */
export const EmbedSchema = Node.create({
  addAttributes() {
    return {
      url: {
        default: '',
        parseHTML: el => el.getAttribute('data-url') ?? '',
        // Single source: without this TipTap also emitted a bare `url="…"`.
        renderHTML: attrs => ({ 'data-url': attrs.url as string }),
      },
    };
  },

  addCommands() {
    return {
      insertEmbed:
        (options: { url: string }) =>
        ({ commands }: CommandProps) =>
          commands.insertContent({
            attrs: { url: options.url },
            type: this.name,
          }),
    };
  },

  atom: true,
  group: 'block',
  name: 'embed',

  parseHTML() {
    return [{ tag: 'div[data-type="embed"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'embed',
        'data-url': node.attrs.url,
      }),
    ];
  },
});
