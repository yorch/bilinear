import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockContext } from '../../../test/context-mock';
import { TEST_ISSUE, TEST_ORG, TEST_TEAM, TEST_USER } from '../../../test/fixtures';
import { issueRelationResolvers } from './issue-relation';

const RELATED = { ...TEST_ISSUE, id: 'issue-2' };

describe('issue relations reach other clients as a pair', () => {
  const issueRelation = { create: vi.fn(), delete: vi.fn(), findById: vi.fn() };
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    ctx = createMockContext();
    Object.assign(ctx.services, { issueRelation });
    ctx.prisma.teamMembership.findUnique.mockResolvedValue({
      team: { organizationId: TEST_ORG.id },
      teamId: TEST_TEAM.id,
      userId: TEST_USER.id,
    });
    vi.spyOn(ctx.services.issue, 'findById').mockImplementation(
      async id => (id === RELATED.id ? RELATED : TEST_ISSUE) as never,
    );
  });

  const input = { issueId: TEST_ISSUE.id, relatedIssueId: RELATED.id, type: 'blocks' as const };

  it('create emits an insert for the relation and its mirror', async () => {
    issueRelation.create.mockResolvedValue({
      canceledIssue: null,
      canceledIssueOldStateId: null,
      inverse: { id: 'mirror' },
      relation: { id: 'r1' },
    });
    const sync = vi.spyOn(ctx.services.sync, 'createSyncAction');
    await issueRelationResolvers.Mutation.issueRelationCreate(null, { input }, ctx as never);
    expect(sync.mock.calls.map(c => [c[1], c[3]])).toEqual([
      ['I', 'r1'],
      ['I', 'mirror'],
    ]);
  });

  it('delete emits a delete for both', async () => {
    issueRelation.findById.mockResolvedValue({ id: 'r1', issueId: TEST_ISSUE.id });
    issueRelation.delete.mockResolvedValue({ removedIds: ['r1', 'mirror'] });
    const sync = vi.spyOn(ctx.services.sync, 'createSyncAction');
    await issueRelationResolvers.Mutation.issueRelationDelete(null, { id: 'r1' }, ctx as never);
    expect(sync.mock.calls.map(c => [c[1], c[3]])).toEqual([
      ['D', 'r1'],
      ['D', 'mirror'],
    ]);
  });

  it('a duplicate cancel gives the issue and its cascade one set of side effects', async () => {
    const canceled = { ...TEST_ISSUE, stateId: 'canceled' };
    const child = { ...TEST_ISSUE, id: 'child', stateId: 'canceled' };
    issueRelation.create.mockResolvedValue({
      canceledIssue: canceled,
      canceledIssueOldStateId: TEST_ISSUE.stateId,
      inverse: null,
      relation: { id: 'r1' },
    });
    vi.spyOn(ctx.services.issue, 'update').mockResolvedValue({
      cascaded: [child],
      changes: [
        { after: canceled, before: { ...canceled, labelAssignments: [] } },
        { after: child, before: { ...TEST_ISSUE, id: 'child', labelAssignments: [] } },
      ],
      droppedLabelNames: [],
      issue: canceled,
    } as never);
    const status = vi
      .spyOn(ctx.services.notification, 'createForStatusChanges')
      .mockResolvedValue({ count: 0 });
    const webhook = vi.spyOn(ctx.services.webhook, 'dispatchEvents');

    await issueRelationResolvers.Mutation.issueRelationCreate(
      null,
      { input: { ...input, type: 'duplicate' } },
      ctx as never,
    );

    await vi.waitFor(() => expect(webhook).toHaveBeenCalledTimes(1));
    expect(webhook.mock.calls[0][2].map(i => (i.data as { id: string }).id)).toEqual([
      TEST_ISSUE.id,
      'child',
    ]);
    expect(status.mock.calls[0][2]).toEqual([
      expect.objectContaining({ newStatus: 'canceled', oldStatus: TEST_ISSUE.stateId }),
      expect.objectContaining({ newStatus: 'canceled', oldStatus: TEST_ISSUE.stateId }),
    ]);
  });
});
