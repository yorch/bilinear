/**
 * Runs client-only work once React has hydrated the server-rendered page.
 *
 * A layout's effect is too early for anything that writes to the stores: Next
 * streams the page behind the workspace guard's queries, and React hydrates it
 * as its own Suspense boundary, in a later task. Filling the stores before then
 * makes the page's first client render differ from its HTML, so React discards
 * the tree (React error 418). Neither the `load` event nor an idle browser says that
 * boundary is done, so it reports itself: `PageHydrated` renders inside it.
 */

/** Only a page whose boundary never mounts gets here; it still needs its data. */
const FALLBACK_MS = 30_000;

let hydrated = false;
const waiting = new Set<() => void>();

/** Called from an effect inside the page's Suspense boundary. */
export function markPageHydrated(): void {
  hydrated = true;
  for (const run of [...waiting]) {
    run();
  }
}

/**
 * Calls `callback` after hydration, never synchronously. Returns a function
 * that cancels the pending call.
 */
export function afterHydration(callback: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const run = () => {
    waiting.delete(run);
    clearTimeout(timer);
    timer = setTimeout(callback, 0);
  };

  if (hydrated) {
    timer = setTimeout(callback, 0);
  } else {
    waiting.add(run);
    timer = setTimeout(run, FALLBACK_MS);
  }

  return () => {
    waiting.delete(run);
    clearTimeout(timer);
  };
}
