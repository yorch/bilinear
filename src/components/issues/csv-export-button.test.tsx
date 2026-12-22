import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CsvExportButton } from './csv-export-button';

const downloadCsv = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/csv-export', async importActual => ({
  ...(await importActual<typeof import('@/lib/csv-export')>()),
  downloadCsv,
}));

it('neutralises formulas in every user-controlled cell and leaves numbers alone', () => {
  render(
    <CsvExportButton
      customFields={
        [
          { id: 'text', name: '=HEADER()', type: 'text' },
          { id: 'num', name: 'Score', type: 'number' },
        ] as never
      }
      cyclesById={new Map([['c', { name: '+cycle', number: 1 }]])}
      getCustomFieldValue={(_issue, id) => (id === 'num' ? -5 : '-2+3')}
      issues={[
        {
          cycleId: 'c',
          estimate: 3,
          id: 'i',
          identifier: 'ENG-1',
          labels: [
            { color: '', id: 'l1', name: '@label' },
            { color: '', id: 'l2', name: 'two' },
          ],
          priority: 0,
          projectId: 'p',
          stateId: 's',
          title: '=1+1',
        },
      ]}
      projectsById={new Map([['p', { name: '@project' }]])}
      states={[]}
      stem="x"
      users={[]}
    />,
  );
  fireEvent.click(screen.getByRole('button'));
  const csv = downloadCsv.mock.calls[0]?.[1] as string;
  for (const cell of ["'=HEADER()", "'=1+1", "'+cycle", "'@project", `"'@label, two"`, "'-2+3"]) {
    expect(csv).toContain(cell);
  }
  expect(csv.endsWith(',-5')).toBe(true);
});
