/** Writes the text of a collaborative document to the HTML column. */

import { mergeHtml } from '@/lib/rich-text-merge';
import { config } from '@/server/config';
import { MAX_RICH_TEXT_LENGTH } from '@/server/lib/limits';
import { childLogger } from '@/server/lib/logger';
import { prisma } from '@/server/lib/prisma';
import { newlyMentionedUserIds } from '@/server/lib/rich-text';
import { IssueValidationError } from '@/server/services/issue.service';
import {
  applyIssueUpdate,
  runInBackground,
  writeIssueUpdate,
} from '@/server/services/issue-update';
import { createIssueUpdateDeps } from '@/server/services/issue-update-deps';

const log = childLogger({ module: 'yjs' });

let cachedDeps: ReturnType<typeof createIssueUpdateDeps> | null = null;
function deps() {
  cachedDeps ??= createIssueUpdateDeps(prisma, config);
  return cachedDeps;
}

export interface CollabEntity {
  id: string;
  type: 'document' | 'issue';
}

interface SaveTextParams {
  /**
   * What `html` started from. If the column holds something else by the time its
   * row is locked, the two are merged.
   */
  base: string;
  entity: CollabEntity;
  html: string;
  orgId: string;
}

class TextChangedError extends Error {}

/**
 * A write like the one a client would have made: other clients, webhooks and the
 * people it mentions hear about it. False when the text cannot be saved at all.
 */
export async function saveCollabText(
  params: SaveTextParams & {
    /** Who typed last; null if that is not known. */
    actorId: string | null;
  },
): Promise<boolean> {
  const { actorId, base, entity, html, orgId } = params;
  if (html.length > MAX_RICH_TEXT_LENGTH) {
    log.warn({ entity, length: html.length }, 'Collaborative text is too long to be saved');
    return false;
  }
  if (entity.type === 'issue') {
    try {
      await applyIssueUpdate(deps(), {
        actorId,
        input: { description: html, descriptionBase: base },
        issueId: entity.id,
        orgId,
      });
    } catch (err) {
      // A merge can leave the column longer than an update may be. Trying again
      // would not help, and a room is kept open for as long as it tries.
      if (err instanceof IssueValidationError) {
        log.warn({ entity, err }, 'Collaborative text was refused');
        return false;
      }
      throw err;
    }
    return true;
  }
  const { before, document } = await writeDocument(params, false);
  const mentionedUserIds = newlyMentionedUserIds(before, document.content);
  if (mentionedUserIds.length > 0) {
    runInBackground(
      deps()
        .notification.notifyDocumentMentions({ actorId, document, mentionedUserIds, orgId })
        .catch(err =>
          log.error({ entity, err }, 'Failed to create document mention notifications'),
        ),
    );
  }
  return true;
}

/**
 * Puts text back that was typed earlier and never saved. Only clients are told:
 * nobody did anything now. False when the column no longer holds `base`.
 */
export async function restoreCollabText(params: SaveTextParams): Promise<boolean> {
  const { base, entity, html, orgId } = params;
  if (html.length > MAX_RICH_TEXT_LENGTH) {
    return false;
  }
  try {
    if (entity.type === 'issue') {
      await writeIssueUpdate(deps(), {
        authorize: async current => {
          if ((current.description ?? '') !== base) {
            throw new TextChangedError();
          }
        },
        input: { description: html },
        issueId: entity.id,
        orgId,
      });
    } else {
      await writeDocument(params, true);
    }
    return true;
  } catch (err) {
    if (err instanceof TextChangedError) {
      return false;
    }
    throw err;
  }
}

async function writeDocument({ base, entity, html, orgId }: SaveTextParams, onlyIfSame: boolean) {
  const { sync } = deps();
  const { action, before, document } = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM documents WHERE id = ${entity.id}::uuid FOR UPDATE`;
    const { content } = await tx.document.findUniqueOrThrow({
      select: { content: true },
      where: { id: entity.id },
    });
    const before = content ?? '';
    if (onlyIfSame && before !== base) {
      throw new TextChangedError();
    }
    const document = await tx.document.update({
      data: { content: mergeHtml(base, html, before) },
      where: { id: entity.id },
    });
    const action = await sync.recordSyncAction(tx, orgId, 'U', 'Document', entity.id, document);
    return { action, before, document };
  });
  sync.publish(action);
  return { before, document };
}
