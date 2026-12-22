import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useClearOnEscape } from './use-clear-on-escape';

function Rows({ onClear }: { onClear: () => void }) {
  useClearOnEscape(true, onClear);
  return (
    <>
      <input type="checkbox" />
      <input type="text" />
    </>
  );
}

it('clears from the checkbox that was just ticked, and leaves Escape to a text field', () => {
  const onClear = vi.fn();
  render(<Rows onClear={onClear} />);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  expect(onClear).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole('checkbox'), { key: 'Escape' });
  expect(onClear).toHaveBeenCalledTimes(1);
});
