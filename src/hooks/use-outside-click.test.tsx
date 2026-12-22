import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { expect, it, vi } from 'vitest';
import { useOutsideClick } from './use-outside-click';

function Menu({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useOutsideClick(ref, onClose, true, true);
  return (
    <>
      <div ref={ref}>
        <button type="button">one</button>
        <button type="button">two</button>
      </div>
      <button type="button">after</button>
    </>
  );
}

const focus = (name: string) => act(() => screen.getByRole('button', { name }).focus());

it('closes when Tab leaves the menu, not when something else takes the focus', () => {
  const onClose = vi.fn();
  render(<Menu onClose={onClose} />);
  focus('one');
  // A dialog that a menu item opened.
  focus('after');
  expect(onClose).not.toHaveBeenCalled();

  focus('one');
  fireEvent.keyDown(document.activeElement as Element, { key: 'Tab' });
  focus('two');
  expect(onClose).not.toHaveBeenCalled();
  focus('after');
  expect(onClose).toHaveBeenCalledTimes(1);
});
