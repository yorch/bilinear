/**
 * Runs `callback` once React has hydrated the server-rendered page.
 *
 * A layout's effect is too early: Next streams the page segment, and React
 * hydrates it in a later task. Filling the stores before then makes the first
 * client render of the page differ from its HTML, so React throws the whole
 * tree away. The page has fully arrived at `load`, and hydration tasks run
 * before the browser goes idle.
 *
 * Returns a function that cancels the pending call.
 */
export function afterHydration(callback: () => void): () => void {
  let cancelIdle: (() => void) | null = null;

  const whenIdle = () => {
    if (typeof requestIdleCallback === 'function') {
      // Bounded, so a busy page still gets its data.
      const id = requestIdleCallback(callback, { timeout: 1000 });
      cancelIdle = () => cancelIdleCallback(id);
    } else {
      const id = setTimeout(callback, 50);
      cancelIdle = () => clearTimeout(id);
    }
  };

  if (document.readyState === 'complete') {
    whenIdle();
  } else {
    window.addEventListener('load', whenIdle, { once: true });
  }

  return () => {
    window.removeEventListener('load', whenIdle);
    cancelIdle?.();
  };
}
