'use client';

import { type FormEvent, useEffect, useState } from 'react';
import { fromDateInputValue, toDateInputValue } from '@/components/teams/team-settings-helpers';
import { Input } from '@/components/ui/input';
import { ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/modal-dialog';
import { Textarea } from '@/components/ui/textarea';
import { useFormatters } from '@/hooks/use-formatters';
import { useTranslations } from '@/hooks/use-translations';
import {
  findOverlappingCycle,
  formatCycleRange,
  getCycleDisplayName,
  lastCycleDay,
} from '@/lib/cycle-utils';
import type { DBCycle } from '@/lib/db';
import { gqlMutate } from '@/lib/graphql';
import { CYCLE_CREATE_MUTATION } from '@/lib/graphql-queries';
import { getErrorMessage } from '@/lib/utils';

interface CreateCycleModalProps {
  /** The team's cycles, which the new one may not overlap. */
  cycles?: readonly DBCycle[];
  /** Suggested duration for the default end date, in weeks. */
  defaultDurationWeeks?: number;
  onClose: () => void;
  onCreated: (cycle: DBCycle) => void;
  open: boolean;
  teamId: string;
}

const dateValues = (start: Date, end: Date) => ({
  end: toDateInputValue(end.toISOString()),
  start: toDateInputValue(start.toISOString()),
});

type CycleDates = Pick<DBCycle, 'endsAt' | 'startsAt'>;

/**
 * Default range as `yyyy-mm-dd` values. When today is free it starts today and
 * is cut short by the next of the team's `cycles`; otherwise it is
 * `durationWeeks` long, from the first later day on which it overlaps none.
 */
export function defaultCycleRange(
  durationWeeks: number,
  now = new Date(),
  cycles: readonly CycleDates[] = [],
) {
  const dayAfter = (day: Date, days: number) =>
    new Date(day.getFullYear(), day.getMonth(), day.getDate() + days);
  const days = Math.max(1, durationWeeks) * 7;
  const today = dayAfter(now, 0);
  let length = days;
  while (length > 0 && findOverlappingCycle(cycles, today, dayAfter(today, length))) {
    length--;
  }
  if (length > 0) {
    return dateValues(today, dayAfter(today, length - 1));
  }
  let start = today;
  for (;;) {
    const taken = findOverlappingCycle(cycles, start, dayAfter(start, days));
    if (!taken) {
      break;
    }
    // Ends at a midnight: that day is free. Any later: the next one is.
    start = dayAfter(lastCycleDay(taken.endsAt), 1);
  }
  return dateValues(start, dayAfter(start, days - 1));
}

/** True when both dates parse and the end is not before the start. */
export function isValidCycleRange(start: string, end: string): boolean {
  const s = fromDateInputValue(start);
  const e = fromDateInputValue(end, true);
  return s !== null && e !== null && e > s;
}

export function CreateCycleModal({
  cycles = [],
  defaultDurationWeeks = 2,
  onClose,
  onCreated,
  open,
  teamId,
}: CreateCycleModalProps) {
  const t = useTranslations();
  const { formatDate } = useFormatters();
  const initial = defaultCycleRange(defaultDurationWeeks, new Date(), cycles);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [startDate, setStartDate] = useState(initial.start);
  const [endDate, setEndDate] = useState(initial.end);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  // The dialog stays mounted while closed, so each open starts clean.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on open only, not when the team's default duration syncs mid-edit
  useEffect(() => {
    if (!open) {
      return;
    }
    const range = defaultCycleRange(defaultDurationWeeks, new Date(), cycles);
    setName('');
    setDescription('');
    setStartDate(range.start);
    setEndDate(range.end);
    setSubmitError('');
  }, [open]);

  const rangeValid = isValidCycleRange(startDate, endDate);
  const startsAt = fromDateInputValue(startDate);
  const endsAt = fromDateInputValue(endDate, true);
  const overlapping =
    rangeValid && startsAt && endsAt
      ? findOverlappingCycle(cycles, new Date(startsAt), new Date(endsAt))
      : undefined;
  const canSubmit = rangeValid && !overlapping && !submitting;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) {
      return;
    }
    setSubmitting(true);
    setSubmitError('');
    try {
      const data = await gqlMutate(CYCLE_CREATE_MUTATION, {
        input: {
          description: description.trim() || null,
          endsAt,
          name: name.trim() || null,
          startsAt,
          teamId,
        },
      });
      const cycle = (data.cycleCreate as { cycle?: DBCycle } | undefined)?.cycle;
      if (!cycle) {
        throw new Error(t('cycles.create.failed'));
      }
      onCreated(cycle);
      onClose();
    } catch (err) {
      setSubmitError(getErrorMessage(err, t('cycles.create.failed')));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalDialog aria-label={t('cycles.create.title')} onClose={onClose} open={open}>
      <form className="flex flex-col" onSubmit={handleSubmit}>
        <ModalHeader title={t('cycles.create.title')} />

        <div className="flex flex-col gap-4 px-5 py-4">
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-muted-foreground" htmlFor="cycle-name">
              {t('cycles.create.name')}{' '}
              <span className="font-normal text-muted-foreground">
                ({t('cycles.create.optional')})
              </span>
            </label>
            <Input
              data-autofocus
              id="cycle-name"
              onChange={e => setName(e.target.value)}
              placeholder={t('cycles.create.namePlaceholder')}
              value={name}
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="cycle-start">
                {t('cycles.create.startDate')}
              </label>
              <Input
                id="cycle-start"
                onChange={e => setStartDate(e.target.value)}
                required
                type="date"
                value={startDate}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="cycle-end">
                {t('cycles.create.endDate')}
              </label>
              <Input
                id="cycle-end"
                onChange={e => setEndDate(e.target.value)}
                required
                type="date"
                value={endDate}
              />
            </div>
          </div>
          {!rangeValid && (
            <p className="text-xs text-danger-subtle-foreground">
              {t('cycles.create.invalidRange')}
            </p>
          )}
          {overlapping && (
            <p className="text-xs text-danger-subtle-foreground">
              {t('cycles.create.overlaps', {
                name: getCycleDisplayName(overlapping, t),
                range: formatCycleRange(overlapping, formatDate),
              })}
            </p>
          )}

          <div className="flex flex-col gap-1">
            <label
              className="text-xs font-medium text-muted-foreground"
              htmlFor="cycle-description"
            >
              {t('cycles.create.description')}{' '}
              <span className="font-normal text-muted-foreground">
                ({t('cycles.create.optional')})
              </span>
            </label>
            <Textarea
              className="resize-none"
              id="cycle-description"
              onChange={e => setDescription(e.target.value)}
              placeholder={t('cycles.create.descriptionPlaceholder')}
              rows={3}
              value={description}
            />
          </div>
        </div>

        <ModalFooter
          cancelLabel={t('common.cancel')}
          onCancel={onClose}
          submitDisabled={!canSubmit}
          submitError={submitError}
          submitLabel={submitting ? t('cycles.create.creating') : t('cycles.create.submit')}
        />
      </form>
    </ModalDialog>
  );
}
