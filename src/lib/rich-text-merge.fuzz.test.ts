/** Random edits by two people, merged: what one of them wrote must be there, once. */
import { expect, it } from 'vitest';
import { prosemirrorJSONToYDoc } from 'y-prosemirror';
import { EDITOR_SCHEMA, renderHtml } from '@/server/yjs/render-html';
import { mergeBlocks, mergeHtml } from './rich-text-merge';

interface Block {
  attrs?: Record<string, unknown>;
  content?: Block[];
  text?: string;
  type: string;
}

function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    below: (n: number) => Math.floor(next() * n),
    pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)],
  };
}
type Random = ReturnType<typeof random>;

let words = 0;
const word = (who: string) => `${who}${(words++).toString(36).padStart(3, '0')}`;
const paragraph = (text: string): Block =>
  text ? { content: [{ text, type: 'text' }], type: 'paragraph' } : { type: 'paragraph' };
const list = (type: string, items: Block[]): Block => ({ content: items, type });
const item = (rng: Random, type: string, who: string): Block =>
  type === 'taskList'
    ? { attrs: { checked: rng.below(2) === 1 }, content: [paragraph(word(who))], type: 'taskItem' }
    : { content: [paragraph(word(who))], type: 'listItem' };

function block(rng: Random, who: string): Block {
  const type = rng.pick(['p', 'p', 'p', 'empty', 'bulletList', 'taskList', 'table', 'blockquote']);
  switch (type) {
    case 'p':
      return paragraph(`${word(who)} ${word(who)}`);
    case 'empty':
      return paragraph('');
    case 'table':
      return list(
        'table',
        [0, 1].map(() => ({
          content: [0, 1].map(() => ({ content: [paragraph(word(who))], type: 'tableCell' })),
          type: 'tableRow',
        })),
      );
    case 'blockquote':
      return list('blockquote', [paragraph(word(who)), paragraph(word(who))]);
    default:
      return list(
        type,
        Array.from({ length: 1 + rng.below(3) }, () => item(rng, type, who)),
      );
  }
}

const wordsOf = (blocks: Block[]): string[] =>
  JSON.stringify(blocks).match(/[BMT][0-9a-z]{3}(?=[" ])/g) ?? [];
const count = (all: string[], one: string) => all.filter(w => w === one).length;

/**
 * Edits `blocks` in place; returns the original words of the paragraphs it touched,
 * and those of the whole blocks they are in.
 */
function edit(rng: Random, blocks: Block[], who: string) {
  const touched = new Set<string>();
  const near = new Set<string>();
  const touch = (at: Block) => {
    for (const w of wordsOf([at])) {
      touched.add(w);
    }
  };
  for (let n = 1 + rng.below(4); n > 0; n--) {
    const at = rng.below(blocks.length + 1);
    const target = blocks[at];
    const action = rng.below(6);
    if (!target || action === 0) {
      blocks.splice(at, 0, block(rng, who));
      continue;
    }
    for (const w of wordsOf([target])) {
      near.add(w);
    }
    if (action === 1 && blocks.length > 1) {
      touch(target);
      blocks.splice(at, 1);
    } else if (target.type === 'paragraph') {
      touch(target);
      const old = target.content?.[0].text ?? '';
      const added = word(who);
      target.content = [
        { text: old ? rng.pick([`${old} ${added}`, `${added} ${old}`]) : added, type: 'text' },
      ];
    } else if (/List$/.test(target.type) && target.content) {
      const items = target.content;
      const i = rng.below(items.length);
      if (action === 2) {
        items.splice(i, 0, item(rng, target.type, who));
      } else if (action === 3 && target.type === 'taskList') {
        items[i].attrs = { checked: !items[i].attrs?.checked };
      } else if (action === 4 && items.length > 1) {
        touch(items[i]);
        items.splice(i, 1);
      } else {
        const inner = items[i].content as Block[];
        touch(inner[0]);
        inner[0] = paragraph(`${inner[0].content?.[0].text ?? ''} ${word(who)}`.trim());
      }
    } else {
      // A cell of a table, or a paragraph of a quote.
      let parent = target;
      while (parent.content?.[0].type !== 'paragraph') {
        parent = rng.pick(parent.content as Block[]);
      }
      const i = rng.below(parent.content.length);
      touch(parent.content[i]);
      parent.content[i] = paragraph(
        `${parent.content[i].content?.[0].text ?? ''} ${word(who)}`.trim(),
      );
    }
  }
  return { near, touched };
}

const node = (blocks: Block[]) => EDITOR_SCHEMA.nodeFromJSON({ content: blocks, type: 'doc' });
const html = (blocks: Block[]) =>
  renderHtml(prosemirrorJSONToYDoc(EDITOR_SCHEMA, node(blocks).toJSON(), 'default'));
const strings = (blocks: Block[]) =>
  node(blocks).content.content.map(n => JSON.stringify(n.toJSON()));

// Far beyond the default, a few seeds rewrite so much of a short list or table that
// it is no longer recognised, and both versions stay.
const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 500);

it('keeps what either side wrote, once, and stays valid', () => {
  for (let seed = 1; seed <= ROUNDS; seed++) {
    const rng = random(seed);
    words = 0;
    const base = Array.from({ length: 1 + rng.below(5) }, () => block(rng, 'B'));
    const mine = structuredClone(base);
    const theirs = structuredClone(base);
    const myPlaces = edit(rng, mine, 'M');
    const theirPlaces = edit(rng, theirs, 'T');

    const merged = mergeBlocks(strings(base), strings(mine), strings(theirs));
    const result = merged.map(({ block: json }) => JSON.parse(json) as Block);
    const note = `seed ${seed}\nbase   ${html(base)}\nmine   ${html(mine)}\ntheirs ${html(theirs)}\nresult ${html(result)}`;
    if (result.length > 0) {
      expect(() => node(result).check(), note).not.toThrow();
    }
    const all = wordsOf(result);
    const [inBase, inMine, inTheirs] = [base, mine, theirs].map(wordsOf);
    for (const w of [...inMine, ...inTheirs]) {
      if (!inBase.includes(w)) {
        expect(count(all, w), `${w} ${note}`).toBe(1);
      }
    }
    for (const w of inBase) {
      const isKept = inMine.includes(w) && inTheirs.includes(w);
      // Removed by one, but it is part of something the other changed.
      const isNear = !isKept && myPlaces.near.has(w) && theirPlaces.near.has(w);
      const isContested = isNear || (myPlaces.touched.has(w) && theirPlaces.touched.has(w));
      if (!isContested) {
        expect(count(all, w), `${w} ${note}`).toBe(isKept ? 1 : 0);
      } else if (isKept) {
        expect(count(all, w), `${w} ${note}`).toBeGreaterThan(0);
      }
    }
    const origins = merged.flatMap(({ theirs: t }) => (t === null ? [] : [t]));
    expect(origins, note).toEqual([...new Set(origins)].sort((a, b) => a - b));
    // Both notations agree.
    expect(mergeHtml(html(base), html(mine), html(theirs)), note).toBe(html(result));
  }
}, 600_000);

/**
 * People write in one live text, key by key, each in their own lines. The room is
 * lost, comes back with an older text, and they rejoin one after another, writing all
 * along. The words look alike, as they do in lists and tables.
 */
it('puts a lost room together again without repeating or dropping anything', () => {
  interface Person {
    /** The line they are in. */
    at: number;
    isMine: Set<string>;
    lines: string[];
    name: string;
    seen: Set<string>;
    typed: string;
    word: number;
  }
  const json = (text: string) => JSON.stringify(paragraph(text));
  const text = (line: string) => (JSON.parse(line) as Block).content?.[0].text ?? '';
  for (let seed = 1; seed <= ROUNDS * 4; seed++) {
    const rng = random(seed);
    const people: Person[] = ['a', 'b', 'c'].slice(0, 2 + rng.below(2)).map((name, i) => ({
      at: i,
      isMine: new Set(),
      lines: [],
      name,
      seen: new Set(),
      typed: '',
      word: 0,
    }));
    let room = people.map(({ name }) => json(`${name} starts`));
    for (const person of people) {
      person.typed = `${person.name} starts`;
      person.lines = [...room];
      person.seen = new Set(room);
    }
    const keys = new Map<Person, string[]>(people.map(person => [person, []]));
    const nextKey = (person: Person): string => {
      const queue = keys.get(person) ?? [];
      if (queue.length === 0) {
        const word = `${person.name}${String(person.word++).padStart(3, '0')}`;
        queue.push(person.word % 4 === 0 ? '\n' : ' ', ...word);
      }
      return queue.shift() ?? '';
    };
    /** In the room, where the others see it, or alone. */
    const press = (person: Person, live: Person[] | null) => {
      const lines = live ? room : person.lines;
      const key = nextKey(person);
      person.typed += key;
      const line = key === '\n' ? json('') : json(text(lines[person.at]) + key);
      lines.splice(key === '\n' ? person.at + 1 : person.at, key === '\n' ? 0 : 1, line);
      if (key === '\n') {
        for (const other of live ?? []) {
          if (other !== person && other.at > person.at) {
            other.at++;
          }
        }
        person.at++;
      }
      person.isMine.add(line);
      person.seen.add(line);
    };
    const show = (to: Person[]) => {
      for (const person of to) {
        person.lines = [...room];
        for (const line of room) {
          person.seen.add(line);
        }
      }
    };
    let saved = [...room];
    let stored = [...room];
    const trace: string[] = [];
    for (let n = 20 + rng.below(120); n > 0; n--) {
      press(rng.pick(people), people);
      show(people);
      const event = rng.below(40);
      if (event === 0) {
        saved = [...room];
      }
      if (event < 4) {
        stored = [...room];
      }
    }
    // Storing HTML loses the spaces at the end of a paragraph.
    room = rng.below(2) ? stored.map(line => json(text(line).trimEnd())) : stored;
    const live: Person[] = [];
    while (live.length < people.length) {
      const person = rng.pick(people);
      if (live.includes(person)) {
        press(person, live);
        show(live);
        continue;
      }
      if (rng.below(12) > 0) {
        press(person, null);
        continue;
      }
      const occupied = new Set(live.map(other => other.at));
      const before = room;
      const merged = mergeBlocks(saved, person.lines, room, {
        caret: person.at,
        isForeign: line => !person.isMine.has(line),
        occupied,
        superseded: person.seen,
      });
      room = merged.map(({ block: line }) => line);
      const print = (lines: string[]) => lines.map(text).join(' | ');
      trace.push(
        `${person.name} saved: ${print(saved)}`,
        `  mine:  ${print(person.lines)}`,
        `  room:  ${print(before)}`,
        `  gives: ${print(room)}`,
      );
      for (const other of live) {
        other.at = merged.findIndex(({ theirs }) => theirs === other.at);
        expect(other.at, `line of ${other.name}, seed ${seed}\n${trace.join('\n')}`).not.toBe(-1);
      }
      person.at = merged.findIndex(({ mine }) => mine === person.at);
      expect(person.at, `caret of ${person.name}, seed ${seed}\n${trace.join('\n')}`).not.toBe(-1);
      live.push(person);
      show(live);
    }
    const note = `seed ${seed}\n${trace.join('\n')}\nend: ${room.map(text).join(' | ')}`;
    for (const { name, typed } of people) {
      const lines = room.map(text).filter(line => line.startsWith(name));
      expect(
        lines.map(line => line.trimEnd()),
        note,
      ).toEqual(
        typed
          .split('\n')
          .filter(Boolean)
          .map(line => line.trimEnd()),
      );
    }
  }
}, 600_000);
