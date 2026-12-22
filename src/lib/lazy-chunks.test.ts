import { globSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { retryRender } from './lazy-chunks';

const LAZY = ['command-palette', 'issue-detail-panel', 'tiptap-editor'];

describe('lazy chunks', () => {
  it.each(LAZY)('%s is imported lazily in one place, so the preload fetches what is used', name => {
    const sites = globSync('src/**/*.{ts,tsx}')
      .filter(file => !file.includes('.test.'))
      .flatMap(file => {
        const text = readFileSync(file, 'utf8');
        return [...text.matchAll(/\bimport\(\s*'([^']+)'/g)]
          .filter(([, path]) => path.split('/').at(-1) === name)
          .map(() => file);
      });
    expect(sites).toEqual(['src/lib/lazy-chunks.ts']);
  });
});

describe('retryRender', () => {
  afterEach(() => vi.unstubAllGlobals());
  const chunkError = Object.assign(new Error('x'), { name: 'ChunkLoadError' });

  it('reloads the page after a failed chunk, and renders again otherwise', () => {
    vi.stubGlobal('navigator', { onLine: true });
    const reset = vi.fn();
    const reload = vi.fn();
    retryRender(chunkError, reset, reload);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
    retryRender(new Error('x'), reset, reload);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('does not reload while offline', () => {
    vi.stubGlobal('navigator', { onLine: false });
    const reset = vi.fn();
    const reload = vi.fn();
    retryRender(chunkError, reset, reload);
    expect(reload).not.toHaveBeenCalled();
    expect(reset).toHaveBeenCalledTimes(1);
  });
});
