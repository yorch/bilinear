import type {
  Issue,
  Prisma,
  PrismaClient,
  WorkflowState,
  WorkflowStateType,
} from '../../generated/prisma';
import { findNameConflict, normalizeName } from '../lib/entity-name';

const VALID_TYPES = ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'];

const REQUIRED_TYPES = ['completed', 'canceled'];

/** Issues moved per statement when a state is archived. */
const MOVE_BATCH_SIZE = 500;
/** Archiving a busy state moves every issue in it, in one transaction. */
const ARCHIVE_TX_TIMEOUT_MS = 60_000;

export type MovedStateIssue = Omit<Issue, 'descriptionState'>;

export interface WorkflowStateArchiveOptions {
  /** Shown as the author of the state change in each issue's history. */
  actorId?: string | null;
  /** Where the issues in the state go. Required while it holds any. */
  moveToStateId?: string | null;
  /**
   * Runs inside the transaction with each batch of moved issues, then with the
   * archived state, so the SyncActions commit with the rows they describe.
   */
  record?: (
    tx: Prisma.TransactionClient,
    written: { issues: MovedStateIssue[] } | { state: WorkflowState },
  ) => Promise<void>;
}

export interface WorkflowStateUsage {
  /** Archived issues, which are out of sight but still point at the state. */
  archivedIssues: number;
  issues: number;
}

export interface WorkflowStateCreateInput {
  color: string;
  description?: string;
  id?: string;
  name: string;
  position?: number;
  teamId: string;
  type: WorkflowStateType;
}

export interface WorkflowStateUpdateInput {
  color?: string;
  description?: string;
  name?: string;
  position?: number;
}

export class WorkflowStateService {
  constructor(private prisma: PrismaClient) {}

  async create(input: WorkflowStateCreateInput): Promise<WorkflowState> {
    this.validateType(input.type);
    await this.assertNameFree(input.teamId, input.name);

    return this.prisma.workflowState.create({
      data: {
        color: input.color,
        description: input.description,
        id: input.id,
        name: input.name,
        position: input.position ?? 0,
        teamId: input.teamId,
        type: input.type,
      },
    });
  }

  async findById(id: string): Promise<WorkflowState | null> {
    return this.prisma.workflowState.findUnique({ where: { id } });
  }

  async findByTeamId(teamId: string): Promise<WorkflowState[]> {
    return this.prisma.workflowState.findMany({
      orderBy: { position: 'asc' },
      where: { archivedAt: null, teamId },
    });
  }

  async update(id: string, input: WorkflowStateUpdateInput): Promise<WorkflowState> {
    if (input.name !== undefined) {
      const current = await this.prisma.workflowState.findUnique({
        select: { name: true, teamId: true },
        where: { id },
      });
      // Only a real rename: two states that already share a name must stay
      // editable (a new colour resends the name).
      if (current && normalizeName(current.name) !== normalizeName(input.name)) {
        await this.assertNameFree(current.teamId, input.name, id);
      }
    }
    return this.prisma.workflowState.update({
      data: {
        color: input.color,
        description: input.description,
        name: input.name,
        position: input.position,
      },
      where: { id },
    });
  }

  private async assertNameFree(teamId: string, name: string, exceptId?: string): Promise<void> {
    const states = await this.prisma.workflowState.findMany({
      select: { name: true },
      where: { archivedAt: null, teamId, ...(exceptId ? { id: { not: exceptId } } : {}) },
    });
    const taken = findNameConflict(states, name);
    if (taken) {
      throw new WorkflowStateNameTakenError(taken.name);
    }
  }

  /** How many issues point at a state, i.e. how many archiving it would move. */
  async usage(
    id: string,
    client: Pick<PrismaClient, 'issue'> = this.prisma,
  ): Promise<WorkflowStateUsage> {
    const [archivedIssues, issues] = await Promise.all([
      client.issue.count({ where: { archivedAt: { not: null }, stateId: id } }),
      client.issue.count({ where: { archivedAt: null, stateId: id } }),
    ]);
    return { archivedIssues, issues };
  }

  /**
   * Archive a state and move every issue in it to `moveToStateId`. Archived
   * issues move too: restoring one later must not put it in a state that no
   * list, board or picker shows.
   */
  async archive(
    state: WorkflowState,
    options: WorkflowStateArchiveOptions = {},
  ): Promise<{ movedIssues: MovedStateIssue[]; state: WorkflowState }> {
    return this.prisma.$transaction(tx => this.archiveTx(tx, state, options), {
      timeout: ARCHIVE_TX_TIMEOUT_MS,
    });
  }

  private async archiveTx(
    tx: Prisma.TransactionClient,
    state: WorkflowState,
    { actorId, moveToStateId, record }: WorkflowStateArchiveOptions,
  ): Promise<{ movedIssues: MovedStateIssue[]; state: WorkflowState }> {
    // One archive per team at a time: another could be archiving the target, or
    // the only other state of a required type. This lock lets issues move freely.
    await tx.$queryRaw`
      SELECT "id" FROM "workflow_states" WHERE "team_id" = ${state.teamId}::uuid
      ORDER BY "id" FOR NO KEY UPDATE`;
    // Pointing an issue at a state takes a share lock on its row, so this waits
    // for such writes and the loop below sees them.
    await tx.$queryRaw`SELECT "id" FROM "workflow_states" WHERE "id" = ${state.id}::uuid FOR UPDATE`;
    await this.assertArchivable(tx, state);

    const movedIssues: MovedStateIssue[] = [];
    const usage = await this.usage(state.id, tx);
    if (usage.issues + usage.archivedIssues > 0) {
      if (!moveToStateId) {
        throw new WorkflowStateHasIssuesError(state.name, usage);
      }
      const target = await tx.workflowState.findFirst({
        select: { id: true, type: true },
        where: {
          AND: [{ id: moveToStateId }, { id: { not: state.id } }],
          archivedAt: null,
          teamId: state.teamId,
        },
      });
      if (!target) {
        throw new WorkflowStateMoveTargetError();
      }
      for (;;) {
        const batch = await this.moveBatch(tx, state, target, actorId ?? null);
        if (batch.length === 0) {
          break;
        }
        await record?.(tx, { issues: batch });
        movedIssues.push(...batch);
      }
    }

    const archived = await tx.workflowState.update({
      data: { archivedAt: new Date() },
      where: { id: state.id },
    });
    await record?.(tx, { state: archived });
    return { movedIssues, state: archived };
  }

  private async moveBatch(
    tx: Prisma.TransactionClient,
    from: Pick<WorkflowState, 'id' | 'type'>,
    to: Pick<WorkflowState, 'id' | 'type'>,
    actorId: string | null,
  ): Promise<MovedStateIssue[]> {
    // Id order, like every other multi-row issue write, so two cannot deadlock.
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "issues" WHERE "state_id" = ${from.id}::uuid
      ORDER BY "id" LIMIT ${MOVE_BATCH_SIZE} FOR UPDATE`;
    const ids = rows.map(r => r.id);
    if (ids.length === 0) {
      return [];
    }
    const now = new Date();
    if (from.type !== to.type && to.type === 'started') {
      await tx.issue.updateMany({
        data: { startedAt: now },
        where: { id: { in: ids }, startedAt: null },
      });
    }
    await tx.issue.updateMany({
      data: {
        stateId: to.id,
        // The same kind of state is not a transition: an issue finished in
        // March stays finished in March when two "done" states are merged.
        ...(from.type !== to.type && {
          canceledAt: to.type === 'canceled' ? now : null,
          completedAt: to.type === 'completed' ? now : null,
        }),
      },
      where: { id: { in: ids } },
    });
    await tx.issueActivity.createMany({
      data: ids.map(issueId => ({
        actorId,
        field: 'stateId',
        issueId,
        newValue: to.id,
        oldValue: from.id,
      })),
    });
    // Labels ride along for the reason given in `IssueService.update`.
    return tx.issue.findMany({
      include: { labelAssignments: { select: { labelId: true } } },
      omit: { descriptionState: true },
      orderBy: { id: 'asc' },
      where: { id: { in: ids } },
    });
  }

  private async assertArchivable(
    tx: Pick<PrismaClient, 'team' | 'workflowState'>,
    state: WorkflowState,
  ): Promise<void> {
    const team = await tx.team.findUnique({
      select: { defaultIssueStateId: true, triageEnabled: true },
      where: { id: state.teamId },
    });
    // New issues are routed to these states by id/type with no archived check,
    // so archiving one would put them in a state no board column shows.
    if (team?.defaultIssueStateId === state.id) {
      throw new WorkflowStateInUseError(
        "This is the team's default state. Choose another default first.",
      );
    }
    if (state.type === 'triage' && team?.triageEnabled) {
      throw new WorkflowStateInUseError('Turn off triage before archiving the triage state.');
    }

    if (REQUIRED_TYPES.includes(state.type)) {
      const siblingCount = await tx.workflowState.count({
        where: {
          archivedAt: null,
          id: { not: state.id },
          teamId: state.teamId,
          type: state.type,
        },
      });

      if (siblingCount === 0) {
        throw new LastRequiredStateError(state.type);
      }
    }
  }

  private validateType(type: string): void {
    if (!VALID_TYPES.includes(type)) {
      throw new InvalidStateTypeError(type);
    }
  }
}

export class InvalidStateTypeError extends Error {
  constructor(type: string) {
    super(`Invalid workflow state type: ${type}. Must be one of: ${VALID_TYPES.join(', ')}`);
    this.name = 'InvalidStateTypeError';
  }
}

export class WorkflowStateNameTakenError extends Error {
  constructor(name: string) {
    super(`This team already has a state named "${name}". Choose another name.`);
    this.name = 'WorkflowStateNameTakenError';
  }
}

export class WorkflowStateHasIssuesError extends Error {
  constructor(
    stateName: string,
    readonly usage: WorkflowStateUsage,
  ) {
    const count = usage.issues + usage.archivedIssues;
    super(
      `"${stateName}" still holds ${count} issue${count === 1 ? '' : 's'}. Choose a state to move them to.`,
    );
    this.name = 'WorkflowStateHasIssuesError';
  }
}

export class WorkflowStateMoveTargetError extends Error {
  constructor() {
    super('Issues can only be moved to another active state of the same team.');
    this.name = 'WorkflowStateMoveTargetError';
  }
}

export class WorkflowStateInUseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowStateInUseError';
  }
}

export class LastRequiredStateError extends Error {
  constructor(type: string) {
    super(`Cannot archive the last ${type} state. At least one ${type} state is required.`);
    this.name = 'LastRequiredStateError';
  }
}
