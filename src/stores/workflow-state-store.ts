import { action, computed, makeObservable, observable } from 'mobx';
import type { DBWorkflowState } from '@/lib/db';
import { applyPoolSyncAction } from './apply-pool-sync-action';

export class WorkflowStateStore {
  pool = new Map<string, DBWorkflowState>();

  constructor() {
    makeObservable(this, {
      all: computed,
      applySyncAction: action,
      pool: observable,
      upsertMany: action,
    });
  }

  get all(): DBWorkflowState[] {
    return Array.from(this.pool.values()).filter(s => !s.archivedAt);
  }

  findById(id: string): DBWorkflowState | null {
    return this.pool.get(id) ?? null;
  }

  findByTeamId(teamId: string): DBWorkflowState[] {
    return Array.from(this.pool.values())
      .filter(s => s.teamId === teamId && !s.archivedAt)
      .sort((a, b) => a.position - b.position);
  }

  /**
   * The states to lay a team's issues out by: the active ones, plus any archived
   * one that still holds one of `issues`, so that no issue is left out of the
   * list or board. An archived state is not a valid choice in a picker.
   */
  forIssues(teamId: string, issues: ReadonlyArray<{ stateId: string }>): DBWorkflowState[] {
    const states = this.findByTeamId(teamId);
    const stranded = new Set(issues.map(i => i.stateId));
    for (const state of states) {
      stranded.delete(state.id);
    }
    for (const id of stranded) {
      const state = this.pool.get(id);
      if (state?.archivedAt && state.teamId === teamId) {
        states.push(state);
      }
    }
    return states.sort((a, b) => a.position - b.position);
  }

  upsertMany(states: DBWorkflowState[]) {
    for (const state of states) {
      this.pool.set(state.id, state);
    }
  }

  applySyncAction(action: string, id: string, data: DBWorkflowState | null) {
    // Archive keeps the row: issues referencing this state still resolve, and
    // `get all` filters archived ones out of the active lists.
    applyPoolSyncAction(this.pool, action, id, data);
  }
}
