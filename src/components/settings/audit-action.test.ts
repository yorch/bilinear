import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { translate } from '@/lib/i18n';
import en from '@/lib/i18n/locales/en.json';
import es from '@/lib/i18n/locales/es.json';
import {
  AUDIT_ACTIONS,
  auditActionLabel,
  auditDetail,
  auditImpersonator,
  auditResourceLabel,
  endOfDayIso,
  humanizeAction,
  resolveAuditResourceName,
  startOfDayIso,
} from './audit-action';

const tEn = (key: string) => translate('en', key);
const tEs = (key: string) => translate('es', key);

function lookup(dict: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((n, k) => (n as Record<string, unknown> | undefined)?.[k], dict);
}

describe('AUDIT_ACTIONS', () => {
  it('offers only actions that some server code writes', () => {
    const sources = (readdirSync('src/server', { recursive: true }) as string[])
      .concat(
        (readdirSync('src/app/api', { recursive: true }) as string[]).map(f => `../app/api/${f}`),
      )
      .filter(
        f => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('audit-log.service.ts'),
      )
      .map(f => readFileSync(`src/server/${f}`, 'utf8'))
      .join('\n');
    expect(AUDIT_ACTIONS.filter(a => !sources.includes(`'${a}'`))).toEqual([]);
  });

  it('offers every action the server type allows', () => {
    const union = readFileSync('src/server/services/audit-log.service.ts', 'utf8')
      .split('export type AuditAction =')[1]
      .split(';')[0];
    const actions = [...union.matchAll(/'([^']+)'/g)].map(m => m[1]);
    expect(actions.length).toBeGreaterThan(0);
    expect([...AUDIT_ACTIONS].sort()).toEqual(actions.sort());
  });
});

describe('auditActionLabel', () => {
  it('has a translation for every known action in every locale', () => {
    for (const action of AUDIT_ACTIONS) {
      expect(typeof lookup(en, `settings.auditLog.actions.${action}`), action).toBe('string');
      expect(typeof lookup(es, `settings.auditLog.actions.${action}`), action).toBe('string');
    }
  });

  it('localises: Spanish differs from English', () => {
    expect(auditActionLabel(tEs, 'team.created')).not.toBe(auditActionLabel(tEn, 'team.created'));
  });

  it('falls back to a humanised id for an action the dictionary lacks', () => {
    expect(auditActionLabel(tEn, 'brand_new.thing_happened')).toBe('Brand new thing happened');
    expect(humanizeAction('member.role_changed')).toBe('Member role changed');
  });
});

describe('auditDetail', () => {
  const t = (key: string, params?: Record<string, string | number>) => translate('en', key, params);

  it('says which settings changed', () => {
    expect(auditDetail(t, 'saml.configured', { changed: ['idpCert', 'ssoEnforced'] })).toBe(
      'Changed: certificate, Enforce SSO',
    );
    expect(auditDetail(t, 'webhook.updated', { changed: ['somethingNew'] })).toBe(
      'Changed: somethingNew',
    );
    expect(auditDetail(t, 'team.created', { name: 'Web' })).toBeNull();
  });

  it('says what a platform admin did, and when it was refused', () => {
    const metadata = { impersonatorName: 'Pat', operations: ['issueCreate'] };
    expect(auditDetail(t, 'impersonation.action', metadata)).toBe('issueCreate');
    expect(auditDetail(t, 'impersonation.action', { ...metadata, failed: true })).toBe(
      'Refused or failed: issueCreate',
    );
    expect(auditImpersonator('impersonation.action', metadata)).toBe('Pat');
    expect(auditImpersonator('team.created', metadata)).toBeNull();
  });
});

describe('day boundaries', () => {
  it('brackets a whole local day', () => {
    const from = new Date(startOfDayIso('2026-03-05') as string);
    const to = new Date(endOfDayIso('2026-03-05') as string);
    expect(to.getTime() - from.getTime()).toBe(24 * 60 * 60 * 1000 - 1);
  });

  it('rejects garbage', () => {
    expect(startOfDayIso('nope')).toBeNull();
    expect(endOfDayIso('')).toBeNull();
  });
});

describe('auditResourceLabel', () => {
  it('localises the resource type instead of echoing the model name', () => {
    const en = auditResourceLabel(tEn, 'OrganizationMember', 'f6681a4d-0000', undefined);
    const es = auditResourceLabel(tEs, 'OrganizationMember', 'f6681a4d-0000', undefined);
    expect(en.type).toBe('Member');
    expect(es.type).not.toBe(en.type);
    expect(en.id).toBe('f6681a4d');
  });

  it('prefers a resolved name over the short id', () => {
    const r = auditResourceLabel(tEn, 'Team', 'abc-123', () => 'Engineering');
    expect(r.id).toBe('Engineering');
  });

  it('humanises an unknown type', () => {
    expect(auditResourceLabel(tEn, 'FooBar', null).type).toBe('Foo Bar');
  });
});

describe('a changed setting', () => {
  it('names the setting and both values, and no raw id', () => {
    const metadata = { key: 'webhook.maxAttempts', previousValue: null, value: 5 };
    expect(auditDetail(tEn, 'settings.config_changed', metadata)).toBe(
      'webhook.maxAttempts: not set → 5',
    );
    expect(auditResourceLabel(tEn, 'Setting', '95f90349-0000').id).toBeNull();
  });
});

describe('resolveAuditResourceName', () => {
  const lookups = {
    member: (id: string) => (id === 'u1' ? 'Ada Lovelace' : null),
    team: (id: string) => (id === 't1' ? 'Engineering' : null),
  };

  it('resolves members from the user lookup, not the short id', () => {
    expect(resolveAuditResourceName('OrganizationMember', 'u1', null, lookups)).toBe(
      'Ada Lovelace',
    );
  });

  it('resolves teams', () => {
    expect(resolveAuditResourceName('Team', 't1', null, lookups)).toBe('Engineering');
  });

  it('reads a webhook name from the row metadata', () => {
    expect(resolveAuditResourceName('Webhook', 'w1', { name: 'Deploys' }, lookups)).toBe('Deploys');
  });

  it('returns null when unresolvable so the label falls back to the short id', () => {
    expect(resolveAuditResourceName('OrganizationMember', 'gone', null, lookups)).toBeNull();
    expect(resolveAuditResourceName('Webhook', 'w1', { name: '  ' }, lookups)).toBeNull();
    expect(resolveAuditResourceName('Webhook', 'w1', undefined, lookups)).toBeNull();
    const label = auditResourceLabel(tEn, 'Webhook', 'abcdef123456', (type, id) =>
      resolveAuditResourceName(type, id, null, lookups),
    );
    expect(label.id).toBe('abcdef12');
  });
});
