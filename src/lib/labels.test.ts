import { describe, expect, it } from 'vitest';
import { labelsForTeam, pickableLabels } from './labels';

const labels = [
  { id: 'ws', name: 'Zeta', teamId: null },
  { id: 'mine', name: 'Bug', teamId: 't1' },
  { id: 'other', name: 'Bug', teamId: 't2' },
  { archivedAt: '2026-01-01', id: 'old', name: 'Old', teamId: null },
];
const ids = (list: { id: string }[]) => list.map(l => l.id);

describe('pickableLabels', () => {
  it("offers workspace labels and the issue's team's own", () => {
    expect(ids(pickableLabels(labels, ['t1']))).toEqual(['ws', 'mine']);
  });

  it('offers team labels for a selection only when it shares one team', () => {
    expect(ids(pickableLabels(labels, ['t1', 't1']))).toEqual(['ws', 'mine']);
    expect(ids(pickableLabels(labels, ['t1', 't2']))).toEqual(['ws']);
    expect(ids(pickableLabels(labels, [undefined]))).toEqual(['ws']);
  });

  it('keeps a label already applied, whatever its scope', () => {
    expect(ids(pickableLabels(labels, ['t1'], ['other', 'old']))).toEqual([
      'ws',
      'mine',
      'other',
      'old',
    ]);
  });
});

describe('labelsForTeam', () => {
  it('sorts by name', () => {
    expect(ids(labelsForTeam(labels, 't1'))).toEqual(['mine', 'ws']);
  });
});
