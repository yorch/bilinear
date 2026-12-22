import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BurndownChart } from './burndown-chart';
import { BurnupChart } from './burnup-chart';

vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-formatters', () => ({ useFormatters: () => ({ formatDate: () => 'd' }) }));
vi.mock('./use-chart-width', () => ({ useChartWidth: () => ({ ref: vi.fn(), width: 600 }) }));

const day = (date: string) => ({ completed: 1, date, remaining: 2, scope: 3 });

describe('cycle charts on the first day', () => {
  it.each([
    ['burndown', BurndownChart, 1],
    ['burnup', BurnupChart, 2],
  ])('%s marks a lone point, which a line cannot show', (_name, Chart, marks) => {
    const { container, rerender } = render(<Chart data={[day('2026-03-01')]} />);
    expect(container.querySelectorAll('circle')).toHaveLength(marks);
    rerender(<Chart data={[day('2026-03-01'), day('2026-03-02')]} />);
    expect(container.querySelectorAll('circle')).toHaveLength(0);
  });
});
