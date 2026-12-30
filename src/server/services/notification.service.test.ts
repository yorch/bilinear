import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_ISSUE, TEST_ORG, TEST_USER, TEST_USER_2 } from '../../test/fixtures';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import {
  MAX_MENTIONS_PER_SAVE,
  NotificationNotFoundError,
  NotificationService,
} from './notification.service';

const TEST_NOTIFICATION = {
  actorId: TEST_USER_2.id,
  createdAt: new Date('2026-02-15T00:00:00Z'),
  data: {},
  id: '00000000-0000-0000-0000-000000000900',
  issueId: TEST_ISSUE.id,
  organizationId: TEST_ORG.id,
  read: false,
  readAt: null,
  snoozedUntilAt: null,
  type: 'ISSUE_ASSIGNED',
  updatedAt: new Date('2026-02-15T00:00:00Z'),
  userId: TEST_USER.id,
};

const VISIBLE_ISSUE = {
  assigneeId: null,
  creatorId: null,
  organizationId: TEST_ORG.id,
  teamId: 'team-open',
};

describe('NotificationService', () => {
  let prisma: MockPrismaClient;
  let service: NotificationService;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = new NotificationService(prisma as never);
    // Visibility scope: no private teams, no guest roles; the issue is
    // organization-visible. Individual tests override these.
    prisma.team.findMany.mockResolvedValue([]);
    prisma.project.findMany.mockResolvedValue([]);
    prisma.teamMemberRole.findMany.mockResolvedValue([]);
    prisma.issue.findUnique.mockResolvedValue(VISIBLE_ISSUE);
    // Everyone asked about is a current workspace member.
    prisma.organizationMember.findMany.mockImplementation(
      async ({ where }: { where: { userId: { in: string[] } } }) =>
        where.userId.in.map(userId => ({ userId })),
    );
  });

  describe('listSubscribedIssueIds', () => {
    it('returns only active, live, same-org subscriptions for the user, newest first', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([
        { issueId: 'issue-b' },
        { issueId: 'issue-a' },
      ]);

      const ids = await service.listSubscribedIssueIds(TEST_USER.id, TEST_ORG.id);

      expect(ids).toEqual(['issue-b', 'issue-a']);
      expect(prisma.notificationSubscription.findMany).toHaveBeenCalledWith({
        orderBy: { updatedAt: 'desc' },
        select: { issueId: true },
        where: {
          active: true,
          issue: { archivedAt: null, organizationId: TEST_ORG.id, trashed: false },
          userId: TEST_USER.id,
        },
      });
    });

    it('returns an empty list when the user subscribes to nothing', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([]);
      expect(await service.listSubscribedIssueIds(TEST_USER.id, TEST_ORG.id)).toEqual([]);
    });
  });

  describe('create', () => {
    it('creates notification with correct data', async () => {
      prisma.notification.create.mockResolvedValue(TEST_NOTIFICATION);

      const result = await service.create(TEST_ORG.id, {
        actorId: TEST_USER_2.id,
        issueId: TEST_ISSUE.id,
        type: 'ISSUE_ASSIGNED',
        userId: TEST_USER.id,
      });

      expect(result).toEqual(TEST_NOTIFICATION);
      expect(prisma.notification.create).toHaveBeenCalledWith({
        data: {
          actorId: TEST_USER_2.id,
          data: {},
          issueId: TEST_ISSUE.id,
          organizationId: TEST_ORG.id,
          type: 'ISSUE_ASSIGNED',
          userId: TEST_USER.id,
        },
      });
    });
  });

  describe('findByUserId', () => {
    it('scopes results to userId and orgId', async () => {
      prisma.notification.findMany.mockResolvedValue([TEST_NOTIFICATION]);

      const result = await service.findByUserId(TEST_USER.id, TEST_ORG.id);

      expect(result).toEqual([TEST_NOTIFICATION]);
      expect(prisma.notification.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: TEST_ORG.id,
            userId: TEST_USER.id,
          }),
        }),
      );
    });
  });

  describe('findByUserId snoozed / before', () => {
    it('lists only still-snoozed rows when snoozed is set', async () => {
      prisma.notification.findMany.mockResolvedValue([]);
      await service.findByUserId(TEST_USER.id, TEST_ORG.id, 50, { snoozed: true });
      const where = (prisma.notification.findMany.mock.lastCall as [{ where: object }])[0].where;
      expect(where).toHaveProperty('snoozedUntilAt.gt');
      expect(where).not.toHaveProperty('OR');
    });

    it('pages older than the before cursor', async () => {
      prisma.notification.findMany.mockResolvedValue([]);
      const before = new Date('2026-01-01T00:00:00Z');
      await service.findByUserId(TEST_USER.id, TEST_ORG.id, 50, { before });
      const where = (prisma.notification.findMany.mock.lastCall as [{ where: object }])[0].where;
      expect(where).toMatchObject({ createdAt: { lt: before } });
    });

    it('breaks createdAt ties by id when paging with a cursor', async () => {
      prisma.notification.findMany.mockResolvedValue([]);
      const createdAt = new Date('2026-01-01T00:00:00.000Z');
      const id = '00000000-0000-0000-0000-000000000123';
      await service.findByUserId(TEST_USER.id, TEST_ORG.id, 50, {
        before: createdAt,
        beforeCursor: `${createdAt.toISOString()}|${id}`,
      });
      const [{ orderBy, where }] = prisma.notification.findMany.mock.lastCall as [
        { orderBy: unknown; where: { AND: unknown[]; createdAt?: unknown } },
      ];
      expect(orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
      expect(where.AND).toContainEqual({
        OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }],
      });
      // The lossy `before` must not narrow the cursor's page again.
      expect(where.createdAt).toBeUndefined();
    });
  });

  describe('markUnread / unsnooze', () => {
    it('markUnread clears read and readAt', async () => {
      prisma.notification.findUnique.mockResolvedValue({
        ...TEST_NOTIFICATION,
        organizationId: TEST_ORG.id,
        userId: TEST_USER.id,
      });
      prisma.notification.update.mockResolvedValue(TEST_NOTIFICATION);
      await service.markUnread(TEST_NOTIFICATION.id, TEST_USER.id, TEST_ORG.id);
      expect(prisma.notification.update).toHaveBeenCalledWith({
        data: { read: false, readAt: null },
        where: { id: TEST_NOTIFICATION.id },
      });
    });

    it('unsnooze rejects another user notification', async () => {
      prisma.notification.findUnique.mockResolvedValue({
        ...TEST_NOTIFICATION,
        userId: 'someone-else',
      });
      await expect(
        service.unsnooze(TEST_NOTIFICATION.id, TEST_USER.id, TEST_ORG.id),
      ).rejects.toThrow('Notification not found');
      expect(prisma.notification.update).not.toHaveBeenCalled();
    });
  });

  describe('ownership guard (IDOR)', () => {
    const OTHER_ORG = '00000000-0000-0000-0000-0000000000ff';
    const cases: Array<[string, () => Promise<unknown>]> = [
      ['markUnread', () => service.markUnread(TEST_NOTIFICATION.id, TEST_USER.id, TEST_ORG.id)],
      ['unsnooze', () => service.unsnooze(TEST_NOTIFICATION.id, TEST_USER.id, TEST_ORG.id)],
    ];

    it.each(cases)("%s refuses another user's notification and writes nothing", async (_n, run) => {
      prisma.notification.findUnique.mockResolvedValue({
        ...TEST_NOTIFICATION,
        userId: TEST_USER_2.id,
      });
      await expect(run()).rejects.toThrow(NotificationNotFoundError);
      expect(prisma.notification.update).not.toHaveBeenCalled();
    });

    it.each(cases)('%s refuses a notification from another org', async (_n, run) => {
      prisma.notification.findUnique.mockResolvedValue({
        ...TEST_NOTIFICATION,
        organizationId: OTHER_ORG,
      });
      await expect(run()).rejects.toThrow(NotificationNotFoundError);
      expect(prisma.notification.update).not.toHaveBeenCalled();
    });

    it.each(cases)('%s refuses a missing notification', async (_n, run) => {
      prisma.notification.findUnique.mockResolvedValue(null);
      await expect(run()).rejects.toThrow(NotificationNotFoundError);
      expect(prisma.notification.update).not.toHaveBeenCalled();
    });

    it('markRead and snooze refuse a notification from another org too', async () => {
      prisma.notification.findUnique.mockResolvedValue({
        ...TEST_NOTIFICATION,
        organizationId: OTHER_ORG,
      });
      await expect(
        service.markRead(TEST_NOTIFICATION.id, TEST_USER.id, TEST_ORG.id),
      ).rejects.toThrow(NotificationNotFoundError);
      await expect(
        service.snooze(TEST_NOTIFICATION.id, TEST_USER.id, new Date(), TEST_ORG.id),
      ).rejects.toThrow(NotificationNotFoundError);
      expect(prisma.notification.update).not.toHaveBeenCalled();
    });
  });

  describe('markRead', () => {
    it('marks notification as read', async () => {
      const readNotification = {
        ...TEST_NOTIFICATION,
        read: true,
        readAt: new Date(),
      };
      prisma.notification.findUnique.mockResolvedValue(TEST_NOTIFICATION);
      prisma.notification.update.mockResolvedValue(readNotification);

      const result = await service.markRead(TEST_NOTIFICATION.id, TEST_USER.id);

      expect(result.read).toBe(true);
      expect(prisma.notification.update).toHaveBeenCalledWith({
        data: { read: true, readAt: expect.any(Date) },
        where: { id: TEST_NOTIFICATION.id },
      });
    });

    it('throws NotificationNotFoundError when notification belongs to different user', async () => {
      prisma.notification.findUnique.mockResolvedValue(TEST_NOTIFICATION);

      await expect(service.markRead(TEST_NOTIFICATION.id, TEST_USER_2.id)).rejects.toThrow(
        NotificationNotFoundError,
      );
    });
  });

  describe('markAllRead', () => {
    it('updates all unread notifications for user/org', async () => {
      prisma.notification.updateManyAndReturn.mockResolvedValue([TEST_NOTIFICATION]);

      const result = await service.markAllRead(TEST_USER.id, TEST_ORG.id);

      expect(result).toEqual({ count: 1 });
      expect(prisma.notification.updateManyAndReturn).toHaveBeenCalledWith({
        data: { read: true, readAt: expect.any(Date) },
        where: {
          organizationId: TEST_ORG.id,
          read: false,
          userId: TEST_USER.id,
        },
      });
    });
  });

  describe('snooze', () => {
    it('sets snoozedUntilAt', async () => {
      const until = new Date('2026-02-20T00:00:00Z');
      const snoozed = { ...TEST_NOTIFICATION, snoozedUntilAt: until };
      prisma.notification.findUnique.mockResolvedValue(TEST_NOTIFICATION);
      prisma.notification.update.mockResolvedValue(snoozed);

      const result = await service.snooze(TEST_NOTIFICATION.id, TEST_USER.id, until);

      expect(result.snoozedUntilAt).toEqual(until);
      expect(prisma.notification.update).toHaveBeenCalledWith({
        data: { snoozedUntilAt: until },
        where: { id: TEST_NOTIFICATION.id },
      });
    });
  });

  describe('getUnreadCount', () => {
    it('calls count with correct where clause', async () => {
      prisma.notification.count.mockResolvedValue(3);

      const result = await service.getUnreadCount(TEST_USER.id, TEST_ORG.id);

      expect(result).toBe(3);
      expect(prisma.notification.count).toHaveBeenCalledWith({
        where: {
          AND: [{}],
          OR: [{ snoozedUntilAt: null }, { snoozedUntilAt: { lte: expect.any(Date) } }],
          organizationId: TEST_ORG.id,
          read: false,
          userId: TEST_USER.id,
        },
      });
    });
  });

  describe('getLaneUnreadCounts', () => {
    it('counts the priority rule and derives other from the visible total', async () => {
      prisma.notification.count.mockResolvedValueOnce(12).mockResolvedValueOnce(5);

      const result = await service.getLaneUnreadCounts(TEST_USER.id, TEST_ORG.id);

      expect(result).toEqual({ other: 7, priority: 5 });
      const [total, priority] = prisma.notification.count.mock.calls.map(c => c[0].where);
      const snooze = [{ snoozedUntilAt: null }, { snoozedUntilAt: { lte: expect.any(Date) } }];
      const scoped = {
        OR: snooze,
        organizationId: TEST_ORG.id,
        read: false,
        userId: TEST_USER.id,
      };
      // Full objects, not toMatchObject: a dropped snooze filter or visibility
      // AND on EITHER query breaks "priority + other === getUnreadCount".
      expect(total).toEqual({ ...scoped, AND: [{}] });
      expect(priority).toEqual({
        ...scoped,
        AND: [
          {},
          {
            OR: [
              { type: { in: ['ISSUE_ASSIGNED', 'ISSUE_MENTIONED', 'REMINDER'] } },
              {
                data: { equals: TEST_USER.id, path: ['replyToUserId'] },
                type: 'ISSUE_COMMENTED',
              },
              { issue: { assigneeId: TEST_USER.id }, type: 'ISSUE_STATUS_CHANGED' },
            ],
          },
        ],
      });
    });

    it('scopes both counts exactly like getUnreadCount', async () => {
      // Both reads stamp `new Date()` into the snooze filter; without a frozen
      // clock a millisecond tick between them makes the two scopes differ.
      vi.useFakeTimers();
      try {
        prisma.notification.count.mockResolvedValue(0);
        await service.getUnreadCount(TEST_USER.id, TEST_ORG.id);
        await service.getLaneUnreadCounts(TEST_USER.id, TEST_ORG.id);
        const [unread, total, priority] = prisma.notification.count.mock.calls.map(c => c[0].where);
        expect(total).toEqual(unread);
        expect(priority).toEqual({ ...unread, AND: [...unread.AND, expect.anything()] });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('createForIssueAssignment', () => {
    it('creates ISSUE_ASSIGNED notification', async () => {
      prisma.notification.create.mockResolvedValue(TEST_NOTIFICATION);

      const result = await service.createForIssueAssignment(
        TEST_ORG.id,
        TEST_ISSUE.id,
        TEST_USER.id,
        TEST_USER_2.id,
      );

      expect(result).toEqual(TEST_NOTIFICATION);
      expect(prisma.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            actorId: TEST_USER_2.id,
            type: 'ISSUE_ASSIGNED',
            userId: TEST_USER.id,
          }),
        }),
      );
    });

    it('does not create notification when assigneeId === actorId', async () => {
      const result = await service.createForIssueAssignment(
        TEST_ORG.id,
        TEST_ISSUE.id,
        TEST_USER.id,
        TEST_USER.id,
      );

      expect(result).toBeNull();
      expect(prisma.notification.create).not.toHaveBeenCalled();
    });
  });

  describe('subscribe', () => {
    it('upserts subscription with active=true', async () => {
      prisma.notificationSubscription.upsert.mockResolvedValue({
        active: true,
        issueId: TEST_ISSUE.id,
        userId: TEST_USER.id,
      });

      await service.subscribe(TEST_USER.id, TEST_ISSUE.id);

      expect(prisma.notificationSubscription.upsert).toHaveBeenCalledWith({
        create: { active: true, issueId: TEST_ISSUE.id, userId: TEST_USER.id },
        update: { active: true },
        where: {
          userId_issueId: { issueId: TEST_ISSUE.id, userId: TEST_USER.id },
        },
      });
    });
  });

  describe('unsubscribe', () => {
    it('upserts subscription with active=false', async () => {
      prisma.notificationSubscription.upsert.mockResolvedValue({
        active: false,
        issueId: TEST_ISSUE.id,
        userId: TEST_USER.id,
      });

      await service.unsubscribe(TEST_USER.id, TEST_ISSUE.id);

      expect(prisma.notificationSubscription.upsert).toHaveBeenCalledWith({
        create: { active: false, issueId: TEST_ISSUE.id, userId: TEST_USER.id },
        update: { active: false },
        where: {
          userId_issueId: { issueId: TEST_ISSUE.id, userId: TEST_USER.id },
        },
      });
    });
  });

  describe('autoSubscribe', () => {
    // autoSubscribe is now an upsert (see notification.service.ts) rather
    // than a find-then-create, so two near-simultaneous calls for the same
    // (userId, issueId) can no longer race into a P2002 unique-constraint
    // error — Postgres resolves the insert-or-update atomically. The
    // `update: {}` no-op preserves "does not override an existing
    // subscription" (e.g. a prior explicit unsubscribe stays unsubscribed).
    it('upserts with a no-op update so an existing subscription is not overridden', async () => {
      prisma.notificationSubscription.upsert.mockResolvedValue({
        active: true,
        issueId: TEST_ISSUE.id,
        userId: TEST_USER.id,
      });

      await service.autoSubscribe(TEST_USER.id, TEST_ISSUE.id);

      expect(prisma.notificationSubscription.upsert).toHaveBeenCalledWith({
        create: { active: true, issueId: TEST_ISSUE.id, userId: TEST_USER.id },
        update: {},
        where: {
          userId_issueId: { issueId: TEST_ISSUE.id, userId: TEST_USER.id },
        },
      });
    });
  });
  describe('notifyCommentSubscribers', () => {
    const COMMENT_ID = '00000000-0000-0000-0000-000000000c01';
    const PARENT_AUTHOR = TEST_USER_2.id;
    const ACTOR = '00000000-0000-0000-0000-0000000000a7';
    const BYSTANDER = '00000000-0000-0000-0000-0000000000b8';

    function rows(): Array<{ data: Record<string, unknown>; userId: string }> {
      return prisma.notification.createManyAndReturn.mock.calls[0]?.[0].data;
    }

    beforeEach(() => {
      prisma.notification.createManyAndReturn.mockResolvedValue([]);
    });

    it('adds no reply marker to a top-level comment', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([{ userId: BYSTANDER }]);
      prisma.comment.findUnique.mockResolvedValue({
        issue: { teamId: 't1' },
        parent: null,
      });

      await service.notifyCommentSubscribers(TEST_ORG.id, TEST_ISSUE.id, ACTOR, COMMENT_ID);

      expect(rows()).toHaveLength(1);
      expect(rows()[0]?.data).not.toHaveProperty('replyToUserId');
      expect(prisma.teamMembership.findFirst).not.toHaveBeenCalled();
    });

    it('marks every row of a reply and notifies a non-subscribed parent author', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([{ userId: BYSTANDER }]);
      prisma.comment.findUnique.mockResolvedValue({
        issue: { teamId: 't1' },
        parent: { authorId: PARENT_AUTHOR },
      });
      prisma.teamMembership.findFirst.mockResolvedValue({ userId: PARENT_AUTHOR });

      await service.notifyCommentSubscribers(TEST_ORG.id, TEST_ISSUE.id, ACTOR, COMMENT_ID);

      expect(
        rows()
          .map(r => r.userId)
          .sort(),
      ).toEqual([BYSTANDER, PARENT_AUTHOR].sort());
      for (const r of rows()) {
        expect(r.data).toMatchObject({ commentId: COMMENT_ID, replyToUserId: PARENT_AUTHOR });
      }
    });

    it('does not duplicate a parent author who already subscribes', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([{ userId: PARENT_AUTHOR }]);
      prisma.comment.findUnique.mockResolvedValue({
        issue: { teamId: 't1' },
        parent: { authorId: PARENT_AUTHOR },
      });
      prisma.teamMembership.findFirst.mockResolvedValue({ userId: PARENT_AUTHOR });

      await service.notifyCommentSubscribers(TEST_ORG.id, TEST_ISSUE.id, ACTOR, COMMENT_ID);

      expect(rows()).toHaveLength(1);
    });

    it('does not notify the actor when replying to their own comment', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([]);
      prisma.comment.findUnique.mockResolvedValue({
        issue: { teamId: 't1' },
        parent: { authorId: ACTOR },
      });
      prisma.teamMembership.findFirst.mockResolvedValue({ userId: ACTOR });

      const result = await service.notifyCommentSubscribers(
        TEST_ORG.id,
        TEST_ISSUE.id,
        ACTOR,
        COMMENT_ID,
      );

      expect(result).toEqual({ count: 0 });
      expect(prisma.notification.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('leaves out people the comment already notified by mentioning them', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([
        { userId: BYSTANDER },
        { userId: PARENT_AUTHOR },
      ]);
      prisma.comment.findUnique.mockResolvedValue({ issue: { teamId: 't1' }, parent: null });

      await service.notifyCommentSubscribers(
        TEST_ORG.id,
        TEST_ISSUE.id,
        ACTOR,
        COMMENT_ID,
        'hello',
        [PARENT_AUTHOR],
      );

      expect(rows().map(r => r.userId)).toEqual([BYSTANDER]);
      expect(rows()[0]?.data).toMatchObject({ excerpt: 'hello' });
    });

    describe('guest parent author', () => {
      const issue = (over: Record<string, unknown> = {}) => ({
        issue: { assigneeId: null, creatorId: BYSTANDER, teamId: 't1', ...over },
        parent: { authorId: PARENT_AUTHOR },
      });

      beforeEach(() => {
        prisma.notificationSubscription.findMany.mockResolvedValue([{ userId: BYSTANDER }]);
        prisma.teamMembership.findFirst.mockResolvedValue({ userId: PARENT_AUTHOR });
        prisma.teamMemberRole.findUnique.mockResolvedValue({ role: 'guest' });
      });

      it('is not notified of a reply on an issue they neither created nor are assigned', async () => {
        prisma.comment.findUnique.mockResolvedValue(issue());

        await service.notifyCommentSubscribers(TEST_ORG.id, TEST_ISSUE.id, ACTOR, COMMENT_ID);

        expect(rows().map(r => r.userId)).toEqual([BYSTANDER]);
        expect(rows()[0]?.data).not.toHaveProperty('replyToUserId');
      });

      it.each([
        ['created', { creatorId: PARENT_AUTHOR }],
        ['are assigned', { assigneeId: PARENT_AUTHOR }],
      ])('is notified when they %s the issue', async (_label, over) => {
        prisma.comment.findUnique.mockResolvedValue(issue(over));

        await service.notifyCommentSubscribers(TEST_ORG.id, TEST_ISSUE.id, ACTOR, COMMENT_ID);

        expect(rows().map(r => r.userId)).toContain(PARENT_AUTHOR);
      });

      it('a regular member parent author is notified regardless of ownership', async () => {
        prisma.teamMemberRole.findUnique.mockResolvedValue({ role: 'member' });
        prisma.comment.findUnique.mockResolvedValue(issue());

        await service.notifyCommentSubscribers(TEST_ORG.id, TEST_ISSUE.id, ACTOR, COMMENT_ID);

        expect(rows().map(r => r.userId)).toContain(PARENT_AUTHOR);
      });
    });

    it('skips a parent author who is no longer on the issue team', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([{ userId: BYSTANDER }]);
      prisma.comment.findUnique.mockResolvedValue({
        issue: { teamId: 't1' },
        parent: { authorId: PARENT_AUTHOR },
      });
      prisma.teamMembership.findFirst.mockResolvedValue(null);

      await service.notifyCommentSubscribers(TEST_ORG.id, TEST_ISSUE.id, ACTOR, COMMENT_ID);

      expect(rows().map(r => r.userId)).toEqual([BYSTANDER]);
      expect(rows()[0]?.data).not.toHaveProperty('replyToUserId');
    });
  });

  describe('notifyMentions', () => {
    const MENTIONED = TEST_USER_2.id;
    const ACTOR = '00000000-0000-0000-0000-0000000000a7';
    const params = {
      actorId: ACTOR,
      issueId: TEST_ISSUE.id,
      mentionedUserIds: [MENTIONED],
      orgId: TEST_ORG.id,
    };
    const recipients = () =>
      prisma.notification.createManyAndReturn.mock.calls[0]?.[0].data.map(
        (d: { userId: string }) => d.userId,
      );

    beforeEach(() => {
      prisma.notification.createManyAndReturn.mockResolvedValue([TEST_NOTIFICATION]);
    });

    it('tells a mentioned person who follows the issue, and says so to the caller', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([{ userId: MENTIONED }]);
      expect(await service.notifyMentions(params)).toEqual([MENTIONED]);
      expect(recipients()).toEqual([MENTIONED]);
    });

    it('skips the author', async () => {
      expect(await service.notifyMentions({ ...params, mentionedUserIds: [ACTOR] })).toEqual([]);
      expect(prisma.notification.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('notifies a bounded number of people however many the text names', async () => {
      const mentionedUserIds = Array.from(
        { length: MAX_MENTIONS_PER_SAVE + 20 },
        (_, i) => `u${i}`,
      );
      await service.notifyMentions({ ...params, mentionedUserIds });
      expect(recipients()).toHaveLength(MAX_MENTIONS_PER_SAVE);
    });
  });

  describe('live delivery', () => {
    const createSyncActions = vi.fn();
    beforeEach(() => {
      createSyncActions.mockReset().mockResolvedValue(undefined);
      service = new NotificationService(prisma as never, { sync: { createSyncActions } });
    });

    it('announces a new row with its owner in the payload, which is what scopes it', async () => {
      prisma.notification.create.mockResolvedValue(TEST_NOTIFICATION);
      await service.createForIssueAssignment(
        TEST_ORG.id,
        TEST_ISSUE.id,
        TEST_USER.id,
        TEST_USER_2.id,
      );
      expect(createSyncActions).toHaveBeenCalledWith(TEST_ORG.id, [
        {
          action: 'I',
          data: expect.objectContaining({ userId: TEST_USER.id }),
          modelId: TEST_NOTIFICATION.id,
          modelName: 'Notification',
        },
      ]);
    });

    it('announces rows a bulk read changed', async () => {
      prisma.notification.updateManyAndReturn.mockResolvedValue([TEST_NOTIFICATION]);
      await service.markIssueRead(TEST_USER.id, TEST_ORG.id, TEST_ISSUE.id);
      expect(createSyncActions).toHaveBeenCalledWith(TEST_ORG.id, [
        expect.objectContaining({ action: 'U', modelId: TEST_NOTIFICATION.id }),
      ]);
      const { where } = prisma.notification.updateManyAndReturn.mock.calls[0][0];
      expect(where).toMatchObject({ issueId: TEST_ISSUE.id, userId: TEST_USER.id });
    });

    it('does not fail the notification when the announcement does', async () => {
      prisma.notification.create.mockResolvedValue(TEST_NOTIFICATION);
      createSyncActions.mockRejectedValue(new Error('redis down'));
      await expect(
        service.create(TEST_ORG.id, { type: 'ISSUE_ASSIGNED', userId: TEST_USER.id }),
      ).resolves.toEqual(TEST_NOTIFICATION);
    });
  });

  describe('recipients who lost access (issue moved into a private team / guest demotion)', () => {
    const PRIVATE_TEAM = 'team-private';
    const movedIssue = { ...VISIBLE_ISSUE, teamId: PRIVATE_TEAM };

    /** The recipients are NOT members of PRIVATE_TEAM. */
    function hidePrivate() {
      prisma.issue.findUnique.mockResolvedValue(movedIssue);
      prisma.team.findMany.mockResolvedValue([
        { id: PRIVATE_TEAM, memberships: [], organizationId: TEST_ORG.id },
      ]);
    }

    const statusChange = (issue: typeof VISIBLE_ISSUE) => [
      { issue: { ...issue, id: TEST_ISSUE.id }, newStatus: 'new', oldStatus: 'old' },
    ];

    it('createForStatusChanges sends nothing to a subscriber who cannot see the issue', async () => {
      hidePrivate();
      prisma.notificationSubscription.findMany.mockResolvedValue([
        { issueId: TEST_ISSUE.id, userId: TEST_USER.id },
      ]);

      const result = await service.createForStatusChanges(
        TEST_ORG.id,
        TEST_USER_2.id,
        statusChange(movedIssue),
      );

      expect(result).toEqual({ count: 0 });
      expect(prisma.notification.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('createForStatusChanges still notifies a subscriber who can see the issue', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([
        { issueId: TEST_ISSUE.id, userId: TEST_USER.id },
        { issueId: TEST_ISSUE.id, userId: TEST_USER_2.id },
      ]);
      prisma.notification.createManyAndReturn.mockResolvedValue([TEST_NOTIFICATION]);

      await service.createForStatusChanges(
        TEST_ORG.id,
        TEST_USER_2.id,
        statusChange(VISIBLE_ISSUE),
      );

      // The actor is not told about their own change.
      const { data } = prisma.notification.createManyAndReturn.mock.calls[0][0];
      expect(data.map((d: { userId: string }) => d.userId)).toEqual([TEST_USER.id]);
    });

    it('drops a subscriber who was removed from the workspace', async () => {
      prisma.organizationMember.findMany.mockResolvedValue([{ userId: TEST_USER_2.id }]);
      expect(
        await service.filterVisibleRecipients(TEST_ORG.id, TEST_ISSUE.id, [
          TEST_USER.id,
          TEST_USER_2.id,
        ]),
      ).toEqual([TEST_USER_2.id]);
      expect(prisma.organizationMember.findMany.mock.calls[0][0].where.organizationId).toBe(
        TEST_ORG.id,
      );

      // The bulk path shares the rule.
      prisma.notification.createManyAndReturn.mockResolvedValue([TEST_NOTIFICATION]);
      const issue = { ...VISIBLE_ISSUE, id: TEST_ISSUE.id };
      await service.createForIssueAssignments(TEST_ORG.id, 'actor', [
        { assigneeId: TEST_USER.id, issue },
        { assigneeId: TEST_USER_2.id, issue },
      ]);
      const { data } = prisma.notification.createManyAndReturn.mock.calls[0][0];
      expect(data.map((d: { userId: string }) => d.userId)).toEqual([TEST_USER_2.id]);
    });

    it('notifyCommentSubscribers filters recipients (and so the emails) by visibility', async () => {
      hidePrivate();
      prisma.notificationSubscription.findMany.mockResolvedValue([{ userId: TEST_USER.id }]);
      prisma.comment.findUnique.mockResolvedValue(null);

      const result = await service.notifyCommentSubscribers(
        TEST_ORG.id,
        TEST_ISSUE.id,
        TEST_USER_2.id,
        'comment-1',
        'secret excerpt',
      );

      expect(result.count).toBe(0);
      expect(prisma.notification.createManyAndReturn).not.toHaveBeenCalled();
      expect(prisma.user.findMany).not.toHaveBeenCalled();
    });

    it('createForIssueAssignment and notifyMentions skip a user who cannot see the issue', async () => {
      hidePrivate();
      expect(
        await service.createForIssueAssignment(
          TEST_ORG.id,
          TEST_ISSUE.id,
          TEST_USER.id,
          TEST_USER_2.id,
        ),
      ).toBeNull();
      expect(
        await service.notifyMentions({
          actorId: TEST_USER_2.id,
          issueId: TEST_ISSUE.id,
          mentionedUserIds: [TEST_USER.id],
          orgId: TEST_ORG.id,
        }),
      ).toEqual([]);
      expect(prisma.notification.createManyAndReturn).not.toHaveBeenCalled();
      expect(prisma.notification.create).not.toHaveBeenCalled();
    });

    it('a guest on the team only receives notifications for issues they created or are assigned', async () => {
      prisma.teamMemberRole.findMany.mockResolvedValue([
        { team: { organizationId: TEST_ORG.id }, teamId: movedIssue.teamId, userId: TEST_USER.id },
      ]);
      prisma.issue.findUnique.mockResolvedValue(movedIssue);
      expect(
        await service.filterVisibleRecipients(TEST_ORG.id, TEST_ISSUE.id, [TEST_USER.id]),
      ).toEqual([]);
      prisma.issue.findUnique.mockResolvedValue({ ...movedIssue, assigneeId: TEST_USER.id });
      expect(
        await service.filterVisibleRecipients(TEST_ORG.id, TEST_ISSUE.id, [TEST_USER.id]),
      ).toEqual([TEST_USER.id]);
    });

    it('the inbox list excludes rows pointing at issues the viewer cannot see', async () => {
      prisma.team.findMany.mockResolvedValue([
        { id: PRIVATE_TEAM, memberships: [], organizationId: TEST_ORG.id },
      ]);
      prisma.notification.findMany.mockResolvedValue([]);

      await service.findByUserId(TEST_USER.id, TEST_ORG.id);

      const where = prisma.notification.findMany.mock.lastCall?.[0].where;
      expect(JSON.stringify(where.AND)).toContain(
        JSON.stringify({ teamId: { notIn: [PRIVATE_TEAM] } }),
      );
    });
  });
});
