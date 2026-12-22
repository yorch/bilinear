import { describe, expect, it } from 'vitest';
import { mergeBlocks, mergeHtml, splitHtmlBlocks } from './rich-text-merge';

const merge = (base: string, mine: string, theirs: string, old: string[] = []) =>
  mergeBlocks([...base], [...mine], [...theirs], { superseded: new Set(old) })
    .map(({ block }) => block)
    .join('');

describe('mergeBlocks', () => {
  it.each([
    ['only I changed it', 'abc', 'aXc', 'abc', 'aXc'],
    ['only they changed it', 'abc', 'abc', 'aYc', 'aYc'],
    ['different places', 'abcd', 'Xbcd', 'abcY', 'XbcY'],
    ['the same edit twice', 'abc', 'aXc', 'aXc', 'aXc'],
    ['one block both rewrote keeps both', 'abc', 'aXc', 'aYc', 'aYXc'],
    ['both appended', 'a', 'aX', 'aY', 'aYX'],
    ['I deleted what they left alone', 'abc', 'ac', 'abcY', 'acY'],
    ['they started from nothing', '', 'X', 'Y', 'YX'],
    ['they emptied it, I left it alone', 'ab', 'ab', '', ''],
    ['they emptied it, I rewrote one block', 'ab', 'aX', '', 'X'],
  ])('%s', (_label, base, mine, theirs, merged) => {
    expect(merge(base, mine, theirs)).toBe(merged);
  });

  it('replaces an earlier version of my own block instead of repeating it', () => {
    // Saved as X, typed on to Z; the document came back holding the save.
    expect(merge('abc', 'aZc', 'aXcY')).toBe('aXZcY');
    expect(merge('abc', 'aZc', 'aXcY', ['b', 'X'])).toBe('aZcY');
  });
});

it('does not repeat a block that was stored while I was still typing it', () => {
  expect(mergeHtml('<p>a</p>', '<p>abcd</p>', '<p>abc</p>')).toBe('<p>abcd</p>');
  expect(mergeHtml('', '<p>abcd</p><p>e</p>', '<p>ab</p><p>new</p>')).toBe(
    '<p>abcd</p><p>e</p><p>new</p>',
  );
  // Not all of theirs is in mine, so both stay.
  expect(mergeHtml('<p>a</p>', '<p>abcd</p>', '<p>abX</p>')).toBe('<p>abX</p><p>abcd</p>');
});

describe('splitHtmlBlocks', () => {
  it('splits at the top level only', () => {
    const blocks = [
      '<h2>A &lt; b</h2>',
      '<ul><li><p>one<br>two</p></li><li><p>three</p></li></ul>',
      '<hr>',
      '<p title="a > b">x <img src="/a.png"> y</p>',
      '<p></p>',
    ];
    expect(splitHtmlBlocks(blocks.join(''))).toEqual(blocks);
    expect(splitHtmlBlocks('plain <b>text</b>')).toEqual(['plain ', '<b>text</b>']);
    expect(splitHtmlBlocks('')).toEqual([]);
  });
});

describe('mergeHtml', () => {
  it('keeps a paragraph someone added while I was offline', () => {
    expect(
      mergeHtml('<p>one</p><p>two</p>', '<p>one!</p><p>two</p>', '<p>one</p><p>two</p><p>new</p>'),
    ).toBe('<p>one!</p><p>two</p><p>new</p>');
  });
});

it('takes no time over text made to look like endless tags', () => {
  const started = performance.now();
  for (const piece of ['<a', '<a "', "<a '"]) {
    splitHtmlBlocks(piece.repeat(25_000));
  }
  expect(performance.now() - started).toBeLessThan(1_000);
});

describe('lists and tables both sides changed', () => {
  const task = (text: string, done = false) =>
    `<li data-checked="${done}" data-type="taskItem"><label><input type="checkbox"${done ? ' checked="checked"' : ''}><span></span></label><div><p>${text}</p></div></li>`;
  const tasks = (...items: string[]) => `<ul data-type="taskList">${items.join('')}</ul>`;

  it('ticks both boxes when two people tick one each', () => {
    // As written by the API; editors write the longer form.
    const base =
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>one</p></li><li data-type="taskItem"><p>two</p></li><li data-type="taskItem" data-checked="false"><p>three</p></li></ul>';
    expect(
      mergeHtml(
        base,
        tasks(task('one', true), task('two'), task('three')),
        tasks(task('one'), task('two'), task('three', true)),
      ),
    ).toBe(tasks(task('one', true), task('two'), task('three', true)));
  });

  it('merges rows, and nested lists', () => {
    const table = (...rows: string[][]) =>
      `<table><tbody>${rows.map(row => `<tr>${row.map(cell => `<td><p>${cell}</p></td>`).join('')}</tr>`).join('')}</tbody></table>`;
    expect(
      mergeHtml(
        table(['a', 'b'], ['c', 'd']),
        table(['a!', 'b'], ['c', 'd'], ['mine', '']),
        table(['a', 'b?'], ['c', 'd']),
      ),
    ).toBe(table(['a!', 'b?'], ['c', 'd'], ['mine', '']));
    // Another number of columns does not fit into it.
    expect(mergeHtml(table(['a', 'b']), table(['a!', 'b']), table(['a', 'b', 'c']))).toBe(
      table(['a', 'b', 'c']) + table(['a!', 'b']),
    );
    expect(
      mergeHtml(
        '<ul><li><p>a</p><ul><li><p>x</p></li></ul></li></ul>',
        '<ul><li><p>a</p><ul><li><p>x</p></li><li><p>mine</p></li></ul></li></ul>',
        '<ul><li><p>a</p><ul><li><p>x</p></li></ul></li><li><p>theirs</p></li></ul>',
      ),
    ).toBe(
      '<ul><li><p>a</p><ul><li><p>x</p></li><li><p>mine</p></li></ul></li><li><p>theirs</p></li></ul>',
    );
  });
});

it('leaves neighbours that were rewritten by one side each in their order', () => {
  expect(
    mergeHtml('<p>one</p><p>two</p>', '<p>one mine</p><p>two</p>', '<p>one</p><p>two theirs</p>'),
  ).toBe('<p>one mine</p><p>two theirs</p>');
});

it('keeps the empty line I am in, and the one somebody else is in', () => {
  const p = (text = '') =>
    text
      ? `{"type":"paragraph","content":[{"type":"text","text":"${text}"}]}`
      : '{"type":"paragraph"}';
  const caret = mergeBlocks([p('a')], [p('a'), p()], [p('a'), p(), p('b')], {
    caret: 1,
    occupied: new Set([1]),
  });
  expect(caret.filter(({ block }) => block === p())).toHaveLength(2);
  expect(caret.some(({ block, mine }) => mine === 1 && block === p())).toBe(true);
});

it('does not take a line somebody just began for the start of another one', () => {
  const p = (text: string) =>
    JSON.stringify({ content: [{ text, type: 'text' }], type: 'paragraph' });
  // My screen is behind on what they wrote; nobody says where they are.
  const merged = mergeBlocks(
    [],
    [p('mine more'), p('c170 c')],
    [p('mine'), p('c170 c171'), p('c')],
    {
      isForeign: block => block.includes('c1'),
    },
  );
  expect(merged.map(({ block }) => block)).toEqual([p('mine more'), p('c170 c171'), p('c')]);
});

it('keeps a line I did not change since the base when theirs lost only a space', () => {
  const p = (text: string) =>
    JSON.stringify({ content: [{ text, type: 'text' }], type: 'paragraph' });
  const merged = mergeBlocks(
    [p('Alpha'), p('one two ')],
    [p('Alpha'), p('one two '), p('three')],
    [p('Alpha ANA'), p('one two')],
    { superseded: new Set([p('one two'), p('one two ')]) },
  );
  expect(merged.map(({ block }) => block)).toEqual([p('Alpha ANA'), p('one two'), p('three')]);
});

it('does not take long for lists nested without end', () => {
  const nested = (text: string) =>
    `${'<ul><li><p>a</p>'.repeat(300)}<p>${text}</p>${'</li></ul>'.repeat(300)}`;
  const start = performance.now();
  expect(mergeHtml(nested('b'), nested('mine'), nested('theirs'))).toBe(
    nested('theirs') + nested('mine'),
  );
  expect(performance.now() - start).toBeLessThan(500);
});
