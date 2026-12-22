'use client';

import { type RefObject, useLayoutEffect } from 'react';

const PANEL_GAP_PX = 4;
const PANEL_MARGIN_PX = 8;

/**
 * Positioning classes for a panel driven by `usePopoverPlacement`. They read
 * custom properties rather than inline `top`/`left`, so a `max-md:` override
 * such as `MOBILE_SHEET` still wins over the measured position.
 */
export const ANCHORED_PANEL_CLASS =
  'fixed top-(--panel-top,auto) right-auto bottom-(--panel-bottom,auto) left-(--panel-left,auto) z-50 max-h-(--panel-max-h,none) overflow-y-auto text-foreground';

/**
 * Where a panel goes, in viewport coordinates. It hangs below the trigger from
 * the edge asked for, opens upward only when it does not fit below and there is
 * more room above, swaps edges when the asked-for one would run off screen, and
 * is capped to the room there is.
 */
export function placePanel(
  trigger: Pick<DOMRect, 'bottom' | 'left' | 'right' | 'top'>,
  panel: Pick<DOMRect, 'height' | 'width'>,
  viewport: { height: number; width: number },
  { align = 'left', upward }: { align?: 'left' | 'right'; upward?: boolean } = {},
) {
  const inset = PANEL_GAP_PX + PANEL_MARGIN_PX;
  const below = viewport.height - trigger.bottom - inset;
  const above = trigger.top - inset;
  const openUpward = upward ?? (panel.height > below && above > below);

  const fromLeft = trigger.left;
  const fromRight = trigger.right - panel.width;
  const maxLeft = viewport.width - PANEL_MARGIN_PX - panel.width;
  const fits = (left: number) => left >= PANEL_MARGIN_PX && left <= maxLeft;
  const [wanted, other] = align === 'right' ? [fromRight, fromLeft] : [fromLeft, fromRight];
  const left = fits(wanted) || !fits(other) ? wanted : other;

  return {
    left: Math.max(PANEL_MARGIN_PX, Math.min(left, maxLeft)),
    maxHeight: Math.max(0, openUpward ? above : below),
    openUpward,
  };
}

/**
 * Anchor an open popover panel to its trigger, in the browser's top layer.
 *
 * The panel stays where it is in the DOM, so outside-click `contains` checks,
 * React event bubbling and a surrounding `<dialog>`'s focus trap keep working,
 * but no ancestor's `overflow`, stacking context or transform can clip or cover
 * it. `popover="manual"` because `usePopover` already owns closing; the
 * attribute is set here, not in JSX, since a browser without the API would
 * otherwise keep the panel hidden.
 *
 * The side is chosen once per open: a filtered list that shrinks while the
 * reader types must not jump to the other side of its trigger.
 */
export function usePopoverPlacement(
  open: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLElement | null>,
  align: 'left' | 'right' = 'left',
) {
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!open || !trigger || !panel) {
      return;
    }
    if (typeof panel.showPopover === 'function') {
      panel.setAttribute('popover', 'manual');
      panel.showPopover();
    }

    let upward: boolean | undefined;
    const place = () => {
      const { scrollTop } = panel;
      // Measure the natural height, not the one a previous pass capped.
      panel.style.setProperty('--panel-max-h', 'none');
      const anchor = trigger.getBoundingClientRect();
      panel.style.setProperty('--panel-anchor-w', `${anchor.width}px`);
      const viewport = { height: window.innerHeight, width: window.innerWidth };
      const placed = placePanel(anchor, panel.getBoundingClientRect(), viewport, {
        align,
        upward,
      });
      upward = placed.openUpward;
      panel.style.setProperty('--panel-left', `${placed.left}px`);
      panel.style.setProperty('--panel-max-h', `${placed.maxHeight}px`);
      panel.style.setProperty('--panel-top', upward ? 'auto' : `${anchor.bottom + PANEL_GAP_PX}px`);
      panel.style.setProperty(
        '--panel-bottom',
        upward ? `${viewport.height - anchor.top + PANEL_GAP_PX}px` : 'auto',
      );
      panel.scrollTop = scrollTop;
    };
    place();

    const onScroll = (e: Event) => {
      if (!panel.contains(e.target as Node)) {
        place();
      }
    };
    // Capture: scroll events do not bubble, and any ancestor may be the scroller.
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', place);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(panel);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', place);
      observer?.disconnect();
    };
  }, [align, open, panelRef, triggerRef]);
}
