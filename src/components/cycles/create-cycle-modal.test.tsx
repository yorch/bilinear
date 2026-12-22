import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateCycleModal, defaultCycleRange, isValidCycleRange } from './create-cycle-modal';

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('@/hooks/use-formatters', () => ({
  useFormatters: () => ({ formatDate: (value: string | Date) => String(value) }),
}));

const { gqlMutate } = vi.hoisted(() => ({ gqlMutate: vi.fn() }));
vi.mock('@/lib/graphql', () => ({ gqlMutate }));

// jsdom does not implement <dialog>'s showModal/close (see
// global-create-issue-modal.test.tsx for the same stub).
HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
  this.setAttribute('open', '');
});
HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
  this.removeAttribute('open');
});

beforeEach(() => {
  gqlMutate.mockReset();
});

describe('cycle range helpers', () => {
  it('defaults to a range of N weeks starting today', () => {
    const { end, start } = defaultCycleRange(2, new Date(2026, 0, 5));
    expect(start).toBe('2026-01-05');
    expect(end).toBe('2026-01-18');
  });

  it('starts on the first day whose whole range is free', () => {
    const at = (month: number, day: number, ms = 0) =>
      new Date(2026, month, day, 0, 0, 0, ms).toISOString();
    const cycles = [
      // Runs through the last millisecond of Jan 11, as the form saves it.
      { endsAt: at(0, 12, -1), startsAt: at(0, 1) },
      // The week between the two is too short for a two-week cycle. Ends at the
      // midnight that opens Jan 27, as a generated cycle does.
      { endsAt: at(0, 27), startsAt: at(0, 19) },
    ];
    expect(defaultCycleRange(2, new Date(2026, 0, 5), cycles)).toEqual({
      end: '2026-02-09',
      start: '2026-01-27',
    });
    expect(defaultCycleRange(1, new Date(2026, 0, 5), cycles).start).toBe('2026-01-12');
  });

  it('starts today when today is free, up to the next cycle', () => {
    const now = new Date(2026, 11, 22);
    const next = {
      endsAt: new Date(2027, 0, 11).toISOString(),
      startsAt: new Date(2026, 11, 28).toISOString(),
    };
    expect(defaultCycleRange(2, now, [next])).toEqual({ end: '2026-12-27', start: '2026-12-22' });
  });

  it('accepts a same-day range and rejects a reversed one', () => {
    expect(isValidCycleRange('2026-01-05', '2026-01-05')).toBe(true);
    expect(isValidCycleRange('2026-01-05', '2026-01-04')).toBe(false);
    expect(isValidCycleRange('', '2026-01-04')).toBe(false);
  });
});

describe('CreateCycleModal', () => {
  it('blocks submit and shows the hint while the range is reversed', () => {
    render(<CreateCycleModal onClose={() => {}} onCreated={() => {}} open teamId="team-1" />);
    fireEvent.change(screen.getByLabelText('cycles.create.startDate'), {
      target: { value: '2026-03-10' },
    });
    fireEvent.change(screen.getByLabelText('cycles.create.endDate'), {
      target: { value: '2026-03-01' },
    });
    expect(screen.getByText('cycles.create.invalidRange')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'cycles.create.submit' })).toBeDisabled();
  });

  it('submits ISO timestamps for the team and hands the new cycle back', async () => {
    const created = { id: 'c1', number: 1, teamId: 'team-1' };
    gqlMutate.mockResolvedValueOnce({ cycleCreate: { cycle: created, success: true } });
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(<CreateCycleModal onClose={onClose} onCreated={onCreated} open teamId="team-1" />);

    fireEvent.change(screen.getByLabelText(/cycles.create.name/), {
      target: { value: 'Sprint 1' },
    });
    fireEvent.change(screen.getByLabelText('cycles.create.startDate'), {
      target: { value: '2026-03-01' },
    });
    fireEvent.change(screen.getByLabelText('cycles.create.endDate'), {
      target: { value: '2026-03-14' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'cycles.create.submit' }));

    await waitFor(() => expect(gqlMutate).toHaveBeenCalledTimes(1));
    const input = gqlMutate.mock.calls[0][1].input as Record<string, unknown>;
    expect(input.teamId).toBe('team-1');
    expect(input.name).toBe('Sprint 1');
    expect(new Date(input.startsAt as string).getTime()).toBeLessThan(
      new Date(input.endsAt as string).getTime(),
    );
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(created));
    expect(onClose).toHaveBeenCalled();
  });

  it('names the cycle that is in the way instead of submitting', () => {
    const cycles = [
      {
        endsAt: new Date(2026, 2, 15).toISOString(),
        name: 'Sprint 8',
        number: 8,
        startsAt: new Date(2026, 2, 1).toISOString(),
      },
    ] as never;
    render(
      <CreateCycleModal
        cycles={cycles}
        onClose={() => {}}
        onCreated={() => {}}
        open
        teamId="team-1"
      />,
    );
    const setRange = (start: string, end: string) => {
      fireEvent.change(screen.getByLabelText('cycles.create.startDate'), {
        target: { value: start },
      });
      fireEvent.change(screen.getByLabelText('cycles.create.endDate'), { target: { value: end } });
    };
    setRange('2026-03-14', '2026-03-20');
    expect(screen.getByText('cycles.create.overlaps')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'cycles.create.submit' })).toBeDisabled();
    // Its end is exclusive: the day it ends on is free.
    setRange('2026-03-15', '2026-03-20');
    expect(screen.queryByText('cycles.create.overlaps')).toBeNull();
  });

  it('surfaces a rejected create inline instead of closing', async () => {
    gqlMutate.mockRejectedValueOnce(new Error('overlaps an existing cycle'));
    const onClose = vi.fn();
    render(<CreateCycleModal onClose={onClose} onCreated={() => {}} open teamId="team-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'cycles.create.submit' }));
    await waitFor(() => expect(screen.getByText('overlaps an existing cycle')).toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('CreateCycleModal reopen', () => {
  it('starts clean after a cancel', () => {
    const props = { onClose: () => {}, onCreated: () => {}, teamId: 'team-1' };
    const { rerender } = render(<CreateCycleModal {...props} open />);
    fireEvent.change(screen.getByLabelText(/cycles.create.name/), { target: { value: 'Old' } });
    rerender(<CreateCycleModal {...props} open={false} />);
    rerender(<CreateCycleModal {...props} open />);
    expect(screen.getByLabelText(/cycles.create.name/)).toHaveValue('');
  });
});
