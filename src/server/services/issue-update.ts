import type { Issue } from '../../generated/prisma';
import { toDateOnly } from '../lib/date-only';
import { childLogger } from '../lib/logger';
import { newlyMentionedUserIds } from '../lib/rich-text';
import type { AutomationService, TriggerEvent } from './automation.service';
import type {
  IssueChange,
  IssueService,
  IssueSnapshot,
  IssueUpdateInput,
  IssueUpdateOptions,
} from './issue.service';
import type { IssueActivityCreateInput, IssueActivityService } from './issue-activity.service';
import type { NotificationService } from './notification.service';
import type { SyncActionRow, SyncService } from './sync.service';
import type { WebhookEventItem, WebhookService } from './webhook.service';

/**
 * The one way an existing issue changes. A write to an issue owes the rest of
 * the system a SyncAction, history, subscriptions, notifications, webhooks and
 * automation triggers; the `issueUpdate` mutation, the bulk edit, GitHub
 * auto-close, automation actions and scheduled sweeps all go through here so
 * none of them can forget one.
 */

const log = childLogger({ module: 'issue-update' });

export interface IssueUpdateDeps {
  /**
   * Left out by the automation engine for its own writes: a rule never triggers
   * another rule, which is what keeps two opposing rules from looping forever.
   */
  automation?: Pick<AutomationService, 'evaluateForIssues'>;
  issue: Pick<IssueService, 'update'>;
  issueActivity: Pick<IssueActivityService, 'createMany'>;
  notification: Pick<
    NotificationService,
    | 'autoSubscribeMany'
    | 'createForIssueAssignments'
    | 'createForStatusChanges'
    | 'notifyDescriptionMentions'
  >;
  sync: Pick<SyncService, 'publish' | 'recordSyncAction'>;
  webhook: Pick<WebhookService, 'dispatchEvents' | 'isTeamPrivate'>;
}

const pendingEffects = new Set<Promise<unknown>>();

/** Lets {@link updateEffectsIdle} wait for `work`, which must not reject. */
export function runInBackground(work: Promise<unknown>): void {
  pendingEffects.add(work);
  void work.finally(() => pendingEffects.delete(work));
}

/**
 * Resolves when no effect is running. A process that is about to exit has to wait
 * for it: the write is committed, so nobody would send its notifications again.
 */
export async function updateEffectsIdle(): Promise<void> {
  while (pendingEffects.size > 0) {
    await Promise.all(pendingEffects);
  }
}

/** Columns that get a line in the issue's activity timeline when they change. */
const TRACKED_FIELDS = [
  'stateId',
  'assigneeId',
  'priority',
  'title',
  'estimate',
  'dueDate',
  'startDate',
  'projectId',
  'trashed',
  'cycleId',
  'parentId',
] as const;

function fieldToString(
  issue: Pick<Issue, (typeof TRACKED_FIELDS)[number]>,
  field: (typeof TRACKED_FIELDS)[number],
): string | undefined {
  const value = issue[field];
  if (value == null) {
    return undefined;
  }
  return value instanceof Date ? toDateOnly(value) : String(value);
}

function activitiesFor(
  { after, before }: IssueChange,
  actorId: string | null,
): IssueActivityCreateInput[] {
  const base = { actorId: actorId ?? undefined, issueId: after.id };
  const out: IssueActivityCreateInput[] = [];
  for (const field of TRACKED_FIELDS) {
    const oldValue = fieldToString(before, field);
    const newValue = fieldToString(after, field);
    if (oldValue !== newValue) {
      out.push({ ...base, field, newValue, oldValue });
    }
  }
  if (before.teamId !== after.teamId) {
    // Identifiers (ENG-12 -> OPS-3) are what a reader recognises; the raw team
    // ids would render as UUIDs in the timeline.
    out.push({
      ...base,
      field: 'teamId',
      newValue: after.identifier,
      oldValue: before.identifier,
    });
  }
  if (after.labelAssignments) {
    const oldIds = new Set((before.labelAssignments ?? []).map(a => a.labelId));
    const newIds = new Set(after.labelAssignments.map(a => a.labelId));
    for (const id of oldIds) {
      if (!newIds.has(id)) {
        out.push({ ...base, field: 'labelRemoved', oldValue: id });
      }
    }
    for (const id of newIds) {
      if (!oldIds.has(id)) {
        out.push({ ...base, field: 'labelAdded', newValue: id });
      }
    }
  }
  return out;
}

function triggersFor({ after, before }: IssueChange): TriggerEvent[] {
  const changed = (
    type: TriggerEvent['type'],
    field: 'assigneeId' | 'priority' | 'stateId',
  ): TriggerEvent[] =>
    before[field] === after[field]
      ? []
      : [
          {
            changes: { [field]: { newValue: after[field], oldValue: before[field] } },
            issue: after,
            type,
          },
        ];
  return [
    ...changed('issue_state_changed', 'stateId'),
    ...changed('issue_priority_changed', 'priority'),
    ...changed('issue_assignee_changed', 'assigneeId'),
  ];
}

async function webhookItemsFor(
  webhook: IssueUpdateDeps['webhook'],
  orgId: string,
  { after, before }: IssueChange,
): Promise<WebhookEventItem[]> {
  const items: WebhookEventItem[] = [{ data: after, teamId: after.teamId }];
  if (before.teamId !== after.teamId) {
    // Subscribers scoped to the team the issue LEFT would otherwise never learn
    // it moved. They get a redacted "moved out" event, never the post-move row:
    // that carries the destination's identifier, teamId and stateId, and the
    // destination may be a private team they cannot see.
    //
    // Org-wide hooks already get the full row UNLESS the destination is private
    // (private-team events are withheld from them), so then they receive the
    // redacted event too.
    items.push({
      data: movedOut(before),
      teamId: before.teamId,
      teamScopedOnly: !(await webhook.isTeamPrivate(orgId, after.teamId)),
    });
  }
  return items;
}

function movedOut(before: IssueSnapshot): object {
  return {
    id: before.id,
    identifier: before.identifier,
    movedOut: true,
    organizationId: before.organizationId,
    teamId: before.teamId,
  };
}

/**
 * Everything an already committed issue write owes besides its SyncAction.
 * Pass every row the write touched, cascades included, in ONE call: each kind
 * of effect is batched over `changes`, so 200 issues cost about as many
 * round trips as one.
 *
 * Resolves once the history is written (a client may refetch it right after the
 * response); the rest runs in the background. Never rejects: the write is
 * already committed, so a failed effect must not read as a failed update.
 *
 * `actorId` is null when no person made the change. It shows as "System" in the
 * history, and nobody is skipped as the author of the notification.
 */
export async function runIssueUpdateEffects(
  deps: Omit<IssueUpdateDeps, 'issue' | 'sync'>,
  params: { actorId: string | null; changes: readonly IssueChange[]; orgId: string },
): Promise<void> {
  const { actorId, changes, orgId } = params;
  if (changes.length === 0) {
    return;
  }
  const background = (effect: string, run: () => Promise<unknown>) => {
    runInBackground(
      run().catch(err => log.error({ effect, err, orgId }, 'Issue update side effect failed')),
    );
  };

  background('notifications', async () => {
    const assigned = changes.flatMap(({ after, before }) =>
      after.assigneeId && after.assigneeId !== before.assigneeId
        ? [{ assigneeId: after.assigneeId, issue: after }]
        : [],
    );
    // Status first: someone assigned by this same change is not a subscriber
    // yet, and the assignment notification already tells them.
    await deps.notification.createForStatusChanges(
      orgId,
      actorId,
      changes
        .filter(({ after, before }) => after.stateId !== before.stateId)
        .map(({ after, before }) => ({
          issue: after,
          newStatus: after.stateId,
          oldStatus: before.stateId,
        })),
    );
    await deps.notification.autoSubscribeMany([
      ...(actorId ? changes.map(c => ({ issueId: c.after.id, userId: actorId })) : []),
      ...assigned.map(a => ({ issueId: a.issue.id, userId: a.assigneeId })),
    ]);
    await deps.notification.createForIssueAssignments(orgId, actorId, assigned);
  });

  background('mentions', async () => {
    for (const { after, before } of changes) {
      const mentioned =
        after.description === before.description
          ? []
          : newlyMentionedUserIds(before.description, after.description);
      if (mentioned.length > 0) {
        await deps.notification.notifyDescriptionMentions({
          actorId,
          description: after.description ?? '',
          issue: after,
          mentionedUserIds: mentioned,
          orgId,
        });
      }
    }
  });

  background('webhook', async () => {
    const items: WebhookEventItem[] = [];
    for (const change of changes) {
      items.push(...(await webhookItemsFor(deps.webhook, orgId, change)));
    }
    await deps.webhook.dispatchEvents(orgId, 'issue.updated', items);
  });

  const { automation } = deps;
  if (automation) {
    background('automation', () =>
      automation.evaluateForIssues(orgId, changes.flatMap(triggersFor), actorId),
    );
  }

  try {
    await deps.issueActivity.createMany(changes.flatMap(c => activitiesFor(c, actorId)));
  } catch (err) {
    log.error({ effect: 'activity', err, orgId }, 'Issue update side effect failed');
  }
}

interface IssueUpdateParams {
  actorId: string | null;
  authorize?: IssueUpdateOptions['authorize'];
  input: IssueUpdateInput;
  issueId: string;
  orgId: string;
}

type IssueUpdateWrite = Awaited<ReturnType<IssueService['update']>> & {
  syncActions: SyncActionRow[];
};

/**
 * The write half of {@link applyIssueUpdate}: the update and its SyncActions,
 * recorded in the same transaction and published after commit. For a job that
 * writes many issues one by one: the caller owes a single
 * {@link runIssueUpdateEffects} call with the `changes` of all of them.
 */
export async function writeIssueUpdate(
  deps: Pick<IssueUpdateDeps, 'issue' | 'sync'>,
  params: Omit<IssueUpdateParams, 'actorId'> & Pick<IssueUpdateOptions, 'cascade'>,
): Promise<IssueUpdateWrite> {
  const { authorize, cascade, input, issueId, orgId } = params;
  const syncActions: SyncActionRow[] = [];
  const result = await deps.issue.update(
    issueId,
    input,
    async (tx, { cascaded, issue }) => {
      for (const row of [issue, ...cascaded]) {
        syncActions.push(await deps.sync.recordSyncAction(tx, orgId, 'U', 'Issue', row.id, row));
      }
    },
    { authorize, cascade },
  );
  for (const action of syncActions) {
    deps.sync.publish(action);
  }
  return { ...result, syncActions };
}

/**
 * Update one issue: the write, its SyncActions and every other effect. Throws
 * what `IssueService.update` throws. Does no access check of its own.
 */
export async function applyIssueUpdate(
  deps: IssueUpdateDeps,
  params: IssueUpdateParams,
): Promise<IssueUpdateWrite> {
  const { actorId, ...write } = params;
  const result = await writeIssueUpdate(deps, write);
  await runIssueUpdateEffects(deps, { actorId, changes: result.changes, orgId: params.orgId });
  return result;
}
