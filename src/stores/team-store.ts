import { action, computed, makeObservable, observable } from 'mobx';
import type { DBTeam } from '@/lib/db';
import { applyPoolSyncAction } from './apply-pool-sync-action';

/** One line of the team list; `depth` is 0 for a team shown at the top level. */
export interface TeamTreeRow {
  depth: number;
  team: DBTeam;
}

export class TeamStore {
  pool = new Map<string, DBTeam>();

  constructor() {
    makeObservable(this, {
      all: computed,
      applySyncAction: action,
      pool: observable,
      tree: computed,
      upsertMany: action,
    });
  }

  get all(): DBTeam[] {
    // Pool insertion order follows whichever bootstrap / delta landed first, so
    // sort explicitly: the sidebar's team order must not shuffle between loads.
    return Array.from(this.pool.values())
      .filter(t => !t.archivedAt)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  /**
   * Every live team, each sub-team directly under its parent. Lists of teams
   * render from this rather than from `parentId`, so that no team is left out.
   */
  get tree(): TeamTreeRow[] {
    const childrenOf = new Map<string, DBTeam[]>();
    for (const team of this.all) {
      if (team.parentId) {
        const siblings = childrenOf.get(team.parentId) ?? [];
        siblings.push(team);
        childrenOf.set(team.parentId, siblings);
      }
    }
    const rows: TeamTreeRow[] = [];
    const placed = new Set<string>();
    const place = (team: DBTeam, depth: number) => {
      if (placed.has(team.id)) {
        return;
      }
      placed.add(team.id);
      rows.push({ depth, team });
      for (const child of childrenOf.get(team.id) ?? []) {
        place(child, depth + 1);
      }
    };
    for (const team of this.all) {
      if (this.isRoot(team)) {
        place(team, 0);
      }
    }
    return rows;
  }

  /**
   * Whether a team belongs at the top level: it has no parent, or one this user
   * does not have (deleted, or private and hidden from them). Teams in a parent
   * cycle count too, or nothing would lead to them.
   */
  isRoot(team: DBTeam): boolean {
    const seen = new Set<string>();
    let ancestor = this.liveParent(team);
    if (!ancestor) {
      return true;
    }
    while (ancestor && !seen.has(ancestor.id)) {
      if (ancestor.id === team.id) {
        return true;
      }
      seen.add(ancestor.id);
      ancestor = this.liveParent(ancestor);
    }
    return false;
  }

  private liveParent(team: DBTeam): DBTeam | undefined {
    const parent = team.parentId ? this.pool.get(team.parentId) : undefined;
    return parent?.archivedAt ? undefined : parent;
  }

  findById(id: string): DBTeam | null {
    return this.pool.get(id) ?? null;
  }

  findByKey(key: string): DBTeam | null {
    for (const team of this.pool.values()) {
      if (team.key === key) {
        return team;
      }
    }
    return null;
  }

  upsertMany(teams: DBTeam[]) {
    for (const team of teams) {
      this.pool.set(team.id, team);
    }
  }

  applySyncAction(action: string, id: string, data: DBTeam | null) {
    // Archive is an upsert that flips archivedAt — NOT a hard delete. `get all`
    // already filters by archivedAt, so the UI hides the row without forcing every
    // other reference (e.g. an issue's teamId) to dangle. 'D' still removes it.
    applyPoolSyncAction(this.pool, action, id, data);
  }
}
