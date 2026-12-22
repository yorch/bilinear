import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { EDITOR_SCHEMA } from '@/server/yjs/render-html';
import { type CollabRoom, collabFragment } from './collab-connection';
import { BlockHistory, occupiedBlocks } from './room-merge';

it('remembers a long list within bounds, and always what is still there', () => {
  const { bulletList, doc, listItem, paragraph } = EDITOR_SCHEMA.nodes;
  const line = (text: string) => paragraph.create(null, EDITOR_SCHEMA.text(text));
  const item = (text: string) => listItem.create(null, line(text));
  const items = Array.from({ length: 2_000 }, (_, i) => item(`item ${i}`));
  const history = new BlockHistory();
  const first = line('typed first');
  const show = (last: string) =>
    history.note(doc.create(null, [first, bulletList.create(null, [...items, item(last)])]), true);
  for (let key = 0; key < 1_000; key++) {
    show(`key ${key}`);
  }
  const { isForeign, superseded } = history.mergeOptions();
  expect([...superseded].reduce((sum, json) => sum + json.length, 0)).toBeLessThan(40_000_000);
  expect(isForeign(JSON.stringify(first.toJSON()))).toBe(false);
  expect(superseded.has(JSON.stringify(item('key 990').toJSON()))).toBe(true);
}, 30_000);

it('knows the line a colleague just began before their caret is announced', () => {
  const theirs = new Y.Doc();
  const line = (text: string) => {
    const element = new Y.XmlElement('paragraph');
    collabFragment(theirs).push([element]);
    if (text) {
      element.insert(0, [new Y.XmlText(text)]);
    }
    return element;
  };
  const first = line('one');
  line('two');
  const caret = Y.createRelativePositionFromTypeIndex(first.get(0) as Y.XmlText, 3);
  const mine = new Y.Doc();
  const sync = () => Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs));
  const states = new Map<number, object>([
    [theirs.clientID, { cursor: { head: Y.relativePositionToJSON(caret) } }],
  ]);
  const room = { doc: mine, provider: { awareness: { getStates: () => states } } };
  const occupied = () => [...occupiedBlocks(room as unknown as CollabRoom)].sort();

  line('');
  sync();
  expect(occupied()).toEqual([0, 2]);

  const typed = collabFragment(theirs).get(1) as Y.XmlElement;
  (typed.get(0) as Y.XmlText).insert(3, '!');
  sync();
  expect(occupied()).toEqual([0, 1]);

  // Somebody who has left is not writing.
  states.clear();
  expect(occupied()).toEqual([]);
});
