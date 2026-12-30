import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UsageTrackingCard } from './usage-tracking-card';

const refetch = vi.fn();
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-retryable-fetch', () => ({
  useRetryableFetch: () => ({ data: true }),
}));
vi.mock('@/components/settings/use-settings-editor', () => ({
  useSettingsEditor: () => ({
    cause: new Error('boom'),
    change: vi.fn(),
    error: true,
    refetch,
    settings: [],
  }),
}));

describe('UsageTrackingCard', () => {
  afterEach(cleanup);

  it('offers a retry when the setting could not be read', () => {
    render(<UsageTrackingCard />);
    expect(screen.getByText('boom')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }));
    expect(refetch).toHaveBeenCalled();
  });
});
