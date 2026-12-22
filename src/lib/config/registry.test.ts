import { describe, expect, it } from 'vitest';
import { parseSampleRate } from '../env-defaults';
import {
  defaultForScope,
  getSetting,
  InvalidSettingValueError,
  numericSettingDefault,
  parseEnvValue,
  SETTINGS,
  settingsForScope,
  validateSettingValue,
} from './registry';
import type { SettingDefinition, SettingScope } from './types';
import { SCOPE_ORDER } from './types';

/**
 * These are registry *invariants*, not per-knob tests. A registry-driven system
 * fails as a whole when a declaration is malformed — a default outside its own
 * bounds, a duplicate key, a knob storable at a scope it never declares — and
 * one test per knob would neither catch those nor survive adding knob 61.
 */
describe('registry invariants', () => {
  it('has no duplicate keys', () => {
    const keys = SETTINGS.map(s => s.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('declares at least one scope for every knob', () => {
    for (const s of SETTINGS) {
      expect(s.scopes.length, s.key).toBeGreaterThan(0);
    }
  });

  it('orders every scopes list by precedence', () => {
    // Resolution walks SCOPE_ORDER and takes the last match, so a list written
    // out of order would still resolve correctly — but it would read as though
    // precedence were something else. Keeping them ordered is what makes the
    // declaration legible.
    for (const s of SETTINGS) {
      const ranks = s.scopes.map(scope => SCOPE_ORDER.indexOf(scope));
      expect(
        [...ranks].sort((a, b) => a - b),
        s.key,
      ).toEqual(ranks);
    }
  });

  it('gives every knob a default inside its own bounds', () => {
    for (const s of SETTINGS) {
      if (!s.bounds) {
        continue;
      }
      if (s.type === 'string') {
        // Bounds are a length there; the validator check below covers it.
        continue;
      }
      for (const scope of s.scopes) {
        const value = defaultForScope(s, scope);
        expect(typeof value, s.key).toBe('number');
        expect(value as number, `${s.key} @ ${scope}`).toBeGreaterThanOrEqual(s.bounds.min);
        expect(value as number, `${s.key} @ ${scope}`).toBeLessThanOrEqual(s.bounds.max);
      }
    }
  });

  it('bounds the length of a text knob and trims it', () => {
    const name = getSetting('branding.appName') as SettingDefinition;
    expect(validateSettingValue(name, '  Acme  ')).toBe('Acme');
    for (const bad of ['', '   ', 'x'.repeat(61)]) {
      expect(() => validateSettingValue(name, bad), bad).toThrow(InvalidSettingValueError);
    }
    // An AI model left blank means "use the provider's default".
    expect(validateSettingValue(getSetting('ai.openaiModel') as SettingDefinition, '')).toBe('');
  });

  it('gives every default a value its own validator accepts', () => {
    for (const s of SETTINGS) {
      if (s.storage === 'env-only') {
        // env-only knobs carry a placeholder default; they are never stored.
        continue;
      }
      for (const scope of s.scopes) {
        expect(() => validateSettingValue(s, defaultForScope(s, scope)), s.key).not.toThrow();
      }
    }
  });

  it('gives every enum knob a non-empty enumValues list', () => {
    for (const s of SETTINGS) {
      if (s.type === 'enum') {
        expect(s.enumValues?.length, s.key).toBeGreaterThan(0);
        expect(s.enumValues, s.key).toContain(defaultForScope(s));
      }
    }
  });

  it('redacts every env-only secret and never stores it', () => {
    for (const s of SETTINGS) {
      if (s.redacted) {
        expect(s.storage, s.key).toBe('env-only');
      }
    }
  });

  it('binds every env-only knob to an environment variable', () => {
    // An env-only knob with no env binding could never take a value from
    // anywhere — it would be a permanently-constant entry pretending to be
    // configurable.
    for (const s of SETTINGS) {
      if (s.storage === 'env-only') {
        expect(s.env?.name, s.key).toBeTruthy();
      }
    }
  });

  it('lists every knob declared at a scope, including the read-only ones', () => {
    // Asserted against SETTINGS, not against settingsForScope's own output.
    // The earlier version iterated the filtered result and re-asserted the
    // predicate that produced it — mathematically incapable of failing, since
    // no element of `filter(p)` can violate `p`.
    for (const scope of SCOPE_ORDER) {
      const listed = new Set(settingsForScope(scope).map(s => s.key));
      const expected = SETTINGS.filter(s => !s.deprecated && s.scopes.includes(scope)).map(
        s => s.key,
      );
      expect([...listed].sort()).toEqual(expected.sort());
      // env-only knobs are *listed* — the console's job is to say where a value
      // came from, and "an environment variable" is one of the answers. They
      // are kept unwritable by `assertWritable`, not by being hidden.
      for (const s of SETTINGS) {
        if (s.storage === 'env-only' && s.scopes.includes(scope)) {
          expect(listed.has(s.key), s.key).toBe(true);
        }
      }
    }
  });

  it('has at least one env-only knob declaring platform scope', () => {
    // Guards the exclusion assertion above from going vacuous: if the registry
    // ever had no env-only platform knobs, that loop would pass on zero
    // iterations while proving nothing.
    expect(SETTINGS.some(s => s.storage === 'env-only' && s.scopes.includes('platform'))).toBe(
      true,
    );
  });

  it('never makes a knob more editable than it is visible', () => {
    // settingSet/settingClear return the resolved value having checked only
    // `editableBy`; that is safe only while editing is at least as privileged
    // as reading.
    const rank: Record<string, number> = { member: 0, 'org-admin': 1, 'platform-admin': 2 };
    for (const s of SETTINGS) {
      expect(rank[s.editableBy], s.key).toBeGreaterThanOrEqual(rank[s.visibleTo]);
    }
  });

  it('treats only "1" as a set boolean flag', () => {
    // Pins the convention `isEnvFlagSet` implements and `boolEnv` shares. It is
    // written out here rather than imported so that widening the shared
    // predicate turns this red: accepting `'true'` would silently disable the
    // SSRF guard for any deployment that had written `=true` while it was off.
    for (const s of SETTINGS) {
      if (s.type !== 'boolean' || !s.env) {
        continue;
      }
      for (const raw of ['1', '0', 'true', 'false', 'TRUE', 'yes', '']) {
        const viaRegistry = parseEnvValue(s, raw) ?? false;
        expect(viaRegistry, `${s.key} <- "${raw}"`).toBe(raw === '1');
      }
    }
  });

  it('agrees with parseSampleRate on every LOG_HTTP_SAMPLE_RATE input', () => {
    // The console must not report a sample rate the process is not using. It
    // did: the registry rejected `-1` and showed the default 1 while
    // `sampleRateEnv` clamped it to 0, and rejected `1e-3` while the process
    // sampled 0.001. Same class as the boolean-flag drift above.
    const knob = getSetting('log.httpSampleRate');
    expect(knob, 'log.httpSampleRate must exist for this to mean anything').toBeDefined();
    for (const raw of ['1', '0', '0.5', '1e-3', '-1', '2', 'abc', '0x10', '  0.25  ', '']) {
      const viaRegistry = parseEnvValue(knob as SettingDefinition, raw) ?? 1;
      expect(viaRegistry, `"${raw}"`).toBe(parseSampleRate(raw));
    }
  });

  it('never gives an env-resolved knob a per-scope default map', () => {
    // `resolveWithoutDatabase` short-circuits before any scope is walked, so it
    // has no scope to read such a map at — `defaultForScope` would fall back to
    // walking SCOPE_ORDER in reverse and hand back the deepest tier's default.
    // That is the exact bug `deepest` prevents on the database path.
    for (const s of SETTINGS) {
      if (s.storage === 'env-only' || s.env?.mode === 'override') {
        expect(typeof s.default, s.key).not.toBe('object');
      }
    }
  });

  it('uses dotted lowercase keys', () => {
    for (const s of SETTINGS) {
      expect(s.key, s.key).toMatch(/^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9_]+)+$/);
    }
  });
});

describe('validateSettingValue', () => {
  const intKnob = getSetting('limits.maxInitiativeDepth') as SettingDefinition;

  it('accepts an in-range integer', () => {
    expect(validateSettingValue(intKnob, 4)).toBe(4);
  });

  it('rejects a non-integer for an int knob', () => {
    expect(() => validateSettingValue(intKnob, 4.5)).toThrow(InvalidSettingValueError);
  });

  it('rejects below the minimum and above the maximum', () => {
    expect(() => validateSettingValue(intKnob, 0)).toThrow(InvalidSettingValueError);
    expect(() => validateSettingValue(intKnob, 21)).toThrow(InvalidSettingValueError);
  });

  it('coerces a numeric string, since form inputs submit strings', () => {
    expect(validateSettingValue(intKnob, '7')).toBe(7);
  });

  it('rejects a non-numeric string', () => {
    expect(() => validateSettingValue(intKnob, 'abc')).toThrow(InvalidSettingValueError);
  });

  it('rejects the shapes bare Number() would silently accept', () => {
    // '0x10' would otherwise store 16, '1e3' 1000, and '' zero — none of which
    // a form or an env var is ever meant to submit.
    for (const raw of ['0x10', '0b11', '1e3', '', '   ']) {
      expect(() => validateSettingValue(intKnob, raw), raw).toThrow(InvalidSettingValueError);
    }
  });

  it('rejects a boolean for an int knob', () => {
    expect(() => validateSettingValue(intKnob, true)).toThrow(InvalidSettingValueError);
  });

  it('enforces the enum member list', () => {
    const enumKnob = getSetting('ai.provider') as SettingDefinition;
    expect(validateSettingValue(enumKnob, 'openai')).toBe('openai');
    expect(() => validateSettingValue(enumKnob, 'gemini')).toThrow(InvalidSettingValueError);
  });

  it('requires a real boolean for a boolean knob', () => {
    const boolKnob = getSetting('security.allowPrivateWebhookUrls') as SettingDefinition;
    expect(validateSettingValue(boolKnob, true)).toBe(true);
    expect(() => validateSettingValue(boolKnob, 'true')).toThrow(InvalidSettingValueError);
  });
});

describe('parseEnvValue', () => {
  const intKnob = getSetting('webhook.maxAttempts') as SettingDefinition;
  const boolKnob = getSetting('security.allowPrivateWebhookUrls') as SettingDefinition;

  it('treats unset and empty as absent', () => {
    expect(parseEnvValue(intKnob, undefined)).toBeNull();
    expect(parseEnvValue(intKnob, '')).toBeNull();
  });

  it('parses a valid numeric string', () => {
    expect(parseEnvValue(intKnob, '9')).toBe(9);
  });

  it('returns null rather than throwing on a malformed value', () => {
    // env is a *layer*: a bad value must fall through to the layer below, not
    // stop the process from booting.
    expect(parseEnvValue(intKnob, 'nope')).toBeNull();
    expect(parseEnvValue(intKnob, '999')).toBeNull();
  });

  it('treats only "1" as true, matching boolEnv', () => {
    // Deliberately narrow. Accepting 'true' here would make the admin console
    // report a security guard as disabled while the guard was still enforcing.
    expect(parseEnvValue(boolKnob, '1')).toBe(true);
    for (const falsy of ['0', 'false', 'true', 'TRUE', 'yes', 'maybe']) {
      expect(parseEnvValue(boolKnob, falsy), falsy).toBe(false);
    }
  });
});

describe('defaultForScope', () => {
  it('returns the scalar default when there is no per-scope map', () => {
    const knob = getSetting('limits.maxExportRows') as SettingDefinition;
    expect(defaultForScope(knob, 'org')).toBe(10_000);
  });

  it('prefers the requested scope in a per-scope map', () => {
    const knob: SettingDefinition = {
      default: { org: 3, platform: 1 } as Partial<Record<SettingScope, number>>,
      editableBy: 'platform-admin',
      key: 'test.perScope',
      labelKey: 'x',
      scopes: ['platform', 'org'],
      storage: 'db',
      type: 'int',
      visibleTo: 'member',
    };
    expect(defaultForScope(knob, 'org')).toBe(3);
    expect(defaultForScope(knob, 'platform')).toBe(1);
  });

  it('falls back to the highest-precedence declared scope when the map omits one', () => {
    const knob: SettingDefinition = {
      default: { platform: 1 } as Partial<Record<SettingScope, number>>,
      editableBy: 'platform-admin',
      key: 'test.partialMap',
      labelKey: 'x',
      scopes: ['platform', 'org', 'team'],
      storage: 'db',
      type: 'int',
      visibleTo: 'member',
    };
    expect(defaultForScope(knob, 'team')).toBe(1);
  });
});

describe('numericSettingDefault', () => {
  it('throws on an unknown key so a typo fails at module load', () => {
    expect(() => numericSettingDefault('nope.missing')).toThrow();
  });

  it('throws when the knob is not numeric', () => {
    expect(() => numericSettingDefault('ai.provider')).toThrow();
  });
});
