'use client';

import { useEffect } from 'react';

/**
 * Escape drops a multi-selection before the page's own Escape (which clears the
 * cursor or closes the detail panel) can see it: one Escape, one surface.
 *
 * A capture listener rather than `useHotkeys`, because bubble-phase listeners
 * run in registration order and this one re-registers whenever the selection
 * appears, which would put it behind the page's. An open popover, menu, dialog
 * or the detail panel keeps first claim on the key.
 */
export function useClearOnEscape(active: boolean, onClear: () => void) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: `onClear` only calls a state setter; re-registering per render would be wasted work
  useEffect(() => {
    if (!active) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) {
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      if (
        // Ticking a row leaves the focus on its checkbox, which has no use for Escape.
        target?.closest(
          'input:not([type="checkbox"]), textarea, [contenteditable="true"], dialog, [role="menu"]',
        ) ||
        document.querySelector('[aria-haspopup][aria-expanded="true"], [role="dialog"]')
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onClear();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active]);
}
