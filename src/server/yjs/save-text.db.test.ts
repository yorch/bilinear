/**
 * Real-Postgres tests for writing a room's text to the HTML columns.
 *
 * Opt in with a migrated scratch database:
 *   YJS_TEXT_TEST_DB=postgresql://user:pass@localhost/scratch \
 *     yarn vitest run src/server/yjs/save-text.db.test.ts
 * Rows live under a throwaway organization that is deleted afterwards.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { PrismaClient } from '../../generated/prisma';

const DB_URL = process.env.YJS_TEXT_TEST_DB;

vi.mock('@/server/lib/redis', () => ({
  redis: { get: async () => null, publish: async () => 0, set: async () => 'OK' },
}));

describe.skipIf(!DB_URL)('saving collaborative text in real Postgres', () => {
  let prisma: PrismaClient;
  let api: typeof import('./save-text') & typeof import('./restore-unsaved');
  let collab: typeof import('./collab-state');
  let orgId: string;
  let teamId: string;
  let [actorId, otherId] = ['', ''];
  let number = 0;

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', DB_URL);
    ({ prisma } = await import('@/server/lib/prisma'));
    api = { ...(await import('./save-text')), ...(await import('./restore-unsaved')) };
    collab = await import('./collab-state');
    const suffix = randomUUID().slice(0, 8);
    orgId = (await prisma.organization.create({ data: { name: suffix, urlKey: `yt-${suffix}` } }))
      .id;
    teamId = (
      await prisma.team.create({
        data: { displayName: 'T', key: 'YT', name: 'T', organizationId: orgId },
      })
    ).id;
    [actorId, otherId] = await Promise.all(
      ['actor', 'other'].map(async name => {
        const user = await prisma.user.create({
          data: {
            displayName: name,
            email: `${name}-${suffix}@example.com`,
            emailNotificationsEnabled: false,
            initials: 'XX',
            name,
            orgMemberships: { create: { organizationId: orgId } },
            teamMemberships: { create: { teamId } },
          },
        });
        return user.id;
      }),
    );
  });

  afterAll(async () => {
    if (orgId) {
      await new Promise(resolve => setTimeout(resolve, 300));
      await prisma.notification.deleteMany({ where: { organizationId: orgId } });
      await prisma.syncAction.deleteMany({ where: { organizationId: orgId } });
      await prisma.document.deleteMany({ where: { organizationId: orgId } });
      await prisma.issue.deleteMany({ where: { organizationId: orgId } });
      await prisma.workflowState.deleteMany({ where: { teamId } });
      await prisma.team.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.delete({ where: { id: orgId } });
      await prisma.user.deleteMany({ where: { id: { in: [actorId, otherId] } } });
    }
    await prisma?.$disconnect();
    vi.unstubAllEnvs();
  });

  const createIssue = async (description: string | null) => {
    const state =
      (await prisma.workflowState.findFirst({ where: { teamId } })) ??
      (await prisma.workflowState.create({
        data: { color: '#000', name: 'Todo', teamId, type: 'unstarted' },
      }));
    number += 1;
    return prisma.issue.create({
      data: {
        creatorId: actorId,
        description,
        identifier: `YT-${number}`,
        number,
        organizationId: orgId,
        stateId: state.id,
        teamId,
        title: 'T',
      },
    });
  };
  const createDocument = (content: string | null) =>
    prisma.document.create({
      data: { content, creatorId: actorId, organizationId: orgId, title: 'D' },
    });
  const synced = (modelId: string) => prisma.syncAction.findMany({ where: { modelId } });
  const mention = () => `<p>ask <span data-type="mention" data-id="${otherId}">@other</span></p>`;

  it('tells clients and the people mentioned, and nobody twice', async () => {
    const issue = await createIssue(null);
    const doc = await createDocument(null);
    for (const entity of [
      { id: issue.id, type: 'issue' as const },
      { id: doc.id, type: 'document' as const },
    ]) {
      await api.saveCollabText({ actorId, base: '', entity, html: mention(), orgId });
      await api.saveCollabText({
        actorId,
        base: mention(),
        entity,
        html: `${mention()}<p>more</p>`,
        orgId,
      });
      expect(await synced(entity.id)).toHaveLength(2);
    }
    expect((await prisma.issue.findUniqueOrThrow({ where: { id: issue.id } })).description).toBe(
      `${mention()}<p>more</p>`,
    );
    await vi.waitFor(async () => {
      const told = await prisma.notification.findMany({ where: { userId: otherId } });
      expect(told.map(n => n.actorId)).toEqual([actorId, actorId]);
    });
    expect(await prisma.issueActivity.count({ where: { issueId: issue.id } })).toBe(0);
  });

  it('tells the people mentioned in a document when the author is not known', async () => {
    const doc = await createDocument(null);
    const entity = { id: doc.id, type: 'document' as const };
    await api.saveCollabText({ actorId: null, base: '', entity, html: mention(), orgId });
    await vi.waitFor(async () => {
      const told = await prisma.notification.findMany({
        where: { data: { equals: doc.id, path: ['documentId'] }, userId: otherId },
      });
      expect(told.map(n => n.actorId)).toEqual([null]);
    });
  });

  it('gives up on text the issue will not take, instead of failing for ever', async () => {
    const long = `<p>${'x'.repeat(100_000)}</p>`;
    const issue = await createIssue(long);
    const entity = { id: issue.id, type: 'issue' as const };
    const save = { actorId, base: long, entity, html: '<p>x</p>', orgId };
    await expect(api.saveCollabText(save)).resolves.toBe(false);
  });

  it('merges with what somebody else wrote since', async () => {
    const doc = await createDocument('<p>a</p><p>theirs</p>');
    await api.saveCollabText({
      actorId,
      base: '<p>a</p>',
      entity: { id: doc.id, type: 'document' },
      html: '<p>mine</p><p>a</p>',
      orgId,
    });
    const row = await prisma.document.findUniqueOrThrow({ where: { id: doc.id } });
    expect(row.content).toBe('<p>mine</p><p>a</p><p>theirs</p>');
  });

  it('restores unsaved text once, and only while nothing replaced it', async () => {
    const ydoc = new Y.Doc();
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('typed')]);
    ydoc.getXmlFragment('default').insert(0, [paragraph]);
    const state = collab.packState(Y.encodeStateAsUpdate(ydoc), collab.hashHtml(null));
    const [lost, cleared] = [await createIssue(null), await createIssue('<p>new</p>')];
    const doc = await createDocument(null);
    await prisma.issue.updateMany({
      data: { descriptionState: state },
      where: { id: { in: [lost.id, cleared.id] } },
    });
    await prisma.document.update({ data: { contentState: state }, where: { id: doc.id } });

    const later = new Date(Date.now() + 10 * 60_000);
    expect(await api.restoreUnsavedText(later)).toBe(2);
    expect(await api.restoreUnsavedText(later)).toBe(0);
    const read = async (id: string) =>
      (await prisma.issue.findUniqueOrThrow({ where: { id } })).description;
    expect([await read(lost.id), await read(cleared.id)]).toEqual(['<p>typed</p>', '<p>new</p>']);
    expect(
      await api.restoreCollabText({
        base: '',
        entity: { id: doc.id, type: 'document' },
        html: '<p>older</p>',
        orgId,
      }),
    ).toBe(false);
    expect((await prisma.document.findUniqueOrThrow({ where: { id: doc.id } })).content).toBe(
      '<p>typed</p>',
    );
    expect(await synced(lost.id)).toHaveLength(1);
  });
});
