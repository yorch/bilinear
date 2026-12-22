import type { AutomationRule, Issue, PrismaClient } from '../../generated/prisma';
import { Prisma } from '../../generated/prisma';
import { logger } from '../lib/logger';
import type { CommentService } from './comment.service';
import { announceComment, type CommentEffectsDeps } from './comment-effects';
import type { IssueUpdateInput } from './issue.service';
import { applyIssueUpdate, type IssueUpdateDeps } from './issue-update';

/**
 * Rule-based automation engine. Triggers are emitted by issueCreate,
 * commentCreate and `runIssueUpdateEffects` (issue-update.ts), fire-and-forget —
 * failures here must never block the originating mutation. What a rule does
 * never triggers another rule, so rules cannot loop. Each call to {@link AutomationService.evaluateForIssue} fetches
 * matching enabled rules, applies optional conditions, then executes actions in
 * array order.
 *
 * MVP scope:
 *   - Triggers: issue_created, issue_state_changed, issue_priority_changed,
 *     issue_assignee_changed, comment_created
 *   - Conditions: see AutomationConditions — evaluated against the changed issue
 *   - Actions: set_state, set_assignee, set_priority, add_label, post_comment
 *
 * Future scope (deferred):
 *   - Cycle / project lifecycle triggers
 *   - SLA-driven escalation
 *   - Dry-run mode
 *   - Per-action audit log (currently rolls up to `last_run_at` + `run_count`)
 */

export const TRIGGER_TYPES = [
  'issue_created',
  'issue_state_changed',
  'issue_priority_changed',
  'issue_assignee_changed',
  'comment_created',
] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export const ACTION_TYPES = [
  'set_state',
  'set_assignee',
  'set_priority',
  'add_label',
  'post_comment',
] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

export interface AutomationAction {
  config: Record<string, unknown>;
  type: ActionType;
}

export interface AutomationConditions {
  // Simple AND-of-leaves predicate for MVP. A full filter-tree shape can
  // replace this without breaking the column schema.
  assigneeId?: string | null;
  priority?: number;
  stateId?: string;
  teamId?: string;
}

const CONDITION_KEYS: ReadonlySet<string> = new Set<keyof AutomationConditions>([
  'assigneeId',
  'priority',
  'stateId',
  'teamId',
]);

/**
 * A condition the engine cannot evaluate must be refused, not skipped: ignoring
 * it makes the rule match every issue.
 */
export function validateConditions(conditions: unknown): void {
  if (conditions == null) {
    return;
  }
  if (typeof conditions !== 'object' || Array.isArray(conditions)) {
    throw new AutomationInvalidConfigError('Conditions must be an object');
  }
  for (const key of Object.keys(conditions)) {
    if (!CONDITION_KEYS.has(key)) {
      throw new AutomationInvalidConfigError(`Unsupported condition: ${key}`);
    }
  }
}

export interface RuleCreateInput {
  actions: AutomationAction[];
  conditions?: AutomationConditions | null;
  createdById?: string | null;
  description?: string;
  enabled?: boolean;
  name: string;
  organizationId: string;
  sortOrder?: number;
  teamId?: string | null;
  triggerConfig?: Record<string, unknown>;
  triggerType: TriggerType;
}

export interface RuleUpdateInput {
  actions?: AutomationAction[];
  conditions?: AutomationConditions | null;
  description?: string | null;
  enabled?: boolean;
  name?: string;
  sortOrder?: number;
  triggerConfig?: Record<string, unknown>;
  triggerType?: TriggerType;
}

export interface TriggerEvent {
  changes?: Record<string, { newValue: unknown; oldValue: unknown }>;
  commentId?: string;
  issue: Issue;
  type: TriggerType;
}

export class AutomationRuleNotFoundError extends Error {
  constructor() {
    super('Automation rule not found');
    this.name = 'AutomationRuleNotFoundError';
  }
}

export class AutomationInvalidConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AutomationInvalidConfigError';
  }
}

function isTriggerType(value: unknown): value is TriggerType {
  return typeof value === 'string' && (TRIGGER_TYPES as readonly string[]).includes(value);
}

function isActionType(value: unknown): value is ActionType {
  return typeof value === 'string' && (ACTION_TYPES as readonly string[]).includes(value);
}

export function validateActions(actions: AutomationAction[]): void {
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new AutomationInvalidConfigError('At least one action is required');
  }
  for (const action of actions) {
    if (!isActionType(action.type)) {
      throw new AutomationInvalidConfigError(`Unknown action type: ${action.type}`);
    }
    if (!action.config || typeof action.config !== 'object') {
      throw new AutomationInvalidConfigError(`Action config must be an object`);
    }
  }
}

/** The texts a rule's `post_comment` actions post. */
function commentBodies(actions: unknown): unknown[] {
  return Array.isArray(actions)
    ? (actions as AutomationAction[])
        .filter(a => a?.type === 'post_comment')
        .map(a => a.config?.body)
    : [];
}

/**
 * Deps the engine needs to apply actions through the same write paths used by
 * user-initiated mutations. Injecting them keeps the engine decoupled from
 * GraphQLContext. `automation` is left out on purpose: see IssueUpdateDeps.
 */
export type AutomationDeps = Omit<IssueUpdateDeps, 'automation'> &
  CommentEffectsDeps & { comment: Pick<CommentService, 'create'> };

export class AutomationService {
  constructor(
    private prisma: PrismaClient,
    private deps: AutomationDeps,
  ) {}

  async create(input: RuleCreateInput): Promise<AutomationRule> {
    if (!isTriggerType(input.triggerType)) {
      throw new AutomationInvalidConfigError(`Unknown trigger type: ${input.triggerType}`);
    }
    validateActions(input.actions);
    validateConditions(input.conditions);
    if (input.teamId) {
      // Cross-tenant safety: verify the team belongs to the org
      const team = await this.prisma.team.findFirst({
        where: { id: input.teamId, organizationId: input.organizationId },
      });
      if (!team) {
        throw new AutomationInvalidConfigError('Team not found in organization');
      }
    }
    return this.prisma.automationRule.create({
      data: {
        actions: input.actions as object,
        conditions: input.conditions as object | undefined,
        createdById: input.createdById ?? null,
        description: input.description,
        enabled: input.enabled ?? true,
        name: input.name,
        organizationId: input.organizationId,
        sortOrder: input.sortOrder ?? 0,
        teamId: input.teamId ?? null,
        triggerConfig: (input.triggerConfig ?? {}) as object,
        triggerType: input.triggerType,
      },
    });
  }

  async update(
    id: string,
    orgId: string,
    input: RuleUpdateInput,
    editorId?: string,
  ): Promise<AutomationRule> {
    const existing = await this.prisma.automationRule.findFirst({
      where: { archivedAt: null, id, organizationId: orgId },
    });
    if (!existing) {
      throw new AutomationRuleNotFoundError();
    }
    if (input.triggerType && !isTriggerType(input.triggerType)) {
      throw new AutomationInvalidConfigError(`Unknown trigger type: ${input.triggerType}`);
    }
    if (input.actions) {
      validateActions(input.actions);
    }
    validateConditions(input.conditions);
    // Its comments are posted in the rule author's name, so nobody else may put
    // words in their mouth: whoever writes the text becomes the author.
    const written = new Set(commentBodies(existing.actions));
    const rewritten = commentBodies(input.actions).some(body => !written.has(body));
    return this.prisma.automationRule.update({
      data: {
        actions: input.actions as object | undefined,
        ...(rewritten && editorId && { createdById: editorId }),
        // Prisma's Json column accepts JsonNull as a sentinel for SQL NULL;
        // explicit `null` must be passed through that sentinel.
        conditions:
          input.conditions === null ? Prisma.JsonNull : (input.conditions as object | undefined),
        description: input.description,
        enabled: input.enabled,
        name: input.name,
        sortOrder: input.sortOrder,
        triggerConfig: input.triggerConfig as object | undefined,
        triggerType: input.triggerType,
      },
      where: { id },
    });
  }

  async archive(id: string, orgId: string): Promise<AutomationRule> {
    const existing = await this.prisma.automationRule.findFirst({
      where: { id, organizationId: orgId },
    });
    if (!existing) {
      throw new AutomationRuleNotFoundError();
    }
    return this.prisma.automationRule.update({
      data: { archivedAt: new Date() },
      where: { id },
    });
  }

  async listByOrg(orgId: string): Promise<AutomationRule[]> {
    return this.prisma.automationRule.findMany({
      orderBy: [{ sortOrder: 'desc' }, { createdAt: 'asc' }],
      where: { archivedAt: null, organizationId: orgId },
    });
  }

  async findById(id: string, orgId: string): Promise<AutomationRule | null> {
    return this.prisma.automationRule.findFirst({
      where: { archivedAt: null, id, organizationId: orgId },
    });
  }

  /**
   * Entry point from resolvers. Fire-and-forget. Errors here are logged but
   * never thrown to the caller — automations must never break the user's
   * mutation flow.
   */
  async evaluateForIssue(
    orgId: string,
    event: TriggerEvent,
    actorUserId: string | null,
  ): Promise<void> {
    await this.evaluateForIssues(orgId, [event], actorUserId);
  }

  /**
   * {@link evaluateForIssue} for every event of one write. Rules are loaded once,
   * so a bulk edit that matches none costs a single query. `actorUserId` is null
   * when no person caused the events.
   */
  async evaluateForIssues(
    orgId: string,
    events: readonly TriggerEvent[],
    actorUserId: string | null,
  ): Promise<void> {
    if (events.length === 0) {
      return;
    }
    try {
      const teamIds = [...new Set(events.map(e => e.issue.teamId))];
      const rules = await this.prisma.automationRule.findMany({
        // The order the settings page lists them in: a later rule wins.
        orderBy: [{ sortOrder: 'desc' }, { createdAt: 'asc' }],
        where: {
          archivedAt: null,
          enabled: true,
          OR: [{ teamId: null }, { teamId: { in: teamIds } }],
          organizationId: orgId,
          triggerType: { in: [...new Set(events.map(e => e.type))] },
        },
      });
      if (!rules?.length) {
        return;
      }
      for (const event of events) {
        for (const rule of rules) {
          if (
            rule.triggerType === event.type &&
            (!rule.teamId || rule.teamId === event.issue.teamId)
          ) {
            await this.runRule(orgId, rule, event, actorUserId);
          }
        }
      }
    } catch (err) {
      logger.error({ err, orgId }, 'AutomationService.evaluateForIssues failed');
    }
  }

  private async runRule(
    orgId: string,
    rule: AutomationRule,
    event: TriggerEvent,
    actorUserId: string | null,
  ): Promise<void> {
    // `conditions` and `actions` are Json columns, so nothing below the write
    // path has checked their shape. Validate at the read boundary and skip a
    // rule that fails rather than executing (or throwing on) a malformed one.
    const conditions = (rule.conditions ?? null) as AutomationConditions | null;
    const actions = (rule.actions ?? []) as unknown as AutomationAction[];
    try {
      validateConditions(conditions);
      validateActions(actions);
    } catch (err) {
      logger.warn({ err, ruleId: rule.id }, 'Skipping invalid automation rule');
      return;
    }
    if (
      !this.matchesConditions(event.issue, conditions) ||
      !this.matchesTriggerConfig(rule, event)
    ) {
      return;
    }
    let applied = false;
    for (const action of actions) {
      try {
        if (await this.executeAction(orgId, rule, action, event, actorUserId)) {
          applied = true;
        }
      } catch (err) {
        logger.error({ actionType: action.type, err, ruleId: rule.id }, 'Automation action failed');
      }
    }
    // A rule that could not apply to this issue did not run.
    if (!applied) {
      return;
    }
    await this.prisma.automationRule.update({
      data: { lastRunAt: new Date(), runCount: { increment: 1 } },
      where: { id: rule.id },
    });
  }

  private matchesConditions(issue: Issue, conditions: AutomationConditions | null): boolean {
    if (!conditions) {
      return true;
    }
    if (conditions.teamId && issue.teamId !== conditions.teamId) {
      return false;
    }
    if (conditions.stateId && issue.stateId !== conditions.stateId) {
      return false;
    }
    if (conditions.priority !== undefined && issue.priority !== conditions.priority) {
      return false;
    }
    if (conditions.assigneeId !== undefined) {
      if (conditions.assigneeId === null && issue.assigneeId !== null) {
        return false;
      }
      if (conditions.assigneeId !== null && issue.assigneeId !== conditions.assigneeId) {
        return false;
      }
    }
    return true;
  }

  private matchesTriggerConfig(rule: AutomationRule, event: TriggerEvent): boolean {
    const config = (rule.triggerConfig ?? {}) as Record<string, unknown>;
    if (event.type === 'issue_state_changed' && event.changes?.stateId) {
      const fromStateId = config.fromStateId as string | undefined;
      const toStateId = config.toStateId as string | undefined;
      if (fromStateId && event.changes.stateId.oldValue !== fromStateId) {
        return false;
      }
      if (toStateId && event.changes.stateId.newValue !== toStateId) {
        return false;
      }
    }
    if (event.type === 'issue_priority_changed' && event.changes?.priority) {
      const toPriority = config.toPriority as number | undefined;
      if (toPriority !== undefined && event.changes.priority.newValue !== toPriority) {
        return false;
      }
    }
    return true;
  }

  /**
   * Apply a rule's edit like any other issue update, with no person as its
   * author: a rule's creator did not make this change, and neither did whoever
   * happened to trigger it.
   */
  private async applyUpdate(
    orgId: string,
    issueId: string,
    input: IssueUpdateInput,
  ): Promise<void> {
    await applyIssueUpdate(this.deps, { actorId: null, input, issueId, orgId });
  }

  private async executeAction(
    orgId: string,
    rule: AutomationRule,
    action: AutomationAction,
    event: TriggerEvent,
    actorUserId: string | null,
  ): Promise<boolean> {
    switch (action.type) {
      case 'set_state': {
        const stateId = action.config.stateId as string | undefined;
        if (!stateId) {
          return false;
        }
        // Tenant safety: verify state belongs to the issue's team
        const state = await this.prisma.workflowState.findFirst({
          where: { id: stateId, teamId: event.issue.teamId },
        });
        if (!state) {
          return false;
        }
        await this.applyUpdate(orgId, event.issue.id, { stateId });
        return true;
      }
      case 'set_assignee': {
        const assigneeId = action.config.assigneeId as string | null | undefined;
        // Tenant safety: a foreign-org UUID would otherwise be written
        // straight into the issue's assignee_id (and resolve into our
        // org via DataLoader). Mirror the team-membership check the
        // GraphQL issueUpdate resolver depends on for human callers.
        if (assigneeId) {
          const membership = await this.prisma.teamMembership.findFirst({
            where: {
              team: { id: event.issue.teamId, organizationId: orgId },
              userId: assigneeId,
            },
          });
          if (!membership) {
            logger.warn(
              { assigneeId, issueId: event.issue.id, ruleId: rule.id },
              'Automation set_assignee rejected: user not a member of issue team',
            );
            return false;
          }
        }
        await this.applyUpdate(orgId, event.issue.id, { assigneeId: assigneeId ?? null });
        return true;
      }
      case 'set_priority': {
        const priority = action.config.priority as number | undefined;
        if (priority === undefined) {
          return false;
        }
        await this.applyUpdate(orgId, event.issue.id, { priority });
        return true;
      }
      case 'add_label': {
        const labelId = action.config.labelId as string | undefined;
        if (!labelId) {
          return false;
        }
        await this.applyUpdate(orgId, event.issue.id, { addLabelIds: [labelId] });
        return true;
      }
      case 'post_comment': {
        const body = action.config.body as string | undefined;
        if (!body) {
          return false;
        }
        // Attribute the auto-comment to the rule's author rather than
        // the user who triggered the rule. The triggerer may be a guest
        // who never agreed to post on the rule's behalf, and attaching
        // their identity pollutes the audit trail. Fall back to the
        // triggerer only if the rule's creator has been removed (the
        // FK is ON DELETE SET NULL).
        const authorId = rule.createdById ?? actorUserId;
        if (!authorId) {
          logger.warn({ ruleId: rule.id }, 'Automation post_comment skipped: no author left');
          return false;
        }
        const comment = await this.deps.comment.create(authorId, {
          body,
          issueId: event.issue.id,
        });
        await announceComment(this.deps, { comment, orgId, teamId: event.issue.teamId });
        return true;
      }
      default: {
        // exhaustive switch — unknown actions are caught at validate time
        const _exhaustive: never = action.type;
        void _exhaustive;
        return false;
      }
    }
  }
}
