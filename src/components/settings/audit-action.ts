/**
 * Every action the server writes (`AuditAction` in audit-log.service.ts). The
 * page's filter dropdown and its labels both derive from this list.
 */
export const AUDIT_ACTIONS = [
  'api_key.created',
  'api_key.revoked',
  'audit_log.exported',
  'automation.created',
  'automation.deleted',
  'automation.disabled',
  'automation.enabled',
  'automation.updated',
  'auth.login',
  'auth.logout',
  'github.disconnected',
  'github.webhook_secret_revealed',
  'github.webhook_secret_rotated',
  'impersonation.action',
  'impersonation.ended',
  'impersonation.started',
  'import.completed',
  'issue.archived',
  'issue.bulk_updated',
  'issue.created',
  'issue.deleted',
  'member.invite_accepted',
  'member.invite_revoked',
  'member.invited',
  'member.left',
  'member.removed',
  'member.role_changed',
  'organization.ai_settings_updated',
  'organization.exported',
  'organization.updated',
  'project.roadmap_visibility_changed',
  'roadmap.updated',
  'saml.configured',
  'saml.disabled',
  'saml.enabled',
  'scim.group_created',
  'scim.group_deleted',
  'scim.group_updated',
  'scim.token_created',
  'scim.token_revoked',
  'scim.user_deprovisioned',
  'scim.user_provisioned',
  'scim.user_staged',
  'scim.user_updated',
  'settings.config_changed',
  'slack.default_team_changed',
  'slack.disconnected',
  'team.created',
  'team.deleted',
  'team.member_added',
  'team.member_removed',
  'team.member_role_changed',
  'team.updated',
  'webhook.archived',
  'webhook.created',
  'webhook.deleted',
  'webhook.redelivered',
  'webhook.secret_rotated',
  'webhook.tested',
  'webhook.updated',
] as const;

/** 'member.role_changed' -> 'Member role changed'. English-only last resort. */
export function humanizeAction(action: string): string {
  const text = action.replace(/[._]/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Localised label for an audit action. A missing translation makes `t()` echo
 * the key back, which is how an action the dictionary does not know yet (a new
 * server-side `AuditAction`) is detected and humanised instead of rendering a
 * dotted path.
 */
export function auditActionLabel(
  t: (key: string, params?: Record<string, string | number>) => string,
  action: string,
): string {
  const key = `settings.auditLog.actions.${action}`;
  const label = t(key);
  return label === key ? humanizeAction(action) : label;
}

/**
 * Display text for an audit row's Resource column: the localised type plus the
 * best name we can resolve (`resolveName`, from the client stores), else the
 * short id. The raw model name ("OrganizationMember") is never shown to people.
 */
export function auditResourceLabel(
  t: (key: string, params?: Record<string, string | number>) => string,
  resourceType: string,
  resourceId: string | null,
  resolveName?: (type: string, id: string) => string | null,
): { id: string | null; type: string } {
  const key = `settings.auditLog.resourceTypes.${resourceType}`;
  const translated = t(key);
  const type =
    translated === key
      ? resourceType.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase())
      : translated;
  // A setting's resource id is whom it applies to; which one is in the detail line.
  if (!resourceId || resourceType === 'Setting') {
    return { id: null, type };
  }
  return { id: resolveName?.(resourceType, resourceId) ?? resourceId.slice(0, 8), type };
}

/**
 * One line under the action for the rows whose label alone hides what happened:
 * which settings changed, and what a platform admin did while impersonating.
 */
export function auditDetail(
  t: (key: string, params?: Record<string, string | number>) => string,
  action: string,
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter(v => typeof v === 'string') : [];
  if (action === 'impersonation.action') {
    const operations = strings(metadata?.operations).join(', ');
    return operations && metadata?.failed === true
      ? t('settings.auditLog.detail.failed', { operations })
      : operations || null;
  }
  if (action === 'settings.config_changed' && typeof metadata?.key === 'string') {
    const show = (value: unknown) =>
      value === null || value === undefined
        ? t('settings.auditLog.detail.unset')
        : typeof value === 'string'
          ? value
          : JSON.stringify(value);
    return `${metadata.key}: ${show(metadata.previousValue)} → ${show(metadata.value)}`;
  }
  const changed = strings(metadata?.changed).map(field => {
    const key = `settings.auditLog.detail.fields.${field}`;
    const label = t(key);
    return label === key ? field : label;
  });
  return changed.length > 0
    ? t('settings.auditLog.detail.changed', { fields: changed.join(', ') })
    : null;
}

/** The platform admin behind an impersonated session's row; the row's user is who they acted as. */
export function auditImpersonator(
  action: string,
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  const name = action.startsWith('impersonation.') ? metadata?.impersonatorName : null;
  return typeof name === 'string' && name ? name : null;
}

export interface AuditNameLookups {
  member: (id: string) => string | null;
  team: (id: string) => string | null;
}

/**
 * Best human name for an audit row's resource: the client stores' current name
 * for members and teams, else the `name` the entry recorded, which also survives
 * the thing being deleted. Null when nothing resolves, so the caller falls back
 * to the short id.
 */
export function resolveAuditResourceName(
  type: string,
  id: string,
  metadata: Record<string, unknown> | null | undefined,
  lookups: AuditNameLookups,
): string | null {
  const found =
    type === 'Team'
      ? lookups.team(id)
      : type === 'OrganizationMember' || type === 'User'
        ? lookups.member(id)
        : null;
  const recorded = metadata?.name;
  return found ?? (typeof recorded === 'string' && recorded.trim() ? recorded : null);
}

/** `YYYY-MM-DD` (a date input value) -> ISO instant at the start of that local day. */
export function startOfDayIso(date: string): string | null {
  const d = new Date(`${date}T00:00:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** `YYYY-MM-DD` -> ISO instant at the last millisecond of that local day. */
export function endOfDayIso(date: string): string | null {
  const d = new Date(`${date}T23:59:59.999`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
