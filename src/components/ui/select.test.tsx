import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SimpleSelect } from './select';

const options = [
  { label: 'Blocks', value: 'blocks' },
  { label: 'Related', value: 'related' },
];

describe('SimpleSelect', () => {
  it('says its current value as well as its name', () => {
    render(<SimpleSelect ariaLabel="Type" onChange={() => {}} options={options} value="related" />);
    expect(screen.getByRole('button', { name: 'Type: Related' })).toBeInTheDocument();
  });

  it('describes itself by its value when a <label> names it', () => {
    render(
      <>
        <label htmlFor="kind">Kind</label>
        <SimpleSelect id="kind" onChange={() => {}} options={options} value="blocks" />
      </>,
    );
    expect(screen.getByLabelText('Kind')).toHaveAccessibleDescription('Blocks');
  });

  it('shows where the keyboard is', () => {
    render(<SimpleSelect ariaLabel="Type" onChange={() => {}} options={options} value="blocks" />);
    expect(screen.getByRole('button').className).toContain('focus-visible:ring');
  });
});
