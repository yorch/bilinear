import { humanizeAction } from '@/components/settings/audit-action';
import type { PlatformAuditEntry } from '@/lib/admin-api';

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** `t()` echoes a key it does not know; use the fallback instead. */
function labelOr(t: Translate, key: string, fallback: string): string {
  const label = t(key);
  return label === key ? fallback : label;
}

export function platformAuditAction(t: Translate, action: string): string {
  return labelOr(t, `admin.audit.actions.${action}`, humanizeAction(action));
}

export function platformAuditTargetType(t: Translate, type: string): string {
  return labelOr(t, `admin.audit.targets.${type}`, type);
}

/** One line saying what changed, for the actions whose name alone does not. */
export function platformAuditDetail(
  t: Translate,
  entry: Pick<PlatformAuditEntry, 'action' | 'metadata'>,
): string | null {
  const meta = entry.metadata ?? {};
  if (entry.action === 'setting.changed' && typeof meta.key === 'string') {
    const show = (value: unknown) =>
      value === null || value === undefined ? t('admin.audit.unset') : String(value);
    return t('admin.audit.change', {
      from: show(meta.previousValue),
      setting: labelOr(t, `config.${meta.key}`, meta.key),
      to: show(meta.value),
    });
  }
  if (entry.action === 'tenant.suspended' && typeof meta.reason === 'string' && meta.reason) {
    return t('admin.audit.reason', { reason: meta.reason });
  }
  if (entry.action === 'impersonation.action' && Array.isArray(meta.operations)) {
    return meta.operations.join(', ');
  }
  return null;
}
