/** Store failures and out-of-band writes, over a real Hocuspocus server. */
import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const DOC_ID = '00000000-0000-0000-0000-00000000d0c2';
const NAME = `document:${DOC_ID}`;

const row = vi.hoisted(() => ({
  content: null as string | null,
  contentState: null as Uint8Array | null,
  failAccessWith: null as Error | null,
  failWith: null as Error | null,
  id: '00000000-0000-0000-0000-00000000d0c2',
  teamId: null,
}));
vi.mock('@/server/lib/jwt', () => ({
  verifyWsTicket: async (userId: string) => ({
    orgId: '00000000-0000-0000-0000-0000000000f0',
    userId,
  }),
}));
vi.mock('@/server/lib/prisma', () => ({
  prisma: {
    document: {
      findFirst: async () => row,
      findUnique: async () => row,
      update: async ({ data }: { data: { contentState: Uint8Array } }) => {
        if (row.failWith) {
          throw row.failWith;
        }
        row.contentState = data.contentState;
      },
    },
    organization: { findUnique: async () => ({ archivedAt: null, suspendedAt: null }) },
    organizationMember: { findUnique: async () => ({ role: 'member' }) },
    user: {
      findUnique: async () => {
        if (row.failAccessWith) {
          throw row.failAccessWith;
        }
        return { active: true };
      },
    },
  },
}));

vi.mock('./save-text', () => ({
  saveCollabText: async ({ html }: { html: string }) => {
    row.content = html;
    return true;
  },
}));

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const Y = require('yjs');
const { HocuspocusProvider, HocuspocusProviderWebsocket } = require('@hocuspocus/provider');

import { server } from './server';

const PORT = 18236;

async function connect() {
  const doc = new Y.Doc() as import('yjs').Doc;
  const ws = new HocuspocusProviderWebsocket({
    url: `ws://127.0.0.1:${PORT}`,
    WebSocketPolyfill: WebSocket,
  });
  const provider = new HocuspocusProvider({
    document: doc,
    name: NAME,
    token: 'ana',
    websocketProvider: ws,
  });
  await new Promise<void>(resolve => {
    provider.on('synced', () => resolve());
    provider.attach();
  });
  return {
    close: () => {
      provider.destroy();
      ws.destroy();
    },
    doc,
  };
}

function type(doc: import('yjs').Doc, text: string) {
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment('default').push([paragraph]);
}
const textOf = (doc: import('yjs').Doc) => doc.getXmlFragment('default').toString();
const open = () => server.hocuspocus.documents.has(NAME);

/** Type in a session of its own and leave. */
async function session(text: string) {
  const client = await connect();
  type(client.doc, text);
  await vi.waitFor(() => {
    const live = server.hocuspocus.documents.get(NAME);
    expect(live && textOf(live as never)).toContain(text);
  });
  client.close();
}

describe('storing collaborative state', () => {
  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await server.listen(PORT);
  });
  afterAll(async () => {
    row.failWith = null;
    await server.destroy();
    vi.restoreAllMocks();
  });
  beforeEach(() => {
    row.content = null;
    row.contentState = null;
    row.failAccessWith = null;
    row.failWith = null;
  });

  it('keeps the only copy of the edits through a failed store and retries it', async () => {
    row.failWith = new Error('database down');
    await session('precious');
    server.hocuspocus.flushPendingStores();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(open()).toBe(true);

    row.failWith = null;
    await vi.waitFor(() => expect(row.contentState).not.toBeNull(), { timeout: 10_000 });
    await vi.waitFor(() => expect(open()).toBe(false), { timeout: 5_000 });
  }, 20_000);

  it('retries when the access check is what the database failed', async () => {
    const client = await connect();
    type(client.doc, 'typed during the outage');
    await vi.waitFor(() => {
      const live = server.hocuspocus.documents.get(NAME);
      expect(live && textOf(live as never)).toContain('outage');
    });
    row.failAccessWith = new Error('database down');
    server.hocuspocus.flushPendingStores();
    await new Promise(resolve => setTimeout(resolve, 200));
    client.close();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(open()).toBe(true);

    row.failAccessWith = null;
    await vi.waitFor(() => expect(row.contentState).not.toBeNull(), { timeout: 10_000 });
    await vi.waitFor(() => expect(open()).toBe(false), { timeout: 5_000 });
  }, 20_000);

  it('lets go of a document whose row was deleted', async () => {
    row.failWith = Object.assign(new Error('not found'), { code: 'P2025' });
    await session('orphan');
    server.hocuspocus.flushPendingStores();
    await vi.waitFor(() => expect(open()).toBe(false), { timeout: 3_000 });
  });

  it('starts the next session empty after the text was replaced outside the editor', async () => {
    await session('old words');
    server.hocuspocus.flushPendingStores();
    await vi.waitFor(() => expect(open()).toBe(false), { timeout: 3_000 });

    // Unchanged HTML: the typed-but-unsaved text comes back.
    const before = await connect();
    expect(textOf(before.doc)).toContain('old words');
    before.close();
    await vi.waitFor(() => expect(open()).toBe(false), { timeout: 3_000 });

    row.content = '<p>written by an integration</p>';
    const after = await connect();
    expect(textOf(after.doc)).toBe('');
    after.close();
  }, 15_000);
});
