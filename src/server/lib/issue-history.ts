import { Prisma } from '../../generated/prisma';

/**
 * Issues that count in statistics about past work. Auto-archiving tidies
 * finished work away months later and must not rewrite the history of the cycle
 * or the weeks it was done in; an issue a person archived is left out.
 */
export const COUNTED_IN_HISTORY = {
  OR: [{ archivedAt: null }, { autoArchivedAt: { not: null } }],
  trashed: false,
} satisfies Prisma.IssueWhereInput;

/** {@link COUNTED_IN_HISTORY} for raw SQL over an unaliased `issues`. */
export const COUNTED_IN_HISTORY_SQL = Prisma.sql`(archived_at IS NULL OR auto_archived_at IS NOT NULL) AND trashed = false`;
