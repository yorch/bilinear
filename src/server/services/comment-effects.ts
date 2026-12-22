import type { Comment } from '../../generated/prisma';
import { childLogger } from '../lib/logger';
import { htmlExcerpt } from '../lib/rich-text';
import { mentionedUserIds } from './comment.service';
import type { NotificationService } from './notification.service';
import type { SyncActionRow, SyncService } from './sync.service';
import type { WebhookService } from './webhook.service';

const log = childLogger({ module: 'comment-effects' });

const EXCERPT_LENGTH = 200;

export interface CommentEffectsDeps {
  notification: Pick<NotificationService, 'notifyCommentSubscribers' | 'notifyMentions'>;
  sync: Pick<SyncService, 'createSyncAction'>;
  webhook: Pick<WebhookService, 'dispatchEvent'>;
}

/**
 * Tell everyone about a comment that was just created, by a person or by an
 * automation rule: SyncAction, subscriber and @mention notifications, webhook.
 * Firing the `comment_created` automation trigger is left to the caller, since
 * a comment a rule posted must not trigger rules again.
 */
export async function announceComment(
  deps: CommentEffectsDeps,
  params: { comment: Comment; orgId: string; teamId: string },
): Promise<SyncActionRow> {
  const { comment, orgId, teamId } = params;
  const sync = await deps.sync.createSyncAction(orgId, 'I', 'Comment', comment.id, comment);

  const subscriberResult = await deps.notification
    .notifyCommentSubscribers(orgId, comment.issueId, comment.authorId, comment.id)
    .catch(err => {
      log.error({ err }, 'Failed to notify comment subscribers');
      return undefined;
    });
  notifyMentioned(deps, {
    comment,
    mentionedUserIds: mentionedUserIds(comment),
    orgId,
    // The reply target already got an ISSUE_COMMENTED row above.
    skipUserIds: subscriberResult?.replyToUserId ? [subscriberResult.replyToUserId] : [],
    teamId,
  });

  void deps.webhook
    .dispatchEvent(orgId, 'comment.created', comment, teamId)
    .catch(err => log.error({ err }, 'webhook dispatch failed: comment.created'));
  return sync;
}

/** Fire-and-forget @mention notifications for a comment. */
export function notifyMentioned(
  deps: Pick<CommentEffectsDeps, 'notification'>,
  params: {
    comment: Comment;
    includeSubscribers?: boolean;
    mentionedUserIds: string[];
    orgId: string;
    skipUserIds?: string[];
    teamId: string;
  },
): void {
  const { comment, ...rest } = params;
  void deps.notification
    .notifyMentions({
      ...rest,
      actorId: comment.authorId,
      excerpt: htmlExcerpt(comment.body, EXCERPT_LENGTH) || undefined,
      issueId: comment.issueId,
    })
    .catch(err => log.error({ err }, 'Failed to create mention notifications'));
}
