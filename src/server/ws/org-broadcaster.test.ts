import { describe, expect, it, vi } from 'vitest';
import type { SyncVisibility } from '@/server/lib/sync-visibility';
import type { SyncActionRow } from '@/server/services/sync.service';
import { ConnectionManager } from './connection-manager';
import { OrgBroadcaster, refreshScopes } from './org-broadcaster';

const open: Omit<SyncVisibility, 'userId'> = {
  guestTeamIds: [],
  hiddenProjectIds: [],
  hiddenTeamIds: [],
};

function action(modelName: string, data: Record<string, unknown>) {
  return { action: 'U', data, modelId: String(data.id), modelName } as unknown as SyncActionRow;
}

function fakeWs() {
  const frames: { cmd: string; sync?: { modelId: string }[] }[] = [];
  return {
    bufferedAmount: 0,
    frames,
    readyState: 1,
    send: (frame: string) => {
      frames.push(JSON.parse(frame));
    },
  };
}

const hideTeams = async (v: SyncVisibility, batch: SyncActionRow[]) =>
  batch.filter(a => !v.hiddenTeamIds.includes((a.data as { teamId: string }).teamId));

describe('OrgBroadcaster', () => {
  it('applies a membership change before filtering the batch that announces it', async () => {
    const connections = new ConnectionManager();
    const ws = fakeWs();
    connections.add('org-1', 'ana', ws as never, { ...open, userId: 'ana' });
    const loadScopes = vi.fn(async () => [
      { ...open, hiddenProjectIds: [], hiddenTeamIds: ['t-1'], userId: 'ana' },
    ]);
    const broadcaster = new OrgBroadcaster(connections, loadScopes, hideTeams);

    await broadcaster.send('org-1', [
      action('TeamMembership', { id: 'tm', teamId: 't-2', userId: 'ana' }),
      action('Issue', { id: 'secret', teamId: 't-1' }),
    ]);

    expect(ws.frames.flatMap(f => f.sync?.map(a => a.modelId))).toEqual(['tm']);
  });

  it('re-reads scopes before a batch that may hide or reveal a project', async () => {
    const connections = new ConnectionManager();
    const ws = fakeWs();
    connections.add('org-1', 'ana', ws as never, { ...open, userId: 'ana' });
    const loadScopes = vi.fn(async () => [{ ...open, hiddenProjectIds: ['p-1'], userId: 'ana' }]);
    const hideProjects = async (v: SyncVisibility, batch: SyncActionRow[]) =>
      batch.filter(a => !v.hiddenProjectIds.includes(a.modelId));

    await new OrgBroadcaster(connections, loadScopes, hideProjects).send('org-1', [
      action('Project', { id: 'p-1' }),
    ]);

    expect(loadScopes).toHaveBeenCalledTimes(1);
    expect(ws.frames).toEqual([]);
  });

  it('does not query scopes for ordinary batches', async () => {
    const connections = new ConnectionManager();
    connections.add('org-1', 'ana', fakeWs() as never);
    const loadScopes = vi.fn(async () => []);
    await new OrgBroadcaster(connections, loadScopes, hideTeams).send('org-1', [
      action('Issue', { id: 'i', teamId: 't-1' }),
    ]);
    expect(loadScopes).not.toHaveBeenCalled();
  });

  it('keeps batches in order when an earlier one is slower to filter', async () => {
    const connections = new ConnectionManager();
    const ws = fakeWs();
    connections.add('org-1', 'ana', ws as never, {
      ...open,
      hiddenProjectIds: [],
      hiddenTeamIds: ['t-9'],
      userId: 'ana',
    });
    const slowFirst = async (_v: SyncVisibility, batch: SyncActionRow[]) => {
      await new Promise(resolve => setTimeout(resolve, batch[0].modelId === 'first' ? 20 : 0));
      return batch;
    };
    const broadcaster = new OrgBroadcaster(connections, async () => [], slowFirst);

    void broadcaster.send('org-1', [action('Issue', { id: 'first', teamId: 't' })]);
    void broadcaster.send('org-1', [action('Issue', { id: 'second', teamId: 't' })]);
    await broadcaster.idle();

    expect(ws.frames.map(f => f.sync?.[0].modelId)).toEqual(['first', 'second']);
  });

  it('stops waiting for a stuck lookup and bounds what piles up behind it', async () => {
    vi.useFakeTimers();
    try {
      const connections = new ConnectionManager();
      const ws = fakeWs();
      connections.add('org-1', 'ana', ws as never);
      const broadcaster = new OrgBroadcaster(
        connections,
        () => new Promise<SyncVisibility[]>(() => {}),
        hideTeams,
      );
      void broadcaster.send('org-1', [action('Team', { id: 't-1' })]);
      for (let i = 0; i < 1_000; i++) {
        void broadcaster.send('org-1', [action('Issue', { id: `i-${i}`, teamId: 't' })]);
      }
      const idle = broadcaster.idle();
      await vi.advanceTimersByTimeAsync(10_000);
      await idle;

      expect(ws.frames[0]).toEqual({ cmd: 'resync' });
      expect(ws.frames.filter(f => f.cmd === 'sync')).toHaveLength(199);
      expect(ws.frames.at(-1)).toEqual({ cmd: 'resync' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks clients to resync, never sending the unfiltered batch, when scopes cannot be read', async () => {
    const connections = new ConnectionManager();
    const ws = fakeWs();
    connections.add('org-1', 'ana', ws as never);
    const broadcaster = new OrgBroadcaster(
      connections,
      async () => {
        throw new Error('database down');
      },
      hideTeams,
    );
    await broadcaster.send('org-1', [action('Team', { id: 't-1', private: true })]);
    expect(ws.frames).toEqual([{ cmd: 'resync' }]);
  });
});

describe('refreshScopes', () => {
  it('does not let a slow older read overwrite a newer one', async () => {
    const connections = new ConnectionManager();
    const client = connections.add('org-1', 'ana', fakeWs() as never);
    let finish: (v: SyncVisibility[]) => void = () => {};
    const older = refreshScopes(
      connections,
      [client],
      () =>
        new Promise<SyncVisibility[]>(resolve => {
          finish = resolve;
        }),
    );
    await new Promise(resolve => setTimeout(resolve, 5));
    await refreshScopes(connections, [client], async () => [
      { ...open, hiddenProjectIds: [], hiddenTeamIds: ['t-1'], userId: 'ana' },
    ]);
    finish([{ ...open, userId: 'ana' }]);
    await older;
    expect(client.visibility?.hiddenTeamIds).toEqual(['t-1']);
  });
});
