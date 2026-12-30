import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testAuthGuard } from '@/test/auth-guard-helper';
import { createMockContext, type MockGraphQLContext } from '@/test/context-mock';
import { TEST_ORG, TEST_USER } from '@/test/fixtures';
import { createCalendarFeedToken } from '../../lib/calendar-feed-token';
import { githubResolvers } from './github';
import { organizationResolvers } from './organization';
import { platformAdminResolvers } from './platform-admin';
import { samlResolvers } from './saml';
import { scimResolvers } from './scim';
import { userResolvers } from './user';
import { webhookResolvers } from './webhook';

// Which mutations an impersonated session, an API key and an SSO session may
// not reach. Each would turn a limited credential into a broader or longer one.

const OTHER_ORG_ID = '00000000-0000-4000-8000-0000000000f2';
const SAML_INPUT = { idpEntityId: 'x', idpSsoUrl: 'https://idp.example.com/sso' };

// biome-ignore lint/suspicious/noExplicitAny: resolver signatures vary per mutation
type Case = [string, (parent: any, args: any, ctx: any) => unknown, object];
const org = organizationResolvers.Mutation;

const CREATE: Case = [
  'organizationCreate',
  org.organizationCreate,
  { input: { name: 'X', urlKey: 'x-corp' } },
];
const ACCEPT: Case = ['organizationInviteAccept', org.organizationInviteAccept, { token: 't' }];
const SWITCH: Case = [
  'organizationSwitch',
  org.organizationSwitch,
  { organizationId: OTHER_ORG_ID },
];
const LEAVE: Case = ['organizationLeave', org.organizationLeave, {}];
const CREDENTIALS: Case[] = [
  ['apiTokenCreate', userResolvers.Mutation.apiTokenCreate, { label: 'k' }],
  ['userCalendarFeedTokenRotate', userResolvers.Mutation.userCalendarFeedTokenRotate, {}],
  ['samlConfigurationSave', samlResolvers.Mutation.samlConfigurationSave, { input: SAML_INPUT }],
  ['samlConfigurationDelete', samlResolvers.Mutation.samlConfigurationDelete, {}],
  ['scimTokenCreate', scimResolvers.Mutation.scimTokenCreate, { label: 'k' }],
];

function expectNoWrites(ctx: MockGraphQLContext) {
  const { prisma } = ctx;
  for (const write of [
    prisma.organization.create,
    prisma.organizationMember.create,
    prisma.organizationMember.delete,
    prisma.organizationInvite.updateMany,
    prisma.authToken.create,
    prisma.authToken.updateMany,
    prisma.user.update,
    prisma.samlConfiguration.upsert,
    prisma.samlConfiguration.deleteMany,
    prisma.scimToken.create,
    prisma.webhook.create,
    prisma.webhook.update,
    prisma.gitHubIntegration.update,
    prisma.organizationInvite.create,
    prisma.organizationMember.update,
  ]) {
    expect(write).not.toHaveBeenCalled();
  }
}

describe('limited sessions', () => {
  let ctx: MockGraphQLContext;

  beforeEach(() => {
    ctx = createMockContext();
    // The lookups that would let the mutation through if the guard were gone.
    ctx.prisma.organizationMember.findFirst.mockResolvedValue({
      organization: { ...TEST_ORG, id: OTHER_ORG_ID },
      role: 'member',
    });
    ctx.prisma.user.findUnique.mockResolvedValue({ ...TEST_USER, isPlatformAdmin: true });
  });

  it.each([
    CREATE,
    ACCEPT,
    SWITCH,
    LEAVE,
    ...CREDENTIALS,
    [
      'webhookCreate',
      webhookResolvers.Mutation.webhookCreate,
      { input: { events: ['Issue'], name: 'w', url: 'https://example.com' } },
    ] as Case,
    ['webhookUpdate', webhookResolvers.Mutation.webhookUpdate, { id: 'w', input: { name: 'n' } }],
    ['webhookRotateSecret', webhookResolvers.Mutation.webhookRotateSecret, { id: 'w' }],
    ['githubRevealWebhookSecret', githubResolvers.Mutation.githubRevealWebhookSecret, {}],
    ['githubRotateWebhookSecret', githubResolvers.Mutation.githubRotateWebhookSecret, {}],
    [
      'organizationInviteCreate',
      org.organizationInviteCreate,
      { email: 'new@example.com', role: 'member' },
    ],
    [
      'organizationMemberUpdateRole',
      org.organizationMemberUpdateRole,
      { role: 'admin', userId: 'u' },
    ],
    ['organizationMemberRemove', org.organizationMemberRemove, { userId: 'u' }],
  ])('refuses %s while impersonating', async (_name, resolver, args) => {
    await testAuthGuard(resolver, args, { ...ctx, impersonatorId: 'admin-1' }, 'FORBIDDEN');
    expectNoWrites(ctx);
  });

  it.each([
    CREATE,
    ACCEPT,
    SWITCH,
    LEAVE,
    ...CREDENTIALS,
    ['apiTokenRevoke', userResolvers.Mutation.apiTokenRevoke, { id: 'k' }] as Case,
    ['scimTokenRevoke', scimResolvers.Mutation.scimTokenRevoke, { id: 'k' }] as Case,
    ['webhookRotateSecret', webhookResolvers.Mutation.webhookRotateSecret, { id: 'w' }] as Case,
    ['githubRevealWebhookSecret', githubResolvers.Mutation.githubRevealWebhookSecret, {}] as Case,
    ['githubRotateWebhookSecret', githubResolvers.Mutation.githubRotateWebhookSecret, {}] as Case,
    [
      'organizationInviteCreate',
      org.organizationInviteCreate,
      { email: 'new@example.com', role: 'member' },
    ] as Case,
  ])('refuses %s to an API key', async (_name, resolver, args) => {
    await testAuthGuard(resolver, args, { ...ctx, apiKeyScopes: ['read', 'write'] }, 'FORBIDDEN');
    expectNoWrites(ctx);
  });

  it.each([CREATE, ACCEPT, SWITCH])(
    'refuses %s to an SSO session',
    async (_name, resolver, args) => {
      await testAuthGuard(resolver, args, { ...ctx, ssoOrgId: TEST_ORG.id }, 'FORBIDDEN');
      expectNoWrites(ctx);
    },
  );

  it('keeps an SSO session org-less and marked after it leaves its workspace', async () => {
    const membership = {
      id: 'm',
      organizationId: TEST_ORG.id,
      role: 'member',
      userId: TEST_USER.id,
    };
    ctx.prisma.organizationMember.findUnique.mockResolvedValue(membership);
    ctx.prisma.organizationMember.delete.mockResolvedValue(membership);
    ctx.prisma.organizationMember.findFirst.mockResolvedValue(null);
    const reissue = vi.spyOn(ctx.services.auth, 'reissueTokens');
    await org.organizationLeave(null, {}, { ...ctx, ssoOrgId: TEST_ORG.id } as never);
    expect(reissue).toHaveBeenCalledWith(TEST_USER.id, null, TEST_ORG.id);
  });

  it('does not list a person’s other workspaces to an SSO session', async () => {
    ctx.prisma.organizationMember.findMany.mockResolvedValue([
      { organization: TEST_ORG, role: 'member' },
      { organization: { ...TEST_ORG, id: OTHER_ORG_ID }, role: 'owner' },
    ]);
    const list = (extra: object) =>
      organizationResolvers.Query.viewerOrganizations(null, {}, { ...ctx, ...extra } as never);
    expect((await list({ ssoOrgId: TEST_ORG.id })).map(o => o.id)).toEqual([TEST_ORG.id]);
    // An SSO session can mint a key, so the key must not see more than it could.
    expect((await list({ apiKeyScopes: ['read'] })).map(o => o.id)).toEqual([TEST_ORG.id]);
    expect(await list({})).toHaveLength(2);

    // What hides "Create workspace" from someone who would be refused.
    const { sessionBound } = organizationResolvers.ViewerOrganization;
    expect(sessionBound({}, {}, { ...ctx, ssoOrgId: TEST_ORG.id } as never)).toBe(true);
    expect(sessionBound({}, {}, ctx as never)).toBe(false);
  });

  describe('account-wide state', () => {
    const rename = (extra: object) =>
      userResolvers.Mutation.userUpdateProfile(null, { input: { name: 'New' } }, {
        ...ctx,
        ...extra,
      } as never);

    it.each([
      ['an SSO session', { ssoOrgId: TEST_ORG.id }],
      ['an API key', { apiKeyScopes: ['write'] }],
    ])('refuses a profile edit from %s that other workspaces would see', async (_l, extra) => {
      await expect(rename(extra)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(ctx.prisma.user.update).not.toHaveBeenCalled();
    });

    it('refuses to switch off email that other workspaces send', async () => {
      const mute = (extra: object) =>
        userResolvers.Mutation.userUpdateNotificationPreferences(
          null,
          { emailNotificationsEnabled: false },
          { ...ctx, ...extra } as never,
        );
      await expect(mute({ ssoOrgId: TEST_ORG.id })).rejects.toMatchObject({
        extensions: { code: 'FORBIDDEN' },
      });
      expect(ctx.prisma.user.update).not.toHaveBeenCalled();
      ctx.prisma.user.update.mockResolvedValue(TEST_USER);
      expect((await mute({})).success).toBe(true);
    });

    it('allows it when there is no other workspace', async () => {
      ctx.prisma.organizationMember.findFirst.mockResolvedValue(null);
      ctx.prisma.organizationMember.findMany.mockResolvedValue([]);
      ctx.prisma.user.update.mockResolvedValue({ ...TEST_USER, name: 'New' });
      expect((await rename({ ssoOrgId: TEST_ORG.id })).success).toBe(true);
    });

    it('scopes a calendar feed minted over SSO to that org', async () => {
      ctx.prisma.user.findUnique.mockResolvedValue({ ...TEST_USER, calendarFeedToken: null });
      ctx.prisma.user.update.mockResolvedValue(TEST_USER);
      await userResolvers.Mutation.userCalendarFeedTokenRotate(null, {}, {
        ...ctx,
        ssoOrgId: TEST_ORG.id,
      } as never);
      const token = ctx.prisma.user.update.mock.calls[0]?.[0].data.calendarFeedToken as string;
      expect(token).toContain(TEST_ORG.id.replaceAll('-', ''));
    });

    it('reveals a feed URL only when it covers no more than the session does', () => {
      const url = (calendarFeedToken: string, extra: object) =>
        userResolvers.User.calendarFeedUrl({ ...TEST_USER, calendarFeedToken } as never, {}, {
          ...ctx,
          ...extra,
        } as never);
      const everything = createCalendarFeedToken(null);
      expect(url(everything, {})).toContain(everything);
      expect(url(everything, { ssoOrgId: TEST_ORG.id })).toBeNull();
      expect(url(everything, { impersonatorId: 'admin-1' })).toBeNull();
      const scoped = createCalendarFeedToken(TEST_ORG.id);
      expect(url(scoped, { ssoOrgId: TEST_ORG.id })).toContain(scoped);
      expect(url(createCalendarFeedToken(OTHER_ORG_ID), { ssoOrgId: TEST_ORG.id })).toBeNull();
    });
  });
});

describe('SAML configuration', () => {
  const as = (orgRole: string) => {
    const ctx = createMockContext({ orgRole });
    ctx.prisma.samlConfiguration.findUnique.mockResolvedValue({ id: 's', idpCert: 'c' });
    ctx.prisma.samlConfiguration.upsert.mockResolvedValue({ id: 's' });
    ctx.prisma.samlConfiguration.deleteMany.mockResolvedValue({ count: 1 });
    return ctx;
  };
  const { samlConfigurationDelete, samlConfigurationSave } = samlResolvers.Mutation;

  // Whoever controls the identity provider can sign in as the owner.
  it.each(['admin', 'member', 'guest'])('cannot be changed by an %s', async role => {
    const ctx = as(role);
    await testAuthGuard(samlConfigurationSave, { input: SAML_INPUT }, ctx, 'FORBIDDEN');
    await testAuthGuard(samlConfigurationDelete, {}, ctx, 'FORBIDDEN');
    expectNoWrites(ctx);
  });

  it('can be changed by an owner, and read by an admin but no lower', async () => {
    const owner = as('owner');
    const saved = await samlConfigurationSave(null, { input: SAML_INPUT }, owner as never);
    expect(saved?.success).toBe(true);
    expect((await samlConfigurationDelete(null, {}, owner as never))?.success).toBe(true);
    const read = samlResolvers.Query.samlConfiguration;
    expect(await read(null, {}, as('admin') as never)).toMatchObject({ id: 's' });
    await testAuthGuard(read, {}, as('member'), 'FORBIDDEN');
  });
});

describe('platform-admin resolvers', () => {
  const args = { id: OTHER_ORG_ID, isPlatformAdmin: true, limits: {}, reason: null };
  // `impersonationState` is the banner every impersonated session reads.
  const fields = [
    ...Object.entries(platformAdminResolvers.Mutation),
    ...Object.entries(platformAdminResolvers.Query).filter(([n]) => n !== 'impersonationState'),
  ] as unknown as Case[];

  function guarded(isPlatformAdmin: boolean) {
    const ctx = createMockContext();
    ctx.prisma.user.findUnique.mockResolvedValue({ ...TEST_USER, isPlatformAdmin });
    return ctx;
  }

  function expectUntouched(ctx: MockGraphQLContext) {
    expect(ctx.prisma.user.update).not.toHaveBeenCalled();
    expect(ctx.prisma.organization.update).not.toHaveBeenCalled();
    expect(ctx.prisma.organization.findMany).not.toHaveBeenCalled();
    expect(ctx.prisma.user.findMany).not.toHaveBeenCalled();
  }

  it.each(fields)('%s refuses a workspace owner who is not a platform admin', async (_n, fn) => {
    const ctx = guarded(false);
    await testAuthGuard(fn, args, ctx, 'FORBIDDEN');
    expectUntouched(ctx);
  });

  it.each(fields)('%s refuses an impersonated platform admin', async (_n, fn) => {
    const ctx = guarded(true);
    await testAuthGuard(fn, args, { ...ctx, impersonatorId: 'admin-1' }, 'FORBIDDEN');
    expectUntouched(ctx);
  });
});
