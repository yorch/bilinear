import { runInAction } from 'mobx';
import { CustomFieldStore } from './custom-field-store';
import { CustomViewStore } from './custom-view-store';
import { CycleStore } from './cycle-store';
import { DocumentStore } from './document-store';
import { FavoriteStore } from './favorite-store';
import { InitiativeStore } from './initiative-store';
import { IssueRelationStore } from './issue-relation-store';
import { IssueReminderStore } from './issue-reminder-store';
import { IssueStore } from './issue-store';
import { IssueTemplateStore } from './issue-template-store';
import { LabelStore } from './label-store';
import { NotificationStore } from './notification-store';
import { OrganizationMemberStore } from './organization-member-store';
import { ProjectStore } from './project-store';
import { SyncStore } from './sync-store';
import { TeamStore } from './team-store';
import { UIStore } from './ui-store';
import { UserStore } from './user-store';
import { WorkflowStateStore } from './workflow-state-store';

/** Stores `clearEntityPools` must leave alone — see its doc comment. */
const FETCH_OWNED_STORES: ReadonlySet<string> = new Set([
  'favoriteStore',
  'notificationStore',
  'syncStore',
  'uiStore',
]);

export class RootStore {
  customFieldStore: CustomFieldStore;
  customViewStore: CustomViewStore;
  cycleStore: CycleStore;
  documentStore: DocumentStore;
  favoriteStore: FavoriteStore;
  initiativeStore: InitiativeStore;
  issueReminderStore: IssueReminderStore;
  issueRelationStore: IssueRelationStore;
  issueStore: IssueStore;
  issueTemplateStore: IssueTemplateStore;
  labelStore: LabelStore;
  notificationStore: NotificationStore;
  projectStore: ProjectStore;
  syncStore: SyncStore;
  organizationMemberStore: OrganizationMemberStore;
  teamStore: TeamStore;
  uiStore: UIStore;
  userStore: UserStore;
  workflowStateStore: WorkflowStateStore;

  constructor() {
    this.syncStore = new SyncStore();
    this.userStore = new UserStore();
    this.organizationMemberStore = new OrganizationMemberStore();
    this.teamStore = new TeamStore();
    this.workflowStateStore = new WorkflowStateStore();
    this.customFieldStore = new CustomFieldStore();
    this.customViewStore = new CustomViewStore();
    this.cycleStore = new CycleStore();
    this.documentStore = new DocumentStore();
    this.favoriteStore = new FavoriteStore();
    this.initiativeStore = new InitiativeStore();
    this.issueReminderStore = new IssueReminderStore();
    this.issueRelationStore = new IssueRelationStore();
    this.issueStore = new IssueStore();
    this.issueTemplateStore = new IssueTemplateStore();
    this.labelStore = new LabelStore();
    this.notificationStore = new NotificationStore();
    this.projectStore = new ProjectStore();
    this.uiStore = new UIStore();
  }

  /**
   * Drop every cached entity from the MobX pools.
   *
   * `fullBootstrap` wipes IndexedDB and refills it, but it only *upserts* into
   * MobX — so an entity deleted while this client was offline survived in
   * memory until a page reload, even though the disk half was correct. That gap
   * became load-bearing when delta sync started answering `staleCursor`, whose
   * entire purpose is to repair a cache that can no longer be caught up
   * incrementally: re-bootstrapping has to mean "replace", not "merge".
   *
   * Reflective rather than a per-store `clear()` method: stores hold between
   * one and three entity maps each (`pool`, plus e.g. `definitions`/`values`
   * on CustomFieldStore), and a hand-maintained list is precisely the kind of
   * thing that silently misses the next map someone adds.
   *
   * `notificationStore` and `favoriteStore` are excluded too: they are
   * per-user models the bootstrap stream never carries, so they are owned by
   * their own fetches (`useNotificationSync`, the sidebar's favourites query).
   * Clearing them here left the inbox and the favourite stars empty, with
   * nothing to refill them until the next poll.
   *
   * `syncStore` and `uiStore` are excluded — they hold session and UI state,
   * not synced entities, and wiping them mid-bootstrap would drop the very
   * status the bootstrap is reporting through.
   */
  clearEntityPools(keep: ReadonlySet<string> = FETCH_OWNED_STORES): void {
    runInAction(() => {
      for (const [name, store] of Object.entries(this)) {
        if (keep.has(name) || typeof store !== 'object' || !store) {
          continue;
        }
        for (const value of Object.values(store)) {
          // Duck-typed: MobX turns an observable `Map` field into an
          // ObservableMap, which is NOT `instanceof Map`.
          const candidate = value as { clear?: unknown; size?: unknown };
          if (typeof candidate?.clear === 'function' && typeof candidate?.size === 'number') {
            (candidate.clear as () => void)();
          }
        }
      }
    });
  }

  /**
   * Forget everything that belongs to the signed-in user, fetch-owned pools and
   * identity included. For the end of a session, where `clearEntityPools` (a
   * refill for the same user) would leave their inbox and favourites behind.
   */
  clearSession(): void {
    runInAction(() => {
      this.clearEntityPools(new Set(['syncStore', 'uiStore']));
      this.notificationStore.reset();
      this.syncStore.reset();
      this.userStore.currentUserId = null;
    });
  }

  /**
   * Drop what the client holds for a team it can no longer see: the team was
   * deleted, made private, or its membership ended. Only the `Team` row gets a
   * delete from the server, so everything hanging off it is cascaded here.
   * Returns the ids of the issues removed.
   */
  removeTeamData(teamId: string): ReadonlySet<string> {
    return runInAction(() => {
      for (const { pool } of [
        this.customViewStore,
        this.cycleStore,
        this.documentStore,
        this.issueTemplateStore,
        this.labelStore,
        this.workflowStateStore,
      ]) {
        for (const [id, row] of pool) {
          if (row.teamId === teamId) {
            pool.delete(id);
          }
        }
      }
      for (const [id, definition] of this.customFieldStore.definitions) {
        if (definition.teamId === teamId) {
          this.customFieldStore.applyDefinitionSyncAction('D', id, null);
        }
      }
      const gone = this.issueStore.removeTeam(teamId);
      for (const [key, value] of this.customFieldStore.values) {
        if (gone.has(value.issueId)) {
          this.customFieldStore.values.delete(key);
        }
      }
      for (const [id, relation] of this.issueRelationStore.pool) {
        if (gone.has(relation.issueId) || gone.has(relation.relatedIssueId)) {
          this.issueRelationStore.pool.delete(id);
        }
      }
      for (const [id, reminder] of this.issueReminderStore.pool) {
        if (gone.has(reminder.issueId)) {
          this.issueReminderStore.pool.delete(id);
        }
      }
      return gone;
    });
  }
}

// Singleton for the client — created once on first import in browser context
let _rootStore: RootStore | null = null;

export function getRootStore(): RootStore {
  if (!_rootStore) {
    _rootStore = new RootStore();
  }
  return _rootStore;
}
