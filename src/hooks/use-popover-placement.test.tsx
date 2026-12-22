import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { placePanel, usePopoverPlacement } from './use-popover-placement';

const VIEWPORT = { height: 800, width: 1280 };
const trigger = (top: number, left: number) => ({
  bottom: top + 30,
  left,
  right: left + 100,
  top,
});

describe('placePanel', () => {
  it('hangs from the edge asked for when that fits', () => {
    const at = trigger(100, 600);
    expect(placePanel(at, { height: 200, width: 220 }, VIEWPORT).left).toBe(600);
    expect(placePanel(at, { height: 200, width: 220 }, VIEWPORT, { align: 'right' }).left).toBe(
      480,
    );
  });

  it('swaps edges rather than running off either side of the screen', () => {
    const panel = { height: 200, width: 220 };
    // The status menu of a list row, against the right edge.
    expect(placePanel(trigger(100, 1170), panel, VIEWPORT).left).toBe(1050);
    // A right-aligned picker in the narrow triage queue.
    expect(placePanel(trigger(100, 40), panel, VIEWPORT, { align: 'right' }).left).toBe(40);
  });

  it('stays on screen when neither edge fits', () => {
    const phone = { height: 800, width: 300 };
    expect(placePanel(trigger(100, 100), { height: 200, width: 260 }, phone).left).toBe(32);
  });

  it('opens upward only when it does not fit below and there is more room above', () => {
    const panel = { height: 380, width: 220 };
    expect(placePanel(trigger(420, 0), panel, VIEWPORT).openUpward).toBe(true);
    expect(placePanel(trigger(270, 0), panel, VIEWPORT).openUpward).toBe(false);
    expect(placePanel(trigger(70, 0), panel, { height: 300, width: 1280 }).openUpward).toBe(false);
  });

  it('caps the panel to the room on the side it opens', () => {
    const panel = { height: 450, width: 220 };
    expect(placePanel(trigger(350, 0), panel, VIEWPORT)).toMatchObject({
      maxHeight: 408,
      openUpward: false,
    });
    expect(placePanel(trigger(420, 0), panel, VIEWPORT)).toMatchObject({
      maxHeight: 408,
      openUpward: true,
    });
  });
});

describe('usePopoverPlacement', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  function setup(withApi: boolean) {
    const anchor = document.createElement('button');
    const panel = document.createElement('div');
    document.body.append(anchor, panel);
    const box = { value: trigger(100, 600) };
    anchor.getBoundingClientRect = () => ({ ...box.value, width: 100 }) as DOMRect;
    panel.getBoundingClientRect = () => ({ height: 200, width: 220 }) as DOMRect;
    const showPopover = vi.fn();
    if (withApi) {
      panel.showPopover = showPopover;
    }
    renderHook(() => usePopoverPlacement(true, { current: anchor }, { current: panel }));
    return { box, panel, showPopover };
  }

  it('puts the panel in the top layer, so no ancestor can clip it', () => {
    const { panel, showPopover } = setup(true);
    expect(panel.getAttribute('popover')).toBe('manual');
    expect(showPopover).toHaveBeenCalledOnce();
  });

  it('leaves the panel visible where the popover API is missing', () => {
    expect(setup(false).panel.hasAttribute('popover')).toBe(false);
  });

  it('follows its trigger when a surrounding pane scrolls', () => {
    const { box, panel } = setup(true);
    expect(panel.style.getPropertyValue('--panel-top')).toBe('134px');
    box.value = trigger(60, 600);
    document.body.dispatchEvent(new Event('scroll'));
    expect(panel.style.getPropertyValue('--panel-top')).toBe('94px');
  });
});
