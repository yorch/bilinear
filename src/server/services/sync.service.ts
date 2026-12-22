import type { Redis } from 'ioredis';
import { Prisma, type PrismaClient } from '../../generated/prisma';
import {
  DELTA_PAGE_SIZE,
  MAX_PLAUSIBLE_XACT_ID,
  SYNC_ACTION_RETENTION_DAYS,
} from '../../lib/sync-config';
import { childLogger } from '../lib/logger';
import { PRIVATE_USER_FIELDS, stripPrivateUserFields } from '../lib/private-user-fields';
import { isUnrestricted, type SyncVisibility } from '../lib/sync-visibility';

const log = childLogger({ module: 'sync' });

// Maximum SyncAction rows returned per delta request. Keeps the server
// memory footprint bounded even when a client has been offline for weeks.
// Sourced from the shared `sync-config` module so client and server can't
// silently drift — see `src/lib/sync-config.ts`.
export { DELTA_PAGE_SIZE };

/**
 * Per-model fields that must never ride a SyncAction payload.
 *
 * Enforced at `recordSyncAction` rather than at each row's producer: ~20
 * emitters pass through here, several of them raw `prisma.issue.findUnique`
 * calls in `automation.service.ts` and `ws/index.ts` that never touch
 * `IssueService`, so a per-service fix would miss them.
 *
 * - `descriptionState`/`contentState` are Yjs collaborative-editing blobs
 *   re-synced through Hocuspocus, not this stream. A `Bytes` column nested in a
 *   jsonb param does not throw — it is base64-encoded — so leaving them in
 *   silently shipped ~1.33x the blob to every client in the org and into their
 *   IndexedDB. `getBootstrapData` already omits them for the same reason.
 *
 * The `Organization.authSettings`/`securitySettings` entry that used to live
 * here is gone with the columns. Its reason still governs the config system
 * that replaced them: a SyncAction fans out to *every* member of the org, so
 * anything scoped narrower than the org must never travel this way. That is
 * why a user-scope configuration write is not broadcast at all — see
 * `propagate` in resolvers/setting.ts and docs/CONFIG_ASSESSMENT.md §4.3.
 */
export const SYNC_PAYLOAD_OMITTED_FIELDS: Record<string, readonly string[]> = {
  // Server-side bookkeeping behind the cycle statistics, which clients query.
  Cycle: ['carriedIssueIds', 'completionSnapshot'],
  Document: ['contentState'],
  Issue: ['descriptionState'],
};

function stripSyncPayload(modelName: string, data: object | null): object | null {
  const omitted = SYNC_PAYLOAD_OMITTED_FIELDS[modelName];
  if (!omitted || data === null) {
    return data;
  }
  const record = data as Record<string, unknown>;
  // Keep the common path allocation-free — most rows carry none of these.
  if (!omitted.some(field => field in record)) {
    return data;
  }
  const copy = { ...record };
  for (const field of omitted) {
    delete copy[field];
  }
  return copy;
}

/**
 * Per-project cap on bootstrap project updates. Applied as a nested `take` so
 * one busy project cannot crowd every other project's updates out of the cache
 * — an org-wide `take` silently truncated whole projects to nothing.
 */
const BOOTSTRAP_PROJECT_UPDATES_PER_PROJECT = 50;

/**
 * Org-level ceiling on the same. The per-project cap alone bounds nothing at
 * org level — 300 projects would ship 15k rich-text bodies — so the flattened
 * result is trimmed newest-first. Both caps are needed: one for fairness
 * between projects, one to bound the payload regardless of project count.
 * Anything beyond is reachable online through `Project.updates`.
 */
const BOOTSTRAP_PROJECT_UPDATES_TOTAL = 1000;

/** Rows per multi-row insert; each binds five of the 65535 parameters allowed. */
const SYNC_INSERT_CHUNK = 1000;

export type SyncActionType = 'I' | 'U' | 'D' | 'A';

/**
 * Columns on `User` that must never leave the server.
 *
 * A user payload goes to every member of the org and is persisted in
 * plaintext in IndexedDB. `DBUser` declares none of these, so they were
 * invisible in TypeScript while still being shipped; `calendarFeedToken` is
 * the bearer secret in the per-user iCal feed URL.
 *
 * Exported because the bootstrap is not the only sender: `announceJoin`
 * broadcasts a `User` row on the live path too, and two hand-maintained
 * copies of this list means a new sensitive column leaks from whichever one
 * the author forgot. Add a column here and both paths are covered.
 */
export const USER_SYNC_OMIT = PRIVATE_USER_FIELDS;

/**
 * A persisted SyncAction, augmented with its `xactId` — the writing
 * transaction's xid8. `xact_id` is an `Unsupported("xid8")` column that the
 * Prisma client can't select, so every read/write path in this service goes
 * through raw SQL and returns THIS shape (not the Prisma `SyncAction` model
 * type, which lacks `xactId`). `xactId` is what the delta cursor and the
 * client's `lastSyncId` are keyed on — see `getDeltaSyncActions`.
 */
export interface SyncActionRow {
  action: string;
  createdAt: Date;
  data: Prisma.JsonValue | null;
  id: bigint;
  modelId: string;
  modelName: string;
  organizationId: string;
  xactId: bigint;
}

/**
 * Shape returned by the raw `RETURNING`/`SELECT` clauses below. `xact_id` is
 * cast to text (`xid8::text`) so it survives the driver as a decimal string;
 * `mapRow` parses it back to a BigInt.
 */
interface RawSyncActionRow {
  action: string;
  createdAt: Date;
  data: Prisma.JsonValue | null;
  id: bigint;
  modelId: string;
  modelName: string;
  organizationId: string;
  xactId: string;
}

/**
 * Models whose rows belong to exactly one user. SyncActions broadcast org-wide,
 * so each of these must be narrowed to its owner on every path that ships
 * them: a `Notification` payload carries titles and @mention excerpts, a
 * `Favorite` shows what a colleague pins, and an `IssueReminder` says which
 * issue someone chose to be nudged about and when.
 */
export const PER_USER_MODELS: ReadonlySet<string> = new Set([
  'Favorite',
  'IssueReminder',
  'Notification',
]);

/**
 * Narrow a batch to the rows that are THIS user's to receive, for every caller
 * (restricted or not, so it runs ahead of the `isUnrestricted` fast path):
 *
 * - `PER_USER_MODELS` rows that belong to someone else are dropped. The owner is
 *   read from `data.userId`, so the emitters must put it in the payload —
 *   including on deletes where the owner would otherwise be unknowable
 *   (`IssueReminder` deletes carry `{id, userId, …}`). A delete with
 *   `data: null` carries only an id and passes through.
 * - A `CustomView` with `shared: false` belongs to its creator (`data.creatorId`).
 *   For anyone else an insert is dropped, and any other action is rewritten to a
 *   delete: the view may have been shared a moment ago (true -> false), in which
 *   case this viewer holds a cached copy that must go. The reverse transition
 *   (false -> true) is emitted as an insert by the resolver, so the viewers who
 *   never had the view receive it then.
 *
 * Returns the SAME row objects for rows that pass untouched, so callers can use
 * identity to tell whether anything was narrowed.
 */
export function dropForeignUserRows<
  T extends { action?: string; data: unknown; modelName: string },
>(rows: T[], userId: string): T[] {
  const out: T[] = [];
  for (const row of rows) {
    const data =
      row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : null;
    if (PER_USER_MODELS.has(row.modelName)) {
      if (!data || data.userId === userId) {
        out.push(row);
      }
      continue;
    }
    if (
      row.modelName === 'CustomView' &&
      data &&
      data.shared === false &&
      data.creatorId !== userId
    ) {
      if (row.action !== 'I') {
        out.push({ ...row, action: 'D', data: null });
      }
      continue;
    }
    out.push(row);
  }
  return out;
}

/**
 * Models whose rows are derived from an issue and must say which one
 * (`issueId`). A row of one of these that does not is dropped for a restricted
 * viewer rather than waved through — see `filterVisibleActions`.
 */
export const ISSUE_BOUND_MODELS: ReadonlySet<string> = new Set([
  'Comment',
  'CommentReaction',
  'CustomFieldValue',
  'IssueActivity',
  'IssueReaction',
  'IssueRelation',
]);

/** Models that always belong to exactly one team and must carry its `teamId`. */
export const TEAM_BOUND_MODELS: ReadonlySet<string> = new Set([
  'Cycle',
  'IssueTemplate',
  'TeamMembership',
  'WorkflowState',
]);

/** Models that always hang off exactly one project and must carry its `projectId`. */
export const PROJECT_BOUND_MODELS: ReadonlySet<string> = new Set([
  'InitiativeProject',
  'ProjectMilestone',
  'ProjectUpdate',
]);

/**
 * The scope, or how to read it. Callers that also read rows pass the function:
 * the scope must be read AFTER the bootstrap cursor and AFTER a delta page, or
 * a change of scope committed in between is neither applied to these rows nor
 * replayed later.
 */
export type VisibilitySource = SyncVisibility | (() => Promise<SyncVisibility>);

/** The key of an issue identifier (`SEC-12` -> `SEC`). */
function identifierKey(identifier: string): string {
  const i = identifier.lastIndexOf('-');
  return i > 0 ? identifier.slice(0, i) : identifier;
}

/**
 * An Issue row that this viewer may see, with what it reveals about the team it
 * LEFT removed when they cannot see that team: `movedFromTeamId` (the id) and
 * the `previousIdentifiers` that start with its key. Without this a private ->
 * public move published the private team's id and key to every member.
 */
function redactOriginTeam(
  row: SyncActionRow,
  data: Record<string, unknown>,
  hiddenTeamSet: ReadonlySet<string>,
  hiddenKeys: ReadonlySet<string>,
): SyncActionRow {
  const hideOrigin =
    typeof data.movedFromTeamId === 'string' && hiddenTeamSet.has(data.movedFromTeamId);
  const prev = Array.isArray(data.previousIdentifiers)
    ? (data.previousIdentifiers as unknown[])
    : null;
  const keptPrev = prev?.filter(id => typeof id !== 'string' || !hiddenKeys.has(identifierKey(id)));
  const prevChanged = prev !== null && keptPrev !== undefined && keptPrev.length !== prev.length;
  if (!hideOrigin && !prevChanged) {
    return row;
  }
  const next: Record<string, unknown> = { ...data };
  if (hideOrigin) {
    delete next.movedFromTeamId;
  }
  if (prevChanged) {
    next.previousIdentifiers = keptPrev;
  }
  return { ...row, data: next as Prisma.JsonValue };
}

/** The JSON payload of a row as a record, or null for delete rows / non-objects. */
function payloadOf(row: SyncActionRow): Record<string, unknown> | null {
  return row.data && typeof row.data === 'object' && !Array.isArray(row.data)
    ? (row.data as Record<string, unknown>)
    : null;
}

function mapRow(row: RawSyncActionRow): SyncActionRow {
  // On the way out too: rows stored before writes were stripped still hold them.
  return { ...row, data: stripPrivateUserFields(row.data), xactId: BigInt(row.xactId) };
}

// Columns every SyncAction read/write returns, with xact_id rendered as text.
const SYNC_ACTION_COLUMNS = Prisma.sql`
  "id",
  "organization_id" AS "organizationId",
  "action",
  "model_name" AS "modelName",
  "model_id" AS "modelId",
  "data",
  "created_at" AS "createdAt",
  "xact_id"::text AS "xactId"
`;

/**
 * Minimal Prisma surface needed to persist a SyncAction. Both the singleton
 * client and an interactive `$transaction` client (`Prisma.TransactionClient`)
 * satisfy it structurally, so `recordSyncAction` can write the marker row
 * inside the SAME transaction as the business write — see `recordSyncAction`.
 * `$queryRaw` (not `syncAction`) because the insert must `RETURNING xact_id`,
 * a column the Prisma query builder can't select.
 */
export type SyncWriteClient = Pick<PrismaClient, '$queryRaw'>;

/**
 * Opaque cursor encoding a `(xactId, id)` tuple as `<xactId>-<id>`. Tuple
 * ordering is critical: BIGSERIAL `id` values alone race when transactions
 * commit out of order, so the delta query advances strictly by the writing
 * transaction's xid8 (`xact_id`), breaking ties by id. `xactId` is a 64-bit
 * Postgres transaction id — see `getDeltaSyncActions` for the commit-order
 * fence that makes this never-skip.
 *
 * `parseCursor` self-heals BOTH older encodings:
 *   - the original `<id>` (no dash) → `(0, id)`; and
 *   - the intermediate `<committedAtMicros>-<id>`, whose first component is an
 *     epoch-microseconds value far above any real xid8 (see
 *     `MAX_PLAUSIBLE_XACT_ID`) → reset to the zero cursor.
 * Either way the next delta re-reads from the very beginning (all real xid8
 * values are > 0), i.e. it picks up everything, instead of stalling.
 */
export interface DeltaCursor {
  id: bigint;
  xactId: bigint;
}

const ZERO_CURSOR: DeltaCursor = { id: BigInt(0), xactId: BigInt(0) };

export function parseCursor(raw: string | null | undefined): DeltaCursor {
  if (!raw) {
    return ZERO_CURSOR;
  }
  const dash = raw.indexOf('-');
  if (dash === -1) {
    // Legacy `<id>` only — treat xactId as 0 so a re-read starts from the
    // very beginning (all real xid8 values are > 0).
    try {
      return { id: BigInt(raw), xactId: BigInt(0) };
    } catch {
      return ZERO_CURSOR;
    }
  }
  try {
    const xactId = BigInt(raw.slice(0, dash));
    // A first component at/above the plausible-xid ceiling is a stale
    // `<committedAtMicros>-<id>` cursor from before the xact_id migration —
    // reset so delta re-reads from the start rather than filtering to nothing.
    if (xactId >= MAX_PLAUSIBLE_XACT_ID) {
      return ZERO_CURSOR;
    }
    return { id: BigInt(raw.slice(dash + 1)), xactId };
  } catch {
    return ZERO_CURSOR;
  }
}

export function encodeCursor(xactId: bigint, id: bigint): string {
  return `${xactId.toString()}-${id.toString()}`;
}

export class SyncService {
  constructor(
    private prisma: PrismaClient,
    private redis: Redis,
  ) {}

  /**
   * Persist a SyncAction row using an explicit client WITHOUT publishing to
   * Redis. Pass an interactive `$transaction` client to make the marker write
   * atomic with the business write that precedes it: a crash/rollback between
   * the two now drops BOTH, so a persisted row can never lack its SyncAction
   * (the silent-divergence bug — a row that no client ever sees because delta
   * sync only ships rows that have a SyncAction).
   *
   * The caller is responsible for `publish()`-ing the returned action AFTER
   * the transaction commits — publishing inside the tx would broadcast a row
   * that a later rollback erases, creating a phantom on every client.
   */
  async recordSyncAction(
    client: SyncWriteClient,
    orgId: string,
    action: SyncActionType,
    modelName: string,
    modelId: string,
    data: object | null,
  ): Promise<SyncActionRow> {
    // Raw INSERT ... RETURNING so we get the DB-assigned `xact_id` back in a
    // single round-trip — the Prisma query builder can't select the
    // Unsupported("xid8") column. `data` is bound as a jsonb param (a JSON
    // string, or NULL for delete markers). `xact_id`/`created_at` fall to
    // their column DEFAULTs (`pg_current_xact_id()` / now()).
    const rows = await client.$queryRaw<RawSyncActionRow[]>(Prisma.sql`
      INSERT INTO "sync_actions" ("organization_id", "action", "model_name", "model_id", "data")
      VALUES (
        ${orgId}::uuid,
        ${action},
        ${modelName},
        ${modelId}::uuid,
        ${(() => {
          const payload = stripPrivateUserFields(stripSyncPayload(modelName, data));
          return payload === null ? null : JSON.stringify(payload);
        })()}::jsonb
      )
      RETURNING ${SYNC_ACTION_COLUMNS}
    `);
    return mapRow(rows[0]);
  }

  /**
   * {@link recordSyncAction} for many rows of one model, in a single statement.
   * The actions come back, and are numbered, in the order of `rows`.
   */
  async recordSyncActions(
    client: SyncWriteClient,
    orgId: string,
    action: SyncActionType,
    modelName: string,
    rows: ReadonlyArray<{ id: string }>,
  ): Promise<SyncActionRow[]> {
    if (rows.length === 0) {
      return [];
    }
    const payload = JSON.stringify(
      rows.map(row => ({
        data: stripPrivateUserFields(stripSyncPayload(modelName, row)),
        id: row.id,
      })),
    );
    const inserted = await client.$queryRaw<RawSyncActionRow[]>(Prisma.sql`
      INSERT INTO "sync_actions" ("organization_id", "action", "model_name", "model_id", "data")
      SELECT ${orgId}::uuid, ${action}, ${modelName}, (r.item->>'id')::uuid, r.item->'data'
      FROM jsonb_array_elements(${payload}::jsonb) WITH ORDINALITY AS r(item, ord)
      ORDER BY r.ord
      RETURNING ${SYNC_ACTION_COLUMNS}
    `);
    return inserted.map(mapRow).sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  /**
   * Broadcast an already-persisted SyncAction to the org's WebSocket clients.
   * Fire-and-forget — the DB row is the source of truth and delta sync fills
   * any gap from a failed publish, so awaiting here would add latency for no
   * correctness benefit. Safe to call after a transaction commits.
   */
  publish(action: SyncActionRow): void {
    void this.redis
      .publish(`sync:${action.organizationId}`, JSON.stringify(serializeSyncAction(action)))
      .catch(err => {
        log.error({ err, orgId: action.organizationId }, 'Redis publish error');
      });
  }

  /**
   * Non-transactional convenience: write a SyncAction on the singleton client
   * and publish it. Used by mutations that aren't (yet) wrapped in a
   * business-write transaction. New entity-carrying / cascading mutations
   * should instead thread `recordSyncAction(tx, …)` through the business
   * transaction and `publish()` after commit (see issueCreate/issueUpdate).
   */
  async createSyncAction(
    orgId: string,
    action: SyncActionType,
    modelName: string,
    modelId: string,
    data: object | null,
  ): Promise<SyncActionRow> {
    const syncAction = await this.recordSyncAction(
      this.prisma,
      orgId,
      action,
      modelName,
      modelId,
      data,
    );
    this.publish(syncAction);
    return syncAction;
  }

  /**
   * {@link createSyncAction} for many rows of one org, in as few statements as
   * the driver's parameter limit allows.
   */
  async createSyncActions(
    orgId: string,
    items: ReadonlyArray<{
      action: SyncActionType;
      data: object | null;
      modelId: string;
      modelName: string;
    }>,
  ): Promise<void> {
    for (let i = 0; i < items.length; i += SYNC_INSERT_CHUNK) {
      const values = items.slice(i, i + SYNC_INSERT_CHUNK).map(item => {
        const payload = stripPrivateUserFields(stripSyncPayload(item.modelName, item.data));
        return Prisma.sql`(
          ${orgId}::uuid,
          ${item.action},
          ${item.modelName},
          ${item.modelId}::uuid,
          ${payload === null ? null : JSON.stringify(payload)}::jsonb
        )`;
      });
      const rows = await this.prisma.$queryRaw<RawSyncActionRow[]>(Prisma.sql`
        INSERT INTO "sync_actions" ("organization_id", "action", "model_name", "model_id", "data")
        VALUES ${Prisma.join(values)}
        RETURNING ${SYNC_ACTION_COLUMNS}
      `);
      for (const row of rows) {
        this.publish(mapRow(row));
      }
    }
  }

  /**
   * @param visibility The caller's replication scope — see
   * `src/server/lib/sync-visibility.ts`. Two narrowings apply, mirroring the
   * rules every GraphQL resolver enforces per request:
   *
   * - `hiddenTeamIds` (private teams the caller is not a member of): nothing
   *   team-scoped from those teams is returned — not the team row, its
   *   workflow states, cycles, templates, labels, views or documents, and no issue
   *   or issue-derived row. Before this existed the bootstrap shipped every
   *   private team's issues to every org member, so the per-issue
   *   `requireTeamMember` check in `Query.issue` was guarding rows that were
   *   already sitting in the caller's IndexedDB.
   * - `guestTeamIds` (teams where the caller holds the `guest` role): every
   *   issue-derived collection is narrowed to issues on a NON-guest team, OR
   *   issues the caller created, OR issues the caller is assigned to — the
   *   same rule the top-level `issues` query and `Project.issues` apply.
   *
   * - `hiddenProjectIds`: neither those projects nor their milestones, updates,
   *   documents or initiative links are returned. An issue keeps its
   *   `projectId`; the id alone says nothing.
   *
   * An unrestricted scope (every array empty) adds no clauses at all,
   * preserving the plain org-wide read for ordinary members/admins/owners.
   */
  async getBootstrapData(orgId: string, visibility: VisibilitySource) {
    // Take the cursor BEFORE the scope and the (non-atomic,
    // individually-snapshotted) entity reads below — never inside their
    // `Promise.all`. Under READ COMMITTED each query gets its own snapshot, so a
    // transaction that commits DURING bootstrap could otherwise land in the
    // cursor (settled by the cursor read) yet be absent from an entity read that
    // snapshotted earlier — and delta, which reads strictly after the cursor,
    // would never re-fetch it. Reading the cursor first guarantees it sits at or
    // below every entity snapshot: any transaction still in flight at cursor
    // time has `xact_id` ABOVE the cursor (the fence excludes it from the max),
    // so the first delta re-reads it, closing the bootstrap→delta gap.
    const bootstrapCursor = await this.latestSettledCursor(orgId);
    const { guestTeamIds, hiddenProjectIds, hiddenTeamIds, userId } =
      typeof visibility === 'function' ? await visibility() : visibility;
    const guestVisibilityClause =
      guestTeamIds.length > 0
        ? {
            OR: [
              { teamId: { notIn: guestTeamIds } },
              { creatorId: userId },
              { assigneeId: userId },
            ],
          }
        : null;
    // Spread directly rather than wrapping in `AND: [guestVisibilityClause]`
    // — none of the where-clauses below already declare a top-level `OR`, so
    // Prisma's implicit AND between sibling keys composes this `OR` with the
    // existing archivedAt/organizationId/trashed/teamId filters identically
    // to the explicit `AND` wrapper (see buildWhere in issue.service.ts for
    // the same underlying pattern). If a future clause here ever needs its
    // own top-level `OR`, that one call site will need the `AND: [...]`
    // wrapper back to avoid the two `OR` keys colliding.
    //
    // `hiddenTeamClause` is a plain `teamId NOT IN` — it composes with the
    // guest `OR` by the same implicit AND, so a caller who is both a guest
    // somewhere and locked out of a private team elsewhere gets both.
    const hiddenTeamClause = hiddenTeamIds.length > 0 ? { teamId: { notIn: hiddenTeamIds } } : null;
    const withVisibility = <T extends object>(where: T): T =>
      ({ ...where, ...(hiddenTeamClause ?? {}), ...(guestVisibilityClause ?? {}) }) as T;
    // For rows whose `teamId` is nullable (workspace-scoped views, documents
    // and custom-field definitions): `NOT IN` never matches NULL in SQL, so
    // the workspace-scoped rows have to be admitted explicitly.
    const teamVisibleOrWorkspace = hiddenTeamClause
      ? { OR: [{ teamId: null }, hiddenTeamClause] }
      : {};
    // Deleting a team archives or re-homes its issues, after which nothing can
    // show its states, cycles, templates, labels, views or field definitions;
    // clients drop them on the team's delete action. Documents are the exception:
    // they stay listed under the workspace and their project.
    const onLiveTeam = {
      team: { archivedAt: null, organizationId: orgId },
      ...(hiddenTeamClause ?? {}),
    };
    const onLiveTeamOrWorkspace = { OR: [{ teamId: null }, onLiveTeam] };

    const visibleProject = {
      archivedAt: null,
      organizationId: orgId,
      trashed: false,
      ...(hiddenProjectIds.length > 0 ? { id: { notIn: hiddenProjectIds } } : {}),
    };
    // For rows with a nullable `projectId`; see `teamVisibleOrWorkspace`.
    const projectVisibleOrNone =
      hiddenProjectIds.length > 0
        ? { AND: [{ OR: [{ projectId: null }, { projectId: { notIn: hiddenProjectIds } }] }] }
        : {};

    const [
      organizations,
      organizationMembers,
      teams,
      users,
      issues,
      workflowStates,
      issueLabels,
      labelAssignments,
      cycles,
      documents,
      projects,
      projectMilestones,
      projectsWithUpdates,
      customViews,
      issueRelations,
      issueTemplates,
      customFieldDefinitions,
      customFieldValues,
      initiatives,
      initiativeProjects,
      issueReminders,
    ] = await Promise.all([
      // The `authSettings`/`securitySettings`/`themeSettings` blobs that used
      // to be omitted here no longer exist: they were schemaless placeholders
      // nothing read or wrote, and org configuration now lives in `settings`,
      // which is never part of the synced Organization row.
      this.prisma.organization.findUnique({
        where: { id: orgId },
      }),
      // The org roster. Ships alongside `users` rather than being folded into
      // it because the two answer different questions: `users` is "who can I
      // see", populated for anyone with a membership, while this is "who is
      // still in this workspace, and as what". Removing someone deletes the
      // membership but never the User row, so without this the settings page
      // could not tell a departed member from a current one without its own
      // query — which is exactly why the `'D' OrganizationMember` SyncAction
      // had no client to act on it.
      this.prisma.organizationMember.findMany({
        where: { organizationId: orgId },
      }),
      this.prisma.team.findMany({
        where: {
          archivedAt: null,
          organizationId: orgId,
          ...(hiddenTeamIds.length > 0 ? { id: { notIn: hiddenTeamIds } } : {}),
        },
      }),
      this.prisma.user.findMany({
        omit: USER_SYNC_OMIT,
        where: { orgMemberships: { some: { organizationId: orgId } } },
      }),
      this.prisma.issue.findMany({
        // descriptionState is a YJS binary blob used only by the detail
        // panel's collaborative editor (re-synced via Hocuspocus, not the
        // bootstrap payload) — pure over-fetch here, same reasoning as
        // IssueService.findMany/findByTeamId.
        omit: { descriptionState: true },
        where: withVisibility({
          archivedAt: null,
          organizationId: orgId,
          trashed: false,
        }),
      }),
      this.prisma.workflowState.findMany({
        // An archived state that still holds issues is shipped with them, or
        // they would render without a status in no board column.
        where: {
          OR: [{ archivedAt: null }, { issues: { some: { archivedAt: null, trashed: false } } }],
          ...onLiveTeam,
        },
      }),
      this.prisma.issueLabel.findMany({
        where: { archivedAt: null, organizationId: orgId, ...onLiveTeamOrWorkspace },
      }),
      this.prisma.issueLabelAssignment.findMany({
        where: {
          issue: withVisibility({
            archivedAt: null,
            organizationId: orgId,
            trashed: false,
          }),
        },
      }),
      this.prisma.cycle.findMany({
        omit: { carriedIssueIds: true, completionSnapshot: true },
        where: { archivedAt: null, organizationId: orgId, ...onLiveTeam },
      }),
      this.prisma.document.findMany({
        // contentState is the analogous YJS blob for documents — same
        // over-fetch reasoning as Issue.descriptionState above.
        omit: { contentState: true },
        where: {
          archivedAt: null,
          organizationId: orgId,
          ...teamVisibleOrWorkspace,
          ...projectVisibleOrNone,
        },
      }),
      this.prisma.project.findMany({ where: visibleProject }),
      this.prisma.projectMilestone.findMany({
        where: { archivedAt: null, project: visibleProject },
      }),
      // Read through the project relation so the cap applies PER PROJECT
      // (Prisma runs a nested `take` once per parent row) instead of once
      // across the whole org. The `archivedAt: null` on the update itself
      // matters: deleting one is a soft delete that broadcasts a 'D' action, so
      // live clients drop it — but a client bootstrapping afterwards used to
      // download it again.
      this.prisma.project.findMany({
        select: {
          updates: {
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: BOOTSTRAP_PROJECT_UPDATES_PER_PROJECT,
            where: { archivedAt: null },
          },
        },
        where: visibleProject,
      }),
      this.prisma.customView.findMany({
        // An unshared view is its creator's alone. `AND`, not a top-level `OR`:
        // `onLiveTeamOrWorkspace` already carries one.
        where: {
          AND: [{ OR: [{ shared: true }, { creatorId: userId }] }],
          archivedAt: null,
          organizationId: orgId,
          ...onLiveTeamOrWorkspace,
        },
      }),
      this.prisma.issueRelation.findMany({
        where: {
          issue: withVisibility({
            archivedAt: null,
            organizationId: orgId,
            trashed: false,
          }),
          // A relation row embeds the OTHER issue's UUID + relation type too,
          // so a guest must be able to see BOTH endpoints — otherwise they'd
          // learn about (and the type of relation to) a relatedIssue on a
          // guest-restricted team purely through this row, even though they
          // can't see that issue through any other query. Only applied when
          // the caller is actually a guest somewhere; non-guests are
          // unaffected (guestVisibilityClause is null for them).
          ...(guestVisibilityClause ? { relatedIssue: guestVisibilityClause } : {}),
        },
      }),
      this.prisma.issueTemplate.findMany({
        where: { archivedAt: null, ...onLiveTeam },
      }),
      this.prisma.customFieldDefinition.findMany({
        // Include workspace-scoped definitions (team_id IS NULL) alongside
        // team-scoped ones. organization_id is denormalised onto every row
        // (NOT NULL since the 2026-05-21 migration), so the workspace tenant
        // filter is a single column lookup.
        where: { archivedAt: null, organizationId: orgId, ...onLiveTeamOrWorkspace },
      }),
      this.prisma.customFieldValue.findMany({
        where: {
          issue: withVisibility({
            archivedAt: null,
            organizationId: orgId,
            trashed: false,
          }),
        },
      }),
      this.prisma.initiative.findMany({
        where: { archivedAt: null, organizationId: orgId },
      }),
      this.prisma.initiativeProject.findMany({
        where: {
          initiative: { archivedAt: null, organizationId: orgId },
          ...(hiddenProjectIds.length > 0 ? { projectId: { notIn: hiddenProjectIds } } : {}),
        },
      }),
      // The VIEWER's pending reminders only — per-user rows (PER_USER_MODELS),
      // scoped by `userId` here exactly as the delta/WS paths scope by payload —
      // on issues they may still see (same hidden/guest narrowing as `issues`).
      this.prisma.issueReminder.findMany({
        orderBy: { remindAt: 'asc' },
        where: {
          issue: withVisibility({ archivedAt: null, organizationId: orgId, trashed: false }),
          organizationId: orgId,
          userId,
        },
      }),
    ]);

    // Denormalize label IDs onto each issue
    const labelIdsByIssue = new Map<string, string[]>();
    for (const a of labelAssignments) {
      const ids = labelIdsByIssue.get(a.issueId) ?? [];
      ids.push(a.labelId);
      labelIdsByIssue.set(a.issueId, ids);
    }

    // Newest-first across the whole org, then trimmed — the ordering decides
    // which survive the org-level cap, so it drops the oldest rather than
    // whichever projects happen to sort last. `id` breaks `createdAt` ties so
    // the trim is deterministic across bootstraps.
    const projectUpdates = projectsWithUpdates
      .flatMap(p => p.updates)
      .sort((a, b) => {
        const byDate = b.createdAt.getTime() - a.createdAt.getTime();
        return byDate !== 0 ? byDate : b.id.localeCompare(a.id);
      })
      .slice(0, BOOTSTRAP_PROJECT_UPDATES_TOTAL);

    // A private -> public move leaves the old key (`SEC-12`) in
    // `previousIdentifiers`; a viewer locked out of that team must not learn it.
    // Identifier redirects still work for everyone else, and server-side.
    let hiddenKeys: Set<string> = new Set();
    if (hiddenTeamIds.length > 0 && issues.some(i => i.previousIdentifiers.length > 0)) {
      hiddenKeys = await this.hiddenTeamKeys(hiddenTeamIds);
    }

    const cursor = bootstrapCursor;

    return {
      customFieldDefinitions,
      customFieldValues,
      customViews,
      cycles,
      documents,
      initiativeProjects,
      initiatives,
      issueLabels,
      issueRelations,
      issueReminders,
      issues: issues.map(i => ({
        ...i,
        labelIds: labelIdsByIssue.get(i.id) ?? [],
        ...(hiddenKeys.size > 0
          ? {
              previousIdentifiers: i.previousIdentifiers.filter(
                id => !hiddenKeys.has(identifierKey(id)),
              ),
            }
          : {}),
      })),
      issueTemplates,
      lastSyncId: cursor,
      organizationMembers,
      organizations: organizations ? [organizations] : [],
      projectMilestones,
      projects,
      projectUpdates,
      teams,
      users,
      workflowStates,
    };
  }

  /**
   * Delete `sync_actions` rows older than the retention window, and record how
   * far the deletion reached so `getDeltaSyncActions` can recognise a cursor
   * that can no longer be caught up.
   *
   * Prunes on `created_at` (which has its own index) rather than `xact_id`:
   * retention is a wall-clock policy, and xid8 ordering is a commit order, not
   * a time order. But the *mark* is the highest `xact_id` actually deleted,
   * because that is the space the cursor lives in.
   *
   * One statement, deliberately. An earlier version marked and deleted
   * separately, which left a window where a delta could read the old mark and
   * be served a silently incomplete page — advancing its cursor past rows that
   * no longer exist. A data-modifying CTE makes both halves atomic, so a
   * concurrent delta sees either the whole prune or none of it.
   *
   * `GREATEST(COALESCE(existing, 0), …)` because the mark must never move
   * backwards: under-reporting staleness corrupts a cache, over-reporting costs
   * one bootstrap.
   */
  async pruneSyncActions(): Promise<number> {
    const cutoffMs = Date.now() - SYNC_ACTION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const cutoff = new Date(cutoffMs);

    const [result] = await this.prisma.$queryRaw<Array<{ deleted: number; orgs: number }>>(
      Prisma.sql`
        WITH deleted AS (
          DELETE FROM "sync_actions"
          WHERE "created_at" < ${cutoff}
          RETURNING "organization_id", "xact_id"::text::numeric AS "xact_num"
        ), marks AS (
          SELECT "organization_id", MAX("xact_num") AS "max_xact"
          FROM deleted
          GROUP BY "organization_id"
        ), marked AS (
          UPDATE "organizations" o
          SET "sync_actions_pruned_through_xact_id" =
            GREATEST(COALESCE(o."sync_actions_pruned_through_xact_id", 0), m."max_xact")
          FROM marks m
          WHERE o."id" = m."organization_id"
          RETURNING 1
        )
        SELECT
          (SELECT count(*) FROM deleted)::int AS "deleted",
          (SELECT count(*) FROM marked)::int AS "orgs"
      `,
    );

    const deleted = result?.deleted ?? 0;
    if (deleted > 0) {
      log.info(
        { count: deleted, orgCount: result?.orgs ?? 0, retentionDays: SYNC_ACTION_RETENTION_DAYS },
        'Pruned old sync actions',
      );
    }
    return deleted;
  }

  /**
   * Fetch up to `limit` SyncActions strictly after the cursor, fenced to
   * rows whose writing transaction has SETTLED. The cursor is a
   * `(xactId, id)` tuple — using id alone would skip any row whose
   * transaction committed out of order with its BIGSERIAL id (a slow tx
   * whose id is lower than a later-started-but-faster-committing tx).
   *
   * The fence is `xact_id < pg_snapshot_xmin(pg_current_snapshot())`:
   * `pg_snapshot_xmin` is the oldest transaction id still considered
   * in-progress at this statement's snapshot, so every row with a smaller
   * `xact_id` has already committed or aborted — and, crucially, NO
   * still-running transaction can later insert a row with an `xact_id`
   * below the cursor. Ordering by `(xact_id, id)` and never serving a row
   * at or above the fence therefore gives a provably never-skip cursor
   * that advances strictly forward, with no wall-clock guess. This is the
   * robust replacement for the former `committed_at = statement_timestamp()`
   * + 500ms window, which could miss a transaction that inserted early and
   * took longer than the window to commit.
   *
   * Cap is per-page so a long-offline client cannot request a
   * multi-million-row response that OOMs the server; callers paginate
   * by resubmitting with the last returned cursor until `hasMore` is
   * false. `toCursor`, when provided, caps the upper bound — useful for
   * the bootstrap-then-delta handoff.
   *
   * @param visibility The caller's replication scope (see
   * `src/server/lib/sync-visibility.ts`). When it narrows anything — a
   * guest role somewhere, or a private team the caller is not on — the
   * returned page is post-filtered via `filterVisibleActions` so the caller
   * never receives a SyncAction for a row they can't read through the
   * regular queries. NOTE:
   * filtering happens AFTER the `limit`/`hasMore` page slice, so a heavily
   * filtered page can come back smaller than `limit` even when `hasMore` is
   * true — callers already paginate by resubmitting with the last cursor,
   * so this just means an extra round-trip, never a gap.
   */
  async getDeltaSyncActions(
    orgId: string,
    fromCursor: DeltaCursor,
    toCursor: DeltaCursor | undefined,
    limit: number,
    visibility: VisibilitySource,
  ): Promise<{
    actions: SyncActionRow[];
    hasMore: boolean;
    /**
     * Cursor of the last row of the page BEFORE visibility filtering, so a
     * client can advance past rows it was not allowed to see. Without it a
     * caller whose page filters to nothing sits on the same cursor forever
     * and never catches up. `null` when the page is empty.
     */
    nextCursor: string | null;
    staleCursor: boolean;
  }> {
    // A cursor at or below the retention high-water mark cannot be caught up:
    // the rows between it and the mark have been deleted. Serving whatever
    // survives would look like a successful sync while leaving the client's
    // cache permanently missing the pruned span, so tell it to re-bootstrap.
    //
    // Compared in xid8 space because that is what the cursor is keyed on — the
    // mark records the highest `xact_id` the sweep actually deleted, not a
    // wall-clock time, so it stays meaningful under the commit-order fence.
    const org = await this.prisma.organization.findUnique({
      select: { syncActionsPrunedThroughXactId: true },
      where: { id: orgId },
    });
    const prunedThrough = org?.syncActionsPrunedThroughXactId;
    if (prunedThrough !== null && prunedThrough !== undefined) {
      if (fromCursor.xactId < BigInt(prunedThrough.toString())) {
        return { actions: [], hasMore: false, nextCursor: null, staleCursor: true };
      }
    }

    const fromXact = fromCursor.xactId.toString();

    // Lower bound — `(xact_id, id) > (fromXact, fromId)`. xid8 is passed as a
    // decimal string cast to xid8 (which has the full set of comparison
    // operators, unlike the legacy `xid` type).
    const lowerBound = Prisma.sql`("xact_id" > ${fromXact}::xid8 OR ("xact_id" = ${fromXact}::xid8 AND "id" > ${fromCursor.id}))`;

    // Upper bound (only when toCursor is given) — a true tuple
    // `(xact_id, id) <= (toXact, toId)`. Without the id tie-break, rows
    // sharing toXact could leak past the intended bootstrap→delta ceiling.
    const upperBound = toCursor
      ? Prisma.sql`AND ("xact_id" < ${toCursor.xactId.toString()}::xid8 OR ("xact_id" = ${toCursor.xactId.toString()}::xid8 AND "id" <= ${toCursor.id}))`
      : Prisma.empty;

    // Request one extra row to cheaply detect whether the caller needs
    // another page, without a separate count query.
    const raw = await this.prisma.$queryRaw<RawSyncActionRow[]>(Prisma.sql`
      SELECT ${SYNC_ACTION_COLUMNS}
      FROM "sync_actions"
      WHERE "organization_id" = ${orgId}::uuid
        AND "xact_id" < pg_snapshot_xmin(pg_current_snapshot())
        AND ${lowerBound}
        ${upperBound}
      ORDER BY "xact_id" ASC, "id" ASC
      LIMIT ${limit + 1}
    `);
    const rows = raw.map(mapRow);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const nextCursor = last ? encodeCursor(last.xactId, last.id) : null;

    const actions = await this.filterVisibleActions(
      page,
      typeof visibility === 'function' ? await visibility() : visibility,
    );
    return { actions, hasMore, nextCursor, staleCursor: false };
  }

  /**
   * Post-filter SyncActions to what one caller may receive. Shared by delta
   * sync and the WebSocket fan-out (per restricted socket), so the two
   * catch-up paths cannot disagree about who sees what.
   *
   * SyncActions aren't a clean fit for visibility: each row's `data` is a
   * point-in-time JSON snapshot taken at write time, not a live join, so the
   * decision is derived from whatever the payload carries:
   *
   * - A `Team` row for a hidden team is rewritten to a delete so a client
   *   that held the team before it went private drops it, instead of being
   *   silently starved of updates while keeping a stale copy.
   * - A `Project` row for a hidden project becomes a delete too, marked
   *   `{ hidden: true }` so the client knows to reload the rest of what it holds
   *   for the project; an insert is dropped. Any other row carrying the
   *   `projectId` of a hidden project is dropped, except an Issue, where the bare
   *   id reveals nothing.
   * - Any row carrying `teamId` (Issue, Cycle, WorkflowState, IssueTemplate,
   *   CustomView, Document, CustomFieldDefinition, …) is dropped when that
   *   team is hidden. `Issue` rows on a guest team additionally require the
   *   caller to be creator or assignee; team-scoped metadata on a guest team
   *   is visible, matching the bootstrap.
   *   An update to a guest-team issue they may not see becomes a delete, since
   *   it may be the one that took it away from them. A user always receives
   *   their own `TeamMembership` rows.
   * - Any row carrying `issueId` but no `teamId` (Comment, IssueRelation,
   *   IssueReaction, CustomFieldValue, File, …) resolves its parent issue in
   *   one batched lookup and inherits its answer. `IssueRelation` checks both
   *   endpoints — the row embeds the related issue's UUID and the relation
   *   type, which is itself information about an issue the caller may not
   *   see.
   *
   * A row with no `data` (deletes are recorded with `data: null`) carries
   * nothing to leak beyond "this id was deleted", so it passes through —
   * dropping it would only leave a stale row in the client's cache.
   *
   * This keys on payload field names rather than a model allow-list on
   * purpose: a new issue-derived model that carries `issueId` is covered the
   * day it is added, where a per-model switch would silently omit it.
   */
  async filterVisibleActions(
    rows: SyncActionRow[],
    visibility: SyncVisibility,
  ): Promise<SyncActionRow[]> {
    rows = dropForeignUserRows(rows, visibility.userId);
    if (isUnrestricted(visibility)) {
      return rows;
    }
    const { userId } = visibility;
    const guestTeamSet = new Set(visibility.guestTeamIds);
    const hiddenTeamSet = new Set(visibility.hiddenTeamIds);
    const hiddenProjectSet = new Set(visibility.hiddenProjectIds);

    const relatedIssueIds = new Set<string>();
    for (const row of rows) {
      const data = payloadOf(row);
      if (!data || typeof data.teamId === 'string') {
        continue;
      }
      // An Issue row whose payload does not say which team it belongs to (a
      // partial `{ customFieldValues }` update) is resolved from the live row.
      if (row.modelName === 'Issue' && row.action !== 'D') {
        relatedIssueIds.add(row.modelId);
      }
      if (typeof data.issueId === 'string') {
        relatedIssueIds.add(data.issueId);
      }
      if (row.modelName === 'IssueRelation' && typeof data.relatedIssueId === 'string') {
        relatedIssueIds.add(data.relatedIssueId);
      }
    }

    let issueLookup = new Map<
      string,
      { teamId: string; creatorId: string | null; assigneeId: string | null }
    >();
    if (relatedIssueIds.size > 0) {
      const found = await this.prisma.issue.findMany({
        select: { assigneeId: true, creatorId: true, id: true, teamId: true },
        where: { id: { in: [...relatedIssueIds] } },
      });
      issueLookup = new Map(found.map(i => [i.id, i]));
    }

    const canSeeIssue = (
      teamId: string | null | undefined,
      creatorId: string | null | undefined,
      assigneeId: string | null | undefined,
    ): boolean => {
      if (!teamId) {
        return true;
      }
      if (hiddenTeamSet.has(teamId)) {
        return false;
      }
      if (!guestTeamSet.has(teamId)) {
        return true;
      }
      return creatorId === userId || assigneeId === userId;
    };
    // Issue no longer exists (hard-deleted) or wasn't found — nothing left to
    // gate visibility on; let it through rather than silently dropping a row
    // we can't reason about.
    const canSeeIssueId = (issueId: unknown): boolean => {
      if (typeof issueId !== 'string') {
        return true;
      }
      const info = issueLookup.get(issueId);
      return !info || canSeeIssue(info.teamId, info.creatorId, info.assigneeId);
    };

    // Keys of the private teams this viewer cannot see, needed only when an
    // Issue row carries `previousIdentifiers` (a key like `SEC` is the team's).
    let hiddenKeys: Set<string> = new Set();
    if (
      hiddenTeamSet.size > 0 &&
      rows.some(r => {
        const prev = payloadOf(r)?.previousIdentifiers;
        return r.modelName === 'Issue' && Array.isArray(prev) && prev.length > 0;
      })
    ) {
      hiddenKeys = await this.hiddenTeamKeys(visibility.hiddenTeamIds);
    }

    const out: SyncActionRow[] = [];
    for (const row of rows) {
      const data = payloadOf(row);
      if (!data) {
        out.push(row);
        continue;
      }
      if (row.modelName === 'Team') {
        if (typeof data.id === 'string' && hiddenTeamSet.has(data.id)) {
          out.push({ ...row, action: 'D', data: null });
        } else {
          out.push(row);
        }
        continue;
      }
      if (row.modelName === 'Project') {
        if (!hiddenProjectSet.has(row.modelId)) {
          out.push(row);
        } else if (row.action !== 'I') {
          out.push({ ...row, action: 'D', data: { hidden: true } });
        }
        continue;
      }
      if (
        row.modelName !== 'Issue' &&
        typeof data.projectId === 'string' &&
        hiddenProjectSet.has(data.projectId)
      ) {
        continue;
      }
      // A user's own membership row always reaches them, above all the one that
      // locks them out: it is what tells their client to reload what it holds.
      if (row.modelName === 'TeamMembership' && data.userId === userId) {
        out.push(row);
        continue;
      }
      // Fail CLOSED for rows that must be scoped but say nothing about where they
      // live. Falling through to "no teamId, no issueId -> visible" is how a
      // private issue's custom-field values and a reaction on its comment once
      // reached every member. A delete (`D`) carries no secrets and passes.
      if (row.action !== 'D') {
        if (row.modelName === 'Issue' && typeof data.teamId !== 'string') {
          const info = issueLookup.get(row.modelId);
          if (info && canSeeIssue(info.teamId, info.creatorId, info.assigneeId)) {
            out.push(row);
          }
          continue;
        }
        if (
          ISSUE_BOUND_MODELS.has(row.modelName) &&
          typeof data.issueId !== 'string' &&
          typeof data.teamId !== 'string'
        ) {
          continue;
        }
        if (TEAM_BOUND_MODELS.has(row.modelName) && typeof data.teamId !== 'string') {
          continue;
        }
        if (PROJECT_BOUND_MODELS.has(row.modelName) && typeof data.projectId !== 'string') {
          continue;
        }
      }
      if (typeof data.teamId === 'string') {
        const visible =
          row.modelName === 'Issue'
            ? canSeeIssue(
                data.teamId,
                data.creatorId as string | null | undefined,
                data.assigneeId as string | null | undefined,
              )
            : !hiddenTeamSet.has(data.teamId);
        if (visible) {
          out.push(
            row.modelName === 'Issue'
              ? redactOriginTeam(row, data, hiddenTeamSet, hiddenKeys)
              : row,
          );
        } else if (
          row.modelName === 'Issue' &&
          row.action !== 'D' &&
          typeof data.movedFromTeamId === 'string' &&
          !hiddenTeamSet.has(data.movedFromTeamId)
        ) {
          // The issue moved OUT of a team this caller could see into one they
          // cannot. Dropping the row would leave their cached copy stale
          // forever; rewrite to a delete like the Team case above.
          out.push({ ...row, action: 'D', data: null });
        } else if (
          row.modelName === 'Issue' &&
          row.action === 'U' &&
          guestTeamSet.has(data.teamId)
        ) {
          // A guest sees the issues assigned to them, so any update may be the
          // one that unassigned them. The row does not say who held it before.
          out.push({ ...row, action: 'D', data: null });
        }
        continue;
      }
      if (!canSeeIssueId(data.issueId)) {
        continue;
      }
      if (row.modelName === 'IssueRelation' && !canSeeIssueId(data.relatedIssueId)) {
        continue;
      }
      out.push(row);
    }
    return out;
  }

  /** Keys of the given teams (id -> `team.key`), for redacting identifiers. */
  private async hiddenTeamKeys(teamIds: string[]): Promise<Set<string>> {
    const teams = await this.prisma.team.findMany({
      select: { key: true },
      where: { id: { in: teamIds } },
    });
    return new Set(teams.map(t => t.key));
  }

  /**
   * Current high-watermark cursor for an org, encoded as a `(xactId, id)`
   * tuple string. Callers persist this and feed it back to delta-sync.
   * Named `getLastSyncId` for back-compat with the pre-tuple cursor API
   * (return type changed from BigInt to opaque string).
   */
  async getLastSyncId(orgId: string): Promise<string> {
    return this.latestSettledCursor(orgId);
  }

  /**
   * The topmost SETTLED `(xactId, id)` tuple for an org, encoded as a cursor
   * string (or `'0-0'` when the org has no settled SyncActions yet).
   *
   * "Settled" = `xact_id < pg_snapshot_xmin(pg_current_snapshot())`, the same
   * commit-order fence `getDeltaSyncActions` uses: the returned cursor never
   * sits above a transaction still in flight, so a client that starts from it
   * (bootstrap handoff, or `getLastSyncId` on a mutation response) cannot skip
   * a row whose id is already assigned but whose commit lands later. This is a
   * single round-trip; unlike the former `watermark()` it needs no separate
   * `SELECT now()` — the fence is evaluated inline against the statement's own
   * snapshot, so there is no app-vs-DB clock to reconcile.
   */
  private async latestSettledCursor(orgId: string): Promise<string> {
    const rows = await this.prisma.$queryRaw<Array<{ xactId: string; id: bigint }>>(Prisma.sql`
      SELECT "xact_id"::text AS "xactId", "id"
      FROM "sync_actions"
      WHERE "organization_id" = ${orgId}::uuid
        AND "xact_id" < pg_snapshot_xmin(pg_current_snapshot())
      ORDER BY "xact_id" DESC, "id" DESC
      LIMIT 1
    `);
    const last = rows[0];
    if (last) {
      return encodeCursor(BigInt(last.xactId), last.id);
    }

    // No settled rows — the caller is nonetheless fully caught up, it just
    // downloaded everything. Anchoring at '0-0' would read as "infinitely far
    // behind", so once this org has had anything pruned the next delta answers
    // `staleCursor` and sends the client straight back to bootstrap, forever.
    //
    // `xmin - 1` rather than `xmin`: the cursor is exclusive (`xact_id >`), and
    // a row sitting exactly at xmin belongs to a transaction still in flight.
    // Subtracting one keeps it deliverable once it settles.
    const [{ xmin }] = await this.prisma.$queryRaw<Array<{ xmin: string }>>(Prisma.sql`
      SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS "xmin"
    `);
    const frontier = BigInt(xmin);
    return encodeCursor(frontier > BigInt(0) ? frontier - BigInt(1) : BigInt(0), BigInt(0));
  }
}

/**
 * Serialize a SyncAction for JSON transport. `id` and `xactId` become strings
 * so the 64-bit values survive JSON; `xactId` is what the client uses to
 * advance its `(xactId, id)` delta cursor from a live-pushed action.
 */
export function serializeSyncAction(action: SyncActionRow) {
  return {
    ...action,
    createdAt: action.createdAt.toISOString(),
    id: action.id.toString(),
    xactId: action.xactId.toString(),
  };
}
