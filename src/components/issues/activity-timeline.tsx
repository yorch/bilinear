'use client';

import { Activity, Clock } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';
import { priorityLabelKey } from '@/components/properties/priority-icon';
import { InlineRetry } from '@/components/shared/inline-retry';
import { UserAvatar } from '@/components/ui/user-avatar';
import { useFormatters } from '@/hooks/use-formatters';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import { getCycleDisplayName } from '@/lib/cycle-utils';
import { parseDate } from '@/lib/date-parse';
import { gqlQuery } from '@/lib/graphql';
import { ISSUE_ACTIVITIES_QUERY } from '@/lib/graphql-queries';
import { cn } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

interface ActivityActor {
  /** Aliased from `User.avatarBackgroundColor`, which is `String!`. */
  avatarBgColor: string;
  displayName: string;
  id: string;
  initials: string;
}

interface IssueActivity {
  actor: ActivityActor | null;
  createdAt: string;
  field: string;
  id: string;
  newStateName: string | null;
  newValue: string | null;
  oldStateName: string | null;
  oldValue: string | null;
}

interface ActivityTimelineProps {
  issueId: string;
  /** A change triggers a quiet re-fetch; pass the issue's server-side `updatedAt`. */
  refetchKey?: string;
}

/**
 * The server announces an issue change just before it writes the matching
 * activity row, so a refetch fired straight off the announcement can miss it.
 */
const REFETCH_DELAY_MS = 400;

/**
 * Keyed by the raw `IssueActivity.field` string the server writes — NOT by the
 * GraphQL/UI name for the same concept. `getFieldLabel` falls through to the
 * raw field when a key is missing, so a name that doesn't match the server
 * renders the camelCase column into the sentence ("changed stateId from … to
 * …") in every locale, without ever reaching `t()`.
 *
 * Entity fields store ids and `priority` stores 0-4; `useActivityValue` turns
 * them into names.
 *
 * The writers are `activitiesFor` in `server/services/issue-update.ts` (a
 * `teamId` row stores issue identifiers, not team ids), `stale-issue.service.ts`
 * (archived) and `resolvers/comment.ts` (commentResolved/commentUnresolved).
 * Keep this map in step with them.
 */
const FIELD_LABEL_KEYS: Record<string, string> = {
  assigneeId: 'issueDetail.activity.fields.assignee',
  cycleId: 'issueDetail.activity.fields.cycle',
  description: 'issueDetail.activity.fields.description',
  dueDate: 'issueDetail.activity.fields.dueDate',
  estimate: 'issueDetail.activity.fields.estimate',
  parentId: 'issueDetail.activity.fields.parent',
  priority: 'issueDetail.activity.fields.priority',
  projectId: 'issueDetail.activity.fields.project',
  startDate: 'issueDetail.activity.fields.startDate',
  stateId: 'issueDetail.activity.fields.status',
  teamId: 'issueDetail.activity.fields.team',
  title: 'issueDetail.activity.fields.title',
};

/** Events with a sentence of their own rather than "changed X from A to B". */
const EVENT_KEYS: Record<string, string> = {
  archived: 'issueDetail.activity.archived',
  commentResolved: 'issueDetail.activity.commentResolved',
  commentUnresolved: 'issueDetail.activity.commentUnresolved',
  labelAdded: 'issueDetail.activity.labelAdded',
  labelRemoved: 'issueDetail.activity.labelRemoved',
};

/**
 * Renders a stored activity value for a reader: ids become the entity's current
 * name (or "unavailable" once it is gone or not visible to the viewer).
 * `serverName` names what this client has no row for: an archived status.
 */
type FormatValue = (field: string, value: string, serverName?: string | null) => string;

function useActivityValue(): FormatValue {
  const t = useTranslations();
  const { formatDate } = useFormatters();
  const { cycleStore, issueStore, labelStore, projectStore, userStore, workflowStateStore } =
    useStore();

  const nameOf = (field: string, id: string): string | null | undefined => {
    switch (field) {
      case 'assigneeId':
        return userStore.findById(id)?.displayName;
      case 'cycleId': {
        const cycle = cycleStore.findById(id);
        return cycle && getCycleDisplayName(cycle, t);
      }
      case 'labelAdded':
      case 'labelRemoved':
        return labelStore.findById(id)?.name;
      case 'parentId':
        return issueStore.findById(id)?.identifier;
      case 'projectId':
        return projectStore.findById(id)?.name;
      case 'stateId':
        return workflowStateStore.findById(id)?.name;
      default:
        return id;
    }
  };

  return (field, value, serverName) => {
    if (field === 'priority') {
      return t(priorityLabelKey(Number(value)));
    }
    if (field === 'dueDate' || field === 'startDate') {
      return formatDate(parseDate(value) ?? value);
    }
    return nameOf(field, value) ?? serverName ?? t('issueDetail.activity.unknownValue');
  };
}

function getFieldLabel(field: string, t: ReturnType<typeof useTranslations>): string {
  const key = FIELD_LABEL_KEYS[field];
  return key ? t(key) : field;
}

function formatActivityDescription(
  activity: IssueActivity,
  t: ReturnType<typeof useTranslations>,
  formatValue: FormatValue,
): string {
  const actorName = activity.actor?.displayName ?? t('issueDetail.activity.system');
  const eventKey = EVENT_KEYS[activity.field];
  if (eventKey) {
    const value = activity.newValue ?? activity.oldValue ?? '';
    return t(eventKey, { actor: actorName, value: formatValue(activity.field, value) });
  }
  if (activity.field === 'trashed') {
    return t(
      activity.newValue === 'true'
        ? 'issueDetail.activity.trashed'
        : 'issueDetail.activity.restored',
      { actor: actorName },
    );
  }
  const field = getFieldLabel(activity.field, t);

  if (activity.newValue === null) {
    return t('issueDetail.activity.cleared', { actor: actorName, field });
  }
  if (activity.oldValue === null) {
    return t('issueDetail.activity.set', {
      actor: actorName,
      field,
      value: formatValue(activity.field, activity.newValue, activity.newStateName),
    });
  }
  return t('issueDetail.activity.changed', {
    actor: actorName,
    field,
    newValue: formatValue(activity.field, activity.newValue, activity.newStateName),
    oldValue: formatValue(activity.field, activity.oldValue, activity.oldStateName),
  });
}

const COLLAPSE_THRESHOLD = 5;

export const ActivityTimeline = observer(function ActivityTimeline({
  issueId,
  refetchKey,
}: ActivityTimelineProps) {
  const t = useTranslations();
  const { formatRelativeTime } = useFormatters();
  const formatValue = useActivityValue();
  const [expanded, setExpanded] = useState(false);

  const {
    data: activities,
    loading,
    error,
    refetch,
  } = useRetryableFetch<IssueActivity[]>(
    async () => {
      const activities = await gqlQuery<IssueActivity[]>(
        ISSUE_ACTIVITIES_QUERY,
        { issueId, limit: 50 },
        'issueActivities',
      );
      // Newest first
      return [...(activities ?? [])].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
    },
    [issueId],
    [],
  );

  const seenKeyRef = useRef(refetchKey);
  useEffect(() => {
    if (seenKeyRef.current === refetchKey) {
      return;
    }
    const timer = setTimeout(() => {
      seenKeyRef.current = refetchKey;
      void refetch({ silent: true });
    }, REFETCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [refetch, refetchKey]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
        <Clock className="h-3.5 w-3.5 animate-pulse" />
        <span>{t('issueDetail.activity.loading')}</span>
      </div>
    );
  }

  if (error && activities.length === 0) {
    return (
      <InlineRetry message={t('issueDetail.activity.failedToLoad')} onRetry={() => refetch()} />
    );
  }

  if (activities.length === 0) {
    return (
      <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
        <Activity className="h-3.5 w-3.5" />
        <span>{t('issueDetail.activity.empty')}</span>
      </div>
    );
  }

  const shouldCollapse = activities.length > COLLAPSE_THRESHOLD;
  const visibleActivities =
    shouldCollapse && !expanded ? activities.slice(0, COLLAPSE_THRESHOLD) : activities;
  const hiddenCount = activities.length - COLLAPSE_THRESHOLD;

  return (
    <div className="flex flex-col gap-0">
      {visibleActivities.map((activity, index) => {
        const actor = activity.actor;
        const isLast = index === visibleActivities.length - 1 && (!shouldCollapse || expanded);

        return (
          <div className="flex gap-3" key={activity.id}>
            {/* Timeline line + avatar */}
            <div className="flex flex-col items-center">
              {actor?.avatarBgColor ? (
                <span title={actor.displayName}>
                  <UserAvatar
                    size="md"
                    user={{
                      avatarBackgroundColor: actor.avatarBgColor,
                      displayName: actor.displayName,
                      initials: actor.initials,
                    }}
                  />
                </span>
              ) : (
                <span
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-semibold text-muted-foreground"
                  title={actor?.displayName ?? t('issueDetail.activity.system')}
                >
                  {actor?.initials ?? 'S'}
                </span>
              )}
              {!isLast && <div className="my-1 w-px flex-1 bg-muted" />}
            </div>

            {/* Content */}
            <div className={cn('min-w-0 flex-1 pb-3', isLast && 'pb-0')}>
              <p className="text-xs text-muted-foreground">
                {formatActivityDescription(activity, t, formatValue)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {formatRelativeTime(activity.createdAt)}
              </p>
            </div>
          </div>
        );
      })}

      {shouldCollapse && (
        <button
          className="mt-1 text-xs text-brand hover:text-brand-hover"
          onClick={() => setExpanded(e => !e)}
          type="button"
        >
          {expanded
            ? t('issueDetail.activity.showLess')
            : t('issueDetail.activity.showMore', { count: hiddenCount })}
        </button>
      )}
    </div>
  );
});
