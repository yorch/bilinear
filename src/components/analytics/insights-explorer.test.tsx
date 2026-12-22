import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InsightsExplorer } from './insights-explorer';

vi.mock('@/hooks/use-translations', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('@/hooks/use-formatters', () => ({ useFormatters: () => ({ intlLocale: 'en-US' }) }));
const { gqlQuery } = vi.hoisted(() => ({ gqlQuery: vi.fn() }));
vi.mock('@/lib/graphql', () => ({ gqlQuery }));

const data = {
  issueCount: 3,
  rows: [{ issueCount: 3, key: 'a', label: 'Alpha', sampleSize: 3, value: 3 }],
  scanCapped: false,
  totalGroups: 1,
  truncated: false,
};

describe('InsightsExplorer failures', () => {
  afterEach(cleanup);

  it('drops the previous results when the next load fails, and reports a failed views read', async () => {
    let fail = false;
    gqlQuery.mockImplementation((_q: string, _v: unknown, field: string) => {
      if (field === 'customViews') {
        return Promise.reject(new Error('nope'));
      }
      return fail ? Promise.reject(new Error('nope')) : Promise.resolve(data);
    });
    render(<InsightsExplorer />);
    expect((await screen.findAllByText('Alpha')).length).toBeGreaterThan(0);
    expect(screen.getByText('analytics.explorer.failedToLoadViews')).toBeInTheDocument();

    fail = true;
    fireEvent.click(screen.getByText('analytics.explorer.measures.cycleTime'));
    await screen.findByText('analytics.explorer.failedToLoad');
    expect(screen.queryByText('Alpha')).toBeNull();
  });
});
