import { beforeEach, describe, expect, it } from 'vitest';
import type { DBTeam } from '@/lib/db';
import { TeamStore } from './team-store';

function makeTeam(overrides: Partial<DBTeam> & { id: string }): DBTeam {
  return {
    createdAt: '2026-01-01T00:00:00Z',
    cyclesEnabled: false,
    displayName: 'Engineering',
    issueCount: 0,
    issueEstimationType: 'notUsed',
    key: 'ENG',
    name: 'Engineering',
    organizationId: 'org-1',
    private: false,
    timezone: 'UTC',
    triageEnabled: false,
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('TeamStore', () => {
  let store: TeamStore;

  beforeEach(() => {
    store = new TeamStore();
  });

  it('all orders teams by createdAt regardless of pool insertion order', () => {
    store.upsertMany([
      makeTeam({ createdAt: '2026-03-01T00:00:00Z', id: 'c', key: 'C' }),
      makeTeam({ createdAt: '2026-01-01T00:00:00Z', id: 'a', key: 'A' }),
      makeTeam({ createdAt: '2026-02-01T00:00:00Z', id: 'b', key: 'B' }),
    ]);
    expect(store.all.map(t => t.id)).toEqual(['a', 'b', 'c']);
  });

  it('all excludes archived teams', () => {
    store.upsertMany([
      makeTeam({ id: '1' }),
      makeTeam({ archivedAt: '2026-02-01T00:00:00Z', id: '2' }),
    ]);
    expect(store.all.map(t => t.id)).toEqual(['1']);
  });

  describe('tree', () => {
    const rows = () => store.tree.map(({ depth, team }) => `${team.id}:${depth}`);

    it('puts each sub-team under its parent, at every depth', () => {
      store.upsertMany([
        makeTeam({ createdAt: '2026-01-01T00:00:00Z', id: 'grandchild', parentId: 'child' }),
        makeTeam({ createdAt: '2026-01-02T00:00:00Z', id: 'other' }),
        makeTeam({ createdAt: '2026-01-03T00:00:00Z', id: 'child', parentId: 'top' }),
        makeTeam({ createdAt: '2026-01-04T00:00:00Z', id: 'top' }),
      ]);
      expect(rows()).toEqual(['other:0', 'top:0', 'child:1', 'grandchild:2']);
    });

    it('promotes a team whose parent is archived or not in the pool', () => {
      store.upsertMany([
        makeTeam({ archivedAt: '2026-02-01T00:00:00Z', id: 'gone' }),
        makeTeam({ id: 'a', parentId: 'gone' }),
        makeTeam({ id: 'b', parentId: 'hidden' }),
        makeTeam({ id: 'c', parentId: 'b' }),
      ]);
      expect(rows()).toEqual(['a:0', 'b:0', 'c:1']);
      store.applySyncAction('D', 'b', null);
      expect(rows()).toEqual(['a:0', 'c:0']);
    });

    it('shows every team of a parent cycle once', () => {
      store.upsertMany([
        makeTeam({ createdAt: '2026-01-01T00:00:00Z', id: 'below', parentId: 'a' }),
        makeTeam({ createdAt: '2026-01-02T00:00:00Z', id: 'a', parentId: 'b' }),
        makeTeam({ createdAt: '2026-01-03T00:00:00Z', id: 'b', parentId: 'a' }),
      ]);
      expect(rows()).toEqual(['a:0', 'below:1', 'b:1']);
    });
  });

  it('findById and findByKey', () => {
    store.upsertMany([makeTeam({ id: '1', key: 'ENG' }), makeTeam({ id: '2', key: 'DES' })]);
    expect(store.findById('2')?.key).toBe('DES');
    expect(store.findByKey('ENG')?.id).toBe('1');
    expect(store.findByKey('NOPE')).toBeNull();
  });

  it('archive (A with archivedAt) keeps the row in the pool but hides it from all', () => {
    store.upsertMany([makeTeam({ id: '1' })]);
    store.applySyncAction('A', '1', makeTeam({ archivedAt: '2026-02-01T00:00:00Z', id: '1' }));
    expect(store.findById('1')).not.toBeNull();
    expect(store.all).toHaveLength(0);
  });

  it('hard delete (D) removes the row', () => {
    store.upsertMany([makeTeam({ id: '1' })]);
    store.applySyncAction('D', '1', null);
    expect(store.findById('1')).toBeNull();
  });
});
