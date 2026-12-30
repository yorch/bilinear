import type { PrismaClient } from '../../generated/prisma';

/**
 * Who may be assigned an issue: any member of its organization, the rule
 * `IssueService` applies to create and update. Team membership is not required.
 */
export async function isAssignableUser(
  prisma: Pick<PrismaClient, 'organizationMember'>,
  orgId: string,
  userId: string,
): Promise<boolean> {
  const member = await prisma.organizationMember.findUnique({
    select: { userId: true },
    where: { organizationId_userId: { organizationId: orgId, userId } },
  });
  return member !== null;
}
