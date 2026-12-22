/**
 * Real-Postgres test of what ends up in the HTML column when several writers
 * meet: two Yjs servers, each with its own room for one document, and the API.
 *
 * Opt in with a migrated scratch database:
 *   YJS_TEXT_TEST_DB=postgresql://user:pass@localhost/scratch \
 *     yarn vitest run src/server/yjs/server.db.test.ts
 */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { COLLAB_SEED_ANSWER, COLLAB_SEED_REQUEST } from '@/lib/collab';

const DB_URL = process.env.YJS_TEXT_TEST_DB;

vi.mock('@/server/lib/jwt', () => ({
  verifyWsTicket: async (ticket: string) => {
    const [orgId, userId] = ticket.split('/');
    return { orgId, userId };
  },
}));
vi.mock('@/server/lib/redis', () => ({
  redis: { get: async () => null, publish: async () => 0, set: async () => 'OK' },
}));

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const Y = require('yjs');
const { HocuspocusProvider, HocuspocusProviderWebsocket } = require('@hocuspocus/provider');

const paragraph = (child: object) => {
  const element = new Y.XmlElement('paragraph');
  element.insert(0, [child]);
  return element;
};
const text = (value: string) => paragraph(new Y.XmlText(value));

/** A second copy of the module is a second server. */
async function startServer(port: number) {
  vi.resetModules();
  const { server } = await import('./server');
  await server.listen(port);
  return server;
}

async function join(port: number, name: string, token: string) {
  const doc = new Y.Doc();
  const body = doc.getXmlFragment('default');
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: `ws://127.0.0.1:${port}`,
    WebSocketPolyfill: WebSocket,
  });
  const provider = new HocuspocusProvider({
    document: doc,
    name,
    onStateless: ({ payload }: { payload: string }) => {
      const html = payload.slice(COLLAB_SEED_ANSWER.length);
      const paragraphs = [...html.matchAll(/<p>(.*?)<\/p>/g)].map(match => text(match[1]));
      doc.transact(() => body.push(paragraphs));
    },
    token,
    websocketProvider,
  });
  await new Promise<void>(resolve => {
    provider.on('synced', () => resolve());
    provider.attach();
  });
  if (body.length === 0) {
    provider.sendStateless(COLLAB_SEED_REQUEST);
  }
  await vi.waitFor(() => expect(body.length).toBeGreaterThan(0));
  const leave = async () => {
    await vi.waitFor(() => expect(provider.hasUnsyncedChanges).toBe(false));
    provider.destroy();
    websocketProvider.destroy();
  };
  return { body, leave };
}

describe.skipIf(!DB_URL)('one text with several writers', () => {
  afterAll(() => vi.unstubAllEnvs());

  it('keeps what each of them wrote, once, and tells the person mentioned', async () => {
    vi.stubEnv('DATABASE_URL', DB_URL);
    const servers = [await startServer(18_301), await startServer(18_302)];
    const { prisma } = await import('@/server/lib/prisma');
    const suffix = randomUUID().slice(0, 8);
    const org = await prisma.organization.create({
      data: { name: suffix, urlKey: `ys-${suffix}` },
    });
    const [ana, ben] = await Promise.all(
      ['ana', 'ben'].map(name =>
        prisma.user.create({
          data: {
            displayName: name,
            email: `${name}-${suffix}@example.com`,
            emailNotificationsEnabled: false,
            initials: 'XX',
            name,
            orgMemberships: { create: { organizationId: org.id } },
          },
        }),
      ),
    );
    const { id } = await prisma.document.create({
      data: {
        content: '<p>one</p><p>two</p>',
        creatorId: ana.id,
        organizationId: org.id,
        title: 'D',
      },
    });
    const stored = async () =>
      (await prisma.document.findUniqueOrThrow({ where: { id } })).content ?? '';
    const shows = (value: string) =>
      vi.waitFor(async () => expect(await stored()).toContain(value), { timeout: 9_000 });

    const room = [`document:${id}`, `${org.id}/${ana.id}`] as const;
    const first = await join(18_301, ...room);
    const second = await join(18_302, ...room);

    // Only a pause saves this: its author stays.
    first.body.push([text('first')]);
    await prisma.document.update({
      data: { content: '<p>api</p><p>one</p><p>two</p>' },
      where: { id },
    });
    await shows('first');

    const mention = new Y.XmlElement('mention');
    mention.setAttribute('id', ben.id);
    mention.setAttribute('label', 'ben');
    second.body.insert(1, [text('second'), paragraph(mention)]);
    await second.leave();
    await shows('second');

    first.body.push([text('last')]);
    await first.leave();
    await shows('last');
    await vi.waitFor(() => expect(servers.map(s => s.hocuspocus.documents.size)).toEqual([0, 0]), {
      timeout: 9_000,
    });

    const words = (await stored())
      .replace(/<[^>]*>/g, ' ')
      .trim()
      .split(/\s+/);
    expect(words).toEqual(['api', 'one', 'second', '@ben', 'two', 'first', 'last']);
    const again = await join(18_301, ...room);
    expect(again.body.toString()).toContain('api');
    await again.leave();
    await vi.waitFor(async () =>
      expect(await prisma.notification.count({ where: { userId: ben.id } })).toBe(1),
    );
    expect(await prisma.syncAction.count({ where: { modelId: id } })).toBe(3);

    await Promise.all(servers.map(s => s.destroy()));
    await prisma.notification.deleteMany({ where: { organizationId: org.id } });
    await prisma.syncAction.deleteMany({ where: { organizationId: org.id } });
    await prisma.document.deleteMany({ where: { organizationId: org.id } });
    await prisma.organization.delete({ where: { id: org.id } });
    await prisma.user.deleteMany({ where: { id: { in: [ana.id, ben.id] } } });
    await prisma.$disconnect();
  }, 60_000);
});
