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

  // Mentions first: someone @mentioned who also follows the issue is told about
  // the mention, not about "a comment".
  const mentioned = await notifyMentioned(deps, {
    comment,
    mentionedUserIds: mentionedUserIds(comment),
    orgId,
  });
  await deps.notification
    .notifyCommentSubscribers(
      orgId,
      comment.issueId,
      comment.authorId,
      comment.id,
      excerptOf(comment),
      mentioned,
    )
    .catch(err => log.error({ err }, 'Failed to notify comment subscribers'));

  void deps.webhook
    .dispatchEvent(orgId, 'comment.created', comment, teamId)
    .catch(err => log.error({ err }, 'webhook dispatch failed: comment.created'));
  return sync;
}

function excerptOf(comment: Comment): string | undefined {
  return htmlExcerpt(comment.body, EXCERPT_LENGTH) || undefined;
}

/** @mention notifications for a comment. Never rejects; returns who was told. */
export async function notifyMentioned(
  deps: Pick<CommentEffectsDeps, 'notification'>,
  params: { comment: Comment; mentionedUserIds: string[]; orgId: string },
): Promise<string[]> {
  const { comment, mentionedUserIds, orgId } = params;
  if (mentionedUserIds.length === 0) {
    return [];
  }
  try {
    return await deps.notification.notifyMentions({
      actorId: comment.authorId,
      commentId: comment.id,
      excerpt: excerptOf(comment),
      issueId: comment.issueId,
      mentionedUserIds,
      orgId,
    });
  } catch (err) {
    log.error({ err }, 'Failed to create mention notifications');
    return [];
  }
}
