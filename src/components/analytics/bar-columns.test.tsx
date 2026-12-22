import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BarColumns } from './bar-columns';

describe('BarColumns', () => {
  it('gives each percentage height a parent of definite height', () => {
    const { container } = render(
      <BarColumns
        columns={[
          { key: 'a', label: 'a', value: 10 },
          { key: 'b', label: 'b', value: 5 },
        ]}
      />,
    );
    // jsdom has no layout, so assert the structure percentages depend on.
    expect(container.firstElementChild?.className).toContain('items-stretch');
    const tracks = screen.getAllByTestId('bar-track');
    expect(tracks.map(t => t.className.includes('flex-1'))).toEqual([true, true]);
    expect(tracks.map(t => (t.firstElementChild as HTMLElement).style.height)).toEqual([
      '100%',
      '50%',
    ]);
  });
});
