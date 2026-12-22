/** The collaborative editor against a real Hocuspocus server. */
import { createRequire } from 'node:module';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ISSUE = '00000000-0000-0000-0000-00000000e0c1';
const OTHER = '00000000-0000-0000-0000-00000000e0c2';

type SavedText = Parameters<typeof import('@/server/yjs/save-text').saveCollabText>[0];
const db = vi.hoisted(() => ({
  rows: new Map<string, { description: string | null; descriptionState: Uint8Array | null }>(),
  saves: [] as SavedText[],
}));
vi.mock('@/server/lib/jwt', () => ({
  verifyWsTicket: async (userId: string) => ({ orgId: 'o1', userId }),
}));
vi.mock('@/server/middleware/auth', async original => ({
  ...(await original<object>()),
  getTeamRole: async () => 'member',
}));
vi.mock('@/server/lib/prisma', () => {
  const read = async ({ where }: { where: { id: string } }) => {
    const row = db.rows.get(where.id);
    return row ? { ...row, assigneeId: null, creatorId: null, teamId: 't1' } : null;
  };
  return {
    prisma: {
      issue: {
        findFirst: read,
        findUnique: read,
        update: async ({ data, where }: { data: object; where: { id: string } }) => {
          Object.assign(db.rows.get(where.id) ?? {}, data);
        },
      },
      organization: { findUnique: async () => ({ archivedAt: null, suspendedAt: null }) },
      organizationMember: { findUnique: async () => ({ role: 'member' }) },
      user: { findUnique: async () => ({ active: true }) },
    },
  };
});
vi.mock('@/server/yjs/save-text', async () => {
  const { mergeHtml } = await import('@/lib/rich-text-merge');
  return {
    saveCollabText: async (save: SavedText) => {
      const row = db.rows.get(save.entity.id);
      if (row) {
        row.description = mergeHtml(save.base, save.html, row.description ?? '');
      }
      db.saves.push(save);
      return true;
    },
  };
});
vi.mock('@/hooks/use-translations', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('@/hooks/use-mod-key', () => ({ useModKey: () => 'Ctrl' }));
const PORT = 18248;
vi.mock('@/providers/collab-provider', () => ({
  useCollabConfig: () => ({ enabled: true, serverUrl: 'ws://127.0.0.1:18248' }),
}));

import { HocuspocusProvider } from '@hocuspocus/provider';
import type { Editor } from '@tiptap/react';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { COLLAB_MERGE_REQUEST, COLLAB_MERGE_TURN, COLLAB_MERGED } from '@/lib/collab';
import { hashHtml, packState, unpackState } from '@/server/yjs/collab-state';
import { server } from '@/server/yjs/server';
import { type EditorChange, TipTapEditor } from './tiptap-editor';

// jsdom's WebSocket enforces browser rules Node's client does not need here.
const NodeWebSocket = createRequire(import.meta.url)('ws');

const field = (container: HTMLElement) =>
  container.querySelector('.ProseMirror') as HTMLElement & { editor: Editor };
const isEditable = (container: HTMLElement) =>
  field(container).getAttribute('contenteditable') === 'true';

type Saved = Array<[string, EditorChange]>;
function mount(props: Partial<ComponentProps<typeof TipTapEditor>> = {}) {
  const saved: Saved = [];
  const element = (more: Partial<ComponentProps<typeof TipTapEditor>> = {}) => (
    <TipTapEditor
      collabDocId={`issue:${ISSUE}`}
      collabUserName="Ana"
      content={db.rows.get(ISSUE)?.description ?? ''}
      onChange={(html, change) => saved.push([html, change])}
      {...props}
      {...more}
    />
  );
  const view = render(element());
  return {
    container: view.container,
    mine: () => saved.filter(([, change]) => !change.remote),
    rerender: (more: Partial<ComponentProps<typeof TipTapEditor>>) => view.rerender(element(more)),
    saved,
    text: () => field(view.container).textContent,
    type: (text: string, at: 'end' | number = 'end') =>
      act(() => {
        const { editor } = field(view.container);
        editor.commands.insertContentAt(
          at === 'end' ? editor.state.doc.content.size - 1 : at,
          text,
          { updateSelection: true },
        );
      }),
    unmount: view.unmount,
  };
}

const network = { sockets: new Set<{ close: () => void }>(), up: true };
class FlakyWebSocket extends NodeWebSocket {
  constructor(url: string) {
    super(network.up ? url : 'ws://127.0.0.1:9');
    network.sockets.add(this as unknown as { close: () => void });
    // Closing it before it is open is an error nobody listens for any more.
    this.on('error', () => {});
  }
}
const collabUp = () => {
  network.up = true;
};
const collabDown = () => {
  network.up = false;
  for (const socket of network.sockets) {
    socket.close();
  }
  network.sockets.clear();
};
/** Everybody left and the last state was written. */
const roomClosed = () =>
  waitFor(
    () => {
      server.hocuspocus.flushPendingStores();
      expect(server.hocuspocus.documents.size).toBe(0);
    },
    { timeout: 5_000 },
  );
/** It shows the room's document now. */
const live = (container: HTMLElement) =>
  waitFor(() => expect(ySyncPluginKey.getState(field(container).editor.state)).toBeTruthy(), {
    timeout: 5_000,
  });
const roomText = (id = ISSUE) =>
  server.hocuspocus.documents.get(`issue:${id}`)?.getXmlFragment('default').toString() ?? null;

beforeAll(async () => {
  await server.listen(PORT);
});
afterAll(async () => {
  await server.destroy();
});
beforeEach(() => {
  db.saves.length = 0;
  db.rows.set(ISSUE, { description: '<p>stored text</p>', descriptionState: null });
  db.rows.set(OTHER, { description: '<p>other issue</p>', descriptionState: null });
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ ticket: 'ana' })));
  vi.stubGlobal('WebSocket', FlakyWebSocket);
  // jsdom has no layout, which scrolling to the caret asks for.
  Range.prototype.getClientRects = () => [new DOMRect()] as never;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  collabUp();
});
afterEach(async () => {
  cleanup();
  await roomClosed();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('opening', () => {
  it('shows the stored text at once and saves nothing', async () => {
    const ana = mount();
    expect(ana.text()).toBe('stored text');
    await live(ana.container);
    expect(ana.text()).toBe('stored text');
    await waitFor(() => expect(roomText()).toContain('stored text'));
    expect(ana.mine()).toEqual([]);
  });

  it('puts the caret at the end when opened for typing', async () => {
    const ana = mount({ autofocus: 'end' });
    await live(ana.container);
    expect(field(ana.container).editor.isFocused).toBe(true);
    const { state } = field(ana.container).editor;
    expect(state.selection.head).toBe(state.doc.content.size - 1);
  });

  it('two people opening an unused room together see the text once', async () => {
    const ana = mount();
    const ben = mount({ collabUserName: 'Ben' });
    await Promise.all([live(ana.container), live(ben.container)]);
    ana.type(' A');
    await waitFor(() => expect(ben.text()).toBe('stored text A'));
    expect(roomText()?.match(/stored text/g)).toHaveLength(1);
  });

  it("shows a colleague's name at their caret", async () => {
    const ana = mount();
    const ben = mount({ collabUserName: 'Ben' });
    await Promise.all([live(ana.container), live(ben.container)]);
    act(() => {
      field(ben.container).editor.commands.focus('end');
    });
    await waitFor(() =>
      expect(ana.container.querySelector('.collaboration-carets__label')?.textContent).toBe('Ben'),
    );
  });

  it('reports a remote edit as remote and an own one, undo included, as own', async () => {
    const ana = mount();
    const ben = mount();
    await Promise.all([live(ana.container), live(ben.container)]);
    ben.type(' B');
    await waitFor(() => expect(ana.text()).toBe('stored text B'));
    expect(ana.mine()).toEqual([]);
    expect(ana.saved.at(-1)).toEqual([
      '<p>stored text B</p>',
      { remote: true, saveNow: expect.any(Function), synced: true },
    ]);
    ana.type(' A');
    expect(ana.mine().at(-1)).toEqual([
      '<p>stored text B A</p>',
      { remote: false, saveNow: expect.any(Function), synced: true },
    ]);
    act(() => {
      field(ana.container).editor.commands.undo();
    });
    expect(ana.mine().at(-1)?.[0]).toBe('<p>stored text B</p>');
  });

  it('starts over for another document', async () => {
    const ana = mount();
    await live(ana.container);
    ana.type(' A');
    ana.rerender({ collabDocId: `issue:${OTHER}`, content: '<p>other issue</p>' });
    expect(ana.text()).toBe('other issue');
    await live(ana.container);
    await waitFor(() => expect(roomText(OTHER)).toContain('other issue'));
    expect(roomText(OTHER)).not.toContain('stored');
  });
});

describe('typing before the room answered', () => {
  const caretAt = (container: HTMLElement) => {
    const { $head } = field(container).editor.state.selection;
    return [$head.parent.textContent, $head.parentOffset];
  };
  /** The key goes to whatever has the focus, as in a browser. */
  const press = (text: string) =>
    act(() => {
      const { editor } = document.activeElement as HTMLElement & { editor: Editor };
      editor.view.dispatch(editor.state.tr.insertText(text));
    });

  it('keeps every key and the caret', async () => {
    const ana = mount({ autofocus: 'end' });
    let typed = '';
    for (let i = 0; !ySyncPluginKey.getState(field(ana.container).editor.state); i++) {
      const word = ` ${i}`;
      press(word);
      typed += word;
      await new Promise(resolve => setTimeout(resolve, 3));
    }
    press('!');
    expect(caretAt(ana.container)).toEqual([`stored text${typed}!`, `stored text${typed}!`.length]);
    await waitFor(() =>
      expect(roomText()).toContain(`<paragraph>stored text${typed}!</paragraph>`),
    );
  });

  it('puts it into the paragraph a colleague is writing, whose text is not saved yet', async () => {
    const ben = mount({ collabUserName: 'Ben' });
    await live(ben.container);
    ben.type(' by Ben');
    await waitFor(() => expect(roomText()).toContain('by Ben'));
    const ana = mount({ autofocus: 'end', content: '<p>stored text</p>' });
    press(' by Ana');
    await live(ana.container);
    await waitFor(() => expect(ben.text()).toBe('stored text by Ben by Ana'));
    expect(ana.text()).toBe('stored text by Ben by Ana');
    press('!');
    expect(ana.text()).toBe('stored text by Ben by Ana!');
  });

  it('has the caret when there is no network at all', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    collabDown();
    const ana = mount({ autofocus: 'end' });
    press('!');
    expect(ana.text()).toBe('stored text!');
  });
});

describe('the saved text', () => {
  const stored = () => db.rows.get(ISSUE)?.description;

  it('is written by the server when the only editor is gone without saving', async () => {
    db.rows.set(ISSUE, { description: null, descriptionState: null });
    const ana = mount();
    await live(ana.container);
    ana.type('typed');
    act(() => {
      field(ana.container).editor.chain().selectAll().toggleBold().run();
    });
    await waitFor(() => expect(roomText()).toContain('bold'));
    ana.unmount();
    await waitFor(() => expect(stored()).toBe('<p><strong>typed</strong></p>'), { timeout: 5_000 });
    expect(db.saves.map(save => save.actorId)).toEqual(['ana']);
    await roomClosed();

    // The state agrees with it, so the next session starts from the same document.
    const ben = mount();
    await live(ben.container);
    expect(ben.text()).toBe('typed');
    ben.unmount();
    await roomClosed();
    expect(db.saves).toHaveLength(1);
  }, 15_000);

  it('is not written again if the client that left had saved it', async () => {
    const ana = mount();
    await live(ana.container);
    ana.type(' A');
    await waitFor(() => expect(roomText()).toContain('stored text A'));
    ana.unmount();
    Object.assign(db.rows.get(ISSUE) ?? {}, { description: '<p>stored text A</p>' });
    await roomClosed();
    expect(db.saves).toEqual([]);
  });

  it('is written once typing stopped, once, while others stay in the room', async () => {
    const ana = mount();
    const ben = mount({ collabUserName: 'Ben' });
    await Promise.all([live(ana.container), live(ben.container)]);
    ana.type(' A');
    await waitFor(() => expect(ben.text()).toBe('stored text A'));
    ana.unmount();
    server.hocuspocus.flushPendingStores();
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(db.saves).toEqual([]);
    await waitFor(() => expect(stored()).toBe('<p>stored text A</p>'), { timeout: 6_000 });
    expect(ben.mine()).toEqual([]);
    ben.unmount();
    await roomClosed();
    expect(db.saves).toHaveLength(1);
  }, 20_000);

  it('is not touched by opening, or by using the editor without changing anything', async () => {
    db.rows.set(ISSUE, { description: '<h1>Only a heading</h1>\n', descriptionState: null });
    const ana = mount({ autofocus: 'end' });
    await live(ana.container);
    act(() => {
      field(ana.container).editor.commands.focus('end');
    });
    await waitFor(() => expect(roomText()).toContain('heading'));
    ana.unmount();
    await roomClosed();
    expect(db.saves).toEqual([]);
    expect(stored()).toBe('<h1>Only a heading</h1>\n');
  });

  it('is repaired when the room knows more than it does', async () => {
    db.rows.set(ISSUE, { description: null, descriptionState: null });
    const ana = mount();
    await live(ana.container);
    ana.type('lost');
    await waitFor(() => expect(roomText()).toContain('lost'));
    ana.unmount();
    await roomClosed();
    const row = db.rows.get(ISSUE);
    const state = row?.descriptionState as Uint8Array;
    const { update } = unpackState(state);
    Object.assign(row ?? {}, {
      description: null,
      descriptionState: packState(update, hashHtml(null)),
    });
    db.saves.length = 0;

    const ben = mount();
    await live(ben.container);
    expect(ben.text()).toBe('lost');
    ben.unmount();
    await waitFor(() => expect(stored()).toBe('<p>lost</p>'), { timeout: 5_000 });
    expect(db.saves[0].actorId).toBeNull();
  }, 15_000);

  it('keeps what was put into it from elsewhere, next to what was typed', async () => {
    const ana = mount();
    await live(ana.container);
    ana.type(' A');
    await waitFor(() => expect(roomText()).toContain('stored text A'));
    Object.assign(db.rows.get(ISSUE) ?? {}, {
      description: '<p>stored text</p><p>from the API</p>',
    });
    ana.unmount();
    await waitFor(() => expect(stored()).toBe('<p>stored text A</p><p>from the API</p>'), {
      timeout: 5_000,
    });
    await roomClosed();
    const ben = mount();
    await live(ben.container);
    expect(ben.text()).toBe('stored text Afrom the API');
  }, 15_000);
});

describe('saving at once', () => {
  it('puts it next to what a colleague stored past the room', async () => {
    const ana = mount();
    const ben = mount({ collabUserName: 'Ben' });
    await Promise.all([live(ana.container), live(ben.container)]);
    ana.type(' A');
    await waitFor(() => expect(ben.text()).toBe('stored text A'));
    // Written by somebody else while cut off, and sent after a reload.
    const row = db.rows.get(ISSUE) ?? { description: null };
    row.description = '<p>stored text</p><p>from the train</p>';
    const saveNow = ana.mine().at(-1)?.[1].saveNow;
    await waitFor(() => expect(saveNow?.()).toBe(true));
    // As leaving the editor does.
    ana.unmount();
    await waitFor(() => expect(row.description).toBe('<p>stored text A</p><p>from the train</p>'), {
      timeout: 1_500,
    });
    ben.type(' B');
    await waitFor(() => expect(roomText()).toContain('stored text A B'));
    await waitFor(() => expect(ben.mine().at(-1)?.[1].saveNow?.()).toBe(true));
    await waitFor(() =>
      expect(row.description).toBe('<p>stored text A B</p><p>from the train</p>'),
    );
    expect(saveNow?.()).toBe(false);
    ben.unmount();
  }, 15_000);

  it('is refused when the server may lack some of it', async () => {
    const ana = mount();
    await live(ana.container);
    ana.type(' A');
    const saveNow = ana.mine().at(-1)?.[1].saveNow;
    expect(saveNow?.()).toBe(false);
    await waitFor(() => expect(saveNow?.()).toBe(true));
    act(collabDown);
    ana.type(' B');
    expect(saveNow?.()).toBe(false);
  });
});

describe('without the server', () => {
  it('edits the stored text, reports it as not shared, and merges it in later', async () => {
    collabDown();
    const ana = mount();
    expect(isEditable(ana.container)).toBe(true);
    expect(ana.text()).toBe('stored text');
    ana.type(' plus');
    expect(ana.mine()).toEqual([['<p>stored text plus</p>', { remote: false, synced: false }]]);

    collabUp();
    await waitFor(() => expect(roomText()).toContain('stored text plus'), { timeout: 8_000 });
    expect(ana.text()).toBe('stored text plus');
    expect(roomText()?.match(/stored text/g)).toHaveLength(1);
    expect(ana.mine().at(-1)?.[1].synced).toBe(true);
  }, 15_000);

  it('joining later keeps what others wrote meanwhile, and own saves are not doubled', async () => {
    db.rows.set(ISSUE, { description: '<p>one</p><p>two</p>', descriptionState: null });
    collabDown();
    const ana = mount();
    expect(isEditable(ana.container)).toBe(true);
    ana.type(' mine');
    const save = ana.mine().at(-1)?.[0] as string;
    ana.type(' again');
    // The first save reached the database, and a colleague added a paragraph.
    db.rows.set(ISSUE, { description: `${save}<p>theirs</p>`, descriptionState: null });
    collabUp();
    await waitFor(() => expect(ana.text()).toBe('onetwo mine againtheirs'), { timeout: 8_000 });
  }, 15_000);

  it('follows the stored text while it is untouched', async () => {
    collabDown();
    const ana = mount();
    expect(isEditable(ana.container)).toBe(true);
    ana.rerender({ content: '<p>newer</p>' });
    expect(ana.text()).toBe('newer');
    ana.type('!');
    ana.rerender({ content: '<p>newest</p>' });
    expect(ana.text()).toBe('newer!');
  });
});

describe('losing the room', () => {
  it('coming back to a room somebody else filled anew does not double the text', async () => {
    const ana = mount();
    await live(ana.container);
    ana.type(' A');
    await waitFor(() => expect(roomText()).toContain('stored text A'));
    // The server went down before it stored any of it.
    collabDown();
    await roomClosed();
    Object.assign(db.rows.get(ISSUE) ?? {}, { descriptionState: null });
    ana.type(' offline');
    expect(ana.mine().at(-1)).toEqual([
      '<p>stored text A offline</p>',
      { remote: false, synced: false },
    ]);

    network.up = true;
    const ben = mount({ collabUserName: 'Ben' });
    await live(ben.container);
    await waitFor(() => expect(ben.text()).toBe('stored text A offline'), { timeout: 12_000 });
    expect(ana.text()).toBe('stored text A offline');
    expect(roomText()?.match(/stored text/g)).toHaveLength(1);
  }, 25_000);

  it('leaves a colleague older text alone, and the caret at its letter', async () => {
    db.rows.set(ISSUE, { description: '<p>Alpha</p><p>Omega</p>', descriptionState: null });
    const ana = mount();
    const ben = mount({ collabUserName: 'Ben' });
    await Promise.all([live(ana.container), live(ben.container)]);
    ben.type(' one', 6);
    ana.type(' mine');
    act(() => {
      field(ana.container).editor.commands.focus('end');
    });
    await waitFor(() => expect(ana.text()).toBe('Alpha oneOmega mine'));
    await waitFor(() => expect(ben.text()).toBe('Alpha oneOmega mine'));
    collabDown();
    await roomClosed();
    // Neither ever got to the database.
    Object.assign(db.rows.get(ISSUE) ?? {}, {
      description: '<p>Alpha</p><p>Omega</p>',
      descriptionState: null,
    });
    act(() => {
      // Not a continuation of what Ana last saw.
      field(ben.container).editor.commands.insertContentAt({ from: 7, to: 10 }, 'two');
    });
    ana.type(' more');
    collabUp();
    const all = 'Alpha twoOmega mine more';
    await waitFor(() => expect([ana.text(), ben.text()]).toEqual([all, all]), { timeout: 12_000 });
    act(() => {
      const { editor } = field(ana.container);
      editor.view.dispatch(editor.state.tr.insertText('!'));
    });
    expect(ana.text()).toBe(`${all}!`);
  }, 25_000);

  it('gives clients with text to add one turn after another', async () => {
    const turns: string[] = [];
    const join = async (name: string) => {
      const provider = new HocuspocusProvider({
        name: `issue:${ISSUE}`,
        onStateless: ({ payload }) => payload === COLLAB_MERGE_TURN && turns.push(name),
        token: name,
        url: `ws://127.0.0.1:${PORT}`,
      });
      await waitFor(() => expect(provider.isSynced).toBe(true));
      return provider;
    };
    const [ana, ben, eva] = [await join('ana'), await join('ben'), await join('eva')];
    for (const provider of [ana, ben, eva]) {
      provider.sendStateless(COLLAB_MERGE_REQUEST);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    expect(turns).toEqual(['ana']);
    ana.sendStateless(COLLAB_MERGED);
    await waitFor(() => expect(turns).toEqual(['ana', 'ben']));
    // Gone without a word.
    ben.destroy();
    await waitFor(() => expect(turns).toEqual(['ana', 'ben', 'eva']));
    ana.destroy();
    eva.destroy();
  });

  it('does not bring back what was removed after it had been saved', async () => {
    db.rows.set(ISSUE, { description: '<p>one</p>', descriptionState: null });
    const ana = mount();
    await live(ana.container);
    act(() => {
      field(ana.container).editor.commands.insertContentAt(5, '<p>two</p>');
    });
    await waitFor(() => expect(db.rows.get(ISSUE)?.description).toBe('<p>one</p><p>two</p>'), {
      timeout: 8_000,
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    collabDown();
    await roomClosed();
    Object.assign(db.rows.get(ISSUE) ?? {}, {
      description: '<p>one</p>',
      descriptionState: null,
    });
    ana.type('!', 4);
    collabUp();
    await waitFor(() => expect(roomText()).toContain('one!'), { timeout: 12_000 });
    expect(ana.text()).toBe('one!');
  }, 30_000);

  it('stops rather than delete what only a newer version of the editor knows', async () => {
    const ana = mount();
    await live(ana.container);
    const doc = server.hocuspocus.documents.get(`issue:${ISSUE}`);
    await waitFor(() => expect(roomText()).toContain('stored'));
    doc?.getXmlFragment('default').insert(0, [new Y.XmlElement('hologram')]);
    expect(await screen.findByText('editor.collab.outdated')).toBeVisible();
    expect(isEditable(ana.container)).toBe(false);
    expect(ana.text()).toBe('stored text');
    const ben = mount({ collabUserName: 'Ben' });
    await waitFor(() => expect(screen.getAllByText('editor.collab.outdated')).toHaveLength(2));
    expect(isEditable(ben.container)).toBe(false);
    await roomClosed();
    const kept = new Y.Doc();
    Y.applyUpdate(kept, unpackState(db.rows.get(ISSUE)?.descriptionState as Uint8Array).update);
    expect(kept.getXmlFragment('default').toString()).toContain('<hologram>');
  });

  it('keeps typing through a short break in the same room', async () => {
    const ana = mount();
    const ben = mount({ collabUserName: 'Ben' });
    await Promise.all([live(ana.container), live(ben.container)]);
    await waitFor(() => expect(ben.text()).toBe('stored text'));
    // Once Ana hears from Ben she also knows that the text she put in arrived.
    ben.type('!');
    await waitFor(() => expect(ana.text()).toBe('stored text!'));
    const editors = [field(ana.container), field(ben.container)];
    collabDown();
    // Not before the sockets are gone, or the edits still get through.
    await new Promise(resolve => setTimeout(resolve, 100));
    ana.type(' A');
    ben.type('B ', 1);
    const before = new Map([ana, ben].map(person => [person, person.mine().length]));
    collabUp();
    await waitFor(() => expect(ana.text()).toBe('B stored text! A'), { timeout: 12_000 });
    await waitFor(() => expect(ben.text()).toBe('B stored text! A'), { timeout: 12_000 });
    // Saves made while cut off are merged by block, so each asks for another one,
    // which a remote edit arriving a moment later still gets into.
    for (const person of [ana, ben]) {
      await waitFor(() => expect(person.mine().length).toBeGreaterThan(before.get(person) ?? 0));
      expect(person.saved.at(-1)?.[0]).toBe('<p>B stored text! A</p>');
    }
    // They never left the document: merging by block would have doubled the line.
    expect(field(ana.container)).toBe(editors[0]);
    expect(field(ben.container)).toBe(editors[1]);
  }, 25_000);
});

it('says so when live editing stays out of reach', async () => {
  collabDown();
  mount();
  expect(await screen.findByText('editor.collab.alone', {}, { timeout: 4_000 })).toBeVisible();
});
