/**
 * Every usage event this app sends, and the mutation whose success causes it.
 *
 * `gql()` reports successful responses here, so one table covers direct calls
 * and the offline queue alike, and only writes the server accepted count.
 * Properties are fixed values: nothing from a mutation's input or result is
 * ever read, because those hold what people typed.
 *
 * Adding an event is one line. `events.test.ts` checks the keys against the
 * GraphQL schema, so a renamed mutation cannot silently stop reporting.
 */
export interface UsageEvent {
  name: string;
  props?: { method?: string; source?: string };
}

export const MUTATION_EVENTS: Readonly<Record<string, UsageEvent>> = {
  automationRuleCreate: { name: 'automation_created' },
  commentCreate: { name: 'comment_created' },
  csvImportIssues: { name: 'issues_imported', props: { source: 'csv' } },
  customViewCreate: { name: 'view_created' },
  cycleCreate: { name: 'cycle_created' },
  documentCreate: { name: 'document_created' },
  emailVerify: { name: 'login', props: { method: 'email' } },
  githubAuthExchange: { name: 'login', props: { method: 'github' } },
  githubImportRun: { name: 'issues_imported', props: { source: 'github' } },
  googleAuthExchange: { name: 'login', props: { method: 'google' } },
  initiativeCreate: { name: 'initiative_created' },
  issueCreate: { name: 'issue_created' },
  issuesBulkUpdate: { name: 'issues_bulk_updated' },
  issueTriageAccept: { name: 'triage_accepted' },
  organizationCreate: { name: 'workspace_created' },
  organizationInviteAccept: { name: 'invite_accepted' },
  organizationInviteCreate: { name: 'invite_sent' },
  projectCreate: { name: 'project_created' },
  projectUpdateCreate: { name: 'project_update_posted' },
  teamCreate: { name: 'team_created' },
  webhookCreate: { name: 'webhook_created' },
};
