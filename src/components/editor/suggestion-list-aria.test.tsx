import { act, cleanup, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MentionList, type MentionListHandle } from './mention-list';
import { SlashCommandList, type SlashCommandListHandle } from './slash-command-list';
import { filterSlashCommands } from './slash-commands';

vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

const down = new KeyboardEvent('keydown', { key: 'ArrowDown' });

function expectEditorFollows(editorDom: HTMLElement, index: number) {
  const listbox = screen.getByRole('listbox');
  expect(listbox.id).not.toBe('');
  expect(editorDom.getAttribute('aria-controls')).toBe(listbox.id);
  expect(editorDom.getAttribute('aria-expanded')).toBe('true');
  expect(editorDom.getAttribute('aria-activedescendant')).toBe(
    screen.getAllByRole('option')[index]?.id,
  );
}

describe('suggestion lists and the focused editor', () => {
  it('points the editor at the highlighted mention, and lets go on close', () => {
    const editorDom = document.createElement('div');
    const ref = createRef<MentionListHandle>();
    const items = [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
    ];
    const { unmount } = render(
      <MentionList command={vi.fn()} editorDom={editorDom} items={items} ref={ref} />,
    );
    expectEditorFollows(editorDom, 0);
    act(() => {
      ref.current?.onKeyDown(down);
    });
    expectEditorFollows(editorDom, 1);
    unmount();
    expect(editorDom.attributes).toHaveLength(0);
  });

  it('does the same for the slash menu', () => {
    const editorDom = document.createElement('div');
    const ref = createRef<SlashCommandListHandle>();
    const items = filterSlashCommands('', key => key).slice(0, 2);
    render(<SlashCommandList command={vi.fn()} editorDom={editorDom} items={items} ref={ref} />);
    act(() => {
      ref.current?.onKeyDown(down);
    });
    expectEditorFollows(editorDom, 1);
  });
});
