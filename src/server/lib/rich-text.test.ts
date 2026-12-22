import { describe, expect, it } from 'vitest';
import { mentionExcerpt, newlyMentionedUserIds } from './rich-text';

const ALICE = '00000000-0000-4000-8000-00000000000a';
const BOB = '00000000-0000-4000-8000-00000000000b';
const mention = (id: string, name: string) =>
  `<span class="mention" data-type="mention" data-id="${id}">@${name}</span>`;

describe('newlyMentionedUserIds', () => {
  it('returns only ids the previous text did not mention', () => {
    const before = `<p>${mention(ALICE, 'Alice')}</p>`;
    expect(newlyMentionedUserIds(before, `${before}<p>${mention(BOB, 'Bob')}</p>`)).toEqual([BOB]);
    expect(newlyMentionedUserIds(before, before)).toEqual([]);
    expect(newlyMentionedUserIds(null, before)).toEqual([ALICE]);
    expect(newlyMentionedUserIds(before, null)).toEqual([]);
  });
});

describe('mentionExcerpt', () => {
  it('starts at the paragraph with the mention, not at the top of the text', () => {
    const html = `<h1>Plan</h1><p>${'long intro '.repeat(50)}</p><p>Over to ${mention(BOB, 'Bob')} &amp; co</p>`;
    expect(mentionExcerpt(html, BOB, 200)).toBe('Over to @Bob & co');
  });

  it('falls back to the start when the person is not in the text', () => {
    expect(mentionExcerpt('<p>Hello</p>', BOB, 200)).toBe('Hello');
    expect(mentionExcerpt('', BOB, 200)).toBeUndefined();
  });
});
