import { describe, expect, it } from 'vitest';
import { mergeBlocks, mergeHtml, splitHtmlBlocks } from './rich-text-merge';

const merge = (base: string, mine: string, theirs: string, old: string[] = []) =>
  mergeBlocks([...base], [...mine], [...theirs], new Set(old)).join('');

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
