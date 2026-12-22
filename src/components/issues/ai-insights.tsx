'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from '@/hooks/use-translations';
import { gql } from '@/lib/graphql';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { IssueLink } from './issue-link';

interface AiInsightsProps {
  issueId: string;
}

interface DuplicateIssue {
  id: string;
  identifier: string;
  title: string;
}

const buttonClass = cn(
  'shrink-0 rounded-md border border-border px-2 py-1 text-xs font-medium',
  'text-brand hover:bg-brand-subtle disabled:opacity-50',
  'dark:text-brand dark:hover:bg-brand-subtle',
);

export function AiInsights({ issueId }: AiInsightsProps) {
  const t = useTranslations();
  const [available, setAvailable] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);
  const [findingDuplicates, setFindingDuplicates] = useState(false);
  const [duplicates, setDuplicates] = useState<DuplicateIssue[] | null>(null);

  // Probe AI availability when the issue changes; reset all state so results
  // from a previous issue never leak into the newly selected one. The effect
  // body only calls setters, so Biome flags issueId as redundant — but the
  // effect must re-run on every issue change, hence the dependency.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run on issue change
  useEffect(() => {
    setAvailable(false);
    setSummarizing(false);
    setSummary(null);
    setFindingDuplicates(false);
    setDuplicates(null);

    gql('query AiAvailable { aiAvailable }')
      .then(res => {
        if (res.errors?.length) {
          setAvailable(false);
          return;
        }
        setAvailable(Boolean((res.data as { aiAvailable?: boolean })?.aiAvailable));
      })
      .catch(() => setAvailable(false));
  }, [issueId]);

  const failureText = (errors: unknown[], fallbackKey: string) => {
    const { extensions } = errors[0] as { extensions?: { code?: string } };
    return t(extensions?.code === 'RATELIMITED' ? 'issueDetail.ai.limitReached' : fallbackKey);
  };

  const handleSummarize = async () => {
    setSummarizing(true);
    try {
      const res = await gql(
        'mutation AiSummarizeIssue($issueId: ID!) { aiSummarizeIssue(issueId: $issueId) { success summary } }',
        { issueId },
      );
      if (res.errors?.length) {
        toast.error(failureText(res.errors, 'issueDetail.ai.couldNotSummarize'));
        return;
      }
      const result = (res.data as { aiSummarizeIssue?: { summary?: string } })?.aiSummarizeIssue;
      setSummary(result?.summary ?? '');
    } catch {
      toast.error(t('issueDetail.ai.couldNotSummarize'));
    } finally {
      setSummarizing(false);
    }
  };

  const handleFindDuplicates = async () => {
    setFindingDuplicates(true);
    try {
      const res = await gql(
        'mutation AiFindDuplicateIssues($issueId: ID!) { aiFindDuplicateIssues(issueId: $issueId) { success duplicates { id identifier title } } }',
        { issueId },
      );
      if (res.errors?.length) {
        toast.error(failureText(res.errors, 'issueDetail.ai.couldNotFindDuplicates'));
        return;
      }
      const result = (res.data as { aiFindDuplicateIssues?: { duplicates?: DuplicateIssue[] } })
        ?.aiFindDuplicateIssues;
      setDuplicates(result?.duplicates ?? []);
    } catch {
      toast.error(t('issueDetail.ai.couldNotFindDuplicates'));
    } finally {
      setFindingDuplicates(false);
    }
  };

  if (!available) {
    return null;
  }

  return (
    <div className="mt-6">
      <p className="mb-1 text-xs font-medium text-muted-foreground">{t('issueDetail.ai.title')}</p>
      <div className="flex items-center gap-2">
        <button
          className={buttonClass}
          disabled={summarizing}
          onClick={handleSummarize}
          title={t('issueDetail.ai.summarizeTitle')}
          type="button"
        >
          {summarizing ? '…' : `✨ ${t('issueDetail.ai.summarize')}`}
        </button>
        <button
          className={buttonClass}
          disabled={findingDuplicates}
          onClick={handleFindDuplicates}
          title={t('issueDetail.ai.findDuplicatesTitle')}
          type="button"
        >
          {findingDuplicates ? '…' : `🔍 ${t('issueDetail.ai.findDuplicates')}`}
        </button>
      </div>

      {summary !== null && (
        <div className="mt-2 rounded-md bg-muted p-3 text-sm text-foreground-secondary">
          {summary}
        </div>
      )}

      {duplicates !== null &&
        (duplicates.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">
            {t('issueDetail.ai.noDuplicatesFound')}
          </p>
        ) : (
          <ul className="mt-2 space-y-1">
            {duplicates.map(dup => (
              <li className="flex items-center text-sm" key={dup.id}>
                <IssueLink identifier={dup.identifier} issueId={dup.id} title={dup.title} />
              </li>
            ))}
          </ul>
        ))}
    </div>
  );
}
