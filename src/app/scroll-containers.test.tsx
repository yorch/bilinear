import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const CSS = readFileSync(join(process.cwd(), 'src/app/globals.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);
const RULE = /@layer base \{\s*([^{}]*\boverflow-y-auto[^{}]*)\{\s*position: relative;/;

describe('scroll containers', () => {
  const selector = CSS.match(RULE)?.[1].trim() ?? '';
  const matches = (html: string) => {
    document.body.innerHTML = html;
    return document.body.firstElementChild?.matches(selector);
  };

  it('contain what is positioned inside them', () => {
    expect(selector).not.toBe('');
    expect(matches('<div class="flex flex-1 overflow-y-auto"></div>')).toBe(true);
    expect(matches('<div class="md:overflow-auto"></div>')).toBe(true);
    expect(matches('<div class="hidden overflow-x-auto"></div>')).toBe(true);
    expect(matches('<div class="overflow-hidden"></div>')).toBe(false);
  });

  it('leave alone what the browser itself positions', () => {
    expect(matches('<dialog class="overflow-y-auto"></dialog>')).toBe(false);
    expect(matches('<div popover="manual" class="overflow-y-auto"></div>')).toBe(false);
  });

  it('lose to every position utility', () => {
    // `:where()` alone has no specificity; anything outside it would.
    expect(selector.replace(/:where\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g, '').trim()).toBe('');
  });
});
