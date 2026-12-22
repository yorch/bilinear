import { describe, expect, it } from 'vitest';
import {
  CHART_HEIGHT,
  CHART_WIDTH,
  extendAxis,
  idealSeries,
  makeScales,
  PADDING_BOTTOM,
  PADDING_LEFT,
  PADDING_RIGHT,
  PADDING_TOP,
  PLOT_HEIGHT,
  PLOT_WIDTH,
  plannedScope,
  toPath,
  xAxisLabels,
  xAxisStep,
  xLabelAnchor,
} from './chart-geometry';

/**
 * The burndown and burnup charts render raw SVG with no test of their own, so
 * this pins the geometry they now share. The numbers below are the literals both
 * charts carried inline before the extraction — if one of them changes, the two
 * charts move together and this test is the record of what they moved from.
 */
describe('chart geometry constants', () => {
  it('keeps the dimensions both charts were drawn with', () => {
    expect([CHART_WIDTH, CHART_HEIGHT]).toEqual([600, 300]);
    expect([PADDING_LEFT, PADDING_RIGHT, PADDING_TOP, PADDING_BOTTOM]).toEqual([36, 12, 12, 32]);
  });

  it('derives the plot box from the frame minus its padding', () => {
    expect(PLOT_WIDTH).toBe(CHART_WIDTH - PADDING_LEFT - PADDING_RIGHT);
    expect(PLOT_HEIGHT).toBe(CHART_HEIGHT - PADDING_TOP - PADDING_BOTTOM);
    expect([PLOT_WIDTH, PLOT_HEIGHT]).toEqual([552, 256]);
  });
});

describe('makeScales', () => {
  it('spreads points across the plot width, first on the left edge and last on the right', () => {
    const { xScale } = makeScales(5, 10);

    expect(xScale(0)).toBe(PADDING_LEFT);
    expect(xScale(4)).toBe(PADDING_LEFT + PLOT_WIDTH);
    expect(xScale(2)).toBe(PADDING_LEFT + PLOT_WIDTH / 2);
  });

  it('centres a lone point instead of pinning it to the left edge', () => {
    const { xScale } = makeScales(1, 10);

    expect(xScale(0)).toBe(PADDING_LEFT + PLOT_WIDTH / 2);
  });

  it('inverts the y axis so zero sits on the baseline and max at the top', () => {
    const { yScale } = makeScales(5, 20);

    expect(yScale(0)).toBe(PADDING_TOP + PLOT_HEIGHT);
    expect(yScale(20)).toBe(PADDING_TOP);
    expect(yScale(10)).toBe(PADDING_TOP + PLOT_HEIGHT / 2);
  });

  it('ticks at zero, the midpoint and the max', () => {
    expect(makeScales(3, 20).yTicks).toEqual([0, 10, 20]);
    // An odd max rounds rather than emitting a fractional tick label.
    expect(makeScales(3, 7).yTicks).toEqual([0, 4, 7]);
  });

  it('never repeats a tick (a max of 1 used to give [0, 1, 1] and duplicate keys)', () => {
    expect(makeScales(3, 1).yTicks).toEqual([0, 1]);
  });

  it('scales x to the width it is given', () => {
    expect(makeScales(2, 10, 300).xScale(1)).toBe(300 - PADDING_RIGHT);
  });
});

describe('toPath', () => {
  it('moves to the first point and lines to the rest, at one decimal place', () => {
    expect(
      toPath([
        { x: 1.24, y: 2.25 },
        { x: 3, y: 4 },
      ]),
    ).toBe('M 1.2 2.3 L 3.0 4.0');
  });

  it('serialises an empty series to an empty path rather than throwing', () => {
    expect(toPath([])).toBe('');
  });
});

describe('xAxisLabels', () => {
  const data = Array.from({ length: 8 }, (_, i) => ({ date: `day-${i}` }));

  it('labels every third point plus the last, dropping a stepped label that would touch it', () => {
    // 6 sits one point from the last (7): "Nov 3 Nov 4" overprinted before.
    expect(xAxisLabels(data, d => d).map(l => l.i)).toEqual([0, 3, 7]);
  });

  it('honours a wider step for narrow charts', () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ date: `day-${i}` }));
    expect(xAxisLabels(ten, d => d, 5).map(l => l.i)).toEqual([0, 9]);
  });

  it('carries the original index through for positioning', () => {
    expect(xAxisLabels(data, d => d.toUpperCase())).toContainEqual({ i: 3, label: 'DAY-3' });
  });

  it('does not emit the last point twice when it is already a multiple of three', () => {
    const seven = Array.from({ length: 7 }, (_, i) => ({ date: `day-${i}` }));

    expect(xAxisLabels(seven, d => d).map(l => l.i)).toEqual([0, 3, 6]);
  });
});

describe('xAxisStep', () => {
  it('widens the step as the chart narrows', () => {
    expect(xAxisStep(14, 300)).toBeGreaterThan(xAxisStep(14, 800));
  });
  it('never returns less than 1', () => {
    expect(xAxisStep(1, 800)).toBe(1);
  });
});

describe('burndown ideal line', () => {
  it('burns down from the first non-zero scope, not from day 0', () => {
    // Issues stamped into the cycle after its first day left data[0].scope at 0,
    // which flattened the ideal line along the axis.
    const data = [{ scope: 0 }, { scope: 0 }, { scope: 15 }];
    expect(plannedScope(data)).toBe(15);
    expect(plannedScope([{ scope: 0 }])).toBe(0);
  });

  it('is linear from planned scope to zero on the last day', () => {
    expect(idealSeries(12, 5)).toEqual([12, 9, 6, 3, 0]);
    expect(idealSeries(12, 1)).toEqual([12]);
  });

  it('is not flat when the cycle starts with no recorded scope', () => {
    const ideal = idealSeries(plannedScope([{ scope: 0 }, { scope: 14 }]), 4);
    expect(new Set(ideal).size).toBeGreaterThan(1);
  });

  it('extends the axis to the cycle end so the ideal reaches zero then', () => {
    const axis = extendAxis(
      [{ date: '2026-11-22' }, { date: '2026-11-23' }, { date: '2026-11-24' }],
      '2026-11-30T12:00:00.000Z',
    );
    expect(axis.length).toBe(9);
    expect(axis[axis.length - 1].date).toBe('2026-11-30');
    // The midnight a generated cycle ends at is not one of its days.
    expect(extendAxis([{ date: '2026-11-22' }], '2026-11-25T00:00:00.000Z').at(-1)?.date).toBe(
      '2026-11-24',
    );
    // No end date, or an end before the data: nothing to add.
    expect(extendAxis([{ date: '2026-11-24' }], null)).toHaveLength(1);
    expect(extendAxis([{ date: '2026-11-24' }], '2026-11-20T00:00:00Z')).toHaveLength(1);
  });
});

describe('xLabelAnchor', () => {
  it('end-anchors only the last label so it is not clipped at the right edge', () => {
    expect(xLabelAnchor(9, 10)).toBe('end');
    expect(xLabelAnchor(3, 10)).toBe('middle');
    expect(xLabelAnchor(0, 1)).toBe('middle');
  });
});
