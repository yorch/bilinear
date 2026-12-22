import { describe, expect, it } from 'vitest';
import { parseNumberDraft, parseTextDraft } from './number-draft';

describe('parseNumberDraft', () => {
  it('rejects an empty draft instead of coercing it to 0', () => {
    expect(parseNumberDraft('')).toEqual({ ok: false, reason: 'empty' });
    expect(parseNumberDraft('   ')).toEqual({ ok: false, reason: 'empty' });
  });

  it('accepts a genuine 0 when the bounds allow it', () => {
    expect(parseNumberDraft('0', { min: 0 })).toEqual({ ok: true, value: 0 });
  });

  it('rejects non-numeric text', () => {
    expect(parseNumberDraft('abc')).toEqual({ ok: false, reason: 'invalid' });
    expect(parseNumberDraft('Infinity')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('enforces min and max inclusively', () => {
    expect(parseNumberDraft('0', { max: 10, min: 1 })).toEqual({ ok: false, reason: 'range' });
    expect(parseNumberDraft('11', { max: 10, min: 1 })).toEqual({ ok: false, reason: 'range' });
    expect(parseNumberDraft('1', { max: 10, min: 1 })).toEqual({ ok: true, value: 1 });
    expect(parseNumberDraft('10', { max: 10, min: 1 })).toEqual({ ok: true, value: 10 });
  });

  it('treats null bounds as unbounded', () => {
    expect(parseNumberDraft('-5', { max: null, min: null })).toEqual({ ok: true, value: -5 });
  });

  it('rejects a fraction only for a whole-number knob', () => {
    expect(parseNumberDraft('1.5', { integer: true })).toEqual({ ok: false, reason: 'fraction' });
    expect(parseNumberDraft('1.5')).toEqual({ ok: true, value: 1.5 });
  });
});

describe('parseTextDraft', () => {
  it('trims, and applies the length bounds to what is left', () => {
    const bounds = { max: 5, min: 1 };
    expect(parseTextDraft('  Acme ', bounds)).toEqual({ ok: true, value: 'Acme' });
    expect(parseTextDraft('   ', bounds)).toEqual({ ok: false, reason: 'empty' });
    expect(parseTextDraft('Acme Inc', bounds)).toEqual({ ok: false, reason: 'tooLong' });
    expect(parseTextDraft('', { max: null, min: null })).toEqual({ ok: true, value: '' });
  });
});
