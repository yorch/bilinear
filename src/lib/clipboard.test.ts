// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyToClipboard } from './clipboard';

const stub = (clipboard: unknown) =>
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });

describe('copyToClipboard', () => {
  afterEach(() => stub(undefined));

  it('writes the text and reports success', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stub({ writeText });
    await expect(copyToClipboard('secret')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('secret');
  });

  it('reports failure when the write is refused', async () => {
    stub({ writeText: vi.fn().mockRejectedValue(new Error('denied')) });
    await expect(copyToClipboard('secret')).resolves.toBe(false);
  });

  it('reports failure instead of throwing outside a secure context', async () => {
    stub(undefined);
    await expect(copyToClipboard('secret')).resolves.toBe(false);
  });
});
