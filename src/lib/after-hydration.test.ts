import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Module = typeof import('./after-hydration');

describe('afterHydration', () => {
  let afterHydration: Module['afterHydration'];
  let markPageHydrated: Module['markPageHydrated'];

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    ({ afterHydration, markPageHydrated } = await import('./after-hydration'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for the page however long it takes to hydrate', () => {
    const callback = vi.fn();
    afterHydration(callback);
    vi.advanceTimersByTime(20_000);
    expect(callback).not.toHaveBeenCalled();

    markPageHydrated();
    expect(callback).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(callback).toHaveBeenCalledOnce();
  });

  it('never runs in the caller, even on a hydrated page', () => {
    markPageHydrated();
    const callback = vi.fn();
    afterHydration(callback);
    expect(callback).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(callback).toHaveBeenCalledOnce();
  });

  it('still runs when no page ever reports', () => {
    const callback = vi.fn();
    afterHydration(callback);
    vi.advanceTimersByTime(31_000);
    expect(callback).toHaveBeenCalledOnce();
  });

  it('can be cancelled before and after hydration', () => {
    const callback = vi.fn();
    afterHydration(callback)();
    const cancelLate = afterHydration(callback);
    markPageHydrated();
    cancelLate();
    vi.runAllTimers();
    expect(callback).not.toHaveBeenCalled();
  });
});
