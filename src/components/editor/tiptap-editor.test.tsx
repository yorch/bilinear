import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { suggestionPopupHost } from './suggestion-popup';
import { TipTapEditor } from './tiptap-editor';

vi.mock('@/hooks/use-translations', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('@/hooks/use-mod-key', () => ({ useModKey: () => 'Ctrl' }));

const MENTION =
  '<p>hi <span data-type="mention" class="mention" data-id="u1" data-label="Alice">@Alice</span></p>';

async function renderEditor(props: ComponentProps<typeof TipTapEditor>) {
  const { container } = render(
    <>
      <TipTapEditor {...props} />
      <button type="button">outside</button>
    </>,
  );
  await waitFor(() => expect(container.querySelector('.ProseMirror')).not.toBeNull());
  return container.querySelector('.ProseMirror') as HTMLElement;
}

describe('TipTapEditor mentions', () => {
  it('renders a stored mention as a chip even when the caller offers no mention items', async () => {
    const editor = await renderEditor({ content: MENTION, readOnly: true });
    expect(editor.querySelector('.mention')).toHaveAttribute('data-id', 'u1');
  });

  it('keeps data-type and data-id when the surrounding text is edited', async () => {
    const onChange = vi.fn();
    const editor = await renderEditor({ content: MENTION, onChange, showToolbar: true });
    act(() => editor.focus());
    fireEvent.click(screen.getByRole('button', { name: 'editor.toolbar.bulletList' }));
    const html = onChange.mock.lastCall?.[0] as string;
    expect(html).toContain('<ul>');
    expect(html).toMatch(/data-type="mention"[^>]*data-id="u1"/);
  });
});

describe('TipTapEditor onBlur', () => {
  it('fires when focus leaves for elsewhere on the page', async () => {
    const onBlur = vi.fn();
    const editor = await renderEditor({ onBlur, showToolbar: true });
    act(() => editor.focus());
    act(() => screen.getByText('outside').focus());
    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  it('does not fire while focus moves within the editor (toolbar button)', async () => {
    const onBlur = vi.fn();
    const editor = await renderEditor({ onBlur, showToolbar: true });
    act(() => editor.focus());
    act(() => screen.getByRole('button', { name: 'editor.toolbar.link' }).focus());
    expect(onBlur).not.toHaveBeenCalled();
  });

  it('does not fire when the window loses focus (native file chooser)', async () => {
    const onBlur = vi.fn();
    const editor = await renderEditor({ onBlur, showToolbar: true });
    act(() => editor.focus());
    // A window blur dispatches the event but leaves `activeElement` in place.
    fireEvent.focusOut(editor, { relatedTarget: null });
    expect(document.activeElement).toBe(editor);
    expect(onBlur).not.toHaveBeenCalled();
  });
});

describe('suggestionPopupHost', () => {
  it('is the enclosing dialog, so the popup shares its top layer', () => {
    document.body.innerHTML = '<dialog><p id="in"></p></dialog><p id="out"></p>';
    const at = (id: string) => suggestionPopupHost(document.getElementById(id) as HTMLElement);
    expect(at('in').tagName).toBe('DIALOG');
    expect(at('out')).toBe(document.body);
  });
});
