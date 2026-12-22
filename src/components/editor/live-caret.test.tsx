/** What a colleague does elsewhere in a live document must not move my caret. */
import { Editor } from '@tiptap/core';
import { Collaboration } from '@tiptap/extension-collaboration';
import StarterKit from '@tiptap/starter-kit';
import { prosemirrorToYXmlFragment } from '@tiptap/y-tiptap';
import { afterEach, expect, it } from 'vitest';
import * as Y from 'yjs';

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) {
    editor.destroy();
  }
});

function open(doc: Y.Doc): Editor {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: [
      StarterKit.configure({ trailingNode: false, undoRedo: false }),
      Collaboration.configure({ document: doc }),
    ],
  });
  editors.push(editor);
  return editor;
}

/** Two editors on copies of one document that send each other every change. */
function pair(html: string): { ana: Editor; ben: Editor } {
  const mine = new Y.Doc();
  const theirs = new Y.Doc();
  const source = new Editor({ content: html, extensions: [StarterKit] });
  prosemirrorToYXmlFragment(source.state.doc, mine.getXmlFragment('default'));
  source.destroy();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
  mine.on('update', (update, origin) => origin !== 'net' && Y.applyUpdate(theirs, update, 'net'));
  theirs.on('update', (update, origin) => origin !== 'net' && Y.applyUpdate(mine, update, 'net'));
  return { ana: open(mine), ben: open(theirs) };
}

const lines = (editor: Editor) =>
  editor.state.doc.content.content.map(node => node.textContent).join('|');

/** Puts the caret at the end of the paragraph with this text. */
function caretAfter(editor: Editor, text: string) {
  editor.state.doc.forEach((node, pos) => {
    if (node.textContent === text) {
      editor.commands.setTextSelection(pos + 1 + node.content.size);
    }
  });
}

it.each([
  ['above', 'Alpha', 'Alpha||Omega|typed'],
  ['below', 'Tail', 'Alpha|Omega|typed|Tail|'],
])('stays on my empty line when a colleague makes another one %s', (_where, at, expected) => {
  const { ana, ben } = pair(
    at === 'Tail' ? '<p>Alpha</p><p>Omega</p><p>Tail</p>' : '<p>Alpha</p><p>Omega</p>',
  );
  caretAfter(ana, at);
  caretAfter(ben, 'Omega');
  ben.commands.splitBlock();
  ana.commands.splitBlock();
  ben.commands.insertContent('typed');
  expect(lines(ben)).toBe(expected);
  expect(lines(ana)).toBe(expected);
});

it('stays on my empty line when a colleague removes one above', () => {
  const { ana, ben } = pair('<p></p><p>Alpha</p><p></p><p>Omega</p>');
  ben.commands.setTextSelection(ben.state.doc.content.size - 'Omega'.length - 3);
  expect(ben.state.selection.$from.index(0)).toBe(2);
  ana.commands.deleteRange({ from: 0, to: 2 });
  ben.commands.insertContent('typed');
  expect(lines(ben)).toBe('Alpha|typed|Omega');
});

it('stays on my line when a colleague types there too', () => {
  const { ana, ben } = pair('<p></p><p>Alpha</p><p></p>');
  ben.commands.setTextSelection(ben.state.doc.content.size - 1);
  ana.commands.insertContentAt(ana.state.doc.content.size - 1, 'hers');
  ben.commands.insertContent('mine');
  expect(lines(ben)).toMatch(/^\|Alpha\|(minehers|hersmine)$/);
});

it('still follows my text when a colleague moves it into another block', () => {
  const { ana, ben } = pair('<p>Alpha</p><p>Omega</p>');
  caretAfter(ben, 'Omega');
  // Enter at the start of the paragraph I am in.
  ana.commands.setTextSelection('Alpha'.length + 3);
  ana.commands.splitBlock();
  ben.commands.insertContent('!');
  expect(lines(ben)).toBe('Alpha||Omega!');
});
