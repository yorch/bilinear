import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import {
  ACTION_TYPES,
  AutomationInvalidConfigError,
  AutomationRuleNotFoundError,
  AutomationService,
  TRIGGER_TYPES,
} from './automation.service';

describe('AutomationService', () => {
  let prisma: MockPrismaClient;
  let service: AutomationService;
  // biome-ignore lint/suspicious/noExplicitAny: bag of spies
  let deps: Record<string, Record<string, any>>;

  beforeEach(() => {
    prisma = createMockPrisma();
    deps = {
      comment: { create: vi.fn() },
      issue: { update: vi.fn().mockResolvedValue({ cascaded: [], changes: [], issue: {} }) },
      issueActivity: { createMany: vi.fn() },
      notification: {
        autoSubscribeMany: vi.fn(),
        createForIssueAssignments: vi.fn(),
        createForStatusChanges: vi.fn(),
        notifyCommentSubscribers: vi.fn().mockResolvedValue({ count: 0 }),
        notifyMentions: vi.fn().mockResolvedValue([]),
      },
      sync: { createSyncAction: vi.fn(), publish: vi.fn(), recordSyncAction: vi.fn() },
      webhook: {
        dispatchEvent: vi.fn().mockResolvedValue([]),
        dispatchEvents: vi.fn().mockResolvedValue([]),
        isTeamPrivate: vi.fn(),
      },
    };
    service = new AutomationService(prisma as never, deps as never);
  });

  describe('validation', () => {
    it('rejects unknown trigger type at create', async () => {
      await expect(
        service.create({
          actions: [{ config: {}, type: 'set_state' }],
          name: 'Bad',
          organizationId: 'org-1',
          triggerType: 'not_a_real_trigger' as never,
        }),
      ).rejects.toBeInstanceOf(AutomationInvalidConfigError);
    });

    it('rejects unknown action type at create', async () => {
      await expect(
        service.create({
          actions: [{ config: {}, type: 'wat' as never }],
          name: 'Bad',
          organizationId: 'org-1',
          triggerType: 'issue_created',
        }),
      ).rejects.toBeInstanceOf(AutomationInvalidConfigError);
    });

    it('rejects empty actions array', async () => {
      await expect(
        service.create({
          actions: [],
          name: 'Bad',
          organizationId: 'org-1',
          triggerType: 'issue_created',
        }),
      ).rejects.toBeInstanceOf(AutomationInvalidConfigError);
    });

    it('rejects cross-tenant team on create', async () => {
      prisma.team.findFirst.mockResolvedValue(null);
      await expect(
        service.create({
          actions: [{ config: { priority: 1 }, type: 'set_priority' }],
          name: 'cross-tenant',
          organizationId: 'org-1',
          teamId: 'team-from-different-org',
          triggerType: 'issue_created',
        }),
      ).rejects.toBeInstanceOf(AutomationInvalidConfigError);
    });

    it('throws AutomationRuleNotFoundError when updating across orgs', async () => {
      prisma.automationRule.findFirst.mockResolvedValue(null);
      await expect(service.update('rule-1', 'org-2', { enabled: false })).rejects.toBeInstanceOf(
        AutomationRuleNotFoundError,
      );
    });

    it('does not edit a deleted rule', async () => {
      prisma.automationRule.findFirst.mockResolvedValue(null);
      await expect(service.update('rule-1', 'org-1', { name: 'x' })).rejects.toBeInstanceOf(
        AutomationRuleNotFoundError,
      );
      expect(prisma.automationRule.findFirst.mock.calls[0][0].where).toMatchObject({
        archivedAt: null,
      });
    });

    it('makes whoever rewrites the comment its author, and nobody else', async () => {
      const comment = (body: string) => ({ config: { body }, type: 'post_comment' as const });
      prisma.automationRule.findFirst.mockResolvedValue({
        actions: [comment('Thanks!')],
        createdById: 'author-1',
        id: 'rule-1',
      });
      prisma.automationRule.update.mockResolvedValue({});

      await service.update('rule-1', 'org-1', { actions: [comment('I quit')] }, 'editor-1');
      await service.update(
        'rule-1',
        'org-1',
        { actions: [comment('Thanks!')], name: 'x' },
        'editor-1',
      );
      await service.update('rule-1', 'org-1', { enabled: false }, 'editor-1');

      const authors = prisma.automationRule.update.mock.calls.map(c => c[0].data.createdById);
      expect(authors).toEqual(['editor-1', undefined, undefined]);
    });
  });

  describe('introspection', () => {
    it('exposes a stable set of trigger types', () => {
      expect(TRIGGER_TYPES).toContain('issue_created');
      expect(TRIGGER_TYPES).toContain('issue_state_changed');
    });

    it('exposes a stable set of action types', () => {
      expect(ACTION_TYPES).toContain('set_priority');
      expect(ACTION_TYPES).toContain('add_label');
    });
  });

  describe('evaluateForIssue', () => {
    // Cast once via `unknown` so spreads are still allowed; the cast is
    // valid here because Issue's other required fields aren't read by the
    // code under test.
    const issue = {
      assigneeId: null,
      id: 'issue-1',
      organizationId: 'org-1',
      priority: 0,
      stateId: 'state-1',
      teamId: 'team-1',
    } as unknown as import('../../generated/prisma').Issue;

    it('is a no-op when no rules match', async () => {
      prisma.automationRule.findMany.mockResolvedValue([]);
      await service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1');
      expect(deps.issue.update).not.toHaveBeenCalled();
    });

    it('executes set_priority action when trigger and conditions match', async () => {
      prisma.automationRule.findMany.mockResolvedValue([
        {
          actions: [{ config: { priority: 1 }, type: 'set_priority' }],
          conditions: null,
          enabled: true,
          id: 'rule-1',
          triggerConfig: {},
          triggerType: 'issue_created',
        },
      ]);
      prisma.automationRule.update.mockResolvedValue({});

      await service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1');

      expect(deps.issue.update).toHaveBeenCalledWith(
        'issue-1',
        { priority: 1 },
        expect.any(Function),
        expect.anything(),
      );
      expect(prisma.automationRule.update).toHaveBeenCalledWith({
        data: { lastRunAt: expect.any(Date), runCount: { increment: 1 } },
        where: { id: 'rule-1' },
      });
    });

    it('assigns an organization member who is not on the issue team', async () => {
      prisma.automationRule.findMany.mockResolvedValue([
        {
          actions: [{ config: { assigneeId: 'colleague' }, type: 'set_assignee' }],
          conditions: null,
          id: 'r',
          triggerType: 'issue_created',
        },
      ]);
      prisma.automationRule.update.mockResolvedValue({});
      prisma.teamMembership.findFirst.mockResolvedValue(null);
      prisma.organizationMember.findUnique.mockResolvedValue({ userId: 'colleague' });

      await service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1');

      expect(deps.issue.update).toHaveBeenCalledWith(
        'issue-1',
        { assigneeId: 'colleague' },
        expect.any(Function),
        expect.anything(),
      );
    });

    it.each([
      ['a status of another team', 'set_state', { stateId: 'other' }],
      ['an assignee outside the organization', 'set_assignee', { assigneeId: 'outsider' }],
      ['a label the write refuses', 'add_label', { labelId: 'foreign' }],
    ])('does not count a run for %s', async (_l, type, config) => {
      prisma.automationRule.findMany.mockResolvedValue([
        { actions: [{ config, type }], conditions: null, id: 'r', triggerType: 'issue_created' },
      ]);
      prisma.workflowState.findFirst.mockResolvedValue(null);
      prisma.organizationMember.findUnique.mockResolvedValue(null);
      deps.issue.update.mockRejectedValue(new Error('Label not found'));

      await service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1');

      expect(prisma.automationRule.update).not.toHaveBeenCalled();
    });

    it('skips a rule whose stored actions fail validation instead of executing them', async () => {
      prisma.automationRule.findMany.mockResolvedValue([
        {
          // Json column: a bad backfill or hand edit can leave junk here.
          actions: [{ config: { priority: 1 }, type: 'not_a_real_action' }],
          conditions: null,
          enabled: true,
          id: 'rule-bad',
          triggerConfig: {},
          triggerType: 'issue_created',
        },
      ]);

      await expect(
        service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1'),
      ).resolves.toBeUndefined();

      expect(deps.issue.update).not.toHaveBeenCalled();
      expect(prisma.automationRule.update).not.toHaveBeenCalled();
    });

    it('skips rules whose teamId condition does not match the issue', async () => {
      prisma.automationRule.findMany.mockResolvedValue([
        {
          actions: [{ config: { priority: 1 }, type: 'set_priority' }],
          conditions: { teamId: 'team-2' },
          enabled: true,
          id: 'rule-skip',
          triggerConfig: {},
          triggerType: 'issue_created',
        },
      ]);

      await service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1');

      expect(deps.issue.update).not.toHaveBeenCalled();
    });

    it('matches trigger config on state change rules', async () => {
      prisma.automationRule.findMany.mockResolvedValue([
        {
          actions: [{ config: { priority: 1 }, type: 'set_priority' }],
          conditions: null,
          enabled: true,
          id: 'rule-state',
          triggerConfig: { toStateId: 'state-target' },
          triggerType: 'issue_state_changed',
        },
      ]);
      prisma.automationRule.update.mockResolvedValue({});

      // newValue matches → fires
      await service.evaluateForIssue(
        'org-1',
        {
          changes: { stateId: { newValue: 'state-target', oldValue: 'state-other' } },
          issue,
          type: 'issue_state_changed',
        },
        'user-1',
      );
      expect(deps.issue.update).toHaveBeenCalledTimes(1);

      // newValue does not match → does not fire
      deps.issue.update.mockClear();
      await service.evaluateForIssue(
        'org-1',
        {
          changes: { stateId: { newValue: 'state-other', oldValue: 'state-third' } },
          issue,
          type: 'issue_state_changed',
        },
        'user-1',
      );
      expect(deps.issue.update).not.toHaveBeenCalled();
    });

    it('refuses set_state to a workflow state from a different team', async () => {
      prisma.automationRule.findMany.mockResolvedValue([
        {
          actions: [{ config: { stateId: 'state-from-other-team' }, type: 'set_state' }],
          conditions: null,
          enabled: true,
          id: 'rule-cross-team',
          triggerConfig: {},
          triggerType: 'issue_created',
        },
      ]);
      prisma.workflowState.findFirst.mockResolvedValue(null);
      prisma.automationRule.update.mockResolvedValue({});

      await service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1');

      expect(deps.issue.update).not.toHaveBeenCalled();
    });

    const rule = (over: Record<string, unknown>) => ({
      actions: [{ config: { priority: 1 }, type: 'set_priority' }],
      conditions: null,
      createdById: 'author-1',
      enabled: true,
      id: 'rule-x',
      triggerConfig: {},
      triggerType: 'issue_created',
      ...over,
    });

    it('post_comment creates a real comment as the rule author and announces it', async () => {
      const comment = { authorId: 'author-1', body: 'Thanks!', id: 'c1', issueId: issue.id };
      deps.comment.create.mockResolvedValue(comment);
      prisma.automationRule.findMany.mockResolvedValue([
        rule({ actions: [{ config: { body: 'Thanks!' }, type: 'post_comment' }] }),
      ]);

      await service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1');

      expect(deps.comment.create).toHaveBeenCalledWith('author-1', {
        body: 'Thanks!',
        issueId: issue.id,
      });
      expect(deps.sync.createSyncAction).toHaveBeenCalledWith(
        'org-1',
        'I',
        'Comment',
        'c1',
        comment,
      );
      expect(deps.notification.notifyCommentSubscribers).toHaveBeenCalled();
      expect(deps.webhook.dispatchEvent).toHaveBeenCalledWith(
        'org-1',
        'comment.created',
        comment,
        'team-1',
      );
    });

    it('set_state broadcasts the issues its cascade closed, not only its own', async () => {
      const closed = { ...issue, stateId: 'done' };
      const parent = { ...issue, id: 'parent-1', stateId: 'done' };
      deps.sync.recordSyncAction.mockImplementation(
        async (_tx: unknown, _org: string, _a: string, _m: string, id: string) => ({ id }),
      );
      deps.issue.update.mockImplementation(async (_id: string, _input: unknown, hook: never) => {
        await (hook as (tx: unknown, r: unknown) => Promise<void>)(
          {},
          {
            cascaded: [parent],
            issue: closed,
          },
        );
        const changes = [
          { after: closed, before: issue },
          { after: parent, before: { ...parent, stateId: 'state-1' } },
        ];
        return { cascaded: [parent], changes, issue: closed };
      });
      prisma.workflowState.findFirst.mockResolvedValue({ id: 'done' });
      prisma.automationRule.findMany.mockResolvedValue([
        rule({ actions: [{ config: { stateId: 'done' }, type: 'set_state' }] }),
      ]);

      await service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1');

      expect(deps.sync.publish.mock.calls.map(([a]: [{ id: string }]) => a.id)).toEqual([
        'issue-1',
        'parent-1',
      ]);
      expect(deps.issueActivity.createMany.mock.calls[0][0]).toEqual([
        expect.objectContaining({ field: 'stateId', issueId: 'issue-1' }),
        expect.objectContaining({ field: 'stateId', issueId: 'parent-1' }),
      ]);
      // A rule's own writes must not come back as triggers.
      expect(prisma.automationRule.findMany).toHaveBeenCalledTimes(1);
    });

    it('add_label adds to the labels instead of replacing them', async () => {
      prisma.issueLabel.findFirst.mockResolvedValue({ id: 'bug' });
      prisma.automationRule.findMany.mockResolvedValue([
        rule({ actions: [{ config: { labelId: 'bug' }, type: 'add_label' }] }),
      ]);
      await service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1');
      expect(deps.issue.update.mock.calls[0][1]).toEqual({ addLabelIds: ['bug'] });
    });

    it('loads rules once for a batch and keeps each to its own team and trigger', async () => {
      const other = { ...issue, id: 'issue-2', teamId: 'team-2' };
      prisma.automationRule.findMany.mockResolvedValue([rule({ teamId: 'team-2' })]);
      await service.evaluateForIssues(
        'org-1',
        [
          { issue, type: 'issue_created' },
          { issue: other, type: 'issue_created' },
          { issue: other, type: 'comment_created' },
        ],
        null,
      );
      expect(prisma.automationRule.findMany).toHaveBeenCalledTimes(1);
      expect(deps.issue.update.mock.calls.map((c: unknown[]) => c[0])).toEqual(['issue-2']);
    });

    it('refuses conditions it cannot evaluate, on write and when already stored', async () => {
      await expect(
        service.create({
          actions: [{ config: { priority: 1 }, type: 'set_priority' }],
          conditions: { labelId: 'bug' } as never,
          name: 'x',
          organizationId: 'org-1',
          triggerType: 'issue_created',
        }),
      ).rejects.toThrow(AutomationInvalidConfigError);

      prisma.automationRule.findMany.mockResolvedValue([rule({ conditions: { labelId: 'bug' } })]);
      await service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1');
      expect(deps.issue.update).not.toHaveBeenCalled();
    });

    it('never throws — automation failures must not break caller', async () => {
      prisma.automationRule.findMany.mockRejectedValue(new Error('db down'));
      // Should resolve without throwing
      await expect(
        service.evaluateForIssue('org-1', { issue, type: 'issue_created' }, 'user-1'),
      ).resolves.toBeUndefined();
    });
  });
});
