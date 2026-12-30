import { describe, expect, it } from 'vitest';
import { isValidEmail, normalizeEmail } from './email-address';

describe('isValidEmail', () => {
  it.each([
    'ada@example.com',
    'ada.lovelace+tag@mail.example.co.uk',
    "o'brien_99-x@sub.example.io",
    'a!#$%&*/=?^`{|}~b@example.com',
  ])('accepts %s', email => {
    expect(isValidEmail(email)).toBe(true);
  });

  // Each of these is delivered to victim@corp.test by an address-list parser,
  // while counting as a different address for rate limits and `users.email`.
  it.each([
    '1,victim@corp.test',
    '2;victim@corp.test',
    'zz<victim@corp.test>',
    'zz <victim@corp.test>',
    'group:victim@corp.test',
    '(note)victim@corp.test',
    '"quoted"@corp.test',
    'back\\slash@corp.test',
    'victim@[10.0.0.1].test',
    'victim@corp.test,other@corp.test',
    'victim@corp.test>',
  ])('refuses %s, which a mail parser reads as structure', email => {
    expect(isValidEmail(email)).toBe(false);
  });

  it('refuses control characters, whitespace and malformed shapes', () => {
    for (const email of [
      'a\r\nBcc: x@y.test@corp.test',
      'a\u0000b@corp.test',
      'a\u007fb@corp.test',
      'a b@corp.test',
      'nodomain',
      'a@nodot',
      'a@.corp.test',
      '',
      `${'x'.repeat(250)}@a.co`,
      null,
      42,
    ]) {
      expect(isValidEmail(email)).toBe(false);
    }
  });
});

describe('normalizeEmail', () => {
  it('trims and lower-cases', () => {
    expect(normalizeEmail('  Ada@Example.COM ')).toBe('ada@example.com');
  });
});
