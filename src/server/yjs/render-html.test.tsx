// @vitest-environment jsdom
/** The server's HTML against the real editor's, for everything a text can hold. */
import { cleanup, render } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, expect, it, vi } from 'vitest';
import { prosemirrorJSONToYDoc } from 'y-prosemirror';
import * as Y from 'yjs';
import { TipTapEditor } from '@/components/editor/tiptap-editor';
import { EDITOR_SCHEMA, renderHtml, withoutTrailingBlanks } from './render-html';

vi.mock('@/hooks/use-translations', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('@/hooks/use-mod-key', () => ({ useModKey: () => 'Ctrl' }));
vi.mock('@/hooks/use-theme', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
afterEach(cleanup);

function edit(content: string): Editor {
  const { container } = render(<TipTapEditor content={content} />);
  return (container.querySelector('.ProseMirror') as HTMLElement & { editor: Editor }).editor;
}

const EVERYTHING = `
  <h1>Plan &amp; scope &lt;v2&gt; "quoted"&nbsp;x</h1>
  <p>Some <strong>bold</strong>, <em>mixed <strong>both</strong> <u>u</u> <s>s</s></em>
     <code>a &lt; b</code> <a href="https://example.com/?a=1&amp;b=%22">a <strong>link</strong></a><br>next
     <span style="color: #ff0000">red</span>
     <mark data-color="#ffcc00" style="background-color: #ffcc00">marked</mark></p>
  <p><span data-type="mention" data-id="u-1" data-label="Ana">@Ana</span>
     <span data-type="issueMention" data-id="i-9" data-label="ENG-9">#ENG-9</span>
     <span data-type="projectMention" data-id="p-9" data-label="Apollo">~Apollo</span>
     <span data-type="mention" data-id="u-2">@u-2</span></p>
  <ul data-type="taskList">
    <li data-type="taskItem" data-checked="true"><p>done</p></li>
    <li data-type="taskItem" data-checked="false"><p>open</p>
      <ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>in</p></li></ul></li>
  </ul>
  <ul><li><p>one</p><ol start="3"><li><p>three</p></li></ol></li></ul>
  <blockquote><p>said</p></blockquote>
  <pre><code class="language-ts">const x = "1 &gt; 0";\n\n  y</code></pre>
  <hr>
  <table><tbody><tr><th colspan="2" colwidth="120,80"><p>H</p></th></tr>
    <tr><td><p>c</p></td><td><p>d</p></td></tr></tbody></table>
  <p><img src="/api/uploads/a.png" alt="shot" title="t"><img src="data:image/png;base64,AA=="></p>
  <iframe src="https://example.com/?a=1&amp;b"></iframe>
  <details open><summary>more</summary><p>hidden</p></details>
  <div data-type="mermaid" data-code="graph TD; A--B &quot;x&quot;"></div>
  <div data-type="embed" data-url="https://youtu.be/dQw4w9WgXcQ"></div>
  <p></p>`;

it('renders the same HTML as the editor', () => {
  const editor = edit(EVERYTHING);
  const html = editor.getHTML();
  for (const piece of [
    '<mark',
    'rgb(255, 0, 0)',
    'data-code',
    'data-url',
    '<col',
    'data:image/png',
    'data-html="%3Ciframe',
    'data-checked',
  ]) {
    expect(html).toContain(piece);
  }
  expect(renderHtml(prosemirrorJSONToYDoc(editor.schema, editor.getJSON(), 'default'))).toBe(html);
});

it('knows every node, mark and attribute of the editor', () => {
  // The order of the marks is how they nest.
  const shape = ({ marks, nodes }: Editor['schema']) => ({
    marks: Object.values(marks).map(mark => [mark.name, Object.keys(mark.spec.attrs ?? {})]),
    nodes: Object.fromEntries(
      Object.values(nodes).map(node => [node.name, Object.keys(node.spec.attrs ?? {})]),
    ),
  });
  expect(shape(EDITOR_SCHEMA)).toEqual(shape(edit('').schema));
});

it('refuses a document it does not understand rather than leave a part out', () => {
  const doc = new Y.Doc();
  doc.getXmlFragment('default').insert(0, [new Y.XmlElement('hologram')]);
  expect(() => renderHtml(doc)).toThrow(/hologram/);
});

it('tells the blanks the editor appends from text', () => {
  expect(withoutTrailingBlanks('<h1>a</h1><p></p><p></p>')).toBe('<h1>a</h1>');
  expect(withoutTrailingBlanks('<p></p>')).toBe('');
  expect(withoutTrailingBlanks('<p></p><p>a</p>')).toBe('<p></p><p>a</p>');
  expect(withoutTrailingBlanks(null)).toBe('');
});

it('leaves out the character Postgres cannot store', () => {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText('a\0b')]);
  doc.getXmlFragment('default').insert(0, [paragraph]);
  expect(renderHtml(doc)).toBe('<p>ab</p>');
});
