import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testAuthGuard } from '../../../test/auth-guard-helper';
import { createMockContext, type MockGraphQLContext } from '../../../test/context-mock';
import { TEST_ISSUE, TEST_TEAM } from '../../../test/fixtures';
import { NotificationNotFoundError } from '../../services/notification.service';
import { notificationResolvers } from './notification';

const TEST_NOTIFICATION_ID = '00000000-0000-0000-0000-000000000700';

describe('notificationResolvers', () => {
  let ctx: MockGraphQLContext;

  beforeEach(() => {
    ctx = createMockContext();
  });

  describe('Mutation.notificationMarkAllRead', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        notificationResolvers.Mutation.notificationMarkAllRead,
        {},
        createMockContext({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });
  });

  describe('Mutation.notificationMarkRead', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        notificationResolvers.Mutation.notificationMarkRead,
        { id: TEST_NOTIFICATION_ID },
        createMockContext({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('remaps NotificationNotFoundError to NOT_FOUND', async () => {
      vi.spyOn(ctx.services.notification, 'markRead').mockRejectedValue(
        new NotificationNotFoundError(),
      );

      await testAuthGuard(
        notificationResolvers.Mutation.notificationMarkRead,
        { id: 'missing' },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Mutation.notificationSnooze', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        notificationResolvers.Mutation.notificationSnooze,
        { id: TEST_NOTIFICATION_ID, until: new Date().toISOString() },
        createMockContext({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('remaps NotificationNotFoundError to NOT_FOUND', async () => {
      vi.spyOn(ctx.services.notification, 'snooze').mockRejectedValue(
        new NotificationNotFoundError(),
      );

      await testAuthGuard(
        notificationResolvers.Mutation.notificationSnooze,
        { id: 'missing', until: new Date().toISOString() },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Mutation.notificationUnsnooze / notificationMarkUnread', () => {
    it('creates a SyncAction so other devices see the change', async () => {
      const notification = { id: TEST_NOTIFICATION_ID };
      vi.spyOn(ctx.services.notification, 'unsnooze').mockResolvedValue(notification as never);
      const createSyncAction = vi.spyOn(ctx.services.sync, 'createSyncAction');
      const res = await notificationResolvers.Mutation.notificationUnsnooze(
        null,
        { id: TEST_NOTIFICATION_ID },
        ctx as never,
      );
      expect(createSyncAction).toHaveBeenCalledWith(
        expect.anything(),
        'U',
        'Notification',
        TEST_NOTIFICATION_ID,
        notification,
      );
      expect(res.lastSyncId).toBe('1');
    });

    it('markUnread remaps NotificationNotFoundError to NOT_FOUND', async () => {
      vi.spyOn(ctx.services.notification, 'markUnread').mockRejectedValue(
        new NotificationNotFoundError(),
      );
      await testAuthGuard(
        notificationResolvers.Mutation.notificationMarkUnread,
        { id: 'missing' },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Mutation.notificationSubscribe', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        notificationResolvers.Mutation.notificationSubscribe,
        { issueId: TEST_ISSUE.id },
        createMockContext({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the issue does not exist', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        notificationResolvers.Mutation.notificationSubscribe,
        { issueId: 'missing' },
        ctx,
        'NOT_FOUND',
      );
    });

    it('throws FORBIDDEN when the caller is not a member of the issue team', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        notificationResolvers.Mutation.notificationSubscribe,
        { issueId: TEST_ISSUE.id },
        ctx,
        'FORBIDDEN',
      );
    });
  });

  describe('Mutation.notificationUnsubscribe', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        notificationResolvers.Mutation.notificationUnsubscribe,
        { issueId: TEST_ISSUE.id },
        createMockContext({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the issue does not exist', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        notificationResolvers.Mutation.notificationUnsubscribe,
        { issueId: 'missing' },
        ctx,
        'NOT_FOUND',
      );
    });

    it('throws FORBIDDEN when the caller is not a member of the issue team', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        notificationResolvers.Mutation.notificationUnsubscribe,
        { issueId: TEST_ISSUE.id },
        ctx,
        'FORBIDDEN',
      );
    });
  });

  describe('Query.notificationIsSubscribed', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        notificationResolvers.Query.notificationIsSubscribed,
        { issueId: TEST_ISSUE.id },
        createMockContext({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the issue does not exist', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        notificationResolvers.Query.notificationIsSubscribed,
        { issueId: 'missing' },
        ctx,
        'NOT_FOUND',
      );
    });

    it('throws FORBIDDEN when the caller is outside the private team of the issue', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue(null);
      ctx.prisma.team.findMany.mockResolvedValue([
        { ...TEST_TEAM, memberships: [], private: true },
      ]);

      await testAuthGuard(
        notificationResolvers.Query.notificationIsSubscribed,
        { issueId: TEST_ISSUE.id },
        ctx,
        'FORBIDDEN',
      );
    });
  });

  describe('Query.notifications arguments', () => {
    const run = async (args: object) => {
      const spy = vi.spyOn(ctx.services.notification, 'findByUserId').mockResolvedValue([]);
      await notificationResolvers.Query.notifications(null, args, ctx as never);
      return spy.mock.calls[0] as [string, string, number, { before?: Date; snoozed?: boolean }];
    };

    it('forwards snoozed and the before cursor as a Date', async () => {
      const [userId, orgId, , opts] = await run({
        before: '2026-01-02T03:04:05.000Z',
        snoozed: true,
      });
      expect(userId).toBe(ctx.userId);
      expect(orgId).toBe(ctx.orgId);
      expect(opts.snoozed).toBe(true);
      expect(opts.before).toEqual(new Date('2026-01-02T03:04:05.000Z'));
    });

    it('defaults to the live (non-snoozed), first page', async () => {
      const [, , , opts] = await run({});
      expect(opts.snoozed).toBe(false);
      expect(opts.before).toBeUndefined();
    });

    it('clamps an oversized limit', async () => {
      const [, , limit] = await run({ limit: 100000 });
      expect(limit).toBeLessThanOrEqual(200);
    });
  });

  describe('Query.notifications', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        notificationResolvers.Query.notifications,
        {},
        createMockContext({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });
  });

  describe('Query.notificationUnreadCount', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        notificationResolvers.Query.notificationUnreadCount,
        {},
        createMockContext({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });
  });
});
