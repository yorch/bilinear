import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CycleSelect } from './cycle-select';
import { ProjectSelect } from './project-select';

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string, params?: { number?: number }) =>
    params?.number === undefined ? key : `${key}#${params.number}`,
}));
vi.mock('@/hooks/use-formatters', () => ({
  useFormatters: () => ({ formatDate: (v: Date) => v.toISOString().slice(0, 10) }),
}));
const cycle = { endsAt: '2020-01-02', id: 'c1', name: null, number: 7, startsAt: '2020-01-01' };
const project = { color: '', icon: null, id: 'p1', name: 'Apollo' };
vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({
    cycleStore: { findById: () => cycle, findByTeamId: () => [cycle] },
    projectStore: { all: [project], findById: () => project },
  }),
}));

const cases = [
  {
    name: 'CycleSelect',
    option: 'cycles.defaultName#7',
    trigger: 'properties.cycle.setCycle',
    ui: (forceOpen: boolean, onChange: () => void) => (
      <CycleSelect forceOpen={forceOpen} onChange={onChange} teamId="t1" value={null} />
    ),
  },
  {
    name: 'ProjectSelect',
    option: 'Apollo',
    trigger: 'properties.project.setProject',
    ui: (forceOpen: boolean, onChange: () => void) => (
      <ProjectSelect forceOpen={forceOpen} onChange={onChange} value={null} />
    ),
  },
];

describe.each(cases)('$name', ({ option, trigger, ui }) => {
  it('opens on click while no shortcut is forcing it, and picks an option', () => {
    const onChange = vi.fn();
    render(ui(false, onChange));
    expect(screen.queryByText(option)).toBeNull();
    fireEvent.click(screen.getByTitle(trigger));
    fireEvent.click(screen.getByText(option));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('opens by itself when a shortcut forces it', () => {
    render(ui(true, vi.fn()));
    expect(screen.getByText(option)).toBeInTheDocument();
  });
});
