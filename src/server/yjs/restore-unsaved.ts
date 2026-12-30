/**
 * Finds texts that exist only as collaborative state and writes them to the HTML
 * column, from which everything but an open editor reads.
 *
 * The Yjs server saves the text of a room by itself, so this is for what was left
 * behind: by a server that was killed, or from before it did.
 */

import * as Y from 'yjs';
import { childLogger } from '@/server/lib/logger';
import { prisma } from '@/server/lib/prisma';
import { redis } from '@/server/lib/redis';
import { hashHtml, isAheadOf, unpackState } from './collab-state';
import { renderHtml, withoutTrailingBlanks } from './render-html';
import { type CollabEntity, restoreCollabText } from './save-text';

const log = childLogger({ module: 'restore-unsaved-text' });

/** How far the last complete pass got; without it, the next one reads everything. */
const CHECKED_UNTIL_KEY = 'collab:unsaved-text:checked-until';
/** Leaves alone what a room may still be about to save. */
const SETTLED_MS = 3 * 60_000;
const BATCH = 50;
const ID_PAGE = 1_000;

interface Row {
  html: string | null;
  id: string;
  orgId: string;
  state: Uint8Array | null;
}

/** The HTML that `row` should have, or null if nothing is missing. */
export function unsavedHtml({ html, state }: Pick<Row, 'html' | 'state'>): string | null {
  if (!state?.length) {
    return null;
  }
  const { htmlHash, update } = unpackState(state);
  // Replaced outside the editor since, or from before that could be told.
  if (htmlHash !== hashHtml(html)) {
    return null;
  }
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, update);
    // A document nobody has filled yet says nothing about the text.
    if (doc.getXmlFragment('default').length === 0 || !isAheadOf(doc, html)) {
      return null;
    }
    const rendered = renderHtml(doc);
    // The document can hold what its HTML leaves out (a refused link). Writing the
    // same text again would make the row look edited, and so on at every pass.
    return withoutTrailingBlanks(rendered) === withoutTrailingBlanks(html) ? null : rendered;
  } finally {
    doc.destroy();
  }
}

async function readRows(type: CollabEntity['type'], ids: string[]): Promise<Row[]> {
  const where = { id: { in: ids } };
  if (type === 'issue') {
    const rows = await prisma.issue.findMany({
      select: { description: true, descriptionState: true, id: true, organizationId: true },
      where,
    });
    return rows.map(r => ({
      html: r.description,
      id: r.id,
      orgId: r.organizationId,
      state: r.descriptionState,
    }));
  }
  const rows = await prisma.document.findMany({
    select: { content: true, contentState: true, id: true, organizationId: true },
    where,
  });
  return rows.map(r => ({
    html: r.content,
    id: r.id,
    orgId: r.organizationId,
    state: r.contentState,
  }));
}

/** Ids of the rows with a state that changed in the window, a page at a time. */
async function* changedIds(
  type: CollabEntity['type'],
  updatedAt: { gt?: Date; lte: Date },
): AsyncGenerator<string[]> {
  let after: string | undefined;
  for (;;) {
    const page = { orderBy: { id: 'asc' }, select: { id: true }, take: ID_PAGE } as const;
    const id = after ? { gt: after } : undefined;
    const rows =
      type === 'issue'
        ? await prisma.issue.findMany({
            ...page,
            where: { descriptionState: { not: null }, id, updatedAt },
          })
        : await prisma.document.findMany({
            ...page,
            where: { contentState: { not: null }, id, updatedAt },
          });
    for (let i = 0; i < rows.length; i += BATCH) {
      yield rows.slice(i, i + BATCH).map(row => row.id);
    }
    if (rows.length < ID_PAGE) {
      return;
    }
    after = rows[rows.length - 1].id;
  }
}

let running = false;
/** For when Redis cannot say it. */
let checkedUntil: string | null = null;

/** Safe to run in several processes at once: each write checks what it replaces. */
export async function restoreUnsavedText(now = new Date()): Promise<number> {
  if (running) {
    return 0;
  }
  running = true;
  try {
    const since = (await redis.get(CHECKED_UNTIL_KEY).catch(() => null)) ?? checkedUntil;
    const until = new Date(now.getTime() - SETTLED_MS);
    const updatedAt = { lte: until, ...(since && { gt: new Date(since) }) };
    let restored = 0;
    let failed = 0;
    for (const type of ['issue', 'document'] as const) {
      for await (const ids of changedIds(type, updatedAt)) {
        for (const row of await readRows(type, ids)) {
          const entity = { id: row.id, type };
          let html: string | null;
          try {
            html = unsavedHtml(row);
          } catch (err) {
            // It stays as it is, and will not read any better next time.
            log.warn({ entity, err }, 'Collaborative state cannot be turned into text');
            continue;
          }
          try {
            if (
              html !== null &&
              (await restoreCollabText({ base: row.html ?? '', entity, html, orgId: row.orgId }))
            ) {
              restored++;
            }
          } catch (err) {
            failed++;
            log.error({ entity, err }, 'Could not restore unsaved text');
          }
        }
      }
    }
    if (failed === 0) {
      checkedUntil = until.toISOString();
      // Not worth a log line: a later pass starts from an older mark and only
      // checks some rows again.
      await redis.set(CHECKED_UNTIL_KEY, checkedUntil).catch(() => {});
    }
    if (restored > 0) {
      log.info({ restored }, 'Restored text that had never been saved');
    }
    return restored;
  } finally {
    running = false;
  }
}
