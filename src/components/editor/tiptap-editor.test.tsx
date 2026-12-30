import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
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

describe('TipTapEditor editing', () => {
  const instance = (el: HTMLElement) => (el as HTMLElement & { editor: Editor }).editor;
  const paste = (el: HTMLElement, text: string) =>
    fireEvent.paste(el, {
      clipboardData: {
        getData: (type: string) => (type === 'text/plain' ? text : ''),
        items: [],
        types: ['text/plain'],
      },
    });
  /** Through the view, as typing does, so that input rules run. */
  const type = (el: HTMLElement, text: string) => {
    const { view } = instance(el);
    for (const char of text) {
      const { from, to } = view.state.selection;
      const insert = () => view.state.tr.insertText(char, from, to);
      if (!view.someProp('handleTextInput', f => f(view, from, to, char, insert))) {
        view.dispatch(insert());
      }
    }
  };

  it('has an accessible name', async () => {
    const editor = await renderEditor({ ariaLabel: 'Notes' });
    expect(screen.getByRole('textbox', { name: 'Notes' })).toBe(editor);
  });

  it('opening and focusing change nothing', async () => {
    const onChange = vi.fn();
    // Ends in a list, after which the editor adds an empty paragraph.
    const editor = await renderEditor({ content: '<ul><li><p>a</p></li></ul>', onChange });
    act(() => {
      instance(editor).commands.focus('end');
    });
    expect(instance(editor).getHTML()).toContain('<p></p>');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('without a live document, says which text an edit started from', async () => {
    const onChange = vi.fn();
    const { container, rerender } = render(<TipTapEditor content="<p>a</p>" onChange={onChange} />);
    const el = container.querySelector('.ProseMirror') as HTMLElement;
    act(() => el.focus());
    // Focused but not typed in: it still follows, or the edit would undo this.
    rerender(<TipTapEditor content="<p>theirs</p>" onChange={onChange} />);
    expect(el).toHaveTextContent('theirs');
    act(() => type(el, 'x'));
    expect(onChange).toHaveBeenLastCalledWith(instance(el).getHTML(), {
      loaded: { html: '<p>theirs</p>' },
      remote: false,
      synced: false,
    });
    rerender(<TipTapEditor content="<p>later</p>" onChange={onChange} />);
    expect(el).not.toHaveTextContent('later');
  });

  it('Ctrl+Enter submits instead of adding a line', async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const editor = await renderEditor({ content: '<p>a</p>', onChange, onSubmit });
    fireEvent.keyDown(editor, { ctrlKey: true, key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('reports a box ticked in read-only text', async () => {
    const onTaskToggle = vi.fn();
    const box = (text: string) =>
      `<li data-type="taskItem" data-checked="false"><p>${text}</p></li>`;
    const editor = await renderEditor({
      content: `<ul data-type="taskList">${box('a')}${box('b')}</ul>`,
      onTaskToggle,
      readOnly: true,
    });
    fireEvent.click(editor.querySelectorAll('input')[1]);
    const doc = new DOMParser().parseFromString(onTaskToggle.mock.calls[0][0], 'text/html');
    expect([...doc.querySelectorAll('li')].map(li => li.dataset.checked)).toEqual([
      'false',
      'true',
    ]);
  });

  it('turns "- [ ] " into a checklist item', async () => {
    const editor = await renderEditor({ content: '' });
    act(() => type(editor, '- [x] buy milk'));
    const item = editor.querySelector('ul[data-type="taskList"] > li') as HTMLElement;
    expect(item.dataset.checked).toBe('true');
    expect(item).toHaveTextContent('buy milk');
    expect(editor.querySelectorAll('ul')).toHaveLength(1);
  });

  it('pastes Markdown blocks as blocks, with their inline marks', async () => {
    // jsdom has none.
    vi.stubGlobal('ClipboardEvent', class extends Event {});
    const editor = await renderEditor({ content: '' });
    act(() => void paste(editor, '# Title\n\n- one\n- **two**\n\n1. first\n\ntext'));
    expect(editor.querySelector('h1')).toHaveTextContent('Title');
    expect(editor.querySelectorAll('ul > li')).toHaveLength(2);
    expect(editor.querySelector('ul strong')).toHaveTextContent('two');
    expect(editor.querySelectorAll('ol > li')).toHaveLength(1);
    vi.unstubAllGlobals();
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

describe('TipTapEditor on a slow first render', () => {
  it('survives the editor TipTap destroyed before it mounted', async () => {
    // TipTap gives an editor one millisecond to mount, then destroys it and makes
    // another; the effects of the first commit still get the destroyed one.
    const { Editor: CoreEditor } = await import('@tiptap/react');
    const getter = vi.spyOn(CoreEditor.prototype, 'isDestroyed', 'get');
    let first: Editor | undefined;
    getter.mockImplementation(function (this: Editor) {
      first ??= this;
      return this === first;
    });
    const getHTML = vi.spyOn(CoreEditor.prototype, 'getHTML').mockImplementation(function (
      this: Editor,
    ) {
      if (this === first) {
        throw new TypeError("Cannot read properties of null (reading 'cached')");
      }
      return '<p>text</p>';
    });
    try {
      const { container } = render(<TipTapEditor content="<p>text</p>" />);
      await waitFor(() => expect(container.querySelector('.ProseMirror')).not.toBeNull());
    } finally {
      getHTML.mockRestore();
      getter.mockRestore();
    }
  });
});

describe('what the editor cannot show or save', () => {
  const instance = (el: HTMLElement) => (el as HTMLElement & { editor: Editor }).editor;
  const saved = (onChange: ReturnType<typeof vi.fn>) => onChange.mock.lastCall?.[0] as string;
  const type = (el: HTMLElement) =>
    act(() => {
      instance(el).view.dispatch(instance(el).state.tr.insertText('x', 1));
    });
  const image = (size: number) => new File([new Uint8Array(size)], 'a.png', { type: 'image/png' });
  const pasteImage = (el: HTMLElement, file: File) => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.assign(event, {
      clipboardData: {
        getData: () => '',
        items: [{ getAsFile: () => file, kind: 'file', type: file.type }],
        types: ['Files'],
      },
    });
    act(() => void el.dispatchEvent(event));
  };

  it('survives a save', async () => {
    const onChange = vi.fn();
    const frame = '<iframe src="https://example.com/a"></iframe>';
    const chip = '<div data-type="chart" data-id="7"></div>';
    const png = 'data:image/png;base64,AAAA';
    const el = await renderEditor({
      content: `<p>a</p>${frame}${chip}<p><img src="${png}"></p>`,
      onChange,
    });
    expect(el.querySelector('iframe')).toBeNull();
    type(el);
    const kept = (html: string) =>
      Array.from(html.matchAll(/data-html="([^"]*)"/g), match => decodeURIComponent(match[1]));
    expect(kept(saved(onChange))).toEqual([frame, chip]);
    expect(saved(onChange)).toContain(png);
    // Also the next time.
    act(() => {
      instance(el).commands.setContent(saved(onChange));
    });
    type(el);
    expect(kept(saved(onChange))).toEqual([frame, chip]);
  });

  it('goes to the server if it is an image in a document, whatever the size', async () => {
    const upload = vi.fn(
      async (_url: string, _init: { body: FormData }) =>
        new Response(JSON.stringify({ url: '/api/uploads/doc-d1-1.png' })),
    );
    vi.stubGlobal('fetch', upload);
    const onChange = vi.fn();
    const el = await renderEditor({ content: '<p>a</p>', onChange, uploadDocumentId: 'd1' });
    pasteImage(el, image(500_000));
    await waitFor(() => expect(saved(onChange)).toContain('src="/api/uploads/doc-d1-1.png"'));
    expect([...upload.mock.calls[0][1].body.keys()]).toEqual(['file', 'documentId']);
    expect(saved(onChange)).toContain('alt="a"');
    vi.unstubAllGlobals();
  });

  it('is an image that makes the text too long to save, and is refused', async () => {
    const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const onChange = vi.fn();
    const el = await renderEditor({ content: '<p>a</p>', onChange });
    pasteImage(el, image(80_000));
    await waitFor(() => expect(error).toHaveBeenCalledWith('editor.imageTooLarge'));
    expect(onChange).not.toHaveBeenCalled();
    pasteImage(el, image(1_000));
    await waitFor(() => expect(saved(onChange)).toContain('data:image/png'));
    expect(saved(onChange)).toContain('alt="a"');
    error.mockRestore();
  });

  it('is a text that got too long, which it says', async () => {
    const el = await renderEditor({ content: `<p>${'a'.repeat(99_990)}</p>` });
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => {
      instance(el).view.dispatch(instance(el).state.tr.insertText('b'.repeat(20), 1));
    });
    expect(screen.getByRole('alert')).toHaveTextContent('editor.tooLong');
  });
});
