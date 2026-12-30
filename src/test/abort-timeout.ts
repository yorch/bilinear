import { vi } from 'vitest';

/**
 * Put `AbortSignal.timeout` on `setTimeout`, so that `vi.useFakeTimers()` drives
 * it; the native one keeps its own clock. Undo with `vi.restoreAllMocks()`.
 */
export function useFakeAbortTimeouts(): void {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new DOMException('The operation timed out', 'TimeoutError'));
    }, ms);
    return controller.signal;
  });
}
