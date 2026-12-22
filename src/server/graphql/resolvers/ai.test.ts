import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockContext } from '../../../test/context-mock';
import { TEST_ISSUE, TEST_ORG } from '../../../test/fixtures';
import { AiRateLimitedError } from '../../services/ai.service';
import { aiResolvers } from './ai';

const m = aiResolvers.Mutation;

describe('ai mutations', () => {
  const ai = {
    assertEnabled: vi.fn(),
    consumeAllowance: vi.fn(),
    findDuplicates: vi.fn(),
    suggestTitle: vi.fn(),
    summarizeIssue: vi.fn(),
  };
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    vi.resetAllMocks();
    ctx = createMockContext();
    Object.assign(ctx.services, { ai });
    ctx.prisma.issue.findUnique.mockResolvedValue(TEST_ISSUE);
    ctx.prisma.teamMembership.findUnique.mockResolvedValue({
      team: { organizationId: TEST_ORG.id },
    });
  });

  it('every one is refused as RATELIMITED, before the provider is called', async () => {
    ai.consumeAllowance.mockRejectedValue(new AiRateLimitedError());
    const calls = [
      () => m.aiFindDuplicateIssues(null, { issueId: TEST_ISSUE.id }, ctx as never),
      () => m.aiSuggestIssueTitle(null, { description: 'x' }, ctx as never),
      () => m.aiSummarizeIssue(null, { issueId: TEST_ISSUE.id }, ctx as never),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({ extensions: { code: 'RATELIMITED' } });
    }
    expect(ai.consumeAllowance).toHaveBeenCalledWith(ctx.orgId, ctx.userId);
    expect(ai.findDuplicates).not.toHaveBeenCalled();
    expect(ai.suggestTitle).not.toHaveBeenCalled();
    expect(ai.summarizeIssue).not.toHaveBeenCalled();
  });
});
