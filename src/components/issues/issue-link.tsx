'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { isUnsavedIdentifier } from '@/lib/identifiers';
import { buildIssueHref } from '@/lib/issue-nav';
import { cn } from '@/lib/utils';

interface IssueLinkProps {
  identifier: string;
  issueId: string;
  title: string;
  titleClassName?: string;
}

/**
 * Identifier + title of a related issue, linking to it. Fills the remaining
 * width of a flex row and truncates the title.
 */
export function IssueLink({ identifier, issueId, title, titleClassName }: IssueLinkProps) {
  const { workspace } = useParams<{ workspace: string }>();
  const content = (
    <>
      <span className="shrink-0 font-mono text-xs text-muted-foreground">{identifier}</span>
      <span className={cn('truncate text-foreground-secondary', titleClassName)}>{title}</span>
    </>
  );
  // An optimistic row the server has not confirmed yet has no page to open.
  if (isUnsavedIdentifier(identifier)) {
    return <span className="flex min-w-0 flex-1 items-center gap-2">{content}</span>;
  }
  return (
    <Link
      className="flex min-w-0 flex-1 items-center gap-2 rounded hover:underline"
      href={buildIssueHref(workspace, issueId)}
    >
      {content}
    </Link>
  );
}
