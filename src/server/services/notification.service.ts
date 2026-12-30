import type {
  Document,
  Issue,
  Notification,
  NotificationType,
  Prisma,
  PrismaClient,
} from '../../generated/prisma';
import { getAppName } from '../lib/branding';
import { afterCreatedAtCursor } from '../lib/created-at-cursor';
import {
  sendAssignmentNotificationEmail,
  sendCommentNotificationEmail,
  sendDocumentMentionNotificationEmail,
  sendMentionNotificationEmail,
  sendStatusChangeNotificationEmail,
} from '../lib/email';
import { isEntityVisible, isIssueVisible, visibleEntityIds } from '../lib/entity-visibility';
import { env } from '../lib/env';
import { DEFAULT_LIST_LIMIT } from '../lib/limits';
import { childLogger } from '../lib/logger';
import { mentionExcerpt } from '../lib/rich-text';
import {
  getSyncVisibility,
  getSyncVisibilityBatch,
  type SyncVisibility,
} from '../lib/sync-visibility';
import type { SyncService } from './sync.service';

const log = childLogger({ module: 'notification' });

export interface NotificationDeps {
  /**
   * Announces new and changed rows to their owner's open clients. Without it a
   * notification is only seen at the inbox's next poll.
   */
  sync?: Pick<SyncService, 'createSyncActions'>;
}

export interface NotificationCreateInput {
  actorId?: string;
  data?: Record<string, unknown>;
  issueId?: string;
  type: NotificationType;
  userId: string;
}

/** What a fan-out needs to know about an issue to decide who may hear of it. */
export type IssueRecipientRow = Pick<Issue, 'assigneeId' | 'creatorId' | 'id' | 'teamId'>;

/** What a document mention needs to know about the document. */
export type MentionDocument = Pick<Document, 'content' | 'id' | 'projectId' | 'teamId' | 'title'>;

/** Most people one save can notify by mentioning them; the text is client-authored. */
export const MAX_MENTIONS_PER_SAVE = 50;

const MENTION_EXCERPT_LENGTH = 200;

/** `data.source` of a mention in an issue's description, as opposed to a comment. */
const DESCRIPTION_SOURCE = 'description';

/**
 * Most emails one person gets out of a single update. Past this (a bulk edit)
 * the inbox rows are still written, but no email is sent for the batch.
 */
const MAX_EMAILS_PER_RECIPIENT_PER_UPDATE = 10;

function emailable<T extends { userId: string }>(recipients: readonly T[]): T[] {
  const counts = new Map<string, number>();
  for (const { userId } of recipients) {
    counts.set(userId, (counts.get(userId) ?? 0) + 1);
  }
  return recipients.filter(r => (counts.get(r.userId) ?? 0) <= MAX_EMAILS_PER_RECIPIENT_PER_UPDATE);
}

export class NotificationNotFoundError extends Error {
  constructor() {
    super('Notification not found');
    this.name = 'NotificationNotFoundError';
  }
}

/** The mentioned people worth looking up: bounded, and never the author. */
function mentionCandidates(params: {
  actorId: string | null;
  mentionedUserIds: readonly string[];
  skipUserIds?: readonly string[];
}): string[] {
  const { actorId, mentionedUserIds, skipUserIds = [] } = params;
  return mentionedUserIds
    .filter(id => id !== actorId && !skipUserIds.includes(id))
    .slice(0, MAX_MENTIONS_PER_SAVE);
}

export class NotificationService {
  constructor(
    private prisma: PrismaClient,
    private readonly deps: NotificationDeps = {},
  ) {}

  /**
   * Tell the rows' owners' open clients. Per-user rows: every sync path drops
   * the ones that are not the recipient's, reading the owner from the payload.
   * Best effort, since the rows are already committed.
   */
  private async announce(
    orgId: string,
    action: 'I' | 'U',
    rows: readonly Notification[],
  ): Promise<void> {
    try {
      await this.deps.sync?.createSyncActions(
        orgId,
        rows.map(row => ({ action, data: row, modelId: row.id, modelName: 'Notification' })),
      );
    } catch (err) {
      log.error({ err, orgId }, 'Notification SyncActions failed');
    }
  }

  /** Insert many rows and announce them. */
  private async insert(
    orgId: string,
    data: Prisma.NotificationCreateManyInput[],
  ): Promise<{ count: number }> {
    const rows = await this.prisma.notification.createManyAndReturn({ data });
    await this.announce(orgId, 'I', rows);
    return { count: rows.length };
  }

  async create(orgId: string, input: NotificationCreateInput): Promise<Notification> {
    const row = await this.prisma.notification.create({
      data: {
        actorId: input.actorId ?? null,
        data: (input.data ?? {}) as object,
        issueId: input.issueId ?? null,
        organizationId: orgId,
        type: input.type,
        userId: input.userId,
      },
    });
    await this.announce(orgId, 'I', [row]);
    return row;
  }

  async findById(id: string): Promise<Notification | null> {
    return this.prisma.notification.findUnique({ where: { id } });
  }

  /**
   * Narrow a user's notifications to issues they can still see. A notification
   * outlives the access that produced it (the issue moved into a private team,
   * the user was demoted to guest), and its row carries the issue id and an
   * excerpt — so rows pointing at a hidden issue are left out of every read.
   */
  private async visibilityWhere(
    userId: string,
    orgId: string,
  ): Promise<Prisma.NotificationWhereInput> {
    const vis = await getSyncVisibility(this.prisma, userId, orgId);
    const hiddenIds = await this.hiddenDocumentMentionIds(vis, orgId);
    const documents = hiddenIds.length > 0 ? { id: { notIn: hiddenIds } } : {};
    if (vis.hiddenTeamIds.length === 0 && vis.guestTeamIds.length === 0) {
      return documents;
    }
    return {
      ...documents,
      OR: [
        { issueId: null },
        {
          issue: {
            AND: [
              ...(vis.hiddenTeamIds.length > 0 ? [{ teamId: { notIn: vis.hiddenTeamIds } }] : []),
              ...(vis.guestTeamIds.length > 0
                ? [
                    {
                      OR: [
                        { teamId: { notIn: vis.guestTeamIds } },
                        { creatorId: userId },
                        { assigneeId: userId },
                      ],
                    },
                  ]
                : []),
            ],
          },
        },
      ],
    };
  }

  /**
   * The user's document mentions whose document is gone or no longer visible to
   * them. The document is named in the free-form `data`, so unlike an issue it
   * cannot be joined in the `where` of the read itself.
   */
  private async hiddenDocumentMentionIds(vis: SyncVisibility, orgId: string): Promise<string[]> {
    const mentions = await this.prisma.notification.findMany({
      select: { data: true, id: true },
      where: {
        issueId: null,
        organizationId: orgId,
        type: 'ISSUE_MENTIONED',
        userId: vis.userId,
      },
    });
    const byRow = (mentions ?? []).flatMap(({ data, id }) => {
      const documentId = (data as { documentId?: unknown } | null)?.documentId;
      return typeof documentId === 'string' ? [{ documentId, id }] : [];
    });
    if (byRow.length === 0) {
      return [];
    }
    const visible = await visibleEntityIds(this.prisma, vis, orgId, 'Document', [
      ...new Set(byRow.map(r => r.documentId)),
    ]);
    return byRow.filter(r => !visible.has(r.documentId)).map(r => r.id);
  }

  /**
   * Recipients (of `userIds`) who may still see `issueId`. Every fan-out path
   * runs its candidate list through this — a subscriber or @mentioned user
   * who lost access (issue moved to a private team, demoted to guest, removed
   * from the workspace) must not receive a row or an email carrying the
   * issue's title or excerpt.
   */
  async filterVisibleRecipients(
    orgId: string,
    issueId: string,
    userIds: readonly string[],
  ): Promise<string[]> {
    if (userIds.length === 0) {
      return [];
    }
    const issue = await this.prisma.issue.findUnique({
      select: { assigneeId: true, creatorId: true, organizationId: true, teamId: true },
      where: { id: issueId },
    });
    if (!issue || issue.organizationId !== orgId) {
      return [];
    }
    const visible = await this.visibleRecipients(
      orgId,
      userIds.map(userId => ({ issue: { ...issue, id: issueId }, userId })),
    );
    return visible.map(r => r.userId);
  }

  async findByUserId(
    userId: string,
    orgId: string,
    limit = DEFAULT_LIST_LIMIT,
    opts: { before?: Date; beforeCursor?: string; snoozed?: boolean } = {},
  ): Promise<Notification[]> {
    const now = new Date();
    // Bulk inserts give many rows one `createdAt`, so only a `(createdAt, id)`
    // cursor pages without skipping any. `before` is the older, lossy form.
    const older = afterCreatedAtCursor(opts.beforeCursor);
    const visibility = await this.visibilityWhere(userId, orgId);
    return this.prisma.notification.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      where: {
        AND: older ? [visibility, older] : [visibility],
        // `snoozed` flips the visibility rule: the default list hides rows
        // until they wake, the Snoozed view shows exactly those rows.
        ...(opts.snoozed
          ? { snoozedUntilAt: { gt: now } }
          : { OR: [{ snoozedUntilAt: null }, { snoozedUntilAt: { lte: now } }] }),
        ...(!older && opts.before ? { createdAt: { lt: opts.before } } : {}),
        organizationId: orgId,
        userId,
      },
    });
  }

  /** Put a read notification back to unread (clears `readAt`). */
  async markUnread(id: string, userId: string, orgId?: string): Promise<Notification> {
    await this.assertOwned(id, userId, orgId);
    return this.prisma.notification.update({
      data: { read: false, readAt: null },
      where: { id },
    });
  }

  /** Wake a snoozed notification immediately. */
  async unsnooze(id: string, userId: string, orgId?: string): Promise<Notification> {
    await this.assertOwned(id, userId, orgId);
    return this.prisma.notification.update({
      data: { snoozedUntilAt: null },
      where: { id },
    });
  }

  private async assertOwned(id: string, userId: string, orgId?: string): Promise<void> {
    const notification = await this.prisma.notification.findUnique({ where: { id } });
    if (
      !notification ||
      notification.userId !== userId ||
      (orgId !== undefined && notification.organizationId !== orgId)
    ) {
      throw new NotificationNotFoundError();
    }
  }

  async markRead(id: string, userId: string, orgId?: string): Promise<Notification> {
    const notification = await this.prisma.notification.findUnique({
      where: { id },
    });
    if (
      !notification ||
      notification.userId !== userId ||
      (orgId !== undefined && notification.organizationId !== orgId)
    ) {
      throw new NotificationNotFoundError();
    }
    return this.prisma.notification.update({
      data: { read: true, readAt: new Date() },
      where: { id },
    });
  }

  async markAllRead(userId: string, orgId: string): Promise<{ count: number }> {
    return this.markManyRead(orgId, { organizationId: orgId, read: false, userId });
  }

  /**
   * Everything unread about one issue, for the person who just opened it.
   * Snoozed rows are left alone: they were put off on purpose.
   */
  async markIssueRead(userId: string, orgId: string, issueId: string): Promise<{ count: number }> {
    return this.markManyRead(orgId, {
      issueId,
      OR: [{ snoozedUntilAt: null }, { snoozedUntilAt: { lte: new Date() } }],
      organizationId: orgId,
      read: false,
      userId,
    });
  }

  private async markManyRead(
    orgId: string,
    where: Prisma.NotificationWhereInput,
  ): Promise<{ count: number }> {
    const rows = await this.prisma.notification.updateManyAndReturn({
      data: { read: true, readAt: new Date() },
      where,
    });
    await this.announce(orgId, 'U', rows);
    return { count: rows.length };
  }

  async snooze(id: string, userId: string, until: Date, orgId?: string): Promise<Notification> {
    const notification = await this.prisma.notification.findUnique({
      where: { id },
    });
    if (
      !notification ||
      notification.userId !== userId ||
      (orgId !== undefined && notification.organizationId !== orgId)
    ) {
      throw new NotificationNotFoundError();
    }
    return this.prisma.notification.update({
      data: { snoozedUntilAt: until },
      where: { id },
    });
  }

  async delete(id: string): Promise<Notification> {
    return this.prisma.notification.delete({ where: { id } });
  }

  async getUnreadCount(userId: string, orgId: string): Promise<number> {
    const now = new Date();
    const visibility = await this.visibilityWhere(userId, orgId);
    return this.prisma.notification.count({
      where: {
        AND: [visibility],
        OR: [{ snoozedUntilAt: null }, { snoozedUntilAt: { lte: now } }],
        organizationId: orgId,
        read: false,
        userId,
      },
    });
  }

  /**
   * Exact unread totals per inbox lane, for the lane tabs. The lane rule
   * mirrors the client's `classifyNotification` (notification-priority.ts):
   * priority is assigned / mentioned / reminder, a reply to the caller's own
   * comment, or a status change on an issue the caller is assigned; everything
   * else is other. Same scoping as `getUnreadCount` — own rows, unsnoozed, and
   * only issues the caller can still see — so `priority + other` always equals
   * `getUnreadCount`.
   */
  async getLaneUnreadCounts(
    userId: string,
    orgId: string,
  ): Promise<{ other: number; priority: number }> {
    const now = new Date();
    const visibility = await this.visibilityWhere(userId, orgId);
    const base: Prisma.NotificationWhereInput = {
      OR: [{ snoozedUntilAt: null }, { snoozedUntilAt: { lte: now } }],
      organizationId: orgId,
      read: false,
      userId,
    };
    const priorityRule: Prisma.NotificationWhereInput = {
      OR: [
        { type: { in: ['ISSUE_ASSIGNED', 'ISSUE_MENTIONED', 'REMINDER'] } },
        {
          data: { equals: userId, path: ['replyToUserId'] },
          type: 'ISSUE_COMMENTED',
        },
        { issue: { assigneeId: userId }, type: 'ISSUE_STATUS_CHANGED' },
      ],
    };
    const [total, priority] = await Promise.all([
      this.prisma.notification.count({ where: { ...base, AND: [visibility] } }),
      this.prisma.notification.count({ where: { ...base, AND: [visibility, priorityRule] } }),
    ]);
    return { other: Math.max(0, total - priority), priority };
  }

  async createForIssueAssignment(
    orgId: string,
    issueId: string,
    assigneeId: string,
    actorId: string,
  ): Promise<Notification | null> {
    if (assigneeId === actorId) {
      return null;
    }
    if ((await this.filterVisibleRecipients(orgId, issueId, [assigneeId])).length === 0) {
      return null;
    }
    const notification = await this.create(orgId, {
      actorId,
      data: { issueId },
      issueId,
      type: 'ISSUE_ASSIGNED',
      userId: assigneeId,
    });

    // Fire-and-forget email — never blocks mutation response
    void this.sendAssignmentEmail(assigneeId, actorId, issueId).catch(err =>
      log.error({ err }, 'Failed to send assignment notification email'),
    );

    return notification;
  }

  /**
   * ISSUE_ASSIGNED rows for many issues at once (bulk edit). One visibility
   * lookup and one insert however many issues are involved. `actorId` is null
   * for a system change (automation, GitHub merge, scheduled sweep).
   */
  async createForIssueAssignments(
    orgId: string,
    actorId: string | null,
    items: ReadonlyArray<{ assigneeId: string; issue: IssueRecipientRow }>,
  ): Promise<{ count: number }> {
    const recipients = await this.visibleRecipients(
      orgId,
      items
        .filter(i => i.assigneeId !== actorId)
        .map(i => ({ issue: i.issue, userId: i.assigneeId })),
    );
    if (recipients.length === 0) {
      return { count: 0 };
    }
    const result = await this.insert(
      orgId,
      recipients.map(({ issue, userId }) => ({
        actorId,
        data: { issueId: issue.id },
        issueId: issue.id,
        organizationId: orgId,
        type: 'ISSUE_ASSIGNED' as const,
        userId,
      })),
    );
    void (async () => {
      for (const { issue, userId } of emailable(recipients)) {
        await this.sendAssignmentEmail(userId, actorId, issue.id);
      }
    })().catch(err => log.error({ err }, 'Failed to send assignment notification email'));
    return result;
  }

  /**
   * ISSUE_STATUS_CHANGED rows for the subscribers of many issues at once. Same
   * cost profile and `actorId` rule as {@link createForIssueAssignments}.
   */
  async createForStatusChanges(
    orgId: string,
    actorId: string | null,
    items: ReadonlyArray<{ issue: IssueRecipientRow; newStatus: string; oldStatus: string }>,
  ): Promise<{ count: number }> {
    if (items.length === 0) {
      return { count: 0 };
    }
    const byIssue = new Map(items.map(i => [i.issue.id, i]));
    const subscriptions = await this.prisma.notificationSubscription.findMany({
      select: { issueId: true, userId: true },
      where: { active: true, issueId: { in: [...byIssue.keys()] } },
    });
    const recipients = await this.visibleRecipients(
      orgId,
      (subscriptions ?? []).flatMap(({ issueId, userId }) => {
        const item = byIssue.get(issueId);
        return item && userId !== actorId ? [{ issue: item.issue, userId }] : [];
      }),
    );
    if (recipients.length === 0) {
      return { count: 0 };
    }

    const result = await this.insert(
      orgId,
      recipients.map(({ issue, userId }) => ({
        actorId,
        data: {
          issueId: issue.id,
          newStatus: byIssue.get(issue.id)?.newStatus,
          oldStatus: byIssue.get(issue.id)?.oldStatus,
        },
        issueId: issue.id,
        organizationId: orgId,
        type: 'ISSUE_STATUS_CHANGED' as const,
        userId,
      })),
    );

    // Fire-and-forget emails, one issue at a time so a bulk edit cannot drain
    // the connection pool.
    const emailTo = new Map<string, string[]>();
    for (const { issue, userId } of emailable(recipients)) {
      emailTo.set(issue.id, [...(emailTo.get(issue.id) ?? []), userId]);
    }
    void (async () => {
      for (const [issueId, userIds] of emailTo) {
        const item = byIssue.get(issueId);
        if (item) {
          await this.sendStatusChangeEmails(
            userIds,
            actorId,
            issueId,
            item.oldStatus,
            item.newStatus,
          );
        }
      }
    })().catch(err => log.error({ err }, 'Failed to send status change notification emails'));

    return result;
  }

  /**
   * The (issue, user) pairs whose user may see the issue, whatever the number
   * of pairs. Workspace membership is checked on top of the visibility scope
   * because that scope only knows team rules: to it, someone who left the
   * workspace looks like a member with nothing hidden.
   */
  private async visibleRecipients(
    orgId: string,
    pairs: ReadonlyArray<{ issue: IssueRecipientRow; userId: string }>,
  ): Promise<Array<{ issue: IssueRecipientRow; userId: string }>> {
    const scopes = await this.memberScopes(orgId, [...new Set(pairs.map(p => p.userId))]);
    return pairs.filter(({ issue, userId }) => {
      const scope = scopes.get(userId);
      return scope ? isIssueVisible(scope, issue) : false;
    });
  }

  /** Visibility scope per user, for those of `userIds` who are in the workspace. */
  private async memberScopes(
    orgId: string,
    userIds: string[],
  ): Promise<Map<string, SyncVisibility>> {
    if (userIds.length === 0) {
      return new Map();
    }
    const [members, scopes] = await Promise.all([
      this.prisma.organizationMember.findMany({
        select: { userId: true },
        where: { organizationId: orgId, userId: { in: userIds } },
      }),
      getSyncVisibilityBatch(
        this.prisma,
        userIds.map(userId => ({ orgId, userId })),
      ),
    ]);
    const memberIds = new Set(members.map(m => m.userId));
    return new Map(scopes.filter(s => memberIds.has(s.userId)).map(scope => [scope.userId, scope]));
  }

  /**
   * ISSUE_MENTIONED rows for people @mentioned in a comment. The text is
   * client-authored, so an id in it could name anyone: only workspace members
   * who may see the issue are told. Returns who was, so the caller can leave
   * them out of the comment's ordinary fan-out.
   */
  async notifyMentions(params: {
    actorId: string;
    commentId?: string;
    excerpt?: string;
    issueId: string;
    mentionedUserIds: readonly string[];
    orgId: string;
  }): Promise<string[]> {
    const { actorId, commentId, excerpt, issueId, orgId } = params;
    const recipientIds = await this.filterVisibleRecipients(
      orgId,
      issueId,
      mentionCandidates(params),
    );
    if (recipientIds.length === 0) {
      return [];
    }
    await this.insert(
      orgId,
      recipientIds.map(userId => ({
        actorId,
        data: { commentId, excerpt, issueId },
        issueId,
        organizationId: orgId,
        type: 'ISSUE_MENTIONED' as const,
        userId,
      })),
    );
    this.sendMentionEmails(recipientIds, actorId, issueId, () => excerpt);
    return recipientIds;
  }

  /**
   * ISSUE_MENTIONED rows for people newly @mentioned in an issue's description.
   * Each person hears about a given description once, however often it is saved
   * and even if the mention is removed and put back.
   */
  async notifyDescriptionMentions(params: {
    actorId: string | null;
    description: string;
    issue: IssueRecipientRow;
    mentionedUserIds: readonly string[];
    orgId: string;
    skipUserIds?: readonly string[];
  }): Promise<void> {
    const { actorId, description, issue, orgId } = params;
    const visible = await this.visibleRecipients(
      orgId,
      mentionCandidates(params).map(userId => ({ issue, userId })),
    );
    const told = await this.insertMentionsOnce(
      orgId,
      issue.id,
      { data: { equals: DESCRIPTION_SOURCE, path: ['source'] }, issueId: issue.id },
      visible.map(({ userId }) => ({
        actorId,
        data: {
          excerpt: mentionExcerpt(description, userId, MENTION_EXCERPT_LENGTH),
          issueId: issue.id,
          source: DESCRIPTION_SOURCE,
        },
        issueId: issue.id,
        organizationId: orgId,
        type: 'ISSUE_MENTIONED' as const,
        userId,
      })),
    );
    this.sendMentionEmails(told, actorId, issue.id, userId =>
      mentionExcerpt(description, userId, MENTION_EXCERPT_LENGTH),
    );
  }

  /**
   * The document counterpart of {@link notifyDescriptionMentions}: once per
   * person and document. The document travels as `data.documentId`.
   */
  async notifyDocumentMentions(params: {
    actorId: string | null;
    document: MentionDocument;
    mentionedUserIds: readonly string[];
    orgId: string;
  }): Promise<void> {
    const { actorId, document, orgId } = params;
    const content = document.content ?? '';
    const candidates = mentionCandidates(params);
    const scopes = await this.memberScopes(orgId, candidates);
    const recipientIds = candidates.filter(userId => {
      const scope = scopes.get(userId);
      return scope ? isEntityVisible(scope, 'Document', document) : false;
    });
    const told = await this.insertMentionsOnce(
      orgId,
      document.id,
      { data: { equals: document.id, path: ['documentId'] }, issueId: null },
      recipientIds.map(userId => ({
        actorId,
        data: {
          documentId: document.id,
          excerpt: mentionExcerpt(content, userId, MENTION_EXCERPT_LENGTH),
        },
        organizationId: orgId,
        type: 'ISSUE_MENTIONED' as const,
        userId,
      })),
    );
    void this.sendDocumentMentionEmails(told, actorId, document).catch(err =>
      log.error({ err }, 'Failed to send document mention emails'),
    );
  }

  /**
   * Insert mention rows for those who have none matching `earlier` yet, and
   * return who that was. Serialised per item: several people editing the same
   * text each save it, and all their saves carry the new mention.
   */
  private async insertMentionsOnce(
    orgId: string,
    itemId: string,
    earlier: Prisma.NotificationWhereInput,
    rows: Array<Prisma.NotificationCreateManyInput & { userId: string }>,
  ): Promise<string[]> {
    if (rows.length === 0) {
      return [];
    }
    const inserted = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`mention:${itemId}`}, 0))) AS l`;
      const known = await tx.notification.findMany({
        select: { userId: true },
        where: { ...earlier, type: 'ISSUE_MENTIONED', userId: { in: rows.map(r => r.userId) } },
      });
      const told = new Set(known.map(n => n.userId));
      const data = rows.filter(r => !told.has(r.userId));
      return data.length > 0 ? tx.notification.createManyAndReturn({ data }) : [];
    });
    if (inserted.length > 0) {
      await this.announce(orgId, 'I', inserted);
    }
    return inserted.map(n => n.userId);
  }

  async subscribe(userId: string, issueId: string): Promise<void> {
    await this.prisma.notificationSubscription.upsert({
      create: { active: true, issueId, userId },
      update: { active: true },
      where: { userId_issueId: { issueId, userId } },
    });
  }

  async unsubscribe(userId: string, issueId: string): Promise<void> {
    await this.prisma.notificationSubscription.upsert({
      create: { active: false, issueId, userId },
      update: { active: false },
      where: { userId_issueId: { issueId, userId } },
    });
  }

  async isSubscribed(userId: string, issueId: string): Promise<boolean> {
    const subscription = await this.prisma.notificationSubscription.findUnique({
      where: { userId_issueId: { issueId, userId } },
    });
    return subscription?.active === true;
  }

  /**
   * Ids of the live issues the user is actively subscribed to in this org,
   * most recently subscribed first. Subscriptions are user-local (they never
   * produce a SyncAction), so the My Issues "Subscribed" tab asks for this set
   * and resolves the rows from its local issue pool. Archived and trashed
   * issues are left out, matching every other list.
   */
  async listSubscribedIssueIds(userId: string, orgId: string): Promise<string[]> {
    const subscriptions = await this.prisma.notificationSubscription.findMany({
      orderBy: { updatedAt: 'desc' },
      select: { issueId: true },
      where: {
        active: true,
        issue: { archivedAt: null, organizationId: orgId, trashed: false },
        userId,
      },
    });
    return subscriptions.map(s => s.issueId);
  }

  async getSubscribers(issueId: string): Promise<string[]> {
    const subscriptions = await this.prisma.notificationSubscription.findMany({
      select: { userId: true },
      where: { active: true, issueId },
    });
    return subscriptions.map(s => s.userId);
  }

  /**
   * Ensure a subscription row exists for (userId, issueId), without
   * forcing an existing row back to active (an explicit unsubscribe
   * should stick). Implemented as an upsert with a no-op `update` rather
   * than the previous find-then-create: two near-simultaneous calls for
   * the same user/issue (e.g. concurrent comment + assignment on the same
   * request) used to race between the `findUnique` and the `create`,
   * throwing a P2002 unique-constraint violation when both lost the race.
   * Postgres resolves the upsert's insert-or-update atomically, so the
   * race can no longer surface as an error.
   */
  async autoSubscribe(userId: string, issueId: string): Promise<void> {
    await this.prisma.notificationSubscription.upsert({
      create: { active: true, issueId, userId },
      update: {},
      where: { userId_issueId: { issueId, userId } },
    });
  }

  /** {@link autoSubscribe} for many (user, issue) pairs in one statement. */
  async autoSubscribeMany(
    pairs: ReadonlyArray<{ issueId: string; userId: string }>,
  ): Promise<void> {
    if (pairs.length === 0) {
      return;
    }
    await this.prisma.notificationSubscription.createMany({
      data: pairs.map(({ issueId, userId }) => ({ active: true, issueId, userId })),
      skipDuplicates: true,
    });
  }

  /**
   * Author of the comment `commentId` replies to, or null when it is a
   * top-level comment, the parent is gone, the author is the actor, or the
   * author is no longer a member of the issue's team (so a reply never leaks
   * to someone who lost access). A guest parent author only counts while they
   * still created or are assigned the issue — the same visibility rule guests
   * get everywhere else.
   */
  private async resolveReplyTarget(commentId: string, actorId: string): Promise<string | null> {
    const comment = await this.prisma.comment.findUnique({
      select: {
        issue: { select: { assigneeId: true, creatorId: true, teamId: true } },
        parent: { select: { authorId: true } },
      },
      where: { id: commentId },
    });
    const parentAuthorId = comment?.parent?.authorId;
    if (!parentAuthorId || parentAuthorId === actorId || !comment.issue) {
      return null;
    }
    const membership = await this.prisma.teamMembership.findFirst({
      select: { userId: true },
      where: { teamId: comment.issue.teamId, userId: parentAuthorId },
    });
    if (!membership) {
      return null;
    }
    const role = await this.prisma.teamMemberRole.findUnique({
      select: { role: true },
      where: { teamId_userId: { teamId: comment.issue.teamId, userId: parentAuthorId } },
    });
    // Mirrors `getTeamRole`: an unrecognised role is least-privilege (guest).
    const isGuest = role != null && role.role !== 'member' && role.role !== 'admin';
    const ownsIssue =
      comment.issue.creatorId === parentAuthorId || comment.issue.assigneeId === parentAuthorId;
    if (isGuest && !ownsIssue) {
      return null;
    }
    return parentAuthorId;
  }

  async notifyCommentSubscribers(
    orgId: string,
    issueId: string,
    actorId: string,
    commentId: string,
    excerpt?: string,
    /** People this comment already notified another way (it @mentions them). */
    skipUserIds: readonly string[] = [],
  ): Promise<{ count: number }> {
    const subscribers = await this.getSubscribers(issueId);
    const replyToUserId = await this.resolveReplyTarget(commentId, actorId);
    const candidates = new Set(subscribers.filter(id => id !== actorId));
    // The parent comment's author is told about a direct reply even if they
    // never subscribed (or have since been dropped from the subscriber set).
    if (replyToUserId) {
      candidates.add(replyToUserId);
    }
    for (const userId of skipUserIds) {
      candidates.delete(userId);
    }
    const recipientIds = await this.filterVisibleRecipients(orgId, issueId, [...candidates]);
    if (recipientIds.length === 0) {
      return { count: 0 };
    }

    const result = await this.insert(
      orgId,
      recipientIds.map(userId => ({
        actorId,
        // `replyToUserId` is the ONE reply marker: the inbox puts the row in
        // the Priority lane for the viewer it names, and in Other for every
        // other subscriber of the same thread.
        data: { commentId, excerpt, issueId, ...(replyToUserId ? { replyToUserId } : {}) },
        issueId,
        organizationId: orgId,
        type: 'ISSUE_COMMENTED' as const,
        userId,
      })),
    );

    void this.sendCommentEmails(recipientIds, actorId, issueId, excerpt).catch(err =>
      log.error({ err }, 'Failed to send comment notification emails'),
    );

    return result;
  }

  // ---------------------------------------------------------------------------
  // Private email helpers — resolve user/issue data then call email.ts senders
  // ---------------------------------------------------------------------------

  /** Whose name an email carries; a system change is signed by the app itself. */
  private async resolveActor(actorId: string | null): Promise<{ displayName: string } | null> {
    return actorId
      ? this.prisma.user.findUnique({ select: { displayName: true }, where: { id: actorId } })
      : { displayName: await getAppName() };
  }

  private async resolveEmailContext(
    recipientId: string,
    actorId: string | null,
    issueId: string,
  ): Promise<{
    recipientEmail: string;
    recipientLocale: string | null;
    actorName: string;
    issueIdentifier: string;
    issueTitle: string;
    issueUrl: string;
  } | null> {
    const [recipient, actor, issue] = await Promise.all([
      this.prisma.user.findUnique({
        select: { email: true, emailNotificationsEnabled: true, locale: true },
        where: { id: recipientId },
      }),
      this.resolveActor(actorId),
      this.prisma.issue.findUnique({
        select: {
          identifier: true,
          team: { select: { organization: { select: { urlKey: true } } } },
          teamId: true,
          title: true,
        },
        where: { id: issueId },
      }),
    ]);

    if (!recipient?.emailNotificationsEnabled || !actor || !issue) {
      return null;
    }

    const appUrl = env.APP_URL;
    const workspaceKey = issue.team.organization.urlKey;

    return {
      actorName: actor.displayName,
      issueIdentifier: issue.identifier,
      issueTitle: issue.title,
      issueUrl: `${appUrl}/${workspaceKey}/issue/${issue.identifier}`,
      recipientEmail: recipient.email,
      recipientLocale: recipient.locale,
    };
  }

  private async sendAssignmentEmail(
    assigneeId: string,
    actorId: string | null,
    issueId: string,
  ): Promise<void> {
    const ctx = await this.resolveEmailContext(assigneeId, actorId, issueId);
    if (!ctx) {
      return;
    }
    await sendAssignmentNotificationEmail({
      actorName: ctx.actorName,
      issueIdentifier: ctx.issueIdentifier,
      issueTitle: ctx.issueTitle,
      issueUrl: ctx.issueUrl,
      locale: ctx.recipientLocale,
      to: ctx.recipientEmail,
    });
  }

  /** Fire-and-forget. */
  private sendMentionEmails(
    recipientIds: readonly string[],
    actorId: string | null,
    issueId: string,
    excerptFor: (userId: string) => string | undefined,
  ): void {
    const send = async (userId: string) => {
      const ctx = await this.resolveEmailContext(userId, actorId, issueId);
      if (ctx) {
        await sendMentionNotificationEmail({
          actorName: ctx.actorName,
          excerpt: excerptFor(userId),
          issueIdentifier: ctx.issueIdentifier,
          issueTitle: ctx.issueTitle,
          issueUrl: ctx.issueUrl,
          locale: ctx.recipientLocale,
          to: ctx.recipientEmail,
        });
      }
    };
    void (async () => {
      for (const userId of recipientIds) {
        await send(userId).catch(err =>
          log.error({ err }, 'Failed to send mention notification email'),
        );
      }
    })();
  }

  private async sendDocumentMentionEmails(
    recipientIds: readonly string[],
    actorId: string | null,
    document: MentionDocument,
  ): Promise<void> {
    if (recipientIds.length === 0) {
      return;
    }
    const [actor, row, recipients] = await Promise.all([
      this.resolveActor(actorId),
      this.prisma.document.findUnique({
        select: { organization: { select: { urlKey: true } } },
        where: { id: document.id },
      }),
      this.prisma.user.findMany({
        select: { email: true, id: true, locale: true },
        where: { emailNotificationsEnabled: true, id: { in: [...recipientIds] } },
      }),
    ]);
    if (!actor || !row) {
      return;
    }
    const documentUrl = `${env.APP_URL}/${row.organization.urlKey}/docs/${document.id}`;
    await Promise.allSettled(
      recipients.map(r =>
        sendDocumentMentionNotificationEmail({
          actorName: actor.displayName,
          documentTitle: document.title,
          documentUrl,
          excerpt: mentionExcerpt(document.content ?? '', r.id, MENTION_EXCERPT_LENGTH),
          locale: r.locale,
          to: r.email,
        }),
      ),
    );
  }

  private async sendCommentEmails(
    recipientIds: string[],
    actorId: string,
    issueId: string,
    excerpt?: string,
  ): Promise<void> {
    const [actor, issue] = await Promise.all([
      this.prisma.user.findUnique({
        select: { displayName: true },
        where: { id: actorId },
      }),
      this.prisma.issue.findUnique({
        select: {
          identifier: true,
          team: { select: { organization: { select: { urlKey: true } } } },
          title: true,
        },
        where: { id: issueId },
      }),
    ]);
    if (!actor || !issue) {
      return;
    }

    const appUrl = env.APP_URL;
    const issueUrl = `${appUrl}/${issue.team.organization.urlKey}/issue/${issue.identifier}`;

    const recipients = await this.prisma.user.findMany({
      select: { email: true, emailNotificationsEnabled: true, id: true, locale: true },
      where: { emailNotificationsEnabled: true, id: { in: recipientIds } },
    });

    await Promise.allSettled(
      recipients.map(r =>
        sendCommentNotificationEmail({
          actorName: actor.displayName,
          excerpt,
          issueIdentifier: issue.identifier,
          issueTitle: issue.title,
          issueUrl,
          locale: r.locale,
          to: r.email,
        }),
      ),
    );
  }

  private async sendStatusChangeEmails(
    recipientIds: string[],
    actorId: string | null,
    issueId: string,
    oldStateId: string,
    newStateId: string,
  ): Promise<void> {
    const [actor, issue, oldState, newState] = await Promise.all([
      this.resolveActor(actorId),
      this.prisma.issue.findUnique({
        select: {
          identifier: true,
          team: { select: { organization: { select: { urlKey: true } } } },
          title: true,
        },
        where: { id: issueId },
      }),
      this.prisma.workflowState.findUnique({ select: { name: true }, where: { id: oldStateId } }),
      this.prisma.workflowState.findUnique({ select: { name: true }, where: { id: newStateId } }),
    ]);

    if (!actor || !issue || !oldState || !newState) {
      return;
    }

    const appUrl = env.APP_URL;
    const issueUrl = `${appUrl}/${issue.team.organization.urlKey}/issue/${issue.identifier}`;

    const recipients = await this.prisma.user.findMany({
      select: { email: true, emailNotificationsEnabled: true, id: true, locale: true },
      where: { emailNotificationsEnabled: true, id: { in: recipientIds } },
    });

    await Promise.allSettled(
      recipients.map(r =>
        sendStatusChangeNotificationEmail({
          actorName: actor.displayName,
          issueIdentifier: issue.identifier,
          issueTitle: issue.title,
          issueUrl,
          locale: r.locale,
          newStateName: newState.name,
          oldStateName: oldState.name,
          to: r.email,
        }),
      ),
    );
  }
}
