/**
 * One loader per lazily loaded module, shared by the component that renders it
 * and by the preload. The bundler compiles every `import()` expression to a loader
 * of its own with its own list of chunks, so a preload that writes the import again
 * can fetch less than the component goes on to ask for.
 */
export const loadCommandPalette = () => import('@/components/command-palette/command-palette');
export const loadIssueDetailPanel = () => import('@/components/issues/issue-detail-panel');
export const loadTipTapEditor = () => import('@/components/editor/tiptap-editor');

/** Opening an issue and writing one have to work offline, also the first time. */
export function preloadLazyChunks(): void {
  void Promise.allSettled([loadIssueDetailPanel(), loadTipTapEditor(), loadCommandPalette()]);
}

/**
 * "Try again" for an error boundary. React keeps a failed lazy import for good, so
 * rendering again fails again; only a new page load asks for the file once more.
 * Not while offline, where the reload itself would fail and take the app with it.
 */
export function retryRender(
  error: Error,
  reset: () => void,
  reload = () => window.location.reload(),
): void {
  if (error.name === 'ChunkLoadError' && navigator.onLine) {
    reload();
  } else {
    reset();
  }
}
