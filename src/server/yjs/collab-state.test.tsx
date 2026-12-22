/**
 * Runs in jsdom so the HTML and the Yjs document both come from the editor's
 * real schema: the fingerprint is only useful if it sees through every way the
 * two renderings of one document differ.
 */
import { generateHTML, generateJSON, getSchema } from '@tiptap/core';
import { Image } from '@tiptap/extension-image';
import Mention from '@tiptap/extension-mention';
import { Table } from '@tiptap/extension-table';
import { TableCell } from '@tiptap/extension-table-cell';
import { TableHeader } from '@tiptap/extension-table-header';
import { TableRow } from '@tiptap/extension-table-row';
import { TaskItem } from '@tiptap/extension-task-item';
import { TaskList } from '@tiptap/extension-task-list';
import StarterKit from '@tiptap/starter-kit';
import { describe, expect, it } from 'vitest';
import { prosemirrorJSONToYDoc } from 'y-prosemirror';
import * as Y from 'yjs';
import { Details, DetailsSummary } from '@/components/editor/details-node';
import { EmbedNode } from '@/components/editor/embed-node';
import { MermaidNode } from '@/components/editor/mermaid-node';
import {
  fingerprintDoc,
  fingerprintHtml,
  HtmlBaseline,
  hashHtml,
  packState,
  unpackState,
  usableState,
} from './collab-state';

const extensions = [
  StarterKit,
  Image,
  Mention,
  Mention.extend({ name: 'issueMention' }),
  Table,
  TableRow,
  TableHeader,
  TableCell,
  TaskList,
  TaskItem.configure({ nested: true }),
  Details,
  DetailsSummary,
  EmbedNode,
  MermaidNode,
];

/** One document as the editor saves it: the HTML column and the Yjs state. */
function render(source: string) {
  const json = generateJSON(source, extensions);
  const doc = prosemirrorJSONToYDoc(getSchema(extensions), json, 'default');
  return { doc, html: generateHTML(json, extensions) };
}

const RICH = `
  <h2>Plan &amp; scope &lt;v2&gt;</h2>
  <p>Some <strong>bold</strong>, <em>mixed <code>a &lt; b</code></em> and
     <a href="https://example.com/?a=1&amp;b=2">a link</a><br>next line</p>
  <p><span data-type="mention" data-id="u-1" data-label="Ana">@Ana</span> see
     <span data-type="issueMention" data-id="i-9" data-label="ENG-9">#ENG-9</span></p>
  <ul data-type="taskList">
    <li data-type="taskItem" data-checked="true"><p>done</p></li>
    <li data-type="taskItem" data-checked="false"><p>open</p></li>
  </ul>
  <pre><code class="language-ts">const x = "1 > 0";</code></pre>
  <table><tbody><tr><th><p>H</p></th></tr><tr><td><p>c</p></td></tr></tbody></table>
  <img src="/api/uploads/a.png" alt="shot">
  <div data-type="mermaid" data-code="graph TD; A--&gt;B"></div>
  <div data-type="embed" data-url="https://example.com/v"></div>`;

describe('fingerprints', () => {
  it('sees one document in both renderings', () => {
    const { doc, html } = render(RICH);
    expect(html).toContain('data-code');
    expect(html).toContain('data-type="mention"');
    expect(fingerprintHtml(html)).toBe(fingerprintDoc(doc));
  });

  it.each([
    ['text', 'bold', 'bolder'],
    ['a link target', '?a=1', '?a=2'],
    ['a mentioned person', 'u-1', 'u-2'],
    ['a ticked task', 'data-checked="false"', 'data-checked="true"'],
    ['an image', 'a.png', 'b.png'],
    ['a diagram', 'graph TD', 'graph LR'],
    ['an embed', 'example.com/v', 'example.com/w'],
  ])('tells documents apart by %s', (_label, from, to) => {
    expect(RICH).toContain(from);
    const changed = render(RICH.replace(from, to));
    expect(fingerprintHtml(changed.html)).not.toBe(fingerprintDoc(render(RICH).doc));
    expect(fingerprintHtml(changed.html)).toBe(fingerprintDoc(changed.doc));
  });

  it('treats every empty document as the same', () => {
    expect(fingerprintHtml(null)).toBe(fingerprintDoc(new Y.Doc()));
    expect(fingerprintHtml('<p></p>')).toBe(fingerprintDoc(new Y.Doc()));
  });
});

describe('usableState', () => {
  const stateOf = (source: string, agreedWith: string) =>
    packState(Y.encodeStateAsUpdate(render(source).doc), hashHtml(agreedWith));

  it('drops a state whose HTML was replaced by someone else', () => {
    const state = stateOf('<p>old</p>', '<p>old</p>');
    expect(usableState(state, '<p>written through the API</p>')).toBeNull();
  });

  it('keeps edits that never reached the HTML column', () => {
    const state = stateOf('<p>saved and then some</p>', '<p>saved</p>');
    expect(usableState(state, '<p>saved</p>')).not.toBeNull();
  });

  it('keeps a state the editor saved the HTML of afterwards', () => {
    const state = stateOf('<p>final</p>', '<p>before</p>');
    expect(usableState(state, '<p>final</p>')).not.toBeNull();
  });

  it('keeps a state from before the envelope, whose history is unknown', () => {
    const update = Y.encodeStateAsUpdate(render('<p>old</p>').doc);
    expect(unpackState(update)).toEqual({ htmlHash: null, update: Buffer.from(update) });
    expect(usableState(update, '<p>anything</p>')).not.toBeNull();
  });
});

describe('HtmlBaseline', () => {
  it("follows the session's own blur-saves, even once typing has moved on", () => {
    const baseline = new HtmlBaseline(hashHtml(null));
    baseline.noteContent(render('<p>one</p>').doc);
    baseline.noteContent(render('<p>one two</p>').doc);
    expect(baseline.settle('<p>one</p>')).toBe(hashHtml('<p>one</p>'));
  });

  it('does not adopt HTML this session never contained', () => {
    const baseline = new HtmlBaseline(hashHtml('<p>one</p>'));
    baseline.noteContent(render('<p>one two</p>').doc);
    expect(baseline.settle('<p>external</p>')).toBe(hashHtml('<p>one</p>'));
  });
});

it('takes no time over text made to look like endless tags or attributes', () => {
  const started = performance.now();
  for (const html of ['<a "'.repeat(25_000), `<a ${'x'.repeat(100_000)}>`]) {
    fingerprintHtml(html);
  }
  expect(performance.now() - started).toBeLessThan(1_000);
});
