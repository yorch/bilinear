import { vi } from 'vitest';
import type { PrismaClient } from '../generated/prisma';

type MockModel = {
  aggregate: ReturnType<typeof vi.fn>;
  count: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  createMany: ReturnType<typeof vi.fn>;
  createManyAndReturn: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  deleteMany: ReturnType<typeof vi.fn>;
  findFirst: ReturnType<typeof vi.fn>;
  findMany: ReturnType<typeof vi.fn>;
  findUnique: ReturnType<typeof vi.fn>;
  groupBy: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  updateMany: ReturnType<typeof vi.fn>;
  updateManyAndReturn: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
};

function createMockModel(): MockModel {
  return {
    aggregate: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    createManyAndReturn: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    groupBy: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    updateManyAndReturn: vi.fn(),
    upsert: vi.fn(),
  };
}

export type MockPrismaClient = {
  [K in keyof PrismaClient]: K extends
    | 'auditLogEntry'
    | 'authToken'
    | 'automationRule'
    | 'comment'
    | 'commentReaction'
    | 'customFieldDefinition'
    | 'customFieldValue'
    | 'customView'
    | 'cycle'
    | 'document'
    | 'favorite'
    | 'file'
    | 'gitHubIntegration'
    | 'gitHubPullRequest'
    | 'initiative'
    | 'initiativeProject'
    | 'initiativeUpdate'
    | 'issue'
    | 'issueActivity'
    | 'issueLabel'
    | 'issueReminder'
    | 'issueLabelAssignment'
    | 'issueReaction'
    | 'issueRelation'
    | 'issueTemplate'
    | 'notification'
    | 'notificationSubscription'
    | 'organization'
    | 'organizationInvite'
    | 'organizationMember'
    | 'organizationUrlKeyAlias'
    | 'platformAuditLog'
    | 'project'
    | 'projectMember'
    | 'projectMilestone'
    | 'projectTeam'
    | 'projectUpdate'
    | 'publicRoadmap'
    | 'samlConfiguration'
    | 'setting'
    | 'scimToken'
    | 'slackIntegration'
    | 'syncAction'
    | 'team'
    | 'teamMemberRole'
    | 'teamMembership'
    | 'user'
    | 'webhook'
    | 'webhookDelivery'
    | 'workflowState'
    ? MockModel
    : PrismaClient[K];
} & {
  $queryRaw: ReturnType<typeof vi.fn>;
  $transaction: ReturnType<typeof vi.fn>;
};

export function createMockPrisma(): MockPrismaClient {
  const mock = {
    $queryRaw: vi.fn(),
    $transaction: vi.fn(
      async (arg: ((tx: MockPrismaClient) => Promise<unknown>) | Promise<unknown>[]) => {
        // Prisma supports two call shapes:
        //  - callback form: $transaction(fn) — fn receives the tx client.
        //  - array form: $transaction([p1, p2, ...]) — each element is
        //    already an invoked Prisma promise; resolve them all.
        // By default, the callback form passes the mock itself so the
        // callback uses the same mock.
        if (typeof arg === 'function') {
          return arg(mock as MockPrismaClient);
        }
        return Promise.all(arg);
      },
    ),
    auditLogEntry: createMockModel(),
    authToken: createMockModel(),
    automationRule: createMockModel(),
    comment: createMockModel(),
    commentReaction: createMockModel(),
    customFieldDefinition: createMockModel(),
    customFieldValue: createMockModel(),
    customView: createMockModel(),
    cycle: createMockModel(),
    document: createMockModel(),
    favorite: createMockModel(),
    file: createMockModel(),
    gitHubIntegration: createMockModel(),
    gitHubPullRequest: createMockModel(),
    initiative: createMockModel(),
    initiativeProject: createMockModel(),
    initiativeUpdate: createMockModel(),
    issue: createMockModel(),
    issueActivity: createMockModel(),
    issueLabel: createMockModel(),
    issueLabelAssignment: createMockModel(),
    issueReaction: createMockModel(),
    issueRelation: createMockModel(),
    issueReminder: createMockModel(),
    issueTemplate: createMockModel(),
    notification: createMockModel(),
    notificationSubscription: createMockModel(),
    organization: createMockModel(),
    organizationInvite: createMockModel(),
    organizationMember: createMockModel(),
    organizationUrlKeyAlias: createMockModel(),
    platformAuditLog: createMockModel(),
    // Same reason: every private team a caller is outside of makes the visibility
    // scope look up the projects hidden behind it.
    project: { ...createMockModel(), findMany: vi.fn().mockResolvedValue([]) },
    projectMember: createMockModel(),
    projectMilestone: createMockModel(),
    projectTeam: createMockModel(),
    projectUpdate: createMockModel(),
    publicRoadmap: createMockModel(),
    samlConfiguration: createMockModel(),
    scimToken: createMockModel(),
    // `findMany` defaults to `[]` for this model only. Every service now holds
    // a ConfigService, which loads a whole scope with `setting.findMany` before
    // resolving any knob — so an undefined result (the bare `vi.fn()` default)
    // would crash on iteration in tests that never mention configuration at
    // all. Narrowed to `setting` deliberately: giving every model this default
    // changes what unrelated tests observe.
    setting: { ...createMockModel(), findMany: vi.fn().mockResolvedValue([]) },
    slackIntegration: createMockModel(),
    syncAction: createMockModel(),
    team: createMockModel(),
    teamMemberRole: createMockModel(),
    teamMembership: createMockModel(),
    user: createMockModel(),
    webhook: createMockModel(),
    webhookDelivery: createMockModel(),
    workflowState: createMockModel(),
  } as unknown as MockPrismaClient;

  return mock;
}
