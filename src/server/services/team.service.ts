import {
  type Issue,
  type IssueEstimationType,
  Prisma,
  type PrismaClient,
  type Team,
  type TeamMembership,
  type WorkflowState,
  type WorkflowStateType,
} from '../../generated/prisma';
import { pickStateForTeamMove } from '../lib/team-move';

// Prisma's $transaction callback receives a lighter client (without $connect, etc.)
// This type alias works with both PrismaClient and the transaction client.
type PrismaLike = Pick<PrismaClient, 'team' | 'workflowState'>;

/** A team delete that moves a large backlog outlives Prisma's 5 s default. */
const TEAM_DELETE_TX_TIMEOUT_MS = 60_000;

/** Bound on the ancestor walk that rejects a cyclic `parentId`. */
const MAX_TEAM_DEPTH = 50;

const TEAM_KEY_PATTERN = /^[A-Z]{1,10}$/;

const DEFAULT_WORKFLOW_STATES: Array<{
  color: string;
  name: string;
  position: number;
  type: WorkflowStateType;
}> = [
  { color: '#bec2c8', name: 'Backlog', position: 0, type: 'backlog' },
  { color: '#e2e2e2', name: 'Todo', position: 1, type: 'unstarted' },
  { color: '#f2c94c', name: 'In Progress', position: 2, type: 'started' },
  { color: '#5e6ad2', name: 'Done', position: 3, type: 'completed' },
  { color: '#95a2b3', name: 'Canceled', position: 4, type: 'canceled' },
];

const TRIAGE_STATE: { color: string; name: string; position: number; type: WorkflowStateType } = {
  color: '#e2e2e2',
  name: 'Triage',
  position: 0,
  type: 'triage',
};

export interface TeamCreateInput {
  color?: string;
  description?: string;
  icon?: string;
  id?: string;
  key: string;
  name: string;
  parentId?: string;
  private?: boolean;
  timezone?: string;
  triageEnabled?: boolean;
}

export interface TeamUpdateInput {
  autoArchivePeriod?: number | null;
  autoCloseChildIssues?: boolean;
  autoCloseParentIssues?: boolean;
  autoClosePeriod?: number | null;
  color?: string;
  cycleCooldownTime?: number;
  cycleDuration?: number;
  cycleStartDay?: number;
  cyclesEnabled?: boolean;
  defaultIssueStateId?: string | null;
  description?: string;
  icon?: string;
  issueEstimationType?: IssueEstimationType;
  name?: string;
  parentId?: string | null;
  private?: boolean;
  timezone?: string;
  triageEnabled?: boolean;
}

/** Cycle length in weeks; Linear allows 1–8. */
const CYCLE_DURATION_RANGE = { max: 8, min: 1 };
/** Cooldown between cycles in weeks. */
const CYCLE_COOLDOWN_RANGE = { max: 4, min: 0 };
/** Auto-close / auto-archive windows, in months. */
const AUTO_PERIOD_RANGE = { max: 24, min: 1 };

export interface TeamDeleteInput {
  issueAction: 'DELETE' | 'MOVE';
  moveToTeamId?: string;
}

/** A re-homed issue, shaped for its SyncAction payload. */
export type MovedIssue = Omit<Issue, 'descriptionState'> & {
  /** Lets sync filtering delete the stale copy of a viewer who lost sight of it. */
  movedFromTeamId: string;
};

export interface TeamUpdateResult {
  team: Team;
  /** The triage state this update had to create or restore, for its SyncAction. */
  triageState: { action: 'I' | 'U'; state: WorkflowState } | null;
}

export class TeamService {
  constructor(private prisma: PrismaClient) {}

  /** `userId` is the first team owner; `null` (SCIM provisioning) creates the team with no members. */
  async create(
    orgId: string,
    userId: string | null,
    input: TeamCreateInput,
  ): Promise<{ states: WorkflowState[]; team: Team }> {
    this.validateKey(input.key);
    if (input.parentId) {
      await this.assertValidParent(orgId, input.parentId);
    }

    return this.prisma.$transaction(async tx => {
      const team = await tx.team.create({
        data: {
          color: input.color,
          description: input.description,
          displayName: input.name,
          icon: input.icon,
          id: input.id,
          key: input.key,
          name: input.name,
          organizationId: orgId,
          parentId: input.parentId ?? null,
          private: input.private ?? false,
          timezone: input.timezone ?? 'UTC',
          triageEnabled: input.triageEnabled ?? false,
        },
      });

      const states = await this.seedDefaultStates(tx, team.id, input.triageEnabled ?? false);

      // Add creator as team owner
      if (userId) {
        await tx.teamMembership.create({
          data: {
            isOwner: true,
            teamId: team.id,
            userId,
          },
        });
      }

      // Re-read team to include the updated defaultIssueStateId
      const updatedTeam = await tx.team.findUnique({ where: { id: team.id } });
      return { states, team: updatedTeam ?? team };
    });
  }

  async findById(id: string): Promise<Team | null> {
    return this.prisma.team.findUnique({ where: { id } });
  }

  async findByOrgId(orgId: string): Promise<Team[]> {
    return this.prisma.team.findMany({
      orderBy: { name: 'asc' },
      where: { archivedAt: null, organizationId: orgId },
    });
  }

  async update(id: string, input: TeamUpdateInput): Promise<TeamUpdateResult> {
    this.validateUpdate(input);
    if (input.defaultIssueStateId) {
      // The default state drives every new issue on the team; a state from
      // another team (or a stale id) would make issueCreate fail for
      // everyone. Verify it before writing rather than trusting the id.
      const state = await this.prisma.workflowState.findFirst({
        select: { id: true },
        where: { archivedAt: null, id: input.defaultIssueStateId, teamId: id },
      });
      if (!state) {
        throw new TeamInvalidSettingError(
          'defaultIssueStateId must be a workflow state of this team',
        );
      }
    }
    if (input.parentId) {
      await this.assertValidNewParent(id, input.parentId);
    }
    return this.prisma.$transaction(async tx => {
      const team = await tx.team.update({
        data: {
          autoArchivePeriod: input.autoArchivePeriod,
          autoCloseChildIssues: input.autoCloseChildIssues,
          autoCloseParentIssues: input.autoCloseParentIssues,
          autoClosePeriod: input.autoClosePeriod,
          color: input.color,
          cycleCooldownTime: input.cycleCooldownTime,
          cycleDuration: input.cycleDuration,
          cycleStartDay: input.cycleStartDay,
          cyclesEnabled: input.cyclesEnabled,
          defaultIssueStateId: input.defaultIssueStateId,
          description: input.description,
          // Also update displayName when name changes
          displayName: input.name,
          icon: input.icon,
          issueEstimationType: input.issueEstimationType,
          name: input.name,
          parentId: input.parentId,
          private: input.private,
          timezone: input.timezone,
          triageEnabled: input.triageEnabled,
        },
        where: { id },
      });
      // After the row lock the update takes, so two concurrent enables cannot
      // both find no triage state and seed two.
      const triageState = input.triageEnabled ? await this.ensureTriageState(tx, id) : null;
      return { team, triageState };
    });
  }

  /**
   * Triage routing looks the queue up by state type, so a team without a live
   * `triage` state has a toggle that does nothing. Restore an archived one, or
   * create it ahead of every other state. Null when one is already there.
   */
  private async ensureTriageState(
    tx: PrismaLike,
    teamId: string,
  ): Promise<TeamUpdateResult['triageState']> {
    const [existing] = await tx.workflowState.findMany({
      // A live state (null) first, then the most recently archived.
      orderBy: { archivedAt: { nulls: 'first', sort: 'desc' } },
      take: 1,
      where: { teamId, type: 'triage' },
    });
    if (existing?.archivedAt === null) {
      return null;
    }
    if (existing) {
      const state = await tx.workflowState.update({
        data: { archivedAt: null },
        where: { id: existing.id },
      });
      return { action: 'U', state };
    }
    const first = await tx.workflowState.findFirst({
      orderBy: { position: 'asc' },
      select: { position: true },
      where: { archivedAt: null, teamId },
    });
    const state = await tx.workflowState.create({
      data: { ...TRIAGE_STATE, position: (first?.position ?? 1) - 1, teamId },
    });
    return { action: 'I', state };
  }

  /** `parentId` must be a live team of the same organization. */
  private async assertValidParent(
    orgId: string,
    parentId: string,
  ): Promise<{ parentId: string | null }> {
    const parent = await this.prisma.team.findFirst({
      select: { parentId: true },
      where: { archivedAt: null, id: parentId, organizationId: orgId },
    });
    if (!parent) {
      throw new TeamInvalidSettingError('parentId must be a team in this workspace');
    }
    return parent;
  }

  /** As above, and not the team itself or one of its own descendants. */
  private async assertValidNewParent(id: string, parentId: string): Promise<void> {
    const team = await this.prisma.team.findUnique({
      select: { organizationId: true, parentId: true },
      where: { id },
    });
    // The settings form resends the current parent on every save; a parent that
    // was archived since must not block an unrelated edit.
    if (!team || team.parentId === parentId) {
      return;
    }
    const parent = await this.assertValidParent(team.organizationId, parentId);
    let ancestorId: string | null = parentId;
    let nextId: string | null = parent.parentId;
    for (let depth = 0; ancestorId && depth < MAX_TEAM_DEPTH; depth++) {
      if (ancestorId === id) {
        throw new TeamInvalidSettingError('A team cannot be nested under itself or its sub-teams');
      }
      ancestorId = nextId;
      const row: { parentId: string | null } | null = ancestorId
        ? await this.prisma.team.findUnique({
            select: { parentId: true },
            where: { id: ancestorId },
          })
        : null;
      nextId = row?.parentId ?? null;
    }
  }

  /**
   * Bounds on the numeric knobs. `settings.value` style JSON is not in play
   * here — these are real columns — but nothing else rejects a 400-week
   * cycle or a start day of 9, and the cycle scheduler would happily act on
   * either.
   */
  private validateUpdate(input: TeamUpdateInput): void {
    const inRange = (value: number | null | undefined, range: { max: number; min: number }) =>
      value === undefined ||
      value === null ||
      (Number.isInteger(value) && value >= range.min && value <= range.max);
    if (!inRange(input.cycleDuration, CYCLE_DURATION_RANGE)) {
      throw new TeamInvalidSettingError(
        `cycleDuration must be between ${CYCLE_DURATION_RANGE.min} and ${CYCLE_DURATION_RANGE.max} weeks`,
      );
    }
    if (!inRange(input.cycleCooldownTime, CYCLE_COOLDOWN_RANGE)) {
      throw new TeamInvalidSettingError(
        `cycleCooldownTime must be between ${CYCLE_COOLDOWN_RANGE.min} and ${CYCLE_COOLDOWN_RANGE.max} weeks`,
      );
    }
    if (!inRange(input.cycleStartDay, { max: 6, min: 0 })) {
      throw new TeamInvalidSettingError(
        'cycleStartDay must be a weekday index from 0 (Sunday) to 6',
      );
    }
    if (!inRange(input.autoClosePeriod, AUTO_PERIOD_RANGE)) {
      throw new TeamInvalidSettingError(
        `autoClosePeriod must be between ${AUTO_PERIOD_RANGE.min} and ${AUTO_PERIOD_RANGE.max} months`,
      );
    }
    if (!inRange(input.autoArchivePeriod, AUTO_PERIOD_RANGE)) {
      throw new TeamInvalidSettingError(
        `autoArchivePeriod must be between ${AUTO_PERIOD_RANGE.min} and ${AUTO_PERIOD_RANGE.max} months`,
      );
    }
    if (input.timezone !== undefined && !isValidTimeZone(input.timezone)) {
      throw new TeamInvalidSettingError('timezone must be a valid IANA time zone');
    }
  }

  async delete(
    id: string,
    input: TeamDeleteInput,
  ): Promise<{ movedIssues: MovedIssue[]; team: Team }> {
    if (input.issueAction === 'MOVE' && !input.moveToTeamId) {
      throw new TeamDeleteMoveTargetRequiredError();
    }
    if (input.moveToTeamId === id) {
      throw new TeamDeleteMoveToSelfError();
    }

    const run = async (tx: Prisma.TransactionClient) => {
      let movedIssues: MovedIssue[] = [];

      if (input.issueAction === 'MOVE' && input.moveToTeamId) {
        movedIssues = await this.moveIssuesToTeam(tx, id, input.moveToTeamId);
      } else {
        // Soft-delete all issues belonging to this team
        await tx.issue.updateMany({
          data: { archivedAt: new Date() },
          where: { archivedAt: null, teamId: id },
        });
      }

      const team = await tx.team.update({
        data: { archivedAt: new Date() },
        where: { id },
      });

      return { movedIssues, team };
    };
    return this.prisma.$transaction(run, { timeout: TEAM_DELETE_TX_TIMEOUT_MS });
  }

  /**
   * Re-home every live issue of a team, by the same rules `IssueService.update`
   * applies to a single team move: states map by name, then type; the cycle and
   * anything scoped to the old team (labels, custom field values) stays behind;
   * lifecycle stamps change only when the state TYPE does. Set-based, so the
   * transaction's length does not grow with one round-trip per issue.
   */
  private async moveIssuesToTeam(
    tx: Prisma.TransactionClient,
    sourceTeamId: string,
    targetTeamId: string,
  ): Promise<MovedIssue[]> {
    // Creating an issue updates its team row, so holding it keeps new issues out
    // of the team while it is emptied.
    await tx.$queryRaw`SELECT "id" FROM "teams" WHERE "id" = ${sourceTeamId}::uuid FOR UPDATE`;
    const source = await tx.team.findUnique({
      select: { organizationId: true },
      where: { id: sourceTeamId },
    });
    // An archived team is read-only history; nothing may be moved into it.
    const target = await tx.team.findFirst({
      select: { id: true },
      where: { archivedAt: null, id: targetTeamId, organizationId: source?.organizationId },
    });
    if (!source || !target) {
      throw new TeamNotFoundError();
    }

    const targetStates = await tx.workflowState.findMany({
      orderBy: { position: 'asc' },
      select: { id: true, name: true, type: true },
      where: { archivedAt: null, teamId: targetTeamId },
    });
    if (targetStates.length === 0) {
      throw new TeamDeleteMoveNoStatesError();
    }

    // The increment row-locks the target team, so no issue can be created there
    // until we commit: `number >= firstNumber` identifies exactly the moved set.
    const count = await tx.issue.count({ where: { archivedAt: null, teamId: sourceTeamId } });
    if (count === 0) {
      return [];
    }
    const updatedTarget = await tx.team.update({
      data: { issueCount: { increment: count } },
      where: { id: targetTeamId },
    });
    const firstNumber = updatedTarget.issueCount - count + 1;

    // Archived states included: an issue can still be sitting in one.
    const sourceStates = await tx.workflowState.findMany({
      select: { id: true, name: true, type: true },
      where: { teamId: sourceTeamId },
    });
    const stateMap = sourceStates.map(from => {
      const to = pickStateForTeamMove(from, targetStates, updatedTarget.defaultIssueStateId);
      return Prisma.sql`(${from.id}::uuid, ${from.type}::text, ${to?.id}::uuid, ${to?.type}::text)`;
    });
    const movedCount = await tx.$executeRaw(Prisma.sql`
      WITH state_map (from_id, from_type, to_id, to_type) AS (VALUES ${Prisma.join(stateMap)}),
      numbered AS (
        SELECT "id", ${firstNumber}::int - 1 + (row_number() OVER (ORDER BY "number"))::int AS num
        FROM "issues"
        WHERE "team_id" = ${sourceTeamId}::uuid AND "archived_at" IS NULL
      )
      UPDATE "issues" i SET
        "team_id" = ${targetTeamId}::uuid,
        "number" = n.num,
        "identifier" = ${`${updatedTarget.key}-`} || n.num,
        "previous_identifiers" = array_append(i."previous_identifiers", i."identifier"::text),
        "state_id" = m.to_id,
        "cycle_id" = NULL,
        "added_to_cycle_at" = NULL,
        "started_at" = CASE
          WHEN m.to_type <> m.from_type AND m.to_type = 'started' THEN COALESCE(i."started_at", now())
          ELSE i."started_at" END,
        "completed_at" = CASE
          WHEN m.to_type = m.from_type THEN i."completed_at"
          WHEN m.to_type = 'completed' THEN now() END,
        "canceled_at" = CASE
          WHEN m.to_type = m.from_type THEN i."canceled_at"
          WHEN m.to_type = 'canceled' THEN now() END,
        "updated_at" = now()
      FROM numbered n, state_map m
      WHERE i."id" = n."id" AND m.from_id = i."state_id"`);
    if (movedCount > count) {
      // Issues restored since the count took numbers past the ones reserved; the
      // counter must cover them or every later create in the target collides.
      await tx.team.update({
        data: { issueCount: { increment: movedCount - count } },
        where: { id: targetTeamId },
      });
    }

    const moved = { archivedAt: null, number: { gte: firstNumber }, teamId: targetTeamId };
    const ofOldTeam = { AND: [{ teamId: { not: null } }, { teamId: { not: targetTeamId } }] };
    await tx.issueLabelAssignment.deleteMany({ where: { issue: moved, label: ofOldTeam } });
    await tx.customFieldValue.deleteMany({ where: { definition: ofOldTeam, issue: moved } });

    // Labels and field values ride along for the reason given in
    // `IssueService.update`: the client replaces the whole row, and a viewer who
    // gains sight of the issue through this move holds nothing for it yet.
    const issues = await tx.issue.findMany({
      include: { customFieldValues: true, labelAssignments: { select: { labelId: true } } },
      omit: { descriptionState: true },
      orderBy: { number: 'asc' },
      where: moved,
    });
    return issues.map(issue => ({ ...issue, movedFromTeamId: sourceTeamId }));
  }

  async addMember(
    teamId: string,
    userId: string,
    isOwner = false,
    role = 'member',
  ): Promise<TeamMembership> {
    return this.prisma.$transaction(async tx => {
      const membership = await tx.teamMembership.create({
        data: { isOwner, teamId, userId },
      });
      await tx.teamMemberRole.upsert({
        create: { role, teamId, userId },
        update: { role },
        where: { teamId_userId: { teamId, userId } },
      });
      return membership;
    });
  }

  /**
   * Put someone who is already in the org on several teams at once, returning
   * only the memberships that are new. Teams that are gone, archived or another
   * org's are skipped. They join as ordinary members, workspace guests included
   * (the team role is what lets someone create issues). A surviving role row
   * (see `removeMember`) can only narrow that: a former team guest comes back as
   * one, a former team admin does not.
   *
   * `skipDuplicates` rather than catching P2002: this also runs inside a
   * transaction, which a failed insert would abort.
   */
  async joinTeams(orgId: string, userId: string, teamIds: string[]): Promise<TeamMembership[]> {
    if (teamIds.length === 0) {
      return [];
    }
    const teams = await this.prisma.team.findMany({
      select: { id: true },
      where: {
        archivedAt: null,
        id: { in: teamIds },
        memberships: { none: { userId } },
        organizationId: orgId,
      },
    });
    if (teams.length === 0) {
      return [];
    }
    // Roles first: a membership without one reads as a full member's.
    await this.prisma.teamMemberRole.updateMany({
      data: { role: 'member' },
      where: { role: { not: 'guest' }, teamId: { in: teams.map(team => team.id) }, userId },
    });
    await this.prisma.teamMemberRole.createMany({
      data: teams.map(team => ({ role: 'member', teamId: team.id, userId })),
      skipDuplicates: true,
    });
    return this.prisma.teamMembership.createManyAndReturn({
      data: teams.map(team => ({ teamId: team.id, userId })),
      skipDuplicates: true,
    });
  }

  async updateMembership(
    id: string,
    input: { isOwner?: boolean; role?: string; sortOrder?: number },
  ): Promise<TeamMembership> {
    return this.prisma.$transaction(async tx => {
      const membership = await tx.teamMembership.update({
        data: {
          isOwner: input.isOwner,
          sortOrder: input.sortOrder,
        },
        where: { id },
      });
      if (input.role !== undefined) {
        await tx.teamMemberRole.upsert({
          create: {
            role: input.role,
            teamId: membership.teamId,
            userId: membership.userId,
          },
          update: { role: input.role },
          where: {
            teamId_userId: {
              teamId: membership.teamId,
              userId: membership.userId,
            },
          },
        });
      }
      return membership;
    });
  }

  /**
   * The member's `team_member_roles` row is left in place on purpose: a guest who
   * could shed it by leaving a public team would then see all of its issues as an
   * ordinary workspace member. `addMember` overwrites it on a re-add.
   */
  async removeMember(id: string): Promise<TeamMembership> {
    return this.prisma.teamMembership.delete({ where: { id } });
  }

  async getMembers(teamId: string): Promise<TeamMembership[]> {
    return this.prisma.teamMembership.findMany({
      include: { user: true },
      orderBy: { sortOrder: 'asc' },
      where: { teamId },
    });
  }

  /** One user's memberships in the live teams of one organization. */
  async findMembershipsOfUser(orgId: string, userId: string): Promise<TeamMembership[]> {
    return this.prisma.teamMembership.findMany({
      where: { team: { archivedAt: null, organizationId: orgId }, userId },
    });
  }

  async findMembershipWithTeam(id: string): Promise<(TeamMembership & { team: Team }) | null> {
    return this.prisma.teamMembership.findUnique({
      include: { team: true },
      where: { id },
    });
  }

  async findChildren(parentId: string): Promise<Team[]> {
    return this.prisma.team.findMany({
      where: { archivedAt: null, parentId },
    });
  }

  /** Verify a list of team ids all exist and all belong to `orgId`. Throws
   *  TeamNotFoundError if any id is missing, TeamCrossOrgError if any team
   *  belongs to a different org. */
  async assertAllInOrg(teamIds: string[], orgId: string): Promise<void> {
    if (teamIds.length === 0) {
      return;
    }
    const teams = await this.prisma.team.findMany({
      select: { id: true, organizationId: true },
      where: { id: { in: teamIds } },
    });
    if (teams.length !== teamIds.length) {
      throw new TeamNotFoundError();
    }
    if (teams.some(t => t.organizationId !== orgId)) {
      throw new TeamCrossOrgError();
    }
  }

  /** Whether `userId` has a TeamMembership row on `teamId`. Used by team
   *  visibility checks; for full ownership/role checks use the auth
   *  middleware (`requireTeamMember`/`requireTeamOwner`). */
  async isTeamMember(teamId: string, userId: string): Promise<boolean> {
    const row = await this.prisma.teamMembership.findUnique({
      select: { id: true },
      where: { teamId_userId: { teamId, userId } },
    });
    return row !== null;
  }

  /** For each id in `teamIds` that `userId` is a member of, returns the id.
   *  Lets the caller filter a set of teams down to the ones the user can
   *  actually see, in a single round-trip. */
  async findMemberTeamIds(teamIds: string[], userId: string): Promise<Set<string>> {
    if (teamIds.length === 0) {
      return new Set();
    }
    const rows = await this.prisma.teamMembership.findMany({
      select: { teamId: true },
      where: { teamId: { in: teamIds }, userId },
    });
    return new Set(rows.map(r => r.teamId));
  }

  private validateKey(key: string): void {
    if (!TEAM_KEY_PATTERN.test(key)) {
      throw new TeamKeyInvalidError();
    }
  }

  private async seedDefaultStates(
    tx: PrismaLike,
    teamId: string,
    triageEnabled: boolean,
  ): Promise<WorkflowState[]> {
    const states = triageEnabled
      ? [
          TRIAGE_STATE,
          ...DEFAULT_WORKFLOW_STATES.map(s => ({
            ...s,
            position: s.position + 1,
          })),
        ]
      : DEFAULT_WORKFLOW_STATES;

    // Sequential on purpose: Prisma's interactive transaction client
    // serialises commands over one connection, so Promise.all here can
    // throw "Transaction already closed" or apply writes out of order
    // under load (same reasoning as IssueService.bulkUpdate).
    const created: WorkflowState[] = [];
    for (const state of states) {
      created.push(
        await tx.workflowState.create({
          data: { ...state, teamId },
        }),
      );
    }

    // Set the first "backlog" state as the team's default issue state
    const backlogState = created.find(s => s.type === 'backlog');
    if (backlogState) {
      await tx.team.update({
        data: { defaultIssueStateId: backlogState.id },
        where: { id: teamId },
      });
    }

    return created;
  }
}

function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export class TeamInvalidSettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamInvalidSettingError';
  }
}

export class TeamKeyInvalidError extends Error {
  constructor() {
    super('Team key must be 1-10 uppercase characters');
    this.name = 'TeamKeyInvalidError';
  }
}

export class TeamCrossOrgError extends Error {
  constructor() {
    super('Teams must belong to the same organization');
    this.name = 'TeamCrossOrgError';
  }
}

export class TeamNotFoundError extends Error {
  constructor() {
    super('Target team not found');
    this.name = 'TeamNotFoundError';
  }
}

export class TeamDeleteMoveTargetRequiredError extends Error {
  constructor() {
    super('moveToTeamId is required when issueAction is MOVE');
    this.name = 'TeamDeleteMoveTargetRequiredError';
  }
}

export class TeamDeleteMoveToSelfError extends Error {
  constructor() {
    super('Cannot move issues to the same team being deleted');
    this.name = 'TeamDeleteMoveToSelfError';
  }
}

export class TeamDeleteMoveNoStatesError extends Error {
  constructor() {
    super('Target team has no workflow states to assign issues to');
    this.name = 'TeamDeleteMoveNoStatesError';
  }
}
