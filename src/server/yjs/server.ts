/**
 * Hocuspocus YJS collaborative editing server.
 *
 * Handles per-document WebSocket rooms for real-time multi-cursor co-editing.
 * Authentication reuses the existing ws_ticket JWT (PATTERNS.md §18 + §51).
 * Persistence reads/writes Issue.descriptionState and Document.contentState
 * (Bytes) via Prisma, in the envelope described in `collab-state.ts`, and the
 * text itself to the HTML columns (see "Saving the text" below).
 *
 * Start with:  yarn yjs:server
 *
 * Re-validation: `onAuthenticate` only proves access at connect time — a
 * room can stay open indefinitely afterward. Two layers close that gap:
 *  (a) `onStoreDocument` (already runs on every debounced write) re-checks
 *      the writer's access via `revalidateAccess` and skips the persist +
 *      closes that connection if it's been revoked since connect.
 *  (b) a periodic sweep (`sweepRevokedYjsConnections`, every
 *      `REAUTH_SWEEP_INTERVAL_MS`) walks every open document room via
 *      Hocuspocus's own `documents` map and `Document.getConnections()` and
 *      closes any connection whose access no longer checks out — this
 *      covers a connected-but-idle peer who isn't triggering writes. Every
 *      connection in a room shares the same document, so the sweep uses the
 *      batched `revalidateRoomAccess` (org + issue/document row fetched once
 *      per room, not once per connection) rather than calling
 *      `revalidateAccess` in a per-connection loop.
 */

import { randomUUID } from 'node:crypto';
import { type Connection, type onStoreDocumentPayload, Server } from '@hocuspocus/server';
import * as Y from 'yjs';
import {
  COLLAB_LINEAGE,
  COLLAB_MERGE_REQUEST,
  COLLAB_MERGE_TURN,
  COLLAB_MERGED,
  COLLAB_META,
  COLLAB_SAVE_REQUEST,
  COLLAB_SAVED,
  COLLAB_SAVING,
  COLLAB_SEED_ANSWER,
  COLLAB_SEED_REQUEST,
  COLLAB_STALE_REASON,
  COLLAB_TOKEN_SEPARATOR,
} from '@/lib/collab';
import { isProjectVisible } from '@/server/lib/entity-visibility';
import { verifyWsTicket, type WsTicketPayload } from '@/server/lib/jwt';
import { LARGE_COLLAB_STATE_BYTES, MAX_COLLAB_FRAME_BYTES } from '@/server/lib/limits';
import { childLogger } from '@/server/lib/logger';
import { prisma } from '@/server/lib/prisma';
import { getSyncVisibility } from '@/server/lib/sync-visibility';
import { checkSessionValidity, getTeamRole, ssoRequiredFor } from '@/server/middleware/auth';
import type { PrismaClient } from '../../generated/prisma';
import {
  HtmlBaseline,
  hashHtml,
  isAheadOf,
  packState,
  unpackState,
  usableState,
} from './collab-state';
import { renderHtml, withoutTrailingBlanks } from './render-html';
import { saveCollabText } from './save-text';

const log = childLogger({ module: 'yjs' });

// Re-validate every open room every 60s — matches the WS server's own
// re-auth sweep interval (src/server/ws/index.ts) so both channels close a
// revoked session on a comparable timescale.
const REAUTH_SWEEP_INTERVAL_MS = 60_000;

// Context stamped by onAuthenticate and forwarded to subsequent hooks.
type HookContext = { lineage?: string; orgId: string; ssoExempt: boolean; userId: string };

// Document naming: "issue:<uuid>" or "document:<uuid>" (document type reserved
// for when Document.contentState is added in a follow-up migration).
const ISSUE_RE = /^issue:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const DOC_RE = /^document:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function parseDocName(name: string): { type: 'issue' | 'document'; id: string } | null {
  let m = ISSUE_RE.exec(name);
  if (m) {
    return { id: m[1], type: 'issue' };
  }
  m = DOC_RE.exec(name);
  if (m) {
    return { id: m[1], type: 'document' };
  }
  return null;
}

export interface RevalidateResult {
  /**
   * Valid but not allowed to edit (a guest on a team document). Callers must
   * not persist this user's edits and must stop them writing on a live socket.
   */
  readOnly?: boolean;
  /** Present only when `valid` is `false` — for logging, not user-facing. */
  reason?: string;
  /** The org demands SSO of this user. Set by the room check only. */
  ssoRequired?: boolean;
  valid: boolean;
}

type EntityAccessPrisma = Pick<
  PrismaClient,
  'project' | 'team' | 'teamMemberRole' | 'teamMembership'
>;
type IssueEntityRow = { assigneeId: string | null; creatorId: string | null; teamId: string };
type DocEntityRow = { projectId: string | null; teamId: string | null };

/** A project behind private teams takes the documents attached to it along. */
async function canSeeProject(
  prismaClient: EntityAccessPrisma,
  projectId: string | null,
  orgId: string,
  userId: string,
): Promise<boolean> {
  return (
    !projectId ||
    isProjectVisible(
      await getSyncVisibility(prismaClient as PrismaClient, userId, orgId),
      projectId,
    )
  );
}

/**
 * The part of the accessibility check that depends on which user is asking:
 * team membership + guest visibility for an already-fetched issue/document
 * row. Split out from `revalidateAccess` so the batched, per-room
 * `revalidateRoomAccess` below can fetch the shared issue/org rows ONCE per
 * room and only re-run this (genuinely per-user) part for each connection.
 */
async function checkEntityAccessForUser(
  prismaClient: EntityAccessPrisma,
  parsed: { type: 'document' | 'issue' },
  entity: DocEntityRow | IssueEntityRow | null,
  orgId: string,
  userId: string,
): Promise<RevalidateResult> {
  if (parsed.type === 'issue') {
    const issue = entity as IssueEntityRow | null;
    if (!issue) {
      return { reason: 'issue not found or archived', valid: false };
    }
    const role = await getTeamRole(prismaClient as PrismaClient, issue.teamId, userId, orgId);
    if (!role) {
      return { reason: 'no longer a member of this team', valid: false };
    }
    if (role === 'guest' && issue.creatorId !== userId && issue.assigneeId !== userId) {
      return { reason: 'guest no longer has access to this issue', valid: false };
    }
    return { valid: true };
  }

  const doc = entity as DocEntityRow | null;
  if (!doc) {
    return { reason: 'document not found or archived', valid: false };
  }
  if (!(await canSeeProject(prismaClient, doc.projectId, orgId, userId))) {
    return { reason: "no longer has access to this document's project", valid: false };
  }
  if (doc.teamId) {
    const role = await getTeamRole(prismaClient as PrismaClient, doc.teamId, userId, orgId);
    if (!role) {
      return { reason: 'no longer a member of this team', valid: false };
    }
    // A guest may read a team document but never edit it (GraphQL's
    // requireTeamMemberNotGuest). onAuthenticate sets readOnly at connect, but
    // a member demoted AFTER connecting is still on a writable socket, so every
    // re-check must report it too.
    if (role === 'guest') {
      return { readOnly: true, valid: true };
    }
  }
  return { valid: true };
}

/**
 * Re-run the same accessibility checks `onAuthenticate` performs at connect
 * time — user still active, org not suspended/archived, and (for issues)
 * still a member of the issue's team with guest visibility honored — some
 * time AFTER a connection was first authenticated. Used by the
 * `onStoreDocument` gate (a single writer's connection, so there's no room
 * to batch across). The periodic sweep below uses the batched
 * `revalidateRoomAccess` instead — see its doc comment for why.
 *
 * Takes `prisma` as a parameter (rather than reaching for the module-level
 * singleton) so it's directly unit-testable with a mocked client — no live
 * socket, Hocuspocus runtime, or DB required.
 */
export async function revalidateAccess(
  prismaClient: Pick<
    PrismaClient,
    | 'document'
    | 'issue'
    | 'organization'
    | 'organizationMember'
    | 'project'
    | 'team'
    | 'teamMemberRole'
    | 'teamMembership'
    | 'user'
  >,
  parsed: { id: string; type: 'document' | 'issue' },
  orgId: string,
  userId: string,
): Promise<RevalidateResult> {
  const user = await prismaClient.user.findUnique({
    select: { active: true },
    where: { id: userId },
  });
  // Checked inline (rather than deferring to checkSessionValidity below)
  // so a deactivated user short-circuits before the org query — matches
  // the original behavior and this file's own test coverage, which asserts
  // `organization.findUnique` is never called in that case.
  if (!user?.active) {
    return { reason: 'user deactivated', valid: false };
  }

  const [org, membership] = await Promise.all([
    prismaClient.organization.findUnique({
      select: { archivedAt: true, suspendedAt: true },
      where: { id: orgId },
    }),
    prismaClient.organizationMember.findUnique({
      select: { role: true },
      where: { organizationId_userId: { organizationId: orgId, userId } },
    }),
  ]);
  // Shared "user active AND org not suspended/archived AND still a member"
  // predicate — see its doc comment in middleware/auth.ts for why this used
  // to be hand-rolled three times and had drifted between callers.
  const sessionValidity = checkSessionValidity(user, org, membership);
  if (!sessionValidity.valid) {
    return sessionValidity;
  }

  if (parsed.type === 'issue') {
    const issue = await prismaClient.issue.findFirst({
      select: { assigneeId: true, creatorId: true, teamId: true },
      where: { archivedAt: null, id: parsed.id, organizationId: orgId },
    });
    return checkEntityAccessForUser(prismaClient, parsed, issue, orgId, userId);
  }

  const doc = await prismaClient.document.findFirst({
    select: { projectId: true, teamId: true },
    where: { archivedAt: null, id: parsed.id, organizationId: orgId },
  });
  return checkEntityAccessForUser(prismaClient, parsed, doc, orgId, userId);
}

/**
 * Batched version of `revalidateAccess` for the periodic sweep
 * (`sweepRevokedYjsConnections`), which re-checks every connection in every
 * open room. Every connection in a *room* shares the same document — so the
 * org row and the issue/document row are fetched exactly ONCE per room here,
 * instead of once per connection as a naive per-connection loop over
 * `revalidateAccess` would do. The user-active check is batched into a
 * single `findMany` across the room's distinct user ids.
 *
 * Residual: the team-membership/guest check (`checkEntityAccessForUser` →
 * `getTeamRole`) still runs per user (2 queries each — team membership +
 * team role) — it's the one part of the check that's genuinely
 * user-specific, not shared across the room. Batching it further would mean
 * teaching `getTeamRole` to accept a set of user ids, which is more
 * invasive than this pass's scope; the win here is the org + issue/document
 * fetch, which no longer scales with connection count.
 *
 * Returns a `Map<userId, RevalidateResult>` — one entry per distinct user id
 * passed in — so the caller can look up each connection's result by its
 * owning user without re-deriving it.
 */
export async function revalidateRoomAccess(
  prismaClient: Pick<
    PrismaClient,
    | 'document'
    | 'issue'
    | 'organization'
    | 'organizationMember'
    | 'project'
    | 'team'
    | 'teamMemberRole'
    | 'teamMembership'
    | 'user'
  >,
  parsed: { id: string; type: 'document' | 'issue' },
  orgId: string,
  userIds: string[],
): Promise<Map<string, RevalidateResult>> {
  const results = new Map<string, RevalidateResult>();
  const distinctIds = [...new Set(userIds)];
  if (distinctIds.length === 0) {
    return results;
  }

  const [users, org, entity, memberships] = await Promise.all([
    prismaClient.user.findMany({
      select: { active: true, id: true },
      where: { id: { in: distinctIds } },
    }),
    prismaClient.organization.findUnique({
      select: {
        archivedAt: true,
        samlConfiguration: { select: { enabled: true, ssoEnforced: true } },
        suspendedAt: true,
      },
      where: { id: orgId },
    }),
    parsed.type === 'issue'
      ? prismaClient.issue.findFirst({
          select: { assigneeId: true, creatorId: true, teamId: true },
          where: { archivedAt: null, id: parsed.id, organizationId: orgId },
        })
      : prismaClient.document.findFirst({
          select: { projectId: true, teamId: true },
          where: { archivedAt: null, id: parsed.id, organizationId: orgId },
        }),
    // A room is always one org, so the whole room's memberships come back in
    // one query keyed by that org plus the room's distinct user ids.
    prismaClient.organizationMember.findMany({
      select: { role: true, userId: true },
      where: { organizationId: orgId, userId: { in: distinctIds } },
    }),
  ]);
  const userById = new Map(users.map(u => [u.id, u]));
  const membershipByUserId = new Map(memberships.map(m => [m.userId, m]));

  for (const userId of distinctIds) {
    const membership = membershipByUserId.get(userId);
    const sessionValidity = checkSessionValidity(userById.get(userId), org, membership);
    if (!sessionValidity.valid) {
      results.set(userId, sessionValidity);
      continue;
    }
    const access = await checkEntityAccessForUser(prismaClient, parsed, entity, orgId, userId);
    const ssoRequired = !!membership && ssoRequiredFor(membership.role, org?.samlConfiguration);
    results.set(userId, ssoRequired ? { ...access, ssoRequired } : access);
  }

  return results;
}

// ─── Per-update gating ──────────────────────────────────────────────────────
// Hocuspocus applies and broadcasts an update before onStoreDocument runs, and
// the store hook only sees the LAST writer. So access is also enforced where
// updates come in (beforeHandleMessage, cached per connection) and the store
// gate checks EVERY writer since the last successful store (tracked in
// onChange), not just lastContext.
const MESSAGE_REVALIDATE_TTL_MS = 10_000;
const messageChecks = new WeakMap<object, { at: number; result: RevalidateResult }>();

type WriterEntry = { orgId: string; seq: number; userId: string };
const writersByDocument = new WeakMap<object, Map<string, WriterEntry>>();
let writerSeq = 0;

function noteWriter(document: object, ctx: Partial<HookContext> | undefined): void {
  if (!ctx?.orgId || !ctx.userId) {
    return;
  }
  let writers = writersByDocument.get(document);
  if (!writers) {
    writers = new Map();
    writersByDocument.set(document, writers);
  }
  writers.set(`${ctx.orgId}:${ctx.userId}`, {
    orgId: ctx.orgId,
    seq: ++writerSeq,
    userId: ctx.userId,
  });
}

const baselines = new WeakMap<object, HtmlBaseline>();

// ─── Seeding ────────────────────────────────────────────────────────────────
// Only the editor can turn stored HTML into a Yjs document, so a room without a
// state is filled by a client. One client at a time: two that both filled it
// would write the text twice.
type SeedTurn = { given?: boolean; owner: Connection | null; waiting: Set<Connection> };
const seedTurns = new WeakMap<object, SeedTurn>();

const isUnfilled = (document: Y.Doc) => document.getXmlFragment('default').length === 0;

async function readHtml(parsed: { id: string; type: 'document' | 'issue' }): Promise<string> {
  const where = { id: parsed.id };
  if (parsed.type === 'issue') {
    const row = await prisma.issue.findUnique({ select: { description: true }, where });
    return row?.description ?? '';
  }
  const row = await prisma.document.findUnique({ select: { content: true }, where });
  return row?.content ?? '';
}

/** Hands the stored text to the next client waiting to fill the room. */
async function giveSeedTurn(document: Y.Doc, documentName: string): Promise<void> {
  const parsed = parseDocName(documentName);
  const turn = seedTurns.get(document);
  if (!parsed || !turn || turn.owner || !isUnfilled(document)) {
    return;
  }
  const [next] = turn.waiting;
  if (!next) {
    return;
  }
  turn.waiting.delete(next);
  turn.owner = next;
  let html: string;
  try {
    html = await readHtml(parsed);
  } catch (err) {
    // The clients stop waiting by themselves.
    log.error({ documentName, err }, 'Could not read the stored text to fill a room');
    turn.owner = null;
    return;
  }
  if (turn.owner !== next) {
    return; // Left meanwhile; `onDisconnect` passed the turn on.
  }
  // The text the room starts from is what was read here, not at load.
  baselines.set(document, new HtmlBaseline(hashHtml(html)));
  turn.given = !!html;
  next.sendStateless(`${COLLAB_SEED_ANSWER}${html}`);
  if (!html) {
    // Nothing to write, so there is no turn to hold.
    turn.owner = null;
    await giveSeedTurn(document, documentName);
  }
}

// ─── Merging ────────────────────────────────────────────────────────────────
// Clients that come back with text of their own bring each other's along. One
// after another, so that each one sees what the room already got.
const MERGE_TURN_MS = 3_000;
type MergeTurn = {
  owner: Connection | null;
  timer?: ReturnType<typeof setTimeout>;
  waiting: Set<Connection>;
};
const mergeTurns = new WeakMap<object, MergeTurn>();

function giveMergeTurn(document: onStoreDocumentPayload['document']): void {
  const turn = mergeTurns.get(document);
  const [next] = turn?.waiting ?? [];
  if (!turn || turn.owner || !next) {
    return;
  }
  turn.waiting.delete(next);
  turn.owner = next;
  turn.timer = setTimeout(() => endMergeTurn(document, next), MERGE_TURN_MS).unref();
  // Updates are sent in batches; the answer must not overtake one.
  document.flush();
  next.sendStateless(COLLAB_MERGE_TURN);
}

function endMergeTurn(document: onStoreDocumentPayload['document'], owner: Connection): void {
  const turn = mergeTurns.get(document);
  if (turn?.owner === owner) {
    clearTimeout(turn.timer);
    turn.owner = null;
    giveMergeTurn(document);
  }
}

// ─── Saving the text ────────────────────────────────────────────────────────
// Everything but an open editor reads the HTML column. A client saves it when it
// is done, which one that is closed, reloaded or crashed never gets to, so the
// room does it as well: once nobody has typed for a while, and when it empties.
// Not on every store: each save of an issue is a webhook, and may notify people.

const TEXT_IDLE_MS = {
  /** People who may only read see the saved text, not the room. No webhooks here. */
  document: 1_000,
  issue: 5_000,
};
const TEXT_MAX_WAIT_MS = 60_000;
/** For the save of a client that has just left to arrive first. */
const LAST_CLIENT_SAVE_MS = 1_000;

interface RoomText {
  /** Edits that may not be in the HTML yet. */
  edit?: {
    /** Who typed last. */
    by: string | null;
    dueAt: number;
    orgId: string;
    since: number;
    store: () => void;
    timer: ReturnType<typeof setTimeout>;
  };
  /** The document when the HTML last agreed with it; null before it was filled. */
  saved: string | null;
}
const roomTexts = new WeakMap<object, RoomText>();

function tryRenderHtml(document: Y.Doc, documentName: string): string | null {
  try {
    return renderHtml(document);
  } catch (err) {
    log.warn({ documentName, err }, 'Collaborative state cannot be turned into text');
    return null;
  }
}

function noteEdit(
  document: onStoreDocumentPayload['document'],
  documentName: string,
  by: string | null,
  orgId: string,
): void {
  const text = roomTexts.get(document);
  if (!text) {
    return;
  }
  const now = Date.now();
  const since = text.edit?.since ?? now;
  const idle = TEXT_IDLE_MS[parseDocName(documentName)?.type ?? 'issue'];
  const dueAt = Math.min(now + idle, since + TEXT_MAX_WAIT_MS);
  clearTimeout(text.edit?.timer);
  // Through the store, for its access checks and its retries.
  const store = () =>
    server.hocuspocus.storeDocumentHooks(
      document,
      { document, documentName, instance: server.hocuspocus } as onStoreDocumentPayload,
      true,
    );
  text.edit = { by, dueAt, orgId, since, store, timer: setTimeout(store, dueAt - now).unref() };
}

function dropEdit(document: object): void {
  const text = roomTexts.get(document);
  clearTimeout(text?.edit?.timer);
  delete text?.edit;
}

async function storeState(
  document: Y.Doc,
  entity: { id: string; type: 'document' | 'issue' },
  baseline: HtmlBaseline,
): Promise<void> {
  const where = { id: entity.id };
  const state = packState(Y.encodeStateAsUpdate(document), baseline.settle(await readHtml(entity)));
  if (state.byteLength > LARGE_COLLAB_STATE_BYTES) {
    log.warn({ bytes: state.byteLength, entity }, 'Collaborative state is unusually large');
  }
  if (entity.type === 'issue') {
    await prisma.issue.update({ data: { descriptionState: state }, where });
  } else {
    await prisma.document.update({ data: { contentState: state }, where });
  }
}

/** The document as HTML, if it was edited since that was last saved. */
function unsavedHtml(document: Y.Doc, documentName: string): string | null {
  const text = roomTexts.get(document);
  if (!text?.edit || text.saved === null || isUnfilled(document)) {
    return null;
  }
  const html = tryRenderHtml(document, documentName);
  return html !== null && withoutTrailingBlanks(html) !== withoutTrailingBlanks(text.saved)
    ? html
    : null;
}

/** Whether the HTML column was written. */
async function saveText(
  document: onStoreDocumentPayload['document'],
  documentName: string,
  entity: { id: string; type: 'document' | 'issue' },
  baseline: HtmlBaseline,
): Promise<boolean> {
  const text = roomTexts.get(document);
  const { edit } = text ?? {};
  const isEmptied = document.getConnectionsCount() === 0;
  if (!(edit && text)) {
    return false;
  }
  // A timer may fire a moment early.
  if (!isEmptied && Date.now() < edit.dueAt - 10) {
    return false;
  }
  if (isEmptied && unsavedHtml(document, documentName) !== null) {
    await new Promise(resolve => setTimeout(resolve, LAST_CLIENT_SAVE_MS));
  }
  const html = unsavedHtml(document, documentName);
  // Not cleared earlier: if anything here fails, the retry has to find it.
  const done = () => {
    if (text.edit === edit) {
      dropEdit(document);
    } else if (text.edit) {
      text.edit.since = Date.now();
    }
  };
  if (html === null) {
    done();
    return false;
  }
  // Editors remember what is in the column, to know later what was only in the room.
  document.flush();
  document.broadcastStateless(COLLAB_SAVING);
  const column = await readHtml(entity);
  const isOwn = baseline.owns(column);
  if (withoutTrailingBlanks(column) === withoutTrailingBlanks(html)) {
    text.saved = html;
    document.broadcastStateless(COLLAB_SAVED);
    done();
    return false;
  }
  // Text put into the column from elsewhere is not in the room. It is merged with
  // what was typed here, and the state does not get to agree with the result, so
  // that the next session starts from both.
  const saved = await saveCollabText({
    actorId: edit.by,
    base: isOwn ? column : (text.saved ?? ''),
    entity,
    html,
    orgId: edit.orgId,
  });
  if (saved) {
    text.saved = html;
    document.broadcastStateless(COLLAB_SAVED);
    log.debug({ documentName }, 'Saved the text of a YJS document');
  }
  done();
  return saved;
}

/** Short enough for a last attempt within the shutdown deadline in `index.ts`. */
const STORE_RETRY_MS = 5_000;
/** Documents whose last store failed. They must not be unloaded. */
const unsaved = new WeakMap<object, ReturnType<typeof setTimeout>>();

/**
 * Hocuspocus only stores again on the next edit, which never comes once
 * everyone has left.
 */
function scheduleStoreRetry(payload: onStoreDocumentPayload<HookContext>): void {
  const { document } = payload;
  clearTimeout(unsaved.get(document));
  const retry = () => server.hocuspocus.storeDocumentHooks(document, payload, true);
  unsaved.set(document, setTimeout(retry, STORE_RETRY_MS).unref());
}

/** The document is stored, or never can be: it may be unloaded. */
function clearUnsaved(document: object): void {
  clearTimeout(unsaved.get(document));
  unsaved.delete(document);
}

/** Prisma's "record to update not found": the issue or document was deleted. */
function isRowGone(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'P2025';
}

export const server = new Server<HookContext>({
  // Gate every incoming message BEFORE it is applied/broadcast. The check is
  // cached per connection for MESSAGE_REVALIDATE_TTL_MS so typing does not cost
  // a DB round-trip per keystroke; the store-time check below is the fresh,
  // uncached backstop. Throwing makes Hocuspocus close the connection.
  async beforeHandleMessage({ connection, context, document, documentName }) {
    const parsed = parseDocName(documentName);
    const { lineage, orgId, userId } = (context ?? {}) as Partial<HookContext>;
    if (!(parsed && orgId && userId)) {
      return;
    }
    // Before anything of the client's is applied.
    if (lineage && lineage !== document.getMap(COLLAB_META).get(COLLAB_LINEAGE)) {
      log.info({ documentName, userId }, 'YJS client holds another history of this document');
      connection.close({ code: 4409, reason: COLLAB_STALE_REASON });
      throw new Error(COLLAB_STALE_REASON);
    }
    const now = Date.now();
    let cached = messageChecks.get(connection);
    if (!cached || now - cached.at >= MESSAGE_REVALIDATE_TTL_MS) {
      cached = { at: now, result: await revalidateAccess(prisma, parsed, orgId, userId) };
      messageChecks.set(connection, cached);
    }
    if (!cached.result.valid) {
      log.warn(
        { documentName, orgId, reason: cached.result.reason, userId },
        'YJS message rejected: access revoked since connect — closing connection',
      );
      connection.close();
      throw new Error('Access revoked');
    }
    if (cached.result.readOnly && !connection.readOnly) {
      // Demoted to guest mid-session: Hocuspocus drops updates from a
      // readOnly connection from here on.
      connection.readOnly = true;
    }
  },
  // The last client leaving unloads a document that has no store pending, also
  // one whose store just failed or whose text is still to be saved. Throwing keeps
  // it; Hocuspocus logs only errors that carry a message.
  async beforeUnloadDocument({ document, documentName }) {
    if (unsaved.has(document)) {
      throw new Error();
    }
    const edit = roomTexts.get(document)?.edit;
    if (edit && unsavedHtml(document, documentName) !== null) {
      edit.store();
      throw new Error();
    }
    dropEdit(document);
  },
  // Debounce DB writes: flush at most once per 2s of inactivity, hard cap 20s.
  debounce: 2_000,
  maxDebounce: 20_000,
  name: 'bilinear-yjs',

  // ─── Auth ─────────────────────────────────────────────────────────────────
  // Called before any document operations. Token is the ws_ticket sent by
  // HocuspocusProvider on the client side. Throwing rejects the connection.
  async onAuthenticate({ token, documentName, context, connectionConfig }) {
    if (!token) {
      log.warn({ documentName }, 'YJS connection rejected: no token');
      throw new Error('Missing authentication token');
    }

    const [ticket, lineage] = token.split(COLLAB_TOKEN_SEPARATOR);
    let claims: WsTicketPayload;
    try {
      claims = await verifyWsTicket(ticket);
    } catch {
      log.warn({ documentName }, 'YJS connection rejected: invalid token');
      throw new Error('Invalid or expired token');
    }

    const parsed = parseDocName(documentName);
    if (!parsed) {
      log.warn({ documentName }, 'YJS connection rejected: invalid document name');
      throw new Error(`Invalid document name: ${documentName}`);
    }

    // Tenant guard — verify the entity belongs to the authenticated org.
    // Archived entities are treated as inaccessible to prevent collab sessions
    // on soft-deleted content.
    //
    // Beyond the org check, also enforce team-membership + guest visibility:
    // without this, any org member could open a collab room for ANY issue by
    // UUID and read/edit its body, including issues on teams they aren't in,
    // or a guest issue they don't own — bypassing the same rule the
    // top-level `issues` query and `IssueService.buildWhere`'s
    // `guestUserId` clause enforce elsewhere.
    if (parsed.type === 'issue') {
      const issue = await prisma.issue.findFirst({
        select: { assigneeId: true, creatorId: true, id: true, teamId: true },
        where: { archivedAt: null, id: parsed.id, organizationId: claims.orgId },
      });
      if (!issue) {
        log.warn({ documentName, orgId: claims.orgId }, 'YJS connection rejected: issue not found');
        throw new Error('Not found');
      }
      const role = await getTeamRole(prisma, issue.teamId, claims.userId, claims.orgId);
      if (!role) {
        log.warn(
          { documentName, orgId: claims.orgId, userId: claims.userId },
          "YJS connection rejected: not a member of this issue's team",
        );
        throw new Error('Not a member of this team');
      }
      if (
        role === 'guest' &&
        issue.creatorId !== claims.userId &&
        issue.assigneeId !== claims.userId
      ) {
        log.warn(
          { documentName, orgId: claims.orgId, userId: claims.userId },
          'YJS connection rejected: guest cannot access this issue',
        );
        throw new Error('Guests can only access issues they created or are assigned to');
      }
    } else {
      const doc = await prisma.document.findFirst({
        select: { id: true, projectId: true, teamId: true },
        where: { archivedAt: null, id: parsed.id, organizationId: claims.orgId },
      });
      if (!doc) {
        log.warn(
          { documentName, orgId: claims.orgId },
          'YJS connection rejected: document not found',
        );
        throw new Error('Not found');
      }
      if (!(await canSeeProject(prisma, doc.projectId, claims.orgId, claims.userId))) {
        log.warn(
          { documentName, orgId: claims.orgId, userId: claims.userId },
          "YJS connection rejected: cannot see this document's project",
        );
        throw new Error('Not found');
      }
      // Documents are only team-scoped when teamId is set (workspace-level
      // docs have a null teamId and are visible to the whole org, matching
      // the GraphQL `documents`/`document` resolvers, which apply no
      // team-membership check today).
      if (doc.teamId) {
        const role = await getTeamRole(prisma, doc.teamId, claims.userId, claims.orgId);
        if (!role) {
          log.warn(
            { documentName, orgId: claims.orgId, userId: claims.userId },
            "YJS connection rejected: not a member of this document's team",
          );
          throw new Error('Not a member of this team');
        }
        // A guest may read a team document but not edit it: GraphQL's
        // document write gate (requireTeamMemberNotGuest) refuses them, and
        // the collaborative channel must not be a way around it. Hocuspocus
        // drops every update from a readOnly connection, so nothing from this
        // peer is applied or persisted. (Issue descriptions keep the
        // own-issue rule above: a guest may edit issues they created or hold.)
        if (role === 'guest') {
          connectionConfig.readOnly = true;
        }
      }
    }

    // Stamp context so downstream hooks can read orgId/userId without
    // re-verifying the token.
    context.lineage = lineage;
    context.orgId = claims.orgId;
    context.ssoExempt = claims.ssoExempt;
    context.userId = claims.userId;

    log.info({ documentName, userId: claims.userId }, 'YJS client authenticated');
  },

  // Record who wrote since the last successful store.
  async onChange({ document, documentName, context }) {
    const { orgId, userId } = (context ?? {}) as Partial<HookContext>;
    noteWriter(document, context as Partial<HookContext> | undefined);
    baselines.get(document)?.noteContent(document);
    const text = roomTexts.get(document);
    const turn = seedTurns.get(document);
    if (text?.saved === null && turn?.given && !isUnfilled(document)) {
      // The stored text was put in. Whatever the editor changed about it, or a
      // client had written meanwhile and saves itself, is no edit of this room.
      text.saved = tryRenderHtml(document, documentName) ?? '';
    } else if (orgId) {
      noteEdit(document, documentName, userId ?? null, orgId);
    }
  },

  async onDisconnect({ document, documentName, context, socketId }) {
    const turn = seedTurns.get(document);
    if (turn) {
      for (const connection of turn.waiting) {
        if (connection.socketId === socketId) {
          turn.waiting.delete(connection);
        }
      }
      if (turn.owner?.socketId === socketId) {
        turn.owner = null;
        void giveSeedTurn(document, documentName);
      }
    }
    const merging = mergeTurns.get(document);
    for (const connection of merging?.waiting ?? []) {
      if (connection.socketId === socketId) {
        merging?.waiting.delete(connection);
      }
    }
    if (merging?.owner?.socketId === socketId) {
      endMergeTurn(document, merging.owner);
    }
    log.info({ documentName, userId: (context as HookContext)?.userId }, 'YJS client disconnected');
  },

  // ─── Load ─────────────────────────────────────────────────────────────────
  // Hydrate the in-memory YJS document from the persisted state bytes.
  // Called once per document name when the first client connects.
  async onLoadDocument({ document, documentName, context }) {
    const parsed = parseDocName(documentName);
    if (!parsed) {
      return;
    }

    let stateBytes: Uint8Array | null | undefined;
    let html: string | null | undefined;

    if (parsed.type === 'issue') {
      const issue = await prisma.issue.findFirst({
        select: { description: true, descriptionState: true },
        where: { archivedAt: null, id: parsed.id, organizationId: (context as HookContext).orgId },
      });
      stateBytes = issue?.descriptionState;
      html = issue?.description;
    } else {
      const doc = await prisma.document.findFirst({
        select: { content: true, contentState: true },
        where: { archivedAt: null, id: parsed.id, organizationId: (context as HookContext).orgId },
      });
      stateBytes = doc?.contentState;
      html = doc?.content;
    }

    // An empty room is seeded from the HTML by one client, and a used
    // state agrees with it, so the current HTML is this room's starting point.
    const baseline = new HtmlBaseline(hashHtml(html));
    baselines.set(document, baseline);

    const update = usableState(stateBytes, html);
    if (update) {
      Y.applyUpdate(document, update);
    }
    const meta = document.getMap(COLLAB_META);
    if (!meta.has(COLLAB_LINEAGE)) {
      meta.set(COLLAB_LINEAGE, randomUUID());
    }
    const { orgId } = context as HookContext;
    const isAhead =
      !!update &&
      !!stateBytes &&
      unpackState(stateBytes).htmlHash === hashHtml(html) &&
      isAheadOf(document, html);
    const isWaiting = !update && !!html;
    roomTexts.set(document, {
      saved: isAhead
        ? (html ?? '')
        : isWaiting
          ? null
          : (tryRenderHtml(document, documentName) ?? ''),
    });
    if (isAhead) {
      noteEdit(document, documentName, null, orgId);
    }
    if (update) {
      baseline.noteContent(document);
      log.debug({ bytes: update.length, documentName }, 'Loaded YJS state from DB');
    } else if (stateBytes?.length) {
      log.info({ documentName }, 'Text was replaced outside the editor, starting from it');
    } else {
      log.debug(
        { documentName, userId: context.userId },
        'No stored YJS state — client will seed on first connect',
      );
    }
  },

  // An editor that found the room empty asks for the text to put in; one that has
  // text to add to it asks for its turn.
  async onStateless({ connection, document, documentName, payload }) {
    if (payload === COLLAB_MERGE_REQUEST) {
      const turn = mergeTurns.get(document) ?? { owner: null, waiting: new Set<Connection>() };
      mergeTurns.set(document, turn);
      turn.waiting.add(connection);
      giveMergeTurn(document);
      return;
    }
    if (payload === COLLAB_MERGED) {
      endMergeTurn(document, connection);
      return;
    }
    if (payload === COLLAB_SAVE_REQUEST) {
      const edit = roomTexts.get(document)?.edit;
      if (edit) {
        clearTimeout(edit.timer);
        edit.dueAt = Date.now();
        edit.store();
      }
      return;
    }
    if (payload !== COLLAB_SEED_REQUEST || connection.readOnly) {
      return;
    }
    const turn = seedTurns.get(document) ?? { owner: null, waiting: new Set<Connection>() };
    seedTurns.set(document, turn);
    if (turn.owner !== connection) {
      turn.waiting.add(connection);
    }
    await giveSeedTurn(document, documentName);
  },

  // ─── Store ────────────────────────────────────────────────────────────────
  // Persist the YJS document state to the DB. Debounced by the config above
  // so we don't hammer Postgres on every keystroke.
  async onStoreDocument(payload) {
    const { document, documentName, lastContext } = payload;
    const parsed = parseDocName(documentName);
    if (!parsed) {
      return;
    }

    // Re-validate EVERY writer since the last successful store, not just
    // `lastContext`: Hocuspocus has already applied each update to the shared
    // in-memory doc, so a revoked user's edit followed by an entitled peer's
    // edit inside the debounce would otherwise be persisted via the peer's
    // check. `encodeStateAsUpdate` cannot separate authors, so if ANY writer
    // is revoked or read-only (guest) the whole persist is skipped and that
    // writer's connections are closed. Their entry stays recorded so later
    // stores keep failing closed rather than persisting the tainted in-memory
    // state once an entitled peer edits.
    // Noted before the map is read: this may be what creates it, and a writer
    // missing from the snapshot would go unchecked.
    noteWriter(document, (lastContext ?? {}) as Partial<HookContext>);
    const writers = writersByDocument.get(document) ?? new Map<string, WriterEntry>();
    const snapshot = [...writers.entries()];
    // The access checks are inside too: they read the database, so an outage
    // fails there first, and that is no reason to lose the edits.
    try {
      let blocked = false;
      for (const [, writer] of snapshot) {
        const { orgId, userId } = writer;
        const result = await revalidateAccess(prisma, parsed, orgId, userId);
        if (result.valid && !result.readOnly) {
          continue;
        }
        blocked = true;
        log.warn(
          { documentName, orgId, reason: result.reason ?? 'read-only (guest)', userId },
          'YJS store skipped: writer access revoked since connect — closing their connection',
        );
        for (const connection of document.getConnections()) {
          const ctx = connection.context as Partial<HookContext> | undefined;
          if (ctx?.orgId === orgId && ctx?.userId === userId) {
            connection.close();
          }
        }
      }
      if (blocked) {
        clearUnsaved(document);
        dropEdit(document);
        return;
      }

      // Tenant isolation is enforced at connection time in onAuthenticate. The
      // connection is bound to a single document room so the id alone is the
      // correct unique selector for Prisma's update (which requires @id/@unique).
      const baseline = baselines.get(document) ?? new HtmlBaseline(hashHtml(null));
      await storeState(document, parsed, baseline);
      if (await saveText(document, documentName, parsed, baseline)) {
        // The state names the HTML it agrees with, which is another one now.
        await storeState(document, parsed, baseline);
      }
      clearUnsaved(document);
      log.debug({ documentName }, 'Persisted YJS state to DB');
      // Forget writers covered by this store (unless they wrote again since).
      for (const [key, writer] of snapshot) {
        if (writers.get(key)?.seq === writer.seq) {
          writers.delete(key);
        }
      }
    } catch (err) {
      if (isRowGone(err)) {
        clearUnsaved(document);
        dropEdit(document);
        log.info({ documentName }, 'YJS store skipped: the row was deleted');
        return;
      }
      log.error({ documentName, err }, 'Failed to persist YJS state');
      scheduleStoreRetry(payload);
    }
  },
  // Keep quiet=true; structured pino logs below surface what matters.
  quiet: true,
  // `index.ts` owns shutdown; Hocuspocus's own handlers would race it.
  stopOnSignals: false,
  websocketOptions: { maxPayload: MAX_COLLAB_FRAME_BYTES },
});

// ─── Periodic re-auth sweep ─────────────────────────────────────────────────
// `onStoreDocument` above only re-validates on a write — a connected peer who
// isn't editing (just reading, or idle) could otherwise go unchecked between
// writes. Hocuspocus exposes every open room (`server.hocuspocus.documents`)
// and each room's live connections (`Document.getConnections()`), so we can
// walk all of them on a timer and close anything whose access no longer
// checks out, independent of write activity.
let yjsSweepInFlight = false;

export async function sweepRevokedYjsConnections(): Promise<void> {
  // Re-entrancy guard: a sweep does one sequential DB round-trip per
  // connection per room, so under heavy collab load a pass can exceed the
  // interval. Without this, the next tick would start a second overlapping
  // sweep, compounding DB load in a self-reinforcing loop. Skip if one is
  // already running — the next tick will cover anything missed.
  if (yjsSweepInFlight) {
    return;
  }
  yjsSweepInFlight = true;
  try {
    await runYjsSweep();
  } finally {
    yjsSweepInFlight = false;
  }
}

async function runYjsSweep(): Promise<void> {
  for (const [documentName, document] of server.hocuspocus.documents) {
    const parsed = parseDocName(documentName);
    if (!parsed) {
      // Shouldn't happen — onAuthenticate already rejects any documentName
      // that doesn't parse, so no room should exist under a bad name.
      continue;
    }

    // Group this room's connections by orgId, then by userId, instead of
    // re-validating each connection one at a time — every connection in a
    // room shares the same document (and, in practice, the same org, since
    // onAuthenticate ties a document to exactly one org at connect time), so
    // `revalidateRoomAccess` can fetch the org + issue/document row ONCE for
    // the whole room. Grouping by orgId is defensive (costs nothing, and
    // keeps this correct even if that single-org invariant were ever
    // violated); grouping by userId handles a user with more than one open
    // connection to the same room (e.g. two tabs) sharing one result.
    const byOrg = new Map<string, Map<string, Connection[]>>();
    for (const connection of document.getConnections()) {
      const ctx = connection.context as Partial<HookContext> | undefined;
      if (!ctx?.orgId || !ctx.userId) {
        continue;
      }
      let byUser = byOrg.get(ctx.orgId);
      if (!byUser) {
        byUser = new Map();
        byOrg.set(ctx.orgId, byUser);
      }
      const connections = byUser.get(ctx.userId) ?? [];
      connections.push(connection);
      byUser.set(ctx.userId, connections);
    }

    for (const [orgId, byUser] of byOrg) {
      try {
        const results = await revalidateRoomAccess(prisma, parsed, orgId, [...byUser.keys()]);
        for (const [userId, all] of byUser) {
          const result = results.get(userId);
          // Per connection: one user can hold an SSO session and an ordinary
          // one in different browsers.
          const refused = result?.ssoRequired
            ? all.filter(c => !(c.context as Partial<HookContext>).ssoExempt)
            : [];
          for (const connection of refused) {
            log.info(
              { documentName, orgId, userId },
              'YJS re-auth sweep: closing connection without SSO',
            );
            connection.close();
          }
          const connections = all.filter(c => !refused.includes(c));
          if (result?.valid && result.readOnly) {
            // Demoted to guest: close any still-writable socket so the
            // reconnect (onAuthenticate) comes back read-only.
            for (const connection of connections) {
              if (!connection.readOnly) {
                log.info(
                  { documentName, orgId, userId },
                  'YJS re-auth sweep: closing writable connection of a guest',
                );
                connection.close();
              }
            }
          } else if (!result?.valid) {
            for (const connection of connections) {
              log.info(
                { documentName, orgId, reason: result?.reason, userId },
                'YJS re-auth sweep: closing revoked connection',
              );
              connection.close();
            }
          }
        }
      } catch (err) {
        log.error({ documentName, err, orgId }, 'YJS re-auth sweep failed for room');
      }
    }
  }
}

const reauthSweepTimer = setInterval(() => {
  sweepRevokedYjsConnections().catch((err: unknown) => {
    log.error({ err }, 'YJS re-auth sweep failed');
  });
}, REAUTH_SWEEP_INTERVAL_MS);
// Don't let this timer alone keep the process alive — the Hocuspocus HTTP
// server's own listening socket is what should do that (matches the
// `unref()`-free-but-explicit `shutdown()` teardown in yjs/index.ts, which
// exits the process directly rather than clearing individual timers).
reauthSweepTimer.unref();
