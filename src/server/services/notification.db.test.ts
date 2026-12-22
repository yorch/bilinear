/**
 * Real-Postgres tests for notifications: "once per person" under concurrent
 * autosaves, the document-visibility join, and that a new row reaches its owner
 * and nobody else. Mocks can only match the SQL and Prisma arguments.
 *
 * Opt in with a migrated scratch database:
 *   NOTIFICATION_TEST_DB=postgresql://user:pass@localhost/scratch \
 *     yarn vitest run src/server/services/notification.db.test.ts
 * Skipped (not failed) when the variable is unset. Rows live under a throwaway
 * organization that is deleted afterwards.
 */

import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../generated/prisma';
import { getSyncVisibility } from '../lib/sync-visibility';
import { NotificationService } from './notification.service';
import { parseCursor, SyncService } from './sync.service';

vi.mock('../lib/email', () => ({
  sendAssignmentNotificationEmail: vi.fn(),
  sendCommentNotificationEmail: vi.fn(),
  sendDocumentMentionNotificationEmail: vi.fn(),
  sendMentionNotificationEmail: vi.fn(),
  sendStatusChangeNotificationEmail: vi.fn(),
}));

const DB_URL = process.env.NOTIFICATION_TEST_DB;

const mention = (id: string) =>
  `<p>intro</p><p>ask <span data-type="mention" data-id="${id}">@x</span></p>`;

describe.skipIf(!DB_URL)('notifications against real Postgres', () => {
  let prisma: PrismaClient;
  let sync: SyncService;
  let service: NotificationService;
  let orgId: string;
  let publicTeam: string;
  let privateTeam: string;
  let author: string;
  let member: string;
  let insider: string;
  const userIds: string[] = [];
  const published: string[] = [];

  async function user(label: string) {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        displayName: label,
        email: `${label}-${id}@example.test`,
        id,
        initials: 'T',
        name: label,
      },
    });
    userIds.push(id);
    await prisma.organizationMember.create({ data: { organizationId: orgId, userId: id } });
    return id;
  }

  async function issueIn(teamId: string) {
    const state = await prisma.workflowState.create({
      data: { color: '#000', name: 'Todo', teamId, type: 'unstarted' },
    });
    const number = Math.floor(Math.random() * 1e9);
    return prisma.issue.create({
      data: {
        identifier: `NTF-${number}`,
        number,
        organizationId: orgId,
        stateId: state.id,
        teamId,
        title: 'Issue',
      },
    });
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL as string }) });
    sync = new SyncService(prisma, {
      publish: async (_channel: string, message: string) => published.push(message),
    } as unknown as Redis);
    service = new NotificationService(prisma, { sync });
    const suffix = randomUUID().slice(0, 8);
    orgId = (
      await prisma.organization.create({ data: { name: `n-${suffix}`, urlKey: `n-${suffix}` } })
    ).id;
    author = await user('author');
    member = await user('member');
    insider = await user('insider');
    const team = (key: string, isPrivate: boolean) =>
      prisma.team.create({
        data: { displayName: key, key, name: key, organizationId: orgId, private: isPrivate },
      });
    publicTeam = (await team('NTA', false)).id;
    privateTeam = (await team('NTB', true)).id;
    await prisma.teamMembership.create({ data: { teamId: privateTeam, userId: insider } });
  });

  beforeEach(async () => {
    published.length = 0;
    await prisma.notification.deleteMany({ where: { organizationId: orgId } });
  });

  afterAll(async () => {
    await prisma.syncAction.deleteMany({ where: { organizationId: orgId } });
    await prisma.organization.delete({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  it('tells a person once about a description, whatever saves race', async () => {
    const issue = await issueIn(publicTeam);
    const save = () =>
      service.notifyDescriptionMentions({
        actorId: author,
        description: mention(member),
        issue,
        mentionedUserIds: [member],
        orgId,
      });
    await Promise.all([save(), save(), save(), save()]);
    await save();

    const rows = await prisma.notification.findMany({ where: { userId: member } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ issueId: issue.id, type: 'ISSUE_MENTIONED' });
    expect(rows[0].data).toMatchObject({ excerpt: 'ask @x' });

    // A comment on the same issue is a different thing to hear about.
    await service.notifyMentions({
      actorId: author,
      issueId: issue.id,
      mentionedUserIds: [member],
      orgId,
    });
    expect(await prisma.notification.count({ where: { userId: member } })).toBe(2);
  });

  it('tells only people who can see the document, once each', async () => {
    const document = await prisma.document.create({
      data: { organizationId: orgId, teamId: privateTeam, title: 'Plans' },
    });
    const save = () =>
      service.notifyDocumentMentions({
        actorId: author,
        document: { ...document, content: mention(insider) },
        mentionedUserIds: [insider, member],
        orgId,
      });
    await Promise.all([save(), save()]);
    const rows = await prisma.notification.findMany({ where: { organizationId: orgId } });
    expect(rows.map(r => r.userId)).toEqual([insider]);
    expect(await service.getUnreadCount(insider, orgId)).toBe(1);
  });

  it('hides a document mention once the reader can no longer see the document', async () => {
    const document = await prisma.document.create({
      data: { organizationId: orgId, teamId: publicTeam, title: 'Open' },
    });
    await service.notifyDocumentMentions({
      actorId: author,
      document,
      mentionedUserIds: [member],
      orgId,
    });
    expect(await service.findByUserId(member, orgId)).toHaveLength(1);

    await prisma.document.update({ data: { teamId: privateTeam }, where: { id: document.id } });
    expect(await service.findByUserId(member, orgId)).toHaveLength(0);
    expect(await service.getUnreadCount(member, orgId)).toBe(0);
    expect(await service.getLaneUnreadCounts(member, orgId)).toEqual({ other: 0, priority: 0 });
  });

  it('replicates new and read rows to their owner and nobody else', async () => {
    const issue = await issueIn(publicTeam);
    await service.createForIssueAssignments(orgId, author, [
      { assigneeId: member, issue },
      { assigneeId: insider, issue },
    ]);
    await service.markIssueRead(member, orgId, issue.id);
    expect(published).toHaveLength(3);

    const seenBy = async (userId: string) => {
      const visibility = await getSyncVisibility(prisma, userId, orgId);
      const { actions } = await sync.getDeltaSyncActions(
        orgId,
        parseCursor(null),
        undefined,
        500,
        visibility,
      );
      return actions
        .filter(a => a.modelName === 'Notification')
        .filter(a => (a.data as { issueId?: string }).issueId === issue.id)
        .map(a => [a.action, (a.data as { userId: string }).userId]);
    };
    expect(await seenBy(member)).toEqual([
      ['I', member],
      ['U', member],
    ]);
    expect(await seenBy(insider)).toEqual([['I', insider]]);
    expect(await seenBy(author)).toEqual([]);
  });
});
