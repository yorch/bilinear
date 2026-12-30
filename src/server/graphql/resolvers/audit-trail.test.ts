import { describe, expect, it, vi } from 'vitest';
import type { GraphQLContext } from '../context';
import { auditLogResolvers } from './audit-log';
import { githubResolvers } from './github';
import { importResolvers } from './import';
import { organizationResolvers } from './organization';
import { roadmapResolvers } from './roadmap';
import { slackResolvers } from './slack';
import { teamResolvers } from './team';
import { teamMembershipResolvers } from './team-membership';

const SECRET = 'whsec_super_secret_value_0123456789abcdef';

function ctx(over: Record<string, unknown> = {}) {
  const log = vi.fn().mockResolvedValue(undefined);
  const services = {
    auditLog: {
      exportCsv: vi.fn().mockResolvedValue({ csv: 'x', rows: 3, truncated: true }),
      findByOrg: vi.fn(),
      log,
    },
    github: {
      findByOrg: vi.fn().mockResolvedValue({ id: 'gh-1', webhookSecret: SECRET }),
      rotateWebhookSecret: vi.fn().mockResolvedValue({ id: 'gh-1' }),
    },
  };
  return {
    ctx: {
      clientIp: '10.0.0.1',
      orgId: 'org-1',
      orgRole: 'admin',
      services,
      userId: 'user-1',
      ...over,
    } as unknown as GraphQLContext,
    log,
    services,
  };
}

describe('audit entries for secret-bearing and export operations', () => {
  it('githubRevealWebhookSecret is audited without recording the secret', async () => {
    const { ctx: c, log } = ctx();
    const res = await githubResolvers.Mutation.githubRevealWebhookSecret(undefined, undefined, c);
    expect(res.webhookSecret).toBe(SECRET);
    expect(log).toHaveBeenCalledTimes(1);
    const entry = log.mock.calls[0]?.[0];
    expect(entry).toMatchObject({
      action: 'github.webhook_secret_revealed',
      orgId: 'org-1',
      resourceId: 'gh-1',
      userId: 'user-1',
    });
    expect(JSON.stringify(entry)).not.toContain(SECRET);
  });

  it('githubRotateWebhookSecret is audited without recording the new secret', async () => {
    const { ctx: c, log } = ctx();
    const res = await githubResolvers.Mutation.githubRotateWebhookSecret(
      undefined,
      { newSecret: null },
      c,
    );
    expect(res.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
    const entry = log.mock.calls[0]?.[0];
    expect(entry.action).toBe('github.webhook_secret_rotated');
    expect(entry.metadata).toEqual({ generated: true });
    expect(JSON.stringify(entry)).not.toContain(res.webhookSecret as string);

    log.mockClear();
    const supplied = 'x'.repeat(24);
    await githubResolvers.Mutation.githubRotateWebhookSecret(undefined, { newSecret: supplied }, c);
    expect(JSON.stringify(log.mock.calls[0]?.[0])).not.toContain(supplied);
  });

  it('a failed reveal writes no audit entry', async () => {
    const { ctx: c, log, services } = ctx();
    services.github.findByOrg.mockResolvedValue(null);
    await expect(
      githubResolvers.Mutation.githubRevealWebhookSecret(undefined, undefined, c),
    ).rejects.toThrow();
    expect(log).not.toHaveBeenCalled();
  });

  it('auditLogExport records who exported, filters and row count (not content)', async () => {
    const { ctx: c, log } = ctx();
    await auditLogResolvers.Query.auditLogExport(
      undefined,
      { filter: { action: 'issue.created', orgId: 'x' } },
      c,
    );
    const entry = log.mock.calls[0]?.[0];
    expect(entry).toMatchObject({ action: 'audit_log.exported', orgId: 'org-1', userId: 'user-1' });
    expect(entry.metadata).toMatchObject({
      filterAction: 'issue.created',
      rows: 3,
      truncated: true,
    });
    expect(JSON.stringify(entry)).not.toContain('"csv"');
  });

  it('auditLogs maps a malformed cursor to BAD_USER_INPUT, not an internal error', async () => {
    const { ctx: c, services } = ctx();
    const { InvalidCursorError } = await import('../../lib/created-at-cursor');
    services.auditLog.findByOrg.mockRejectedValue(new InvalidCursorError());
    await expect(
      auditLogResolvers.Query.auditLogs(
        undefined,
        { filter: { cursor: '2026-01-01T00:00:00Z|notauuid', orgId: 'x' } },
        c,
      ),
    ).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });
});

describe('audit entries for admin actions that change who can see or reach what', () => {
  const TEAM = { id: 'team-1', organizationId: 'org-1', private: false };
  const MEMBERSHIP = {
    id: 'tm-1',
    isOwner: false,
    team: { organizationId: 'org-1' },
    teamId: 'team-1',
    userId: 'user-2',
  };
  const PASSWORD = 'roadmap-password-0123456789';

  function adminCtx() {
    const log = vi.fn().mockResolvedValue(undefined);
    const sync = { id: BigInt(1) };
    const services = {
      auditLog: { log },
      cycle: { autoCreateUpcomingCycles: vi.fn().mockResolvedValue([]) },
      github: { disconnect: vi.fn().mockResolvedValue(undefined) },
      import: { exportData: vi.fn().mockResolvedValue({ issues: [{ title: 'secret plan' }] }) },
      organization: {
        getUrlKey: vi.fn().mockResolvedValue('acme'),
        isMember: vi.fn().mockResolvedValue(true),
      },
      project: {
        findById: vi.fn().mockResolvedValue({ id: 'p-1', organizationId: 'org-1' }),
        setRoadmapVisible: vi.fn().mockResolvedValue({ id: 'p-1', roadmapVisible: true }),
      },
      roadmap: {
        upsert: vi.fn().mockResolvedValue({
          enabled: true,
          id: 'rm-1',
          passwordHash: 'hashed-value',
          slug: 'public',
        }),
      },
      slack: {
        disconnect: vi.fn().mockResolvedValue(undefined),
        setDefaultTeam: vi.fn().mockResolvedValue({ id: 'sl-1' }),
      },
      sync: {
        createSyncAction: vi.fn().mockResolvedValue(sync),
        getLastSyncId: vi.fn().mockResolvedValue(BigInt(1)),
      },
      team: {
        addMember: vi.fn().mockResolvedValue({ ...MEMBERSHIP, isOwner: true }),
        findById: vi.fn().mockResolvedValue(TEAM),
        findMembershipWithTeam: vi.fn().mockResolvedValue(MEMBERSHIP),
        removeMember: vi.fn().mockResolvedValue(undefined),
        update: vi.fn().mockResolvedValue({ team: { ...TEAM, private: true } }),
        updateMembership: vi.fn().mockResolvedValue(MEMBERSHIP),
      },
    };
    const c = {
      clientIp: '10.0.0.1',
      orgId: 'org-1',
      orgRole: 'admin',
      prisma: {
        organization: { update: vi.fn().mockResolvedValue({ aiEnabled: false, id: 'org-1' }) },
        project: { findMany: vi.fn().mockResolvedValue([]) },
      },
      services,
      userId: 'user-1',
    } as unknown as GraphQLContext;
    return { ctx: c, log, services };
  }

  // biome-ignore lint/suspicious/noExplicitAny: resolver signatures vary per mutation
  type Run = (c: GraphQLContext) => any;
  const cases: [string, Run, Record<string, unknown>][] = [
    [
      'organizationExport',
      c => importResolvers.Query.organizationExport(undefined, { teamId: 'team-1' }, c),
      {
        action: 'organization.exported',
        metadata: { teamId: 'team-1' },
        resourceId: 'org-1',
        resourceType: 'Organization',
      },
    ],
    [
      'teamMembershipCreate',
      c =>
        teamMembershipResolvers.Mutation.teamMembershipCreate(
          undefined,
          { input: { isOwner: true, role: 'member', teamId: 'team-1', userId: 'user-2' } },
          c,
        ),
      {
        action: 'team.member_added',
        metadata: { isOwner: true, role: 'member', targetUserId: 'user-2', teamId: 'team-1' },
        resourceId: 'tm-1',
      },
    ],
    [
      'teamMembershipUpdate',
      c =>
        teamMembershipResolvers.Mutation.teamMembershipUpdate(
          undefined,
          { id: 'tm-1', input: { role: 'guest' } },
          c,
        ),
      {
        action: 'team.member_role_changed',
        metadata: { role: 'guest', targetUserId: 'user-2', teamId: 'team-1' },
        resourceId: 'tm-1',
      },
    ],
    [
      'teamMembershipDelete',
      c => teamMembershipResolvers.Mutation.teamMembershipDelete(undefined, { id: 'tm-1' }, c),
      {
        action: 'team.member_removed',
        metadata: { self: false, targetUserId: 'user-2', teamId: 'team-1' },
        resourceId: 'tm-1',
      },
    ],
    [
      'teamUpdate',
      c =>
        teamResolvers.Mutation.teamUpdate(undefined, { id: 'team-1', input: { private: true } }, c),
      {
        action: 'team.updated',
        metadata: { changed: ['private'], previousPrivate: false, private: true },
        resourceId: 'team-1',
      },
    ],
    [
      'aiSettingsUpdate',
      c => organizationResolvers.Mutation.aiSettingsUpdate(undefined, { enabled: false }, c),
      {
        action: 'organization.ai_settings_updated',
        metadata: { enabled: false },
        resourceId: 'org-1',
      },
    ],
    [
      'slackDisconnect',
      c => slackResolvers.Mutation.slackDisconnect(undefined, undefined, c),
      { action: 'slack.disconnected', resourceType: 'SlackIntegration' },
    ],
    [
      'slackSetDefaultTeam',
      c => slackResolvers.Mutation.slackSetDefaultTeam(undefined, { teamId: 'team-1' }, c),
      { action: 'slack.default_team_changed', metadata: { teamId: 'team-1' } },
    ],
    [
      'githubDisconnect',
      c => githubResolvers.Mutation.githubDisconnect(undefined, undefined, c),
      { action: 'github.disconnected', resourceType: 'GitHubIntegration' },
    ],
    [
      'publicRoadmapUpsert',
      c =>
        roadmapResolvers.Mutation.publicRoadmapUpsert(
          undefined,
          { input: { enabled: true, password: PASSWORD } },
          c,
        ),
      {
        action: 'roadmap.updated',
        metadata: {
          changed: ['enabled', 'password'],
          enabled: true,
          hasPassword: true,
          slug: 'public',
        },
        resourceId: 'rm-1',
      },
    ],
  ];

  it.each(cases)('%s writes one entry naming the actor', async (_name, run, expected) => {
    const { ctx: c, log } = adminCtx();
    await run(c);
    expect(log).toHaveBeenCalledTimes(1);
    const entry = log.mock.calls[0]?.[0];
    expect(entry).toMatchObject({
      ipAddress: '10.0.0.1',
      orgId: 'org-1',
      userId: 'user-1',
      ...expected,
    });
    // Neither the exported content nor a password (or its hash) is recorded.
    const text = JSON.stringify(entry);
    expect(text).not.toContain('secret plan');
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain('hashed-value');
  });

  it('teamMembershipUpdate does not audit a reorder of one’s own row', async () => {
    const { ctx: c, log, services } = adminCtx();
    services.team.findMembershipWithTeam.mockResolvedValue({ ...MEMBERSHIP, userId: 'user-1' });
    await teamMembershipResolvers.Mutation.teamMembershipUpdate(
      undefined,
      { id: 'tm-1', input: { sortOrder: 3 } },
      c,
    );
    expect(log).not.toHaveBeenCalled();
  });
});
