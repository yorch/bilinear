/** Who fills an empty room, and who may come back to it, over a real Hocuspocus server. */
import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COLLAB_LINEAGE,
  COLLAB_META,
  COLLAB_SEED_ANSWER,
  COLLAB_SEED_REQUEST,
  COLLAB_STALE_REASON,
} from '@/lib/collab';

const NAME = 'document:00000000-0000-0000-0000-00000000d0c3';

const row = vi.hoisted(() => ({
  content: null as string | null,
  contentState: null as Uint8Array | null,
  teamId: null,
}));
vi.mock('@/server/lib/jwt', () => ({
  verifyWsTicket: async (userId: string) => ({ orgId: 'o1', userId }),
}));
vi.mock('@/server/lib/prisma', () => ({
  prisma: {
    document: {
      findFirst: async () => row,
      findUnique: async () => row,
      update: async ({ data }: { data: { contentState: Uint8Array } }) => {
        row.contentState = data.contentState;
      },
    },
    organization: { findUnique: async () => ({ archivedAt: null, suspendedAt: null }) },
    organizationMember: { findUnique: async () => ({ role: 'member' }) },
    user: { findUnique: async () => ({ active: true }) },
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

const PORT = 18237;
const open: Array<{ close: () => void }> = [];

async function connect(token = 'ana') {
  const doc = new Y.Doc() as import('yjs').Doc;
  const seeds: string[] = [];
  const closed: string[] = [];
  const ws = new HocuspocusProviderWebsocket({
    url: `ws://127.0.0.1:${PORT}`,
    WebSocketPolyfill: WebSocket,
  });
  const provider = new HocuspocusProvider({
    document: doc,
    name: NAME,
    onClose: ({ event }: { event: { reason: string } }) => closed.push(event.reason),
    onStateless: ({ payload }: { payload: string }) => seeds.push(payload),
    token,
    websocketProvider: ws,
  });
  await new Promise<void>(resolve => {
    provider.on('synced', () => resolve());
    provider.on('close', () => resolve());
    provider.attach();
  });
  const client = {
    ask: () => provider.sendStateless(COLLAB_SEED_REQUEST),
    close: () => {
      provider.destroy();
      ws.destroy();
    },
    closed,
    doc,
    lineage: () => doc.getMap(COLLAB_META).get(COLLAB_LINEAGE) as string | undefined,
    seeds,
    write: (text: string) => {
      const p = new Y.XmlElement('paragraph');
      p.insert(0, [new Y.XmlText(text)]);
      doc.getXmlFragment('default').insert(0, [p]);
    },
  };
  open.push(client);
  return client;
}

const textOf = (doc: import('yjs').Doc) => doc.getXmlFragment('default').toString();
const isLoaded = () => server.hocuspocus.documents.has(NAME);
const settle = () => new Promise(r => setTimeout(r, 100));

beforeAll(async () => {
  await server.listen(PORT);
});
afterAll(async () => {
  await server.destroy();
});
beforeEach(async () => {
  for (const client of open.splice(0)) {
    client.close();
  }
  server.hocuspocus.flushPendingStores();
  await vi.waitFor(() => expect(isLoaded()).toBe(false), { timeout: 3_000 });
  row.content = '<p>stored</p>';
  row.contentState = null;
});

describe('filling an empty room', () => {
  it('gives the stored text to one client, and to the next only if that one leaves', async () => {
    const [ana, ben] = [await connect('ana'), await connect('ben')];
    ana.ask();
    await vi.waitFor(() => expect(ana.seeds).toEqual([`${COLLAB_SEED_ANSWER}<p>stored</p>`]));
    ben.ask();
    await settle();
    expect(ben.seeds).toEqual([]);

    ana.close();
    await vi.waitFor(() => expect(ben.seeds).toEqual([`${COLLAB_SEED_ANSWER}<p>stored</p>`]));
  });

  it('does not offer it once somebody has filled the room', async () => {
    const [ana, ben] = [await connect('ana'), await connect('ben')];
    ana.ask();
    await vi.waitFor(() => expect(ana.seeds).toHaveLength(1));
    ana.write('stored');
    await vi.waitFor(() => expect(textOf(ben.doc)).toContain('stored'));
    ben.ask();
    ana.close();
    await settle();
    expect(ben.seeds).toEqual([]);
  });

  it('tells everybody when there is nothing to put in', async () => {
    row.content = null;
    const [ana, ben] = [await connect('ana'), await connect('ben')];
    ana.ask();
    ben.ask();
    await vi.waitFor(() => expect([ana.seeds, ben.seeds]).toEqual([['seed:'], ['seed:']]));
  });
});

describe('coming back to a room', () => {
  it('names one lineage for everybody in it, kept with the stored state', async () => {
    const ana = await connect();
    const ben = await connect('ben');
    const lineage = ana.lineage();
    expect(lineage).toMatch(/^[0-9a-f-]{36}$/);
    expect(ben.lineage()).toBe(lineage);
    ana.write('text');
    await vi.waitFor(() => expect(textOf(ben.doc)).toContain('text'));
    ana.close();
    ben.close();
    await settle();
    server.hocuspocus.flushPendingStores();
    await vi.waitFor(() => expect(isLoaded()).toBe(false), { timeout: 3_000 });

    const again = await connect(`ana ${lineage}`);
    expect(again.closed).toEqual([]);
    expect(textOf(again.doc)).toContain('text');
    expect(again.lineage()).toBe(lineage);
  });

  it('turns away a client holding another history before its text gets in', async () => {
    const ana = await connect();
    ana.write('text');
    const old = await connect('ben 00000000-0000-0000-0000-000000000bad');
    expect(old.closed).toEqual([COLLAB_STALE_REASON]);
    old.write('text');
    await settle();
    const ben = await connect('ben');
    expect(textOf(ben.doc).match(/text/g)).toHaveLength(1);
  });
});
