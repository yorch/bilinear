import { describe, expect, it } from 'vitest';
import { defaultIssueStateId } from './issue-default-state';

const states = [
  { id: 'tri', type: 'triage' },
  { id: 'back', type: 'backlog' },
  { id: 'todo', type: 'unstarted' },
];

describe('defaultIssueStateId', () => {
  it("prefers the team's configured default", () => {
    expect(defaultIssueStateId({ defaultIssueStateId: 'todo' }, states)).toBe('todo');
  });

  it('falls back to backlog when the default is unset, unknown or archived', () => {
    expect(defaultIssueStateId({ defaultIssueStateId: null }, states)).toBe('back');
    expect(defaultIssueStateId({ defaultIssueStateId: 'gone' }, states)).toBe('back');
    const archived = [...states, { archivedAt: '2026-01-01', id: 'old', type: 'unstarted' }];
    expect(defaultIssueStateId({ defaultIssueStateId: 'old' }, archived)).toBe('back');
  });

  it('never picks triage while another state exists', () => {
    const noBacklog = states.filter(s => s.type !== 'backlog');
    expect(defaultIssueStateId(null, noBacklog)).toBe('todo');
    expect(defaultIssueStateId(null, [])).toBeUndefined();
  });
});
