import { GraphQLError } from 'graphql';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testAuthGuard } from '../../../test/auth-guard-helper';
import { createMockContext, type MockGraphQLContext } from '../../../test/context-mock';
import {
  DEFAULT_WORKFLOW_STATES,
  TEST_ISSUE,
  TEST_ORG,
  TEST_TEAM,
  TEST_USER,
  TEST_USER_2,
} from '../../../test/fixtures';
import { issueResolvers } from './issue';

/** As the visibility lookup reads it: the caller has no membership in it. */
const PRIVATE_TEAM = { id: 'private-team', memberships: [], organizationId: TEST_ORG.id };

describe('issueResolvers', () => {
  let ctx: MockGraphQLContext;

  beforeEach(() => {
    ctx = createMockContext();
    // Notification fan-out filters recipients by visibility: no private teams,
    // no guest roles.
    ctx.prisma.team.findMany.mockResolvedValue([]);
    ctx.prisma.teamMemberRole.findMany.mockResolvedValue([]);
    ctx.prisma.organizationMember.findMany.mockResolvedValue([
      { userId: TEST_USER.id },
      { userId: TEST_USER_2.id },
    ]);
  });

  // ── Mutation.issueCreate ──────────────────────────────────────────────────

  describe('Mutation.issueCreate', () => {
    // IssueService.create now validates that a caller-supplied stateId
    // belongs to the same team. Mock the lookup to return the team match
    // by default so existing tests stay focused on the assignment/
    // notification behavior they were written for.
    beforeEach(() => {
      ctx.prisma.workflowState.findFirst.mockResolvedValue({ teamId: TEST_TEAM.id });
    });

    it('creates an issue and returns payload', async () => {
      ctx.prisma.team.update.mockResolvedValue({ ...TEST_TEAM, issueCount: 1 });
      ctx.prisma.issue.create.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.issueLabelAssignment.deleteMany.mockResolvedValue({
        count: 0,
      });
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });

      const result = await issueResolvers.Mutation.issueCreate(
        null,
        {
          input: {
            stateId: DEFAULT_WORKFLOW_STATES[0].id,
            teamId: TEST_TEAM.id,
            title: 'Test issue',
          },
        },
        ctx as never,
      );

      expect(result.success).toBe(true);
      expect(result.issue).toMatchObject(TEST_ISSUE);
      expect(result.lastSyncId).toBe('1');
    });

    it('replays a create with an already-used client id as a no-op returning the existing issue', async () => {
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });
      ctx.prisma.issue.findFirst.mockResolvedValue(TEST_ISSUE);

      const result = await issueResolvers.Mutation.issueCreate(
        null,
        { input: { id: TEST_ISSUE.id, teamId: TEST_TEAM.id, title: 'Test issue' } },
        ctx as never,
      );

      expect(result.success).toBe(true);
      expect(result.issue).toEqual(TEST_ISSUE);
      // Scoped to the caller's org + creator, and nothing was numbered/created.
      expect(ctx.prisma.issue.findFirst).toHaveBeenCalledWith({
        where: { creatorId: TEST_USER.id, id: TEST_ISSUE.id, organizationId: TEST_ORG.id },
      });
      expect(ctx.prisma.team.update).not.toHaveBeenCalled();
      expect(ctx.prisma.issue.create).not.toHaveBeenCalled();
    });

    it('auto-subscribes the creator', async () => {
      ctx.prisma.team.update.mockResolvedValue({ ...TEST_TEAM, issueCount: 1 });
      ctx.prisma.issue.create.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.issueLabelAssignment.deleteMany.mockResolvedValue({
        count: 0,
      });
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });
      ctx.prisma.notificationSubscription.findUnique.mockResolvedValue(null);
      // autoSubscribe is idempotent via upsert (avoids a P2002 race).
      ctx.prisma.notificationSubscription.upsert.mockResolvedValue({
        active: true,
        issueId: TEST_ISSUE.id,
        userId: TEST_USER.id,
      });

      await issueResolvers.Mutation.issueCreate(
        null,
        {
          input: {
            stateId: DEFAULT_WORKFLOW_STATES[0].id,
            teamId: TEST_TEAM.id,
            title: 'Test issue',
          },
        },
        ctx as never,
      );

      // Allow fire-and-forget promises to settle
      await vi.waitFor(() =>
        expect(ctx.prisma.notificationSubscription.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            create: expect.objectContaining({ userId: TEST_USER.id }),
          }),
        ),
      );
    });

    it('notifies and subscribes the assignee when different from creator', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.team.update.mockResolvedValue({ ...TEST_TEAM, issueCount: 1 });
      ctx.prisma.issue.create.mockResolvedValue({
        ...TEST_ISSUE,
        assigneeId: TEST_USER_2.id,
      });
      ctx.prisma.issueLabelAssignment.deleteMany.mockResolvedValue({
        count: 0,
      });
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });
      // assigneeId must resolve to an org member — see validateReferences.
      ctx.prisma.organizationMember.findUnique.mockResolvedValue({
        organizationId: TEST_ORG.id,
        role: 'member',
        userId: TEST_USER_2.id,
      });
      ctx.prisma.notificationSubscription.findUnique.mockResolvedValue(null);
      ctx.prisma.notificationSubscription.create.mockResolvedValue({
        active: true,
        issueId: TEST_ISSUE.id,
        userId: TEST_USER_2.id,
      });
      ctx.prisma.notification.create.mockResolvedValue({
        actorId: TEST_USER.id,
        createdAt: new Date(),
        data: {},
        id: 'notif-1',
        issueId: TEST_ISSUE.id,
        organizationId: TEST_ISSUE.organizationId,
        read: false,
        readAt: null,
        snoozedUntilAt: null,
        type: 'ISSUE_ASSIGNED',
        updatedAt: new Date(),
        userId: TEST_USER_2.id,
      });

      await issueResolvers.Mutation.issueCreate(
        null,
        {
          input: {
            assigneeId: TEST_USER_2.id,
            stateId: DEFAULT_WORKFLOW_STATES[0].id,
            teamId: TEST_TEAM.id,
            title: 'Test issue',
          },
        },
        ctx as never,
      );

      await vi.waitFor(() =>
        expect(ctx.prisma.notification.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              type: 'ISSUE_ASSIGNED',
              userId: TEST_USER_2.id,
            }),
          }),
        ),
      );
    });

    it('does not notify the assignee when they are the creator', async () => {
      ctx.prisma.team.update.mockResolvedValue({ ...TEST_TEAM, issueCount: 1 });
      ctx.prisma.issue.create.mockResolvedValue({
        ...TEST_ISSUE,
        assigneeId: TEST_USER.id,
      });
      ctx.prisma.issueLabelAssignment.deleteMany.mockResolvedValue({
        count: 0,
      });
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });
      // assigneeId must resolve to an org member — see validateReferences.
      ctx.prisma.organizationMember.findUnique.mockResolvedValue({
        organizationId: TEST_ORG.id,
        role: 'member',
        userId: TEST_USER.id,
      });
      ctx.prisma.notificationSubscription.findUnique.mockResolvedValue(null);
      ctx.prisma.notificationSubscription.create.mockResolvedValue({
        active: true,
        issueId: TEST_ISSUE.id,
        userId: TEST_USER.id,
      });

      await issueResolvers.Mutation.issueCreate(
        null,
        {
          input: {
            assigneeId: TEST_USER.id, // same as ctx.userId
            stateId: DEFAULT_WORKFLOW_STATES[0].id,
            teamId: TEST_TEAM.id,
            title: 'Test issue',
          },
        },
        ctx as never,
      );

      // Notification should NOT have been created (self-assignment)
      await vi.waitFor(() => expect(ctx.prisma.notification.create).not.toHaveBeenCalled());
    });

    it('throws UNAUTHENTICATED when not logged in', async () => {
      ctx = createMockContext({ orgId: null, userId: null });

      await expect(
        issueResolvers.Mutation.issueCreate(
          null,
          { input: { teamId: TEST_TEAM.id, title: 'Test' } },
          ctx as never,
        ),
      ).rejects.toThrow(GraphQLError);
    });
  });

  // ── Mutation.issueUpdate ──────────────────────────────────────────────────

  describe('Mutation.issueUpdate', () => {
    it('updates an issue', async () => {
      const updated = { ...TEST_ISSUE, title: 'Updated' };
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.issue.update.mockResolvedValue(updated);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });

      const result = await issueResolvers.Mutation.issueUpdate(
        null,
        { id: TEST_ISSUE.id, input: { title: 'Updated' } },
        ctx as never,
      );

      expect(result.success).toBe(true);
      expect(result.issue?.title).toBe('Updated');
    });

    describe('team move side effects', () => {
      const OPS = '00000000-0000-0000-0000-0000000000d4';
      const OLD_CYCLE = '00000000-0000-0000-0000-0000000000c1';
      const OLD_STATE = TEST_ISSUE.stateId;

      async function move() {
        const before = { ...TEST_ISSUE, cycleId: OLD_CYCLE };
        const after = {
          ...TEST_ISSUE,
          cycleId: null,
          identifier: 'OPS-7',
          stateId: 'ops-state',
          teamId: OPS,
        };
        ctx.prisma.issue.findUnique.mockResolvedValue(before);
        ctx.prisma.issue.count.mockResolvedValue(0);
        ctx.prisma.issue.update.mockResolvedValue(after);
        ctx.prisma.team.findFirst.mockResolvedValue({ id: OPS });
        ctx.prisma.team.update.mockResolvedValue({
          defaultIssueStateId: 'ops-state',
          issueCount: 7,
          key: 'OPS',
        });
        ctx.prisma.workflowState.findUnique.mockResolvedValue({ name: 'Todo', type: 'unstarted' });
        ctx.prisma.workflowState.findMany.mockResolvedValue([
          { id: 'ops-state', name: 'Todo', type: 'unstarted' },
        ]);
        ctx.prisma.workflowState.findFirst.mockResolvedValue({ teamId: OPS, type: 'unstarted' });
        ctx.prisma.teamMembership.findUnique.mockResolvedValue({
          team: { organizationId: TEST_ORG.id },
          teamId: TEST_TEAM.id,
          userId: TEST_USER.id,
        });
        const activity = vi
          .spyOn(ctx.services.issueActivity, 'createMany')
          .mockResolvedValue(undefined as never);
        const status = vi
          .spyOn(ctx.services.notification, 'createForStatusChanges')
          .mockResolvedValue(undefined as never);
        const webhook = vi.spyOn(ctx.services.webhook, 'dispatchEvents');
        const result = await issueResolvers.Mutation.issueUpdate(
          null,
          { id: TEST_ISSUE.id, input: { teamId: OPS } },
          ctx as never,
        );
        return { activity, result, status, webhook };
      }

      it('records team, status and cycle activity from the returned row', async () => {
        const { activity } = await move();
        const entries = activity.mock.calls[0][0] as unknown as Array<Record<string, unknown>>;
        const byField = Object.fromEntries(entries.map(e => [e.field, e]));
        expect(byField.teamId).toMatchObject({ newValue: 'OPS-7', oldValue: 'ENG-1' });
        expect(byField.stateId).toMatchObject({ newValue: 'ops-state', oldValue: OLD_STATE });
        expect(byField.cycleId).toMatchObject({ oldValue: OLD_CYCLE });
        expect(byField.cycleId?.newValue).toBeUndefined();
      });

      it('notifies the implicit status change', async () => {
        const { status } = await move();
        expect(status).toHaveBeenCalledWith(TEST_ORG.id, TEST_USER.id, [
          expect.objectContaining({ newStatus: 'ops-state', oldStatus: OLD_STATE }),
        ]);
      });

      it('dispatches the webhook to the destination team AND the team it left', async () => {
        const { webhook } = await move();
        await vi.waitFor(() => expect(webhook).toHaveBeenCalledTimes(1));
        const items = webhook.mock.calls[0][2];
        expect(items).toHaveLength(2);
        expect(items.some(i => i.teamId === OPS && !i.teamScopedOnly)).toBe(true);
        expect(items.some(i => i.teamId === TEST_TEAM.id && i.teamScopedOnly)).toBe(true);
      });

      it('sends the team the issue LEFT only a redacted "moved out" event, never the post-move row', async () => {
        const { webhook } = await move();
        await vi.waitFor(() => expect(webhook).toHaveBeenCalledTimes(1));
        const items = webhook.mock.calls[0][2];
        const payload = items.find(i => i.teamScopedOnly)?.data as Record<string, unknown>;
        expect(payload).toEqual({
          id: TEST_ISSUE.id,
          identifier: TEST_ISSUE.identifier,
          movedOut: true,
          organizationId: TEST_ORG.id,
          teamId: TEST_TEAM.id,
        });
        // Nothing of the destination may leak to the old team's subscriber.
        expect(JSON.stringify(payload)).not.toContain('OPS-7');
        expect(payload).not.toHaveProperty('stateId');
        // The destination (and org-wide) hook still gets the full row.
        expect(items.find(i => i.teamId === OPS)?.data).toMatchObject({
          identifier: 'OPS-7',
          teamId: OPS,
        });
      });

      it('a move into a PRIVATE team sends org-wide hooks the redacted event, not the row', async () => {
        vi.spyOn(ctx.services.webhook, 'isTeamPrivate').mockResolvedValue(true);
        const { webhook } = await move();
        await vi.waitFor(() => expect(webhook).toHaveBeenCalledTimes(1));
        const oldTeam = webhook.mock.calls[0][2].find(i => i.teamId === TEST_TEAM.id);
        // Not scoped-only: org-wide hooks must still learn the issue left.
        expect(oldTeam?.teamScopedOnly).toBe(false);
        expect(oldTeam?.data).toMatchObject({ movedOut: true });
      });

      it('reports the labels dropped by the move', async () => {
        ctx.prisma.issueLabelAssignment.findMany.mockResolvedValue([
          { label: { name: 'eng-only', teamId: TEST_TEAM.id }, labelId: 'l1' },
        ]);
        const { result } = await move();
        expect(result.droppedLabelNames).toEqual(['eng-only']);
      });
    });

    it('re-checks access inside the write transaction against the locked row', async () => {
      // Pre-read says the issue is in TEST_TEAM (caller is a member); by the
      // time the row lock is granted a concurrent move put it in another team
      // the caller is NOT a member of. The authorize hook must see that and abort.
      ctx.prisma.issue.findUnique
        .mockResolvedValueOnce(TEST_ISSUE) // resolver pre-read
        .mockResolvedValue({ ...TEST_ISSUE, teamId: 'moved-away-team' }); // under the lock
      ctx.prisma.teamMembership.findUnique.mockImplementation(
        async ({ where }: { where: { teamId_userId: { teamId: string } } }) =>
          where.teamId_userId.teamId === TEST_ISSUE.teamId
            ? { team: { organizationId: TEST_ORG.id } }
            : null,
      );
      await expect(
        issueResolvers.Mutation.issueUpdate(
          null,
          { id: TEST_ISSUE.id, input: { title: 'x' } },
          ctx as never,
        ),
      ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(ctx.prisma.issue.update).not.toHaveBeenCalled();
    });

    it('auto-subscribes the actor on any update', async () => {
      const updated = { ...TEST_ISSUE, title: 'Updated' };
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.issue.update.mockResolvedValue(updated);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });

      await issueResolvers.Mutation.issueUpdate(
        null,
        { id: TEST_ISSUE.id, input: { title: 'Updated' } },
        ctx as never,
      );

      await vi.waitFor(() =>
        expect(ctx.prisma.notificationSubscription.createMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: [expect.objectContaining({ issueId: TEST_ISSUE.id, userId: TEST_USER.id })],
          }),
        ),
      );
    });

    it('notifies and subscribes the new assignee when assigneeId changes', async () => {
      const issueWithoutAssignee = { ...TEST_ISSUE, assigneeId: null };
      const updated = { ...TEST_ISSUE, assigneeId: TEST_USER_2.id };
      ctx.prisma.issue.findUnique.mockResolvedValue(issueWithoutAssignee);
      ctx.prisma.issue.update.mockResolvedValue(updated);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });
      // assigneeId must resolve to an org member — see validateReferences.
      ctx.prisma.organizationMember.findUnique.mockResolvedValue({
        organizationId: TEST_ORG.id,
        role: 'member',
        userId: TEST_USER_2.id,
      });

      await issueResolvers.Mutation.issueUpdate(
        null,
        { id: TEST_ISSUE.id, input: { assigneeId: TEST_USER_2.id } },
        ctx as never,
      );

      await vi.waitFor(() =>
        expect(ctx.prisma.notification.createManyAndReturn).toHaveBeenCalledWith({
          data: [expect.objectContaining({ type: 'ISSUE_ASSIGNED', userId: TEST_USER_2.id })],
        }),
      );
    });

    it('notifies subscribers when stateId changes', async () => {
      const newStateId = DEFAULT_WORKFLOW_STATES[1].id;
      const updated = { ...TEST_ISSUE, stateId: newStateId };
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.issue.update.mockResolvedValue(updated);
      // update() now validates stateId belongs to the same team — the
      // workflowState lookup must return a same-team match for the
      // mutation to pass through to the cascade/notification path.
      ctx.prisma.workflowState.findFirst.mockResolvedValue({ teamId: TEST_TEAM.id });
      ctx.prisma.team.findUnique.mockResolvedValue({
        autoCloseChildIssues: false,
        autoCloseParentIssues: false,
      });
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });
      // Subscriber list (excluding the actor who made the change)
      ctx.prisma.notificationSubscription.findMany.mockResolvedValue([
        { issueId: TEST_ISSUE.id, userId: TEST_USER_2.id },
      ]);

      await issueResolvers.Mutation.issueUpdate(
        null,
        { id: TEST_ISSUE.id, input: { stateId: newStateId } },
        ctx as never,
      );

      await vi.waitFor(() =>
        expect(ctx.prisma.notification.createManyAndReturn).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.arrayContaining([
              expect.objectContaining({ type: 'ISSUE_STATUS_CHANGED' }),
            ]),
          }),
        ),
      );
    });

    it('resolves a human identifier, in any case, through the org-scoped identifier lookup', async () => {
      ctx.prisma.issue.findFirst.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        isOwner: false,
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_ISSUE.teamId,
        userId: TEST_USER.id,
      });

      const result = await issueResolvers.Query.issue(null, { id: 'eng-1' }, ctx as never);

      expect(result).toEqual(TEST_ISSUE);
      // Never reaches `findUnique`, whose uuid column cast rejects the identifier.
      expect(ctx.prisma.issue.findUnique).not.toHaveBeenCalled();
      expect(ctx.prisma.issue.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [{ identifier: 'ENG-1' }, { previousIdentifiers: { has: 'ENG-1' } }],
            organizationId: TEST_ORG.id,
          }),
        }),
      );
    });

    it('throws NOT_FOUND when issue does not exist', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(null);
      ctx.prisma.issue.findFirst.mockResolvedValue(null);

      await expect(
        issueResolvers.Mutation.issueUpdate(
          null,
          { id: 'bad-id', input: { title: 'x' } },
          ctx as never,
        ),
      ).rejects.toThrow(GraphQLError);
    });

    it('throws NOT_FOUND when issue belongs to different org', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue({
        ...TEST_ISSUE,
        organizationId: 'other-org',
      });

      await expect(
        issueResolvers.Mutation.issueUpdate(null, { id: TEST_ISSUE.id, input: {} }, ctx as never),
      ).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } });
    });
  });

  describe('Mutation.issueReactionAdd', () => {
    it('answers BAD_USER_INPUT for an over-long emoji instead of an internal error', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });
      await testAuthGuard(
        issueResolvers.Mutation.issueReactionAdd,
        { emoji: 'x'.repeat(33), issueId: TEST_ISSUE.id },
        ctx,
        'BAD_USER_INPUT',
      );
    });
  });

  describe('Mutation.issuesBulkUpdate', () => {
    const member = {
      team: { organizationId: TEST_ORG.id },
      teamId: TEST_TEAM.id,
      userId: TEST_USER.id,
    };

    it('refuses more ids than the bulk cap before reading any of them', async () => {
      const ids = Array.from({ length: 201 }, (_, i) => `id-${i}`);
      await testAuthGuard(
        issueResolvers.Mutation.issuesBulkUpdate,
        { ids, input: { priority: 1 } },
        ctx,
        'BAD_USER_INPUT',
      );
      expect(ctx.prisma.issue.findMany).not.toHaveBeenCalled();
    });

    it('gives every changed row the side effects of a single update, batched', async () => {
      const before = { ...TEST_ISSUE, labelAssignments: [] };
      const rows = ['a', 'b'].map(id => ({ ...before, id, priority: 1 }));
      ctx.prisma.issue.findMany.mockResolvedValue(rows);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue(member);
      ctx.prisma.teamMembership.findMany.mockResolvedValue([member]);
      vi.spyOn(ctx.services.issue, 'bulkUpdate').mockResolvedValue({
        changes: rows.map(after => ({ after, before: { ...before, id: after.id } })),
        issues: rows,
      } as never);
      const activity = vi
        .spyOn(ctx.services.issueActivity, 'createMany')
        .mockResolvedValue({ count: 2 });
      const webhook = vi.spyOn(ctx.services.webhook, 'dispatchEvents');
      const automation = vi
        .spyOn(ctx.services.automation, 'evaluateForIssues')
        .mockResolvedValue(undefined);

      await issueResolvers.Mutation.issuesBulkUpdate(
        null,
        { ids: ['a', 'b'], input: { priority: 1 } },
        ctx as never,
      );

      await vi.waitFor(() => expect(webhook).toHaveBeenCalledTimes(1));
      expect(webhook.mock.calls[0][2]).toHaveLength(2);
      expect(activity).toHaveBeenCalledTimes(1);
      expect(activity.mock.calls[0][0].map(a => a.issueId)).toEqual(['a', 'b']);
      expect(automation).toHaveBeenCalledTimes(1);
      expect(automation.mock.calls[0][1].map(e => e.issue.id)).toEqual(['a', 'b']);
      expect(automation.mock.calls[0][1][0].changes).toEqual({
        priority: { newValue: 1, oldValue: TEST_ISSUE.priority },
      });
    });
  });

  describe('linking to a parent the caller cannot see', () => {
    const HIDDEN = {
      ...TEST_ISSUE,
      id: '00000000-0000-4000-8000-0000000000f1',
      teamId: 'private-team',
    };

    beforeEach(() => {
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.issue.findMany.mockImplementation(
        async ({ where }: { where: { id: { in: string[] } } }) =>
          [HIDDEN, TEST_ISSUE].filter(i => where.id.in.includes(i.id)),
      );
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
      });
      ctx.prisma.teamMembership.findMany.mockResolvedValue([
        { team: { organizationId: TEST_ORG.id }, teamId: TEST_TEAM.id, userId: TEST_USER.id },
      ]);
      ctx.prisma.team.findMany.mockResolvedValue([PRIVATE_TEAM]);
    });

    const input = { parentId: HIDDEN.id };
    it.each([
      [
        'issueCreate',
        () =>
          issueResolvers.Mutation.issueCreate(
            null,
            { input: { ...input, teamId: TEST_TEAM.id, title: 't' } },
            ctx as never,
          ),
      ],
      [
        'issueUpdate',
        () => issueResolvers.Mutation.issueUpdate(null, { id: TEST_ISSUE.id, input }, ctx as never),
      ],
      [
        'issuesBulkUpdate',
        () =>
          issueResolvers.Mutation.issuesBulkUpdate(
            null,
            { ids: [TEST_ISSUE.id], input },
            ctx as never,
          ),
      ],
    ])('%s answers as if the parent did not exist', async (_name, run) => {
      const create = vi.spyOn(ctx.services.issue, 'create');
      const update = vi.spyOn(ctx.services.issue, 'update');
      const bulk = vi.spyOn(ctx.services.issue, 'bulkUpdate');
      await expect(run()).rejects.toMatchObject({
        extensions: { code: 'BAD_USER_INPUT' },
        message: expect.stringContaining('parentId'),
      });
      for (const write of [create, update, bulk]) {
        expect(write).not.toHaveBeenCalled();
      }
    });
  });

  // ── Mutation.issueArchive / issueUnarchive ────────────────────────────────

  describe('Mutation.issueArchive', () => {
    it('archives an issue', async () => {
      const archived = { ...TEST_ISSUE, archivedAt: new Date() };
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.issue.update.mockResolvedValue(archived);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });

      const result = await issueResolvers.Mutation.issueArchive(
        null,
        { id: TEST_ISSUE.id },
        ctx as never,
      );

      expect(result.success).toBe(true);
      expect(result.issue?.archivedAt).not.toBeNull();
    });
  });

  describe('Mutation.issueUnarchive', () => {
    it('unarchives an issue', async () => {
      const archivedIssue = { ...TEST_ISSUE, archivedAt: new Date() };
      ctx.prisma.issue.findUnique.mockResolvedValue(archivedIssue);
      ctx.prisma.issue.update.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });

      const result = await issueResolvers.Mutation.issueUnarchive(
        null,
        { id: TEST_ISSUE.id },
        ctx as never,
      );

      expect(result.success).toBe(true);
      expect(result.issue?.archivedAt).toBeNull();
    });
  });

  // ── Mutation.issueDelete ──────────────────────────────────────────────────

  describe('Mutation.issueDelete', () => {
    it('deletes an issue', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.issue.delete.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });

      const result = await issueResolvers.Mutation.issueDelete(
        null,
        { id: TEST_ISSUE.id },
        ctx as never,
      );

      expect(result.success).toBe(true);
    });
  });

  // ── Query.issue ───────────────────────────────────────────────────────────

  describe('Query.issue', () => {
    it('returns an issue by id', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        isOwner: false,
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_ISSUE.teamId,
        userId: TEST_USER.id,
      });

      const result = await issueResolvers.Query.issue(null, { id: TEST_ISSUE.id }, ctx as never);

      expect(result).toEqual(TEST_ISSUE);
    });

    it('resolves a human identifier (ENG-1) through the org-scoped identifier lookup', async () => {
      ctx.prisma.issue.findFirst.mockResolvedValue(TEST_ISSUE);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        isOwner: false,
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_ISSUE.teamId,
        userId: TEST_USER.id,
      });

      const result = await issueResolvers.Query.issue(null, { id: 'ENG-1' }, ctx as never);

      expect(result).toEqual(TEST_ISSUE);
      // Never reaches `findUnique`, whose uuid column cast rejects the identifier.
      expect(ctx.prisma.issue.findUnique).not.toHaveBeenCalled();
      expect(ctx.prisma.issue.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [{ identifier: 'ENG-1' }, { previousIdentifiers: { has: 'ENG-1' } }],
            organizationId: TEST_ORG.id,
          }),
        }),
      );
    });

    it('throws NOT_FOUND when issue does not exist', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue(null);
      ctx.prisma.issue.findFirst.mockResolvedValue(null);

      await expect(
        issueResolvers.Query.issue(null, { id: 'missing' }, ctx as never),
      ).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } });
    });

    it('throws NOT_FOUND for cross-org access', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue({
        ...TEST_ISSUE,
        organizationId: 'other-org',
      });

      await expect(
        issueResolvers.Query.issue(null, { id: TEST_ISSUE.id }, ctx as never),
      ).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } });
    });

    it('answers a hidden issue exactly like one that does not exist', async () => {
      ctx.prisma.team.findMany.mockResolvedValue([
        { id: TEST_ISSUE.teamId, memberships: [], organizationId: TEST_ORG.id },
      ]);
      ctx.prisma.teamMemberRole.findMany.mockResolvedValue([]);
      const ask = async (found: object | null) => {
        ctx.prisma.issue.findFirst.mockResolvedValue(found);
        return issueResolvers.Query.issue(null, { id: 'PRV-1' }, ctx as never).catch(
          (e: { extensions: object; message: string }) => [e.message, e.extensions],
        );
      };
      const hidden = await ask(TEST_ISSUE);
      expect(hidden).toEqual(['Issue not found', { code: 'NOT_FOUND' }]);
      expect(hidden).toEqual(await ask(null));
    });

    it('throws FORBIDDEN when a guest requests an issue they neither created nor are assigned to', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue({
        ...TEST_ISSUE,
        assigneeId: TEST_USER_2.id,
        creatorId: TEST_USER_2.id,
      });
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        isOwner: false,
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_ISSUE.teamId,
        userId: TEST_USER.id,
      });
      ctx.prisma.teamMemberRole.findUnique.mockResolvedValue({ role: 'guest' });

      await expect(
        issueResolvers.Query.issue(null, { id: TEST_ISSUE.id }, ctx as never),
      ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    });

    it('allows a guest to read an issue they created', async () => {
      ctx.prisma.issue.findUnique.mockResolvedValue({
        ...TEST_ISSUE,
        assigneeId: null,
        creatorId: TEST_USER.id,
      });
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        isOwner: false,
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_ISSUE.teamId,
        userId: TEST_USER.id,
      });
      ctx.prisma.teamMemberRole.findUnique.mockResolvedValue({ role: 'guest' });

      const result = await issueResolvers.Query.issue(null, { id: TEST_ISSUE.id }, ctx as never);

      expect(result.id).toBe(TEST_ISSUE.id);
    });
  });

  // ── Query.issues ──────────────────────────────────────────────────────────

  describe('Query.issues', () => {
    it('returns a connection with edges, nodes, and totalCount', async () => {
      ctx.prisma.issue.findMany.mockResolvedValue([TEST_ISSUE]);
      ctx.prisma.issue.count.mockResolvedValue(1);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        isOwner: false,
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });

      const result = await issueResolvers.Query.issues(
        null,
        { filter: { teamId: TEST_TEAM.id }, first: 50 },
        ctx as never,
      );

      expect(result.nodes).toHaveLength(1);
      expect(result.edges).toHaveLength(1);
      expect(result.totalCount).toBe(1);
      expect(result.edges[0].cursor).toBe(TEST_ISSUE.id);
    });

    it('throws BAD_USER_INPUT when teamId filter is missing', async () => {
      await expect(
        issueResolvers.Query.issues(null, { first: 50 }, ctx as never),
      ).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    });

    it('filters by teamId when provided in filter', async () => {
      ctx.prisma.issue.findMany.mockResolvedValue([]);
      ctx.prisma.issue.count.mockResolvedValue(0);
      ctx.prisma.teamMembership.findUnique.mockResolvedValue({
        isOwner: false,
        team: { organizationId: TEST_ORG.id },
        teamId: TEST_TEAM.id,
        userId: TEST_USER.id,
      });

      await issueResolvers.Query.issues(
        null,
        { filter: { teamId: TEST_TEAM.id }, first: 50 },
        ctx as never,
      );

      expect(ctx.prisma.issue.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ teamId: TEST_TEAM.id }),
        }),
      );
    });
  });

  // ── Issue field resolvers ────────────────────────────────────────────────

  describe('Issue.parent', () => {
    it('returns null when the parent belongs to a different org', async () => {
      // Issue.parent now resolves via the batched issueById DataLoader,
      // which fetches via findMany rather than a per-row findUnique.
      ctx.prisma.issue.findMany.mockResolvedValue([
        {
          ...TEST_ISSUE,
          id: 'parent-1',
          organizationId: 'other-org',
        },
      ]);

      const result = await issueResolvers.Issue.parent(
        { ...TEST_ISSUE, parentId: 'parent-1' } as never,
        {},
        ctx as never,
      );

      expect(result).toBeNull();
    });

    it('returns the parent when it belongs to the same org', async () => {
      const parent = { ...TEST_ISSUE, id: 'parent-1' };
      ctx.prisma.issue.findMany.mockResolvedValue([parent]);
      ctx.prisma.teamMembership.findMany.mockResolvedValue([
        { team: { organizationId: TEST_ORG.id }, teamId: parent.teamId, userId: TEST_USER.id },
      ]);
      ctx.prisma.teamMemberRole.findMany.mockResolvedValue([]);

      const result = await issueResolvers.Issue.parent(
        { ...TEST_ISSUE, parentId: 'parent-1' } as never,
        {},
        ctx as never,
      );

      expect(result).toEqual(parent);
    });

    it('returns null when the parent is in a private team the caller is not in', async () => {
      const parent = { ...TEST_ISSUE, id: 'parent-1', teamId: 'private-team' };
      ctx.prisma.issue.findMany.mockResolvedValue([parent]);
      ctx.prisma.team.findMany.mockResolvedValue([PRIVATE_TEAM]);

      expect(
        await issueResolvers.Issue.parent(
          { ...TEST_ISSUE, parentId: 'parent-1' } as never,
          {},
          ctx as never,
        ),
      ).toBeNull();
    });
  });

  describe('Issue.children', () => {
    it('scopes the children lookup to the issue own organizationId', async () => {
      ctx.prisma.issue.findMany.mockResolvedValue([]);
      ctx.prisma.teamMembership.findMany.mockResolvedValue([]);
      ctx.prisma.teamMemberRole.findMany.mockResolvedValue([]);

      await issueResolvers.Issue.children(TEST_ISSUE as never, {}, ctx as never);

      expect(ctx.prisma.issue.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ organizationId: TEST_ISSUE.organizationId }),
        }),
      );
    });

    it('narrows to children the caller may see (guest own work, no private team), against the batched result', async () => {
      const own = {
        ...TEST_ISSUE,
        assigneeId: TEST_USER.id,
        creatorId: null,
        id: 'child-own',
        parentId: TEST_ISSUE.id,
      };
      const other = {
        ...TEST_ISSUE,
        assigneeId: TEST_USER_2.id,
        creatorId: null,
        id: 'child-other',
        parentId: TEST_ISSUE.id,
      };
      const hidden = { ...own, id: 'child-hidden', teamId: 'private-team' };
      ctx.prisma.issue.findMany.mockResolvedValue([own, other, hidden]);
      ctx.prisma.team.findMany.mockResolvedValue([PRIVATE_TEAM]);
      ctx.prisma.teamMembership.findMany.mockResolvedValue([
        { team: { organizationId: TEST_ORG.id }, teamId: TEST_ISSUE.teamId, userId: TEST_USER.id },
      ]);
      ctx.prisma.teamMemberRole.findMany.mockResolvedValue([
        {
          role: 'guest',
          team: { organizationId: TEST_ORG.id },
          teamId: TEST_ISSUE.teamId,
          userId: TEST_USER.id,
        },
      ]);

      const result = await issueResolvers.Issue.children(TEST_ISSUE as never, {}, ctx as never);

      expect(result).toEqual([own]);
      // The base fetch is batched — one findMany call regardless of the
      // guest filter applied afterwards in memory.
      expect(ctx.prisma.issue.findMany).toHaveBeenCalledTimes(1);
      expect(ctx.prisma.teamMembership.findUnique).not.toHaveBeenCalled();
      expect(ctx.prisma.teamMemberRole.findUnique).not.toHaveBeenCalled();
    });

    it('resolves visibility once for many issues', async () => {
      ctx.prisma.issue.findMany.mockResolvedValue([]);
      ctx.prisma.teamMembership.findMany.mockResolvedValue([]);
      ctx.prisma.teamMemberRole.findMany.mockResolvedValue([]);

      await Promise.all(
        ['a', 'b', 'c'].map(id =>
          issueResolvers.Issue.children({ ...TEST_ISSUE, id } as never, {}, ctx as never),
        ),
      );

      expect(ctx.prisma.team.findMany).toHaveBeenCalledTimes(1);
      expect(ctx.prisma.teamMemberRole.findMany).toHaveBeenCalledTimes(1);
      expect(ctx.prisma.teamMembership.findUnique).not.toHaveBeenCalled();
    });
  });
});
