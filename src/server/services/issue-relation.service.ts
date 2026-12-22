import type { Issue, IssueRelation, PrismaClient } from '../../generated/prisma';

export type IssueRelationType = 'related' | 'blocks' | 'blocked_by' | 'duplicate';

export interface IssueRelationCreateInput {
  issueId: string;
  relatedIssueId: string;
  type: IssueRelationType;
}

export class IssueRelationNotFoundError extends Error {
  constructor() {
    super('Issue relation not found');
    this.name = 'IssueRelationNotFoundError';
  }
}

export class IssueRelationAlreadyExistsError extends Error {
  constructor() {
    super('Issue relation already exists');
    this.name = 'IssueRelationAlreadyExistsError';
  }
}

export class IssueRelationCircularError extends Error {
  constructor() {
    super('Circular block relation detected');
    this.name = 'IssueRelationCircularError';
  }
}

function inverseType(type: IssueRelationType): IssueRelationType | null {
  if (type === 'blocks') {
    return 'blocked_by';
  }
  if (type === 'blocked_by') {
    return 'blocks';
  }
  if (type === 'duplicate') {
    return 'duplicate';
  }
  return null; // 'related' has no directed inverse
}

export class IssueRelationService {
  constructor(private prisma: PrismaClient) {}

  async create(input: IssueRelationCreateInput): Promise<{
    canceledIssue: Issue | null;
    canceledIssueOldStateId: string | null;
    /** The mirror row on the other issue, when this call created one. */
    inverse: IssueRelation | null;
    relation: IssueRelation;
  }> {
    const { issueId, relatedIssueId, type } = input;

    // Self-relation check can stay outside — no race risk here
    if (issueId === relatedIssueId) {
      throw new IssueRelationCircularError();
    }

    return this.prisma.$transaction(async tx => {
      // Circular block check: A blocks B cannot coexist with B blocks A (and same for blocked_by).
      // Runs inside the transaction to close the TOCTOU window.
      if (type === 'blocks' || type === 'blocked_by') {
        const circular = await tx.issueRelation.findUnique({
          where: {
            issueId_relatedIssueId_type: {
              issueId: relatedIssueId,
              relatedIssueId: issueId,
              type,
            },
          },
        });
        if (circular) {
          throw new IssueRelationCircularError();
        }
      }

      // Duplicate relation check
      const existing = await tx.issueRelation.findUnique({
        where: {
          issueId_relatedIssueId_type: { issueId, relatedIssueId, type },
        },
      });
      if (existing) {
        throw new IssueRelationAlreadyExistsError();
      }

      const relation = await tx.issueRelation.create({
        data: { issueId, relatedIssueId, type },
      });

      // Auto-create inverse relation. A duplicate is stored as ONE directed row
      // (issueId is the duplicate): its mirror would also be type `duplicate`,
      // leaving direction to a createdAt race. Deletion still removes a legacy
      // mirror row, via inverseType().
      let inverse: IssueRelation | null = null;
      const inv = type === 'duplicate' ? null : inverseType(type);
      if (inv) {
        const inverseExists = await tx.issueRelation.findUnique({
          where: {
            issueId_relatedIssueId_type: {
              issueId: relatedIssueId,
              relatedIssueId: issueId,
              type: inv,
            },
          },
        });
        if (!inverseExists) {
          inverse = await tx.issueRelation.create({
            data: {
              issueId: relatedIssueId,
              relatedIssueId: issueId,
              type: inv,
            },
          });
        }
      }

      // Auto-cancel the duplicate issue (issueId is the duplicate, relatedIssueId
      // is the canonical). Skip if the issue is already done or canceled.
      let canceledIssue: Issue | null = null;
      let canceledIssueOldStateId: string | null = null;
      if (type === 'duplicate') {
        const dup = await tx.issue.findUnique({
          select: { stateId: true, teamId: true },
          where: { id: issueId },
        });
        if (dup) {
          const currentState = await tx.workflowState.findUnique({
            select: { type: true },
            where: { id: dup.stateId },
          });
          if (
            currentState &&
            currentState.type !== 'completed' &&
            currentState.type !== 'canceled'
          ) {
            const canceledState = await tx.workflowState.findFirst({
              orderBy: { position: 'asc' },
              where: { archivedAt: null, teamId: dup.teamId, type: 'canceled' },
            });
            if (canceledState) {
              canceledIssueOldStateId = dup.stateId;
              canceledIssue = await tx.issue.update({
                data: { canceledAt: new Date(), stateId: canceledState.id },
                where: { id: issueId },
              });
            }
          }
        }
      }

      return { canceledIssue, canceledIssueOldStateId, inverse, relation };
    });
  }

  /** Deletes the relation and its mirror row. Returns every id removed, `id` first. */
  async delete(id: string): Promise<{ removedIds: string[] }> {
    const relation = await this.prisma.issueRelation.findUnique({
      where: { id },
    });
    if (!relation) {
      throw new IssueRelationNotFoundError();
    }

    return this.prisma.$transaction(async tx => {
      // Delete the auto-created inverse relation if one exists
      const removedIds = [id];
      const inv = inverseType(relation.type as IssueRelationType);
      if (inv) {
        const inverse = await tx.issueRelation.findUnique({
          where: {
            issueId_relatedIssueId_type: {
              issueId: relation.relatedIssueId,
              relatedIssueId: relation.issueId,
              type: inv,
            },
          },
        });
        if (inverse) {
          removedIds.push(inverse.id);
        }
      }
      await tx.issueRelation.deleteMany({ where: { id: { in: removedIds } } });
      return { removedIds };
    });
  }

  async findById(id: string): Promise<IssueRelation | null> {
    return this.prisma.issueRelation.findUnique({ where: { id } });
  }

  async findByIssueId(issueId: string): Promise<IssueRelation[]> {
    return this.prisma.issueRelation.findMany({
      orderBy: { createdAt: 'asc' },
      where: {
        OR: [{ issueId }, { relatedIssueId: issueId }],
      },
    });
  }

  async findRelationsForIssues(issueIds: string[]): Promise<IssueRelation[]> {
    return this.prisma.issueRelation.findMany({
      orderBy: { createdAt: 'asc' },
      where: {
        OR: [{ issueId: { in: issueIds } }, { relatedIssueId: { in: issueIds } }],
      },
    });
  }
}
