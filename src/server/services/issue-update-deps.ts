import type { PrismaClient } from '../../generated/prisma';
import { type ConfigReader, DEFAULTS_ONLY_CONFIG } from '../config/reader';
import { redis } from '../lib/redis';
import { AutomationService } from './automation.service';
import { CommentService } from './comment.service';
import { IssueService } from './issue.service';
import { IssueActivityService } from './issue-activity.service';
import type { IssueUpdateDeps } from './issue-update';
import { NotificationService } from './notification.service';
import { SyncService } from './sync.service';
import { WebhookService } from './webhook.service';

/**
 * The services `applyIssueUpdate` needs, for code that runs outside a GraphQL
 * request (webhook routes, background jobs). Inside one, pass `ctx.services`.
 */
export function createIssueUpdateDeps(
  prisma: PrismaClient,
  config: ConfigReader = DEFAULTS_ONLY_CONFIG,
) {
  const sync = new SyncService(prisma, redis);
  const base = {
    comment: new CommentService(prisma),
    issue: new IssueService(prisma),
    issueActivity: new IssueActivityService(prisma),
    notification: new NotificationService(prisma, { sync }),
    sync,
    webhook: new WebhookService(prisma, config),
  };
  return {
    ...base,
    automation: new AutomationService(prisma, base),
  } satisfies IssueUpdateDeps;
}
