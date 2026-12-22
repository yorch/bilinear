// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { afterHydration } from './after-hydration';

function setReadyState(state: DocumentReadyState) {
  Object.defineProperty(document, 'readyState', { configurable: true, value: state });
}

describe('afterHydration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
  });

  afterEach(() => {
    setReadyState('complete');
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('waits for the page to load', () => {
    setReadyState('interactive');
    const callback = vi.fn();
    afterHydration(callback);
    vi.runAllTimers();
    expect(callback).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('load'));
    vi.runAllTimers();
    expect(callback).toHaveBeenCalledOnce();
  });

  it('never runs in the caller, even on a loaded page', () => {
    setReadyState('complete');
    const callback = vi.fn();
    afterHydration(callback);
    expect(callback).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(callback).toHaveBeenCalledOnce();
  });

  it('can be cancelled before and after load', () => {
    setReadyState('interactive');
    const callback = vi.fn();
    afterHydration(callback)();
    window.dispatchEvent(new Event('load'));

    setReadyState('complete');
    afterHydration(callback)();
    vi.runAllTimers();
    expect(callback).not.toHaveBeenCalled();
  });
});
