import { expect, it } from 'vitest';
import { translate } from '@/lib/i18n';
import { platformAuditAction, platformAuditDetail } from './platform-audit';

const t = (key: string, params?: Record<string, string | number>) => translate('en', key, params);

it('says which setting changed, from what to what', () => {
  const change = (previousValue: unknown, value: unknown) =>
    platformAuditDetail(t, {
      action: 'setting.changed',
      metadata: { key: 'invite.expiryDays', previousValue, value },
    });
  expect(change(7, 14)).toBe('Invite expiry (days): 7 → 14');
  expect(change(7, null)).toBe('Invite expiry (days): 7 → default');
});

it('labels archiving as what the console calls it, and survives an unknown action', () => {
  expect(platformAuditAction(t, 'tenant.deleted')).toBe('Workspace archived');
  expect(platformAuditAction(t, 'moon.landed')).toBe('Moon landed');
});
