import { Node } from '@tiptap/core';

/** Elements with content of their own but no text that would be left of them. */
const FOREIGN = 'audio, canvas, embed, iframe, object, svg, video';
const CONTENT = `hr, img, table, [data-type], ${FOREIGN}`;

/**
 * Stands for something in the stored text that the editor cannot show, an `<iframe>`
 * written through the API for example. Without it the parser would skip that, and the
 * next save delete it. The HTML is kept as a value and never becomes part of the page.
 */
export const UnsupportedSchema = Node.create({
  addAttributes() {
    return {
      // URI-encoded: browsers disagree about writing `<` in an attribute.
      html: {
        default: '',
        parseHTML: el =>
          el.getAttribute('data-type') === 'unsupported'
            ? (el.getAttribute('data-html') ?? '')
            : encodeURIComponent(el.outerHTML),
        renderHTML: attrs => ({ 'data-html': attrs.html as string }),
      },
    };
  },

  atom: true,
  group: 'block',
  name: 'unsupported',

  parseHTML() {
    return [
      { tag: 'div[data-type="unsupported"]' },
      // After the rules of everything that is supported.
      { priority: 1, tag: FOREIGN },
      {
        // One with text is replaced by its text.
        getAttrs: el => (el.textContent?.trim() || el.querySelector(CONTENT) ? false : null),
        priority: 1,
        tag: '[data-type]',
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', { 'data-type': 'unsupported', ...HTMLAttributes }];
  },
});

/** What comes with a paste from a web page: nobody misses its players and icons. */
export function withoutForeign(html: string): string {
  if (!/<(?:audio|canvas|embed|iframe|object|svg|video)\b/i.test(html)) {
    return html;
  }
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  for (const element of body.querySelectorAll(FOREIGN)) {
    element.remove();
  }
  return body.innerHTML;
}
