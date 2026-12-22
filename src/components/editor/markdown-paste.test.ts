import { describe, expect, it } from 'vitest';
import { blockMarkdownToHtml } from './markdown-paste';

describe('blockMarkdownToHtml', () => {
  it('leaves text without block syntax to the editor', () => {
    expect(blockMarkdownToHtml('just **bold**, 3 - 2 = 1\n#tag')).toBeNull();
  });

  it('nests lists by indentation and keeps checkboxes', () => {
    expect(blockMarkdownToHtml('- a\n  1. b\n- c\n\n- [x] d')).toBe(
      '<ul><li><p>a</p><ol><li><p>b</p></li></ol></li><li><p>c</p></li></ul>' +
        '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>d</p></li></ul>',
    );
  });

  it('does not read what is inside a fence, and escapes HTML', () => {
    expect(blockMarkdownToHtml('```ts\n# <b>\n```\n> q')).toBe(
      '<pre><code class="language-ts"># &lt;b&gt;</code></pre><blockquote><p>q</p></blockquote>',
    );
  });

  it('keeps numbering that does not start at one', () => {
    expect(blockMarkdownToHtml('3. c')).toBe('<ol start="3"><li><p>c</p></li></ol>');
  });
});
