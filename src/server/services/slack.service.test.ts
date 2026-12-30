import crypto from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_ORG, TEST_TEAM, TEST_USER } from '../../test/fixtures';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import { SlackService } from './slack.service';

const SIGNING_SECRET = 'shhh-signing-secret';

function signedRequest(body: string, ts = Math.floor(Date.now() / 1000).toString()) {
  const base = `v0:${ts}:${body}`;
  const sig = `v0=${crypto.createHmac('sha256', SIGNING_SECRET).update(base).digest('hex')}`;
  return { sig, ts };
}

describe('SlackService.verifySlashSignature', () => {
  it('accepts a correctly signed, fresh request', () => {
    const body = 'team_id=T1&text=hi';
    const { sig, ts } = signedRequest(body);
    expect(SlackService.verifySlashSignature(body, ts, sig, SIGNING_SECRET)).toBe(true);
  });

  it('rejects a tampered body', () => {
    const { sig, ts } = signedRequest('team_id=T1&text=hi');
    expect(
      SlackService.verifySlashSignature('team_id=T1&text=HACKED', ts, sig, SIGNING_SECRET),
    ).toBe(false);
  });

  it('rejects a stale timestamp (replay)', () => {
    const oldTs = (Math.floor(Date.now() / 1000) - 6000).toString();
    const body = 'team_id=T1';
    const { sig } = signedRequest(body, oldTs);
    expect(SlackService.verifySlashSignature(body, oldTs, sig, SIGNING_SECRET)).toBe(false);
  });

  it('rejects when the signing secret is missing', () => {
    const body = 'team_id=T1';
    const { sig, ts } = signedRequest(body);
    expect(SlackService.verifySlashSignature(body, ts, sig, undefined)).toBe(false);
  });
});

describe('SlackService.handleSlashCommand', () => {
  let prisma: MockPrismaClient;
  let issueService: { create: ReturnType<typeof vi.fn> };
  let svc: SlackService;
  const deps = {
    automation: { evaluateForIssue: vi.fn() },
    sync: { publish: vi.fn(), recordSyncAction: vi.fn() },
    webhook: { dispatchEvent: vi.fn() },
  };

  beforeEach(() => {
    vi.resetAllMocks();
    deps.automation.evaluateForIssue.mockResolvedValue(undefined);
    deps.webhook.dispatchEvent.mockResolvedValue(undefined);
    prisma = createMockPrisma();
    issueService = { create: vi.fn() };
    svc = new SlackService(prisma as never, issueService as never);
  });

  const payload = (text: string) => ({
    command: '/bilinear',
    team_id: 'T-slack',
    text,
    user_name: 'jane',
  });

  it('creates an issue in the default team and confirms in-channel', async () => {
    prisma.slackIntegration.findUnique.mockResolvedValue({
      createdById: TEST_USER.id,
      defaultTeamId: TEST_TEAM.id,
      organizationId: TEST_ORG.id,
      slackTeamId: 'T-slack',
    });
    issueService.create.mockResolvedValue({ identifier: 'ENG-9', title: 'Fix it' });

    const res = await svc.handleSlashCommand(payload('Fix it'), deps);

    expect(issueService.create).toHaveBeenCalledWith(
      TEST_ORG.id,
      TEST_USER.id,
      expect.objectContaining({ teamId: TEST_TEAM.id, title: 'Fix it' }),
      expect.any(Function),
    );
    expect(res.response_type).toBe('in_channel');
    expect(res.text).toContain('ENG-9');
  });

  it('announces the issue: SyncAction inside the create, then publish, webhook and automation', async () => {
    prisma.slackIntegration.findUnique.mockResolvedValue({
      createdById: TEST_USER.id,
      defaultTeamId: TEST_TEAM.id,
      organizationId: TEST_ORG.id,
    });
    const created = { id: 'issue-1', identifier: 'ENG-9', teamId: TEST_TEAM.id, title: 'Fix it' };
    const tx = {};
    let publishedBeforeCommit = true;
    issueService.create.mockImplementation(async (_org, _user, _input, txHook) => {
      await txHook(tx, created);
      publishedBeforeCommit = deps.sync.publish.mock.calls.length > 0;
      return created;
    });
    const recorded = { id: BigInt(1) };
    deps.sync.recordSyncAction.mockResolvedValue(recorded);

    await svc.handleSlashCommand(payload('Fix it'), deps);

    expect(deps.sync.recordSyncAction.mock.calls).toEqual([
      [tx, TEST_ORG.id, 'I', 'Issue', 'issue-1', created],
    ]);
    expect(publishedBeforeCommit).toBe(false);
    expect(deps.sync.publish).toHaveBeenCalledWith(recorded);
    expect(deps.webhook.dispatchEvent).toHaveBeenCalledWith(
      TEST_ORG.id,
      'issue.created',
      created,
      TEST_TEAM.id,
    );
    expect(deps.automation.evaluateForIssue).toHaveBeenCalledWith(
      TEST_ORG.id,
      { issue: created, type: 'issue_created' },
      TEST_USER.id,
    );
  });

  it('does not file into an archived default team', async () => {
    prisma.slackIntegration.findUnique.mockResolvedValue({
      createdById: TEST_USER.id,
      defaultTeam: { archivedAt: new Date() },
      defaultTeamId: TEST_TEAM.id,
      organizationId: TEST_ORG.id,
    });
    const res = await svc.handleSlashCommand(payload('hi'), deps);
    expect(res.text).toMatch(/default team/i);
    expect(issueService.create).not.toHaveBeenCalled();
  });

  it('only routes to an org that is neither suspended nor archived', async () => {
    prisma.slackIntegration.findUnique.mockResolvedValue(null);
    await svc.handleSlashCommand(payload('hi'), deps);
    expect(prisma.slackIntegration.findUnique.mock.calls[0][0].where).toEqual({
      organization: { archivedAt: null, suspendedAt: null },
      slackTeamId: 'T-slack',
    });
  });

  it('returns an error when the workspace is not connected', async () => {
    prisma.slackIntegration.findUnique.mockResolvedValue(null);
    const res = await svc.handleSlashCommand(payload('hi'), deps);
    expect(res.response_type).toBe('ephemeral');
    expect(issueService.create).not.toHaveBeenCalled();
  });

  it('asks for a default team when none is configured', async () => {
    prisma.slackIntegration.findUnique.mockResolvedValue({
      createdById: TEST_USER.id,
      defaultTeamId: null,
      organizationId: TEST_ORG.id,
      slackTeamId: 'T-slack',
    });
    const res = await svc.handleSlashCommand(payload('hi'), deps);
    expect(res.text).toMatch(/default team/i);
    expect(issueService.create).not.toHaveBeenCalled();
  });

  it('rejects an empty title with usage help', async () => {
    prisma.slackIntegration.findUnique.mockResolvedValue({
      createdById: TEST_USER.id,
      defaultTeamId: TEST_TEAM.id,
      organizationId: TEST_ORG.id,
      slackTeamId: 'T-slack',
    });
    const res = await svc.handleSlashCommand(payload('   '), deps);
    expect(res.text).toMatch(/Usage/);
    expect(issueService.create).not.toHaveBeenCalled();
  });
});

describe('SlackService.connect', () => {
  it('moves the row to the new Slack workspace when reconnecting to a different one', async () => {
    const prisma = createMockPrisma();
    prisma.slackIntegration.deleteMany.mockResolvedValue({ count: 0 });
    prisma.slackIntegration.upsert.mockResolvedValue({});
    const service = new SlackService(prisma as never, {} as never);

    await service.connect(TEST_ORG.id, TEST_USER.id, {
      accessToken: 'xoxb-new',
      botUserId: 'B2',
      slackTeamId: 'T-NEW',
      slackTeamName: 'New Workspace',
    });

    const args = prisma.slackIntegration.upsert.mock.calls[0][0];
    expect(args.where).toEqual({ organizationId: TEST_ORG.id });
    // The update branch is the reconnect: it must carry every field create does.
    expect(args.update).toEqual({
      accessToken: 'xoxb-new',
      botUserId: 'B2',
      slackTeamId: 'T-NEW',
      slackTeamName: 'New Workspace',
    });
    expect(args.create).toMatchObject({ slackTeamId: 'T-NEW' });
  });
});
