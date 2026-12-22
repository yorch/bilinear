const BLOCK_START = /^\s{0,3}(?:#{1,6}\s+\S|[-*+]\s+\S|\d{1,9}[.)]\s+\S|>\s?\S|`{3})/m;
const LIST_ITEM = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/;

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

type ListTag = 'ol' | 'task' | 'ul';
const OPEN: Record<ListTag, (start: string) => string> = {
  ol: start => (start === '1' ? '<ol>' : `<ol start="${start}">`),
  task: () => '<ul data-type="taskList">',
  ul: () => '<ul>',
};

/**
 * Pasted Markdown as editor HTML, or `null` when the text has no block syntax.
 *
 * Only the blocks the editor's own paste rules cannot see: headings, lists,
 * quotes and fenced code. Bold, links and inline code stay as written, for
 * those rules to convert.
 */
export function blockMarkdownToHtml(text: string): string | null {
  if (!BLOCK_START.test(text)) {
    return null;
  }
  const out: string[] = [];
  const lists: Array<{ indent: number; tag: ListTag }> = [];
  let paragraph: string[] = [];
  let quote: string[] = [];

  const closeLists = (above = -1) => {
    while (lists.length > 0 && lists[lists.length - 1].indent > above) {
      out.push(lists.pop()?.tag === 'ol' ? '</li></ol>' : '</li></ul>');
    }
  };
  const flush = () => {
    if (paragraph.length > 0) {
      out.push(`<p>${paragraph.map(escapeHtml).join('<br>')}</p>`);
      paragraph = [];
    }
    if (quote.length > 0) {
      out.push(`<blockquote><p>${quote.map(escapeHtml).join('<br>')}</p></blockquote>`);
      quote = [];
    }
  };

  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s{0,3}`{3}\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      closeLists();
      const code: string[] = [];
      while (++i < lines.length && !/^\s{0,3}`{3}\s*$/.test(lines[i])) {
        code.push(lines[i]);
      }
      const language = fence[1] ? ` class="language-${fence[1]}"` : '';
      out.push(`<pre><code${language}>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (heading) {
      flush();
      closeLists();
      const level = heading[1].length;
      out.push(`<h${level}>${escapeHtml(heading[2])}</h${level}>`);
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      flush();
      const indent = item[1].replace(/\t/g, '    ').length;
      const tag: ListTag = item[3] ? 'ol' : item[4] ? 'task' : 'ul';
      closeLists(indent);
      let top = lists[lists.length - 1];
      if (top?.indent === indent && top.tag !== tag) {
        closeLists(indent - 1);
        top = lists[lists.length - 1];
      }
      if (top?.indent === indent) {
        out.push('</li>');
      } else {
        lists.push({ indent, tag });
        out.push(OPEN[tag](item[3] ?? '1'));
      }
      const checked = item[4] ? item[4] !== ' ' : false;
      out.push(
        tag === 'task' ? `<li data-type="taskItem" data-checked="${checked}">` : '<li>',
        `<p>${escapeHtml(item[5])}</p>`,
      );
      continue;
    }
    const quoted = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quoted) {
      if (quote.length === 0) {
        flush();
        closeLists();
      }
      quote.push(quoted[1]);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (quote.length > 0) {
      flush();
    }
    if (lists.length > 0 && !/^\s/.test(line)) {
      closeLists();
    }
    paragraph.push(line.trim());
  }
  flush();
  closeLists();
  return out.join('');
}
